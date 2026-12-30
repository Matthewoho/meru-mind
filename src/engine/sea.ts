import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { isEmbeddingTransientError } from "../adapters/embedder.js";
import {
  CURRENT_FTS_BODY_VERSION,
  hasMalformedRecordPayload,
  META_KEY_FTS_BODY_VERSION,
  parseSearchQuery,
  type DateConcept,
  type SearchConcept,
} from "../adapters/sqlite-db.js";
import {
  buildDiacriticFoldMap,
  formatCjkFtsTerm,
  normalizePreservingFullwidthDelimiters,
  PASSAGE_SEAM_WORD_RE,
  quoteFtsPhrase,
  type DiacriticFoldMap,
  type SearchAliasExpansionInput,
} from "../query/fts-query.js";
import { normalizeAlias } from "../format/inactive-badges.js";
import {
  compareByteOrder,
  normalizeExactTitle,
  parseNonNegativeSafeInt,
  parseStrictInt,
  validateIsoRange,
} from "../query/params.js";
import { MERU_MIND_VERSION } from "../version.js";
import { createInactiveBadgeResolver } from "../format/inactive-badges.js";
import {
  buildCanonicalEntryContent,
  buildRecordFtsBody,
  buildSnippet,
  buildSnippetWithMeta,
  DEFAULT_SHOW_LIMIT,
  MAX_SHOW_LIMIT,
  windowText,
} from "../format/snippet.js";
import {
  assertWriteAccess,
  getDescendantIds,
  intersectAccessScopes,
  isRealmEffectivelyArchived,
  normalizeWriteScope,
  resolveAccess,
  resolveAccessScope,
} from "../policy.js";
import type {
  AttachmentStoragePort,
  BlobPort,
  ChangeLogAboutFilter,
  DbPort,
  DrivePort,
  EmbedderPort,
  FtsRecentMatch,
  UnifiedEntryRef,
} from "../ports.js";
import { MAX_GUIDANCE_BINDING_RULES } from "../rule-semantics.js";
import {
  ALL_RECORD_KINDS_SET,
  BRIEF_RECENT_CONCLUSION_KINDS,
  getRuleGuidanceKind,
  isBindingRule,
  isMethodologyRule,
  isObjectInactive,
  isRuleAsset,
  isValidRecordStatus,
  MindError,
  RECORD_KIND_META,
  RECORD_STATUS_META,
  type AccessScope,
  type Actor,
  type ApplicableGuidance,
  type AttachmentPreviewMode,
  type BackfillAttachmentBodyTextsResult,
  type BehaviorClass,
  type BriefBudget,
  type BriefLedgerRecord,
  type BriefMountedRealm,
  type BriefObjectIndexGroup,
  type BriefObjectIndexItem,
  type BriefOutput,
  type BriefSeabedEntry,
  type CatResult,
  type ChangeLogEntry,
  type ChangesResult,
  type ChildRealmSummary,
  type Distillation,
  type DistillationLayer,
  type EntryAttachmentRecord,
  type EntryLinkedObjectRef,
  type GrepItem,
  type GrepMatchLine,
  type GrepResult,
  type GrepSort,
  type LedgerRecord,
  type LedgerRecordSummary,
  type LsDriveFileItem,
  type LsEntry,
  type LsMode,
  type LsObjectSummary,
  type LsOnlyFilter,
  type LsResult,
  type LsTargetType,
  type MindObject,
  type ObjectBriefEntrySummary,
  type ObjectBriefProposalsSection,
  type ObjectCard,
  type ObjectCardFreshness,
  type ObjectCardNarrative,
  type ObjectTreeNode,
  type OrgPolicy,
  type Realm,
  type RealmMount,
  type RealmTreeCounts,
  type RealmTreeNode,
  type RecallItem,
  type RecallItemLayer,
  type RecallQuery,
  type RecallResult,
  type RecallRetrievalMode,
  type RebuildResult,
  type RecentProposalsBriefSection,
  type RecordKind,
  type ReferencingRecord,
  type RefStatus,
  type ReplayResult,
  type SeabedEntry,
  type SeabedKind,
  type SeabedScopeHint,
  type SearchAliasHint,
  type SearchMatchedTerm,
  type SearchResult,
  type SearchScopeSummary,
  type SearchSort,
  type Sensitivity,
  type ShowContextResult,
  type ShowResult,
  type ShowSupersedeChainResult,
  type ShowWindow,
  type SupersedeChainResult,
  type SyncEmbeddingsResult,
  type TokenWriteScope,
  type TreeResult,
  type VectorRetrievalState,
  type WhoamiResult,
  type WhoamiRetrievalInfo,
} from "../types.js";
import {
  appendAttachmentText,
  classifyAndExtractAttachmentBodyText,
  findLexicalMatchedAttachments,
  isIndexableAttachmentCandidate,
  MAX_INDEXABLE_ATTACHMENT_BODY_BYTES,
  OPAQUE_ATTACHMENT_NOT_FOUND,
  readVerifiedAttachmentPrefix,
  resolvePreviewMode,
  toAttachmentCard,
} from "./attachments.js";
import { sha256Bytes } from "./content-hash.js";
import {
  getDescendantObjectIds,
  matchVisibleObjectAliasesInPatterns,
  matchVisibleObjectAliasesInText,
  normalizeResourceTag,
  OPAQUE_ENTRY_NOT_FOUND,
  OPAQUE_OBJECT_NOT_FOUND,
  OPAQUE_REALM_NOT_FOUND,
  resolveVisibleRealm,
  type VisibleAliasMatchResult,
} from "./objects.js";
import {
  computeDuplicateObjectKeys,
  formatCanonicalFileRef,
  formatCanonicalObjectRef,
  formatShellSafeArg,
  formatShellSafeObjectRef,
  formatStoredSourceRef,
  OPAQUE_FILE_NOT_FOUND,
  parseRefSyntax,
  resolveChangeAboutFilter,
  resolveFileRef,
  resolveReadOnlyPathAliasFallback,
  resolveUnifiedObjectRead,
} from "./refs.js";
import {
  classifyRulesForViewer,
  collectActiveDecisionHeads,
  collectApplicableGuidance,
  collectBriefMethodologiesForRealm,
  collectObjectCardEntryIds,
  collectObjectScopedRules,
  collectWallRules,
  compareEntriesDesc,
  computeActiveFindingDigestByRealm,
  computeGovernanceInventoryForObject,
  computeGovernanceInventoryForRealm,
  evaluateCardObjectFreshness,
  evaluateRetractedCardObjectRuleFreshness,
  resolveRecordGovernanceScopes,
  sanitizeNarrativeForAgent,
  shouldAttachApplicableGuidance,
  type GuidanceObjectRefTarget,
  type GuidanceTargetScope,
} from "./object-rules.js";
import {
  assertNoAccidentalSecret,
  detectPlaintextSecret,
} from "./secret-guard.js";
import {
  findLegacyHumanSettlingVerdicts,
  isProposalWithinRecentWindow,
  parseStrictSqlCompatibleIsoMs,
  RECENT_PROPOSAL_WINDOW_DAYS,
  resolveProposalTimestampMs,
} from "./proposals.js";
import {
  BRIEF_UNFILED_COUNT_CAP,
  buildVisibleObjectLookup,
  findRelatedMentionsForObject,
  findUnfiledMentionsForObject,
  isRecordUnfiledRelativeToVisibleObjects,
  isUnfiledSearchHit,
  normalizeObjectTagKey,
  UNFILED_RECORD_KINDS_SET,
} from "./unfiled.js";
import {
  collectDistillationRefsForPreload,
  collectRecordRefsForPreload,
  createVisibilityHelpers,
  filterVisibleChangeFrames,
  isDriveSourceRefExisting,
  normalizeRefValue,
  parseDriveSourceRef,
  resolveDriveSourceRef,
  type VisibilityHelpers,
} from "./visibility.js";
import {
  anyTextMatchesGrep,
  anyTextMatchesGrepAsync,
  assertGrepCursorBinding,
  branchMaskToPatterns,
  buildGrepMatchLineFromDescriptor,
  candidateBranchMaskForTextsAsync,
  collectSanitizedPayloadStrings,
  compareGrepTimeDescIdAsc,
  compareLightweightGrepCandidates,
  computeGrepCursorTags,
  computeGrepLineHash,
  encodeGrepCursor,
  extractProvableLiteralsForAliasTip,
  formatGrepMessage,
  GREP_DEFAULT_LIMIT,
  GREP_MAX_LIMIT,
  GREP_MAX_PAGE_BYTES,
  GREP_MAX_SCANNED_BYTES,
  GREP_MAX_SCANNED_ENTRIES,
  grepKindBucketAndPriority,
  hasLongCombiningRun,
  markGrepResultHasSeabedMatch,
  matchBlocksToDescriptor,
  matchBlocksToDescriptorAsync,
  parseGrepContext,
  parseGrepCursorSyntax,
  parseGrepPatterns,
  parseGrepSort,
  popcount32,
  sanitizeCompactTitle,
  sanitizeSingleLineControlChars,
  toTimeSortMeta,
  type GrepCursorScopeInput,
  type GrepLineDescriptor,
  type GrepTextBlock,
  type LightweightGrepCandidate,
} from "./grep.js";
import {
  candidateBranchMaskForTexts,
  mapNfkcSpanToOrigAsync,
  needsSlowNfkcSpanMap,
} from "./grep-regex.js";
import {
  buildGrepWorkerBatchMessage,
  closeGrepWorker,
  getDefaultGrepExecutor,
  GREP_WORKER_BATCH_MAX_BYTES,
  GREP_WORKER_BATCH_MAX_LINES,
  GREP_WORKER_BATCH_SOFT_BYTES,
  GREP_WORKER_DIRECT_LINE_MAX_BYTES,
  GREP_WORKER_ITEM_FRAMING_BYTES,
  GREP_WORKER_LINE_FRAMING_BYTES,
  measureGrepWorkerMessageBytes,
  measureWorkerLineIpcBytes,
  runGrepRegexBatch,
  type GrepWorkerBatchItem,
  type GrepWorkerBlockResult,
  type GrepWorkerLineHit,
} from "./grep-executor.js";

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export interface ResolveVisibleAttachmentResult {
  blob: EntryAttachmentRecord;
  parentRealmId: string;
  parentRealmPath: string;
  previewMode: AttachmentPreviewMode;
}

/**
 * Authoritative parent eligibility gate for record attachments across all read surfaces.
 * Rejects redacted, retracted, secret, cross-org, or invisible parent records BEFORE
 * querying `entry_blobs`. Superseded records remain eligible so historical attachments stay discoverable.
 */
export function isRecordEligibleForAttachments(
  rec: LedgerRecord | null | undefined,
  orgId: string,
  canSeeRecord: (r: LedgerRecord) => boolean,
): rec is LedgerRecord {
  return Boolean(
    rec &&
      rec.orgId === orgId &&
      rec.redactedAt === null &&
      rec.status !== "retracted" &&
      rec.sensitivity !== "secret" &&
      canSeeRecord(rec),
  );
}

/**
 * Authoritative parent eligibility gate for seabed attachments across all read surfaces.
 * Enforces non-redacted, non-secret, same-org, and viewer seabed visibility (`includeDescendantSeabed`).
 */
export function isSeabedEligibleForAttachments(
  sea: SeabedEntry | null | undefined,
  orgId: string,
  canSeeSeabed: (s: SeabedEntry) => boolean,
): sea is SeabedEntry {
  return Boolean(
    sea &&
      sea.orgId === orgId &&
      sea.redactedAt === null &&
      sea.sensitivity !== "secret" &&
      canSeeSeabed(sea),
  );
}

const VALID_DISTILLATION_LAYERS = new Set<string>([
  "slice_shift",
  "slice_day",
  "slice_week",
  "slice_month",
  "card_realm",
  "card_person",
  "card_progress",
  "card_object",
]);

const MAX_SETTLE_NARRATIVE_CHARS = 32768;
const MAX_CARD_OBJECT_SOURCES = 1000;
const SEARCH_CANDIDATE_POOL_CAP = 500;
const RECENT_SQL_SCAN_CAP = 1000;
const RECENT_VERIFIED_CAP = 500;
const RECENT_HYDRATE_BATCH_SIZE = 100;
const RECENT_CURSOR_RE = /^r1:(\d+):([0-9a-f]{16})$/;
const RELEVANCE_CURSOR_RE = /^s2:(\d+):(lexical|hybrid):([0-9a-f]{16})$/;

export const MAX_EMBED_CHUNK_CHARS = 4000;
export const EMBED_CHUNK_OVERLAP = 400;
export const MAX_EMBED_CHUNKS = 8;
export const DEFAULT_EMBED_CANDIDATE_COSINE = 0.38;
export const DEFAULT_EMBED_MIN_COSINE = 0.52;
export const DEFAULT_EMBED_STRONG_COSINE = 0.72;
const EMBED_TRANSIENT_BACKOFF_MS = [
  15_000, 30_000, 60_000, 120_000, 300_000,
] as const;
const EMBED_RETRY_BACKOFF_MS = [30_000, 120_000, 600_000] as const;
const EMBED_MAX_RETRY_ATTEMPTS = 3;
const ATTACHMENT_HYDRATE_MAX_ENTRIES = 24;
const ATTACHMENT_HYDRATE_MAX_BYTES = 4 * 1024 * 1024;
const ATTACHMENT_SMALL_FAST_PATH_MAX_ENTRIES = 64;
const ATTACHMENT_SMALL_FAST_PATH_MAX_BYTES = 512 * 1024;
const MAX_FALLBACK_HISTORICAL_ITEMS = 5;

function parseTransientBackoffCount(
  lastError: string | null | undefined,
): number {
  if (!lastError) return 0;
  const m = /^transient:(\d+):/.exec(lastError);
  if (!m) return 0;
  const n = Number.parseInt(m[1]!, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function buildByteBoundedEntryBatches(
  entryIds: readonly string[],
  sizeMap: ReadonlyMap<string, number>,
  maxEntries = ATTACHMENT_HYDRATE_MAX_ENTRIES,
  maxBytes = ATTACHMENT_HYDRATE_MAX_BYTES,
): string[][] {
  const batches: string[][] = [];
  let cur: string[] = [];
  let curBytes = 0;
  for (const id of entryIds) {
    const bytes = Math.max(0, sizeMap.get(id) ?? 0);
    if (
      cur.length > 0 &&
      (cur.length >= maxEntries || curBytes + bytes > maxBytes)
    ) {
      batches.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(id);
    curBytes += bytes;
  }
  if (cur.length > 0) {
    batches.push(cur);
  }
  return batches;
}

export const MAX_CJK_SPAN_RUN_CHARS = 128;
export const CJK_SPAN_WINDOW_STRIDE = 112;
export const MAX_CJK_SPAN_WINDOWS = 4;
/** Covered prefix per single CJK run across up to 4 overlapping 128-char windows (stride 112, overlap 16). */
export const MAX_CJK_SPAN_SCANNED_CHARS =
  MAX_CJK_SPAN_RUN_CHARS +
  (MAX_CJK_SPAN_WINDOWS - 1) * CJK_SPAN_WINDOW_STRIDE; // 464
/** Max non-absent CJK runs scanned in one batched post-sanitization pass. */
export const MAX_CJK_PROBE_RUNS = 24;
/** Max cumulative scanned CJK code points across all runs in one batched pass. */
export const MAX_CJK_PROBE_TOTAL_CHARS = 2000;
export const MAX_MATCHED_TERMS = 25;

interface CjkRunComboEntry {
  intervals: Array<[number, number]>;
  count: number;
}

interface PreparedCjkRun {
  run: string;
  lowerRun: string;
  fullL: number;
  effectiveL: number;
  boundedLower: string;
  lowerOff: Int32Array;
  origOff: Int32Array;
  /** Packed BMP bigram index into the batch accumulator's `docBigramEpoch` (`-1` for non-BMP surrogate pairs). */
  bigramIds: Int32Array;
  /** Packed BMP index of the first 2 code points of `lowerRun` (`-1` if `< 2` chars or non-BMP). */
  firstFullBigramId: number;
  spanDocCounts: Map<string, number>;
  comboCounts: Map<string, CjkRunComboEntry>;
}

/**
 * Batched single-pass CJK span accumulator across multiple runs:
 * - Precomputes per-run code-point offsets and a shared packed 32-bit UTF-16 BMP bigram index ONCE.
 * - Scans each sanitized visible document ONCE in O(docLen) with zero per-doc allocations.
 * - Covers up to `MAX_CJK_SPAN_SCANNED_CHARS` (464 = 4 overlapping 128-char windows, stride 112)
 *   per run seamlessly without boundary drops, while still checking exact full-run containment first.
 */
class CjkRunSpanBatchAccumulator {
  private readonly runsByKey = new Map<string, PreparedCjkRun>();
  private readonly preparedRuns: PreparedCjkRun[] = [];
  private readonly queryBigramMap = new Map<number, number>();
  private readonly docBigramEpoch: Int32Array;
  private curEpoch = 0;

  constructor(runs: readonly string[]) {
    const registerBmpBigram = (a: string, b: string): number => {
      if (a.length !== 1 || b.length !== 1) return -1;
      const key = (a.charCodeAt(0) << 16) | b.charCodeAt(0);
      let id = this.queryBigramMap.get(key);
      if (id === undefined) {
        id = this.queryBigramMap.size;
        this.queryBigramMap.set(key, id);
      }
      return id;
    };

    for (const run of runs) {
      if (!run || this.runsByKey.has(run)) continue;
      const chars = Array.from(run);
      const fullL = chars.length;
      if (fullL === 0) continue;
      const effectiveL = Math.min(fullL, MAX_CJK_SPAN_SCANNED_CHARS);
      const boundedChars =
        effectiveL < fullL ? chars.slice(0, effectiveL) : chars;
      const lowerChars = boundedChars.map((ch) => ch.toLowerCase());
      const boundedLower = lowerChars.join("");
      const lowerRun = run.toLowerCase();
      const lowerOff = new Int32Array(effectiveL + 1);
      const origOff = new Int32Array(effectiveL + 1);
      for (let i = 0; i < effectiveL; i += 1) {
        lowerOff[i + 1] = lowerOff[i]! + lowerChars[i]!.length;
        origOff[i + 1] = origOff[i]! + boundedChars[i]!.length;
      }
      const bgCount = Math.max(0, effectiveL - 1);
      const bigramIds = new Int32Array(bgCount);
      for (let s = 0; s < bgCount; s += 1) {
        bigramIds[s] = registerBmpBigram(lowerChars[s]!, lowerChars[s + 1]!);
      }
      const firstFullBigramId = bgCount > 0 ? bigramIds[0]! : -1;

      const prepared: PreparedCjkRun = {
        run,
        lowerRun,
        fullL,
        effectiveL,
        boundedLower,
        lowerOff,
        origOff,
        bigramIds,
        firstFullBigramId,
        spanDocCounts: new Map<string, number>(),
        comboCounts: new Map<string, CjkRunComboEntry>(),
      };
      this.runsByKey.set(run, prepared);
      this.preparedRuns.push(prepared);
    }
    this.docBigramEpoch = new Int32Array(this.queryBigramMap.size);
  }

  get size(): number {
    return this.preparedRuns.length;
  }

  has(run: string): boolean {
    return this.runsByKey.has(run);
  }

  getRunData(run: string):
    | {
        spanDocCounts: Map<string, number>;
        comboCounts: Map<string, CjkRunComboEntry>;
      }
    | undefined {
    const entry = this.runsByKey.get(run);
    if (!entry) return undefined;
    return {
      spanDocCounts: entry.spanDocCounts,
      comboCounts: entry.comboCounts,
    };
  }

  addDocument(normalizedLowerDocText: string): void {
    if (!normalizedLowerDocText || this.preparedRuns.length === 0) return;

    // Single O(docLen) pass indexing which query BMP bigrams exist in this document.
    let epoch = 0;
    if (this.queryBigramMap.size > 0) {
      this.curEpoch += 1;
      if (this.curEpoch >= 0x7fffffff) {
        this.docBigramEpoch.fill(0);
        this.curEpoch = 1;
      }
      epoch = this.curEpoch;
      const docLen = normalizedLowerDocText.length;
      for (let p = 0; p < docLen - 1; p += 1) {
        const key =
          (normalizedLowerDocText.charCodeAt(p) << 16) |
          normalizedLowerDocText.charCodeAt(p + 1);
        const id = this.queryBigramMap.get(key);
        if (id !== undefined) {
          this.docBigramEpoch[id] = epoch;
        }
      }
    }

    for (let ri = 0; ri < this.preparedRuns.length; ri += 1) {
      const pr = this.preparedRuns[ri]!;
      const {
        run,
        lowerRun,
        fullL,
        effectiveL,
        boundedLower,
        lowerOff,
        origOff,
        bigramIds,
        firstFullBigramId,
        spanDocCounts,
        comboCounts,
      } = pr;

      if (fullL <= 2) {
        const present =
          firstFullBigramId >= 0
            ? this.docBigramEpoch[firstFullBigramId] === epoch
            : normalizedLowerDocText.includes(lowerRun);
        if (present) {
          spanDocCounts.set(run, (spanDocCounts.get(run) ?? 0) + 1);
          const key = `0:${fullL}`;
          const existing = comboCounts.get(key);
          if (existing) existing.count += 1;
          else comboCounts.set(key, { intervals: [[0, fullL]], count: 1 });
        }
        continue;
      }

      if (
        (firstFullBigramId < 0 ||
          this.docBigramEpoch[firstFullBigramId] === epoch) &&
        normalizedLowerDocText.includes(lowerRun)
      ) {
        spanDocCounts.set(run, (spanDocCounts.get(run) ?? 0) + 1);
        const key = `0:${fullL}`;
        const existing = comboCounts.get(key);
        if (existing) existing.count += 1;
        else comboCounts.set(key, { intervals: [[0, fullL]], count: 1 });
        continue;
      }

      const docSpanSet = new Set<string>();
      const docIntervals: Array<[number, number]> = [];
      let maxEnd = 0;

      for (let s = 0; s <= effectiveL - 2; s += 1) {
        if (s + 2 <= maxEnd) {
          if (maxEnd >= effectiveL) break;
          const tailBgId = bigramIds[maxEnd - 1]!;
          if (tailBgId >= 0 && this.docBigramEpoch[tailBgId] !== epoch) {
            continue;
          }
          const probeSlice = boundedLower.slice(
            lowerOff[s]!,
            lowerOff[maxEnd + 1]!,
          );
          if (normalizedLowerDocText.indexOf(probeSlice) < 0) {
            continue;
          }
          let e = maxEnd + 1;
          while (e < effectiveL) {
            const extBgId = bigramIds[e - 1]!;
            if (extBgId >= 0 && this.docBigramEpoch[extBgId] !== epoch) {
              break;
            }
            if (
              normalizedLowerDocText.indexOf(
                boundedLower.slice(lowerOff[s]!, lowerOff[e + 1]!),
              ) < 0
            ) {
              break;
            }
            e += 1;
          }
          docSpanSet.add(run.slice(origOff[s]!, origOff[e]!));
          docIntervals.push([s, e]);
          maxEnd = e;
        } else {
          const bgId = bigramIds[s]!;
          if (bgId >= 0) {
            if (this.docBigramEpoch[bgId] !== epoch) continue;
          } else {
            const bigram = boundedLower.slice(lowerOff[s]!, lowerOff[s + 2]!);
            if (normalizedLowerDocText.indexOf(bigram) < 0) continue;
          }
          let e = s + 2;
          while (e < effectiveL) {
            const extBgId = bigramIds[e - 1]!;
            if (extBgId >= 0 && this.docBigramEpoch[extBgId] !== epoch) {
              break;
            }
            if (
              normalizedLowerDocText.indexOf(
                boundedLower.slice(lowerOff[s]!, lowerOff[e + 1]!),
              ) < 0
            ) {
              break;
            }
            e += 1;
          }
          docSpanSet.add(run.slice(origOff[s]!, origOff[e]!));
          docIntervals.push([s, e]);
          maxEnd = e;
        }
      }

      if (docSpanSet.size === 0) continue;
      for (const span of docSpanSet) {
        spanDocCounts.set(span, (spanDocCounts.get(span) ?? 0) + 1);
      }
      if (docIntervals.length > 0) {
        let comboKey = "";
        for (let i = 0; i < docIntervals.length; i += 1) {
          if (i > 0) comboKey += ",";
          comboKey += `${docIntervals[i]![0]}:${docIntervals[i]![1]}`;
        }
        const existing = comboCounts.get(comboKey);
        if (existing) {
          existing.count += 1;
        } else {
          comboCounts.set(comboKey, { intervals: docIntervals, count: 1 });
        }
      }
    }
  }
}

function intervalListContainsSpan(
  intervals: readonly [number, number][],
  s: number,
  e: number,
): boolean {
  let lo = 0;
  let hi = intervals.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (intervals[mid]![0] <= s) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 && intervals[best]![1] >= e;
}
const LAYERED_QUOTA_FRONT_SIZE = 10;
const LAYERED_QUOTA_LIMITS: Readonly<Record<RecallItemLayer, number>> = {
  conclusion: 5,
  receipt: 3,
  material: 1,
};

export function chunkTextForEmbedding(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= MAX_EMBED_CHUNK_CHARS) {
    return [trimmed];
  }
  const stride = Math.max(1, MAX_EMBED_CHUNK_CHARS - EMBED_CHUNK_OVERLAP);
  const chunks: string[] = [];
  let start = 0;
  while (start < trimmed.length && chunks.length < MAX_EMBED_CHUNKS) {
    let sliceStart = start;
    if (sliceStart > 0) {
      const code = trimmed.charCodeAt(sliceStart);
      if (code >= 0xdc00 && code <= 0xdfff) {
        sliceStart -= 1;
      }
    }
    let sliceEnd = Math.min(trimmed.length, sliceStart + MAX_EMBED_CHUNK_CHARS);
    if (sliceEnd < trimmed.length) {
      const prevCode = trimmed.charCodeAt(sliceEnd - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        sliceEnd -= 1;
      }
    }
    const piece = trimmed.slice(sliceStart, sliceEnd).trim();
    if (piece) {
      chunks.push(piece);
    }
    if (sliceEnd >= trimmed.length) break;
    start += stride;
  }
  return chunks;
}

interface HybridCosineThresholds {
  candidate: number;
  supported: number;
  strong: number;
}

function parseCosineThreshold(
  raw: string | undefined,
  fallback: number,
): number {
  if (!raw?.trim()) return fallback;
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n <= 0 || n > 1) return fallback;
  return n;
}

function resolveHybridCosineThresholds(
  env: NodeJS.ProcessEnv = process.env,
): HybridCosineThresholds {
  const candidate = parseCosineThreshold(
    env.MERU_MIND_EMBED_CANDIDATE_COSINE,
    DEFAULT_EMBED_CANDIDATE_COSINE,
  );
  const supported = parseCosineThreshold(
    env.MERU_MIND_EMBED_MIN_COSINE,
    DEFAULT_EMBED_MIN_COSINE,
  );
  const strong = parseCosineThreshold(
    env.MERU_MIND_EMBED_STRONG_COSINE,
    DEFAULT_EMBED_STRONG_COSINE,
  );
  if (candidate < supported && supported < strong) {
    return { candidate, supported, strong };
  }
  return {
    candidate: DEFAULT_EMBED_CANDIDATE_COSINE,
    supported: DEFAULT_EMBED_MIN_COSINE,
    strong: DEFAULT_EMBED_STRONG_COSINE,
  };
}

function computeCalibratedSem(
  cosine: number,
  thresholds: HybridCosineThresholds,
): number {
  if (!Number.isFinite(cosine) || cosine < thresholds.candidate) return 0;
  if (cosine >= thresholds.strong) return 1.0;
  if (cosine <= thresholds.supported) {
    const span = thresholds.supported - thresholds.candidate;
    return span > 0 ? 0.5 * ((cosine - thresholds.candidate) / span) : 0.5;
  }
  const span = thresholds.strong - thresholds.supported;
  return span > 0
    ? 0.5 + 0.5 * ((cosine - thresholds.supported) / span)
    : 1.0;
}

function classifyItemLayer(
  sourceType: "record" | "seabed" | "distillation",
  kind: string,
): RecallItemLayer {
  if (sourceType === "seabed") return "material";
  if (sourceType === "record" && kind === "receipt") return "receipt";
  return "conclusion";
}

function applyLayeredFrontQuota<T extends { layer: RecallItemLayer }>(
  sortedStrong: T[],
): T[] {
  if (sortedStrong.length <= 1) return sortedStrong;
  const layerCounts: Record<RecallItemLayer, number> = {
    conclusion: 0,
    receipt: 0,
    material: 0,
  };
  for (const c of sortedStrong) {
    layerCounts[c.layer] += 1;
  }
  const activeLayers =
    (layerCounts.conclusion > 0 ? 1 : 0) +
    (layerCounts.receipt > 0 ? 1 : 0) +
    (layerCounts.material > 0 ? 1 : 0);
  if (activeLayers < 2) {
    return sortedStrong;
  }
  const frontSize = Math.min(LAYERED_QUOTA_FRONT_SIZE, sortedStrong.length);
  const required: Record<RecallItemLayer, number> = {
    conclusion: Math.min(LAYERED_QUOTA_LIMITS.conclusion, layerCounts.conclusion),
    receipt: Math.min(LAYERED_QUOTA_LIMITS.receipt, layerCounts.receipt),
    material: Math.min(LAYERED_QUOTA_LIMITS.material, layerCounts.material),
  };
  const naturalCounts: Record<RecallItemLayer, number> = {
    conclusion: 0,
    receipt: 0,
    material: 0,
  };
  for (let i = 0; i < frontSize; i += 1) {
    naturalCounts[sortedStrong[i]!.layer] += 1;
  }
  if (
    naturalCounts.conclusion >= required.conclusion &&
    naturalCounts.receipt >= required.receipt &&
    naturalCounts.material >= required.material
  ) {
    return sortedStrong;
  }

  const pickedIndices = new Set<number>();
  const pickedCounts: Record<RecallItemLayer, number> = {
    conclusion: 0,
    receipt: 0,
    material: 0,
  };
  for (let i = 0; i < sortedStrong.length; i += 1) {
    const layer = sortedStrong[i]!.layer;
    if (pickedCounts[layer] < required[layer]) {
      pickedIndices.add(i);
      pickedCounts[layer] += 1;
    }
  }
  for (let i = 0; i < sortedStrong.length && pickedIndices.size < frontSize; i += 1) {
    if (!pickedIndices.has(i)) {
      pickedIndices.add(i);
    }
  }
  const frontIndices = Array.from(pickedIndices).sort((a, b) => a - b);
  const out: T[] = [];
  for (const idx of frontIndices) {
    out.push(sortedStrong[idx]!);
  }
  for (let i = 0; i < sortedStrong.length; i += 1) {
    if (!pickedIndices.has(i)) {
      out.push(sortedStrong[i]!);
    }
  }
  return out;
}

const LOW_COVERAGE_DIVERSITY_WINDOW = 20;
const LOW_COVERAGE_MAX_PER_SIGNATURE = 2;

/**
 * Deterministic top-window diversity cap for low-coverage partial CJK hits (`relevance` sort only).
 * Limits hits with `coverageTier < 3 && structuralCoverage < 0.50` sharing the exact same
 * matched-term signature to at most `maxPerSignature` inside the top `windowSize` slots,
 * backfilling deferred hits in their original ranked order immediately afterward so total
 * result count and cursor pagination determinism (zero dupes, zero drops) stay 100% intact.
 */
function applyLowCoverageDiversityCap<
  T extends {
    coverageTier: number;
    structuralCoverage: number;
    diversitySig?: string;
  },
>(
  ordered: T[],
  windowSize = LOW_COVERAGE_DIVERSITY_WINDOW,
  maxPerSignature = LOW_COVERAGE_MAX_PER_SIGNATURE,
): T[] {
  if (ordered.length <= maxPerSignature) return ordered;
  const kept: T[] = [];
  const deferred: T[] = [];
  const sigCounts = new Map<string, number>();
  let idx = 0;

  while (idx < ordered.length && kept.length < windowSize) {
    const item = ordered[idx]!;
    idx += 1;
    const sig = item.diversitySig;
    if (
      sig &&
      item.coverageTier < 3 &&
      item.structuralCoverage < 0.5
    ) {
      const seen = sigCounts.get(sig) ?? 0;
      if (seen >= maxPerSignature) {
        deferred.push(item);
        continue;
      }
      sigCounts.set(sig, seen + 1);
    }
    kept.push(item);
  }

  if (deferred.length === 0) return ordered;
  const out: T[] = [...kept, ...deferred];
  for (; idx < ordered.length; idx += 1) {
    out.push(ordered[idx]!);
  }
  return out;
}

function countBoundedOccurrences(
  haystackLower: string,
  needleLower: string,
  cap = 20,
): number {
  if (!haystackLower || !needleLower) return 0;
  let count = 0;
  let pos = 0;
  while (count < cap) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needleLower.length;
  }
  return count;
}

interface PreparedCjkLexRelevance {
  pairMap: Map<number, number> | null;
  singleMap: Map<number, number> | null;
  extras: Array<{ lower: string; weight: number }>;
  weights: Float64Array;
  seenEpoch: Int32Array;
  titleCounts: Int32Array;
  bodyCounts: Int32Array;
  lastEnd: Int32Array;
  touchedIndices: Int32Array;
  curEpoch: number;
}

function prepareCjkLexRelevanceMap(
  concepts: readonly SearchConcept[],
  termWeights: ReadonlyMap<string, number>,
): Map<number, PreparedCjkLexRelevance> {
  const out = new Map<number, PreparedCjkLexRelevance>();
  for (let i = 0; i < concepts.length; i += 1) {
    const c = concepts[i]!;
    if (!c.isCjk || (c.aliasVariants && c.aliasVariants.length > 0)) continue;
    if (c.terms.length <= 64) continue;
    const pairMap = new Map<number, number>();
    const singleMap = new Map<number, number>();
    const extras: Array<{ lower: string; weight: number }> = [];
    const weights = new Float64Array(c.terms.length);
    for (let ti = 0; ti < c.terms.length; ti += 1) {
      const term = c.terms[ti]!;
      const lower = term.toLowerCase();
      const tw = termWeights.get(term) ?? termWeights.get(lower) ?? 1;
      weights[ti] = tw;
      if (lower.length === 2) {
        const key = (lower.charCodeAt(0) << 16) | lower.charCodeAt(1);
        if (!pairMap.has(key)) {
          pairMap.set(key, ti);
        } else {
          extras.push({ lower, weight: tw });
        }
      } else if (lower.length === 1) {
        const key = lower.charCodeAt(0);
        if (!singleMap.has(key)) {
          singleMap.set(key, ti);
        } else {
          extras.push({ lower, weight: tw });
        }
      } else {
        extras.push({ lower, weight: tw });
      }
    }
    if (pairMap.size > 0 || singleMap.size > 0) {
      out.set(i, {
        pairMap: pairMap.size > 0 ? pairMap : null,
        singleMap: singleMap.size > 0 ? singleMap : null,
        extras,
        weights,
        seenEpoch: new Int32Array(c.terms.length),
        titleCounts: new Int32Array(c.terms.length),
        bodyCounts: new Int32Array(c.terms.length),
        lastEnd: new Int32Array(c.terms.length),
        touchedIndices: new Int32Array(c.terms.length),
        curEpoch: 0,
      });
    }
  }
  return out;
}

function scorePreparedCjkLexRelevance(
  prep: PreparedCjkLexRelevance,
  titleLower: string,
  bodyLower: string,
  k1: number,
  lenNorm: number,
): number {
  prep.curEpoch += 1;
  if (prep.curEpoch >= 0x7fffffff) {
    prep.seenEpoch.fill(0);
    prep.curEpoch = 1;
  }
  const epoch = prep.curEpoch;
  const { pairMap, singleMap, seenEpoch, titleCounts, bodyCounts, lastEnd, touchedIndices, weights } =
    prep;
  let touchedLen = 0;

  const scanText = (
    text: string,
    counts: Int32Array,
    cap: number,
    isTitle: boolean,
  ): void => {
    const len = text.length;
    if (len === 0) return;
    // Reset lastEnd on second pass (body) only for terms touched in title.
    if (!isTitle) {
      for (let ti = 0; ti < touchedLen; ti += 1) {
        lastEnd[touchedIndices[ti]!] = 0;
      }
    }
    if (pairMap && !singleMap) {
      for (let p = 0; p < len - 1; p += 1) {
        const key = (text.charCodeAt(p) << 16) | text.charCodeAt(p + 1);
        const idx = pairMap.get(key);
        if (idx === undefined) continue;
        if (seenEpoch[idx] !== epoch) {
          seenEpoch[idx] = epoch;
          titleCounts[idx] = 0;
          bodyCounts[idx] = 0;
          lastEnd[idx] = 0;
          touchedIndices[touchedLen] = idx;
          touchedLen += 1;
        }
        if (counts[idx]! < cap && p >= lastEnd[idx]!) {
          counts[idx] = counts[idx]! + 1;
          lastEnd[idx] = p + 2;
        }
      }
    } else {
      for (let p = 0; p < len; p += 1) {
        const c0 = text.charCodeAt(p);
        if (pairMap && p < len - 1) {
          const key = (c0 << 16) | text.charCodeAt(p + 1);
          const idx = pairMap.get(key);
          if (idx !== undefined) {
            if (seenEpoch[idx] !== epoch) {
              seenEpoch[idx] = epoch;
              titleCounts[idx] = 0;
              bodyCounts[idx] = 0;
              lastEnd[idx] = 0;
              touchedIndices[touchedLen] = idx;
              touchedLen += 1;
            }
            if (counts[idx]! < cap && p >= lastEnd[idx]!) {
              counts[idx] = counts[idx]! + 1;
              lastEnd[idx] = p + 2;
            }
          }
        }
        if (singleMap) {
          const sIdx = singleMap.get(c0);
          if (sIdx !== undefined) {
            if (seenEpoch[sIdx] !== epoch) {
              seenEpoch[sIdx] = epoch;
              titleCounts[sIdx] = 0;
              bodyCounts[sIdx] = 0;
              lastEnd[sIdx] = 0;
              touchedIndices[touchedLen] = sIdx;
              touchedLen += 1;
            }
            if (counts[sIdx]! < cap && p >= lastEnd[sIdx]!) {
              counts[sIdx] = counts[sIdx]! + 1;
              lastEnd[sIdx] = p + 1;
            }
          }
        }
      }
    }
  };

  scanText(titleLower, titleCounts, 10, true);
  scanText(bodyLower, bodyCounts, 20, false);

  let bestTermScore = 0;
  let extraSum = 0;
  let matchedCount = 0;
  for (let ti = 0; ti < touchedLen; ti += 1) {
    const idx = touchedIndices[ti]!;
    const tf = titleCounts[idx]! * 2 + bodyCounts[idx]!;
    if (tf > 0) {
      const score = weights[idx]! * ((tf * (k1 + 1)) / (tf + lenNorm));
      if (score > bestTermScore) {
        extraSum += bestTermScore;
        bestTermScore = score;
      } else {
        extraSum += score;
      }
      matchedCount += 1;
    }
  }
  for (let ei = 0; ei < prep.extras.length; ei += 1) {
    const ex = prep.extras[ei]!;
    const titleHits = countBoundedOccurrences(titleLower, ex.lower, 10);
    const bodyHits = countBoundedOccurrences(bodyLower, ex.lower, 20);
    const tf = titleHits * 2 + bodyHits;
    if (tf > 0) {
      const score = ex.weight * ((tf * (k1 + 1)) / (tf + lenNorm));
      if (score > bestTermScore) {
        extraSum += bestTermScore;
        bestTermScore = score;
      } else {
        extraSum += score;
      }
      matchedCount += 1;
    }
  }
  return matchedCount > 0 ? bestTermScore + 0.15 * extraSum : 0;
}

function computeVisibleLexicalRelevance(params: {
  concepts: SearchConcept[];
  conceptWeights: Float64Array;
  termWeights: ReadonlyMap<string, number>;
  titleLower: string;
  bodyLower: string;
  preparedCjkLex?: ReadonlyMap<number, PreparedCjkLexRelevance>;
}): number {
  const docLen = Math.max(1, params.titleLower.length + params.bodyLower.length);
  const k1 = 1.2;
  const b = 0.75;
  const refLen = 400;
  const lenNorm = k1 * (1 - b + b * (docLen / refLen));
  let total = 0;

  for (let i = 0; i < params.concepts.length; i += 1) {
    const c = params.concepts[i]!;
    const cw = params.conceptWeights[i] ?? 1;
    if (c.aliasVariants && c.aliasVariants.length > 0) {
      let bestTf = 0;
      for (const term of c.prefilterTerms ?? c.terms) {
        const needle = term.toLowerCase();
        if (!needle) continue;
        const titleHits = countBoundedOccurrences(params.titleLower, needle, 10);
        const bodyHits = countBoundedOccurrences(params.bodyLower, needle, 20);
        const tf = titleHits * 2 + bodyHits;
        if (tf > bestTf) bestTf = tf;
      }
      if (bestTf > 0) {
        total += cw * ((bestTf * (k1 + 1)) / (bestTf + lenNorm));
      }
    } else if (c.isCjk) {
      const prep = params.preparedCjkLex?.get(i);
      let cjkScore = 0;
      if (prep) {
        cjkScore = scorePreparedCjkLexRelevance(
          prep,
          params.titleLower,
          params.bodyLower,
          k1,
          lenNorm,
        );
      } else {
        let bestTermScore = 0;
        let extraSum = 0;
        let matchedCount = 0;
        for (const term of c.terms) {
          const lowerTerm = term.toLowerCase();
          const tw =
            params.termWeights.get(term) ??
            params.termWeights.get(lowerTerm) ??
            1;
          const titleHits = countBoundedOccurrences(
            params.titleLower,
            lowerTerm,
            10,
          );
          const bodyHits = countBoundedOccurrences(
            params.bodyLower,
            lowerTerm,
            20,
          );
          const tf = titleHits * 2 + bodyHits;
          if (tf > 0) {
            const score = tw * ((tf * (k1 + 1)) / (tf + lenNorm));
            if (score > bestTermScore) {
              extraSum += bestTermScore;
              bestTermScore = score;
            } else {
              extraSum += score;
            }
            matchedCount += 1;
          }
        }
        if (matchedCount > 0) {
          cjkScore = bestTermScore + 0.15 * extraSum;
        }
      }
      if (cjkScore > 0) {
        const runs = c.cjkRuns && c.cjkRuns.length > 0 ? c.cjkRuns : [c.raw];
        let hasExactContiguousRun = false;
        for (const run of runs) {
          if (Array.from(run).length < 3) continue;
          const lowerRun = run.toLowerCase();
          if (
            params.titleLower.includes(lowerRun) ||
            params.bodyLower.includes(lowerRun)
          ) {
            hasExactContiguousRun = true;
            break;
          }
        }
        total += hasExactContiguousRun ? cjkScore * 1.6 : cjkScore;
      }
    } else {
      const needle = (c.prefilterTerms?.[0] ?? c.raw).toLowerCase();
      const titleHits = countBoundedOccurrences(params.titleLower, needle, 10);
      const bodyHits = countBoundedOccurrences(params.bodyLower, needle, 20);
      const tf = titleHits * 2 + bodyHits;
      if (tf > 0) {
        total += cw * ((tf * (k1 + 1)) / (tf + lenNorm));
      }
    }
  }
  return total;
}

export interface SearchRankingKeys {
  coverageTier: number;
  coverageRatioBand: number;
  lexicalMatchFlag: number;
  statusPriority: number;
  authorityBand: number;
  titleAllCoveredFlag: number;
  relevanceBand: number;
  authorityTier: number;
  isOlderSameObjectSibling: number;
  focusFlag: number;
}

export interface SearchRankingDimension {
  readonly key: keyof SearchRankingKeys;
  readonly direction: "desc" | "asc";
  readonly min: number;
  readonly max: number;
  readonly scoreTerm: (c: SearchRankingKeys) => number;
  /** True for every dimension strictly preceding `isOlderSameObjectSibling`. */
  readonly inSiblingBucket: boolean;
}

/**
 * Single declarative source of truth driving search lexicographic sorting,
 * display score computation, and `isOlderSameObjectSibling` bucket keys.
 *
 * Weight-margin invariant: every dimension step strictly exceeds the maximum
 * possible sum of all lower dimensions (`0.005 < 0.02`, `0.025 < 0.05`,
 * `0.275 < 0.3`, `0.875 < 0.9`, `1.775 < 2`, `7.775 < 10`, `37.775 < 40`,
 * `77.775 < 80`, `877.775 < 1000`), guaranteeing `Math.floor(score / 1000) === coverageTier`
 * and `Math.sign(compareRankedCandidatesNonRecency(a, b)) === Math.sign(score(b) - score(a))`.
 */
export const SEARCH_RANKING_SPEC: readonly SearchRankingDimension[] = [
  {
    key: "coverageTier",
    direction: "desc",
    min: 0,
    max: 4,
    scoreTerm: (c) => c.coverageTier * 1000,
    inSiblingBucket: true,
  },
  {
    key: "coverageRatioBand",
    direction: "desc",
    min: 0,
    max: 10,
    scoreTerm: (c) => c.coverageRatioBand * 80,
    inSiblingBucket: true,
  },
  {
    key: "lexicalMatchFlag",
    direction: "desc",
    min: 0,
    max: 1,
    scoreTerm: (c) => c.lexicalMatchFlag * 40,
    inSiblingBucket: true,
  },
  {
    key: "statusPriority",
    direction: "desc",
    min: 0,
    max: 3,
    scoreTerm: (c) => c.statusPriority * 10,
    inSiblingBucket: true,
  },
  {
    key: "authorityBand",
    direction: "desc",
    min: 0,
    max: 3,
    scoreTerm: (c) => c.authorityBand * 2,
    inSiblingBucket: true,
  },
  {
    key: "titleAllCoveredFlag",
    direction: "desc",
    min: 0,
    max: 1,
    scoreTerm: (c) => c.titleAllCoveredFlag * 0.9,
    inSiblingBucket: true,
  },
  {
    key: "relevanceBand",
    direction: "desc",
    min: 1,
    max: 3,
    scoreTerm: (c) => (c.relevanceBand - 1) * 0.3,
    inSiblingBucket: true,
  },
  {
    key: "authorityTier",
    direction: "desc",
    min: 0,
    max: 5,
    scoreTerm: (c) => c.authorityTier * 0.05,
    inSiblingBucket: true,
  },
  {
    key: "isOlderSameObjectSibling",
    direction: "asc",
    min: 0,
    max: 1,
    scoreTerm: (c) => (1 - c.isOlderSameObjectSibling) * 0.02,
    inSiblingBucket: false,
  },
  {
    key: "focusFlag",
    direction: "desc",
    min: 0,
    max: 1,
    scoreTerm: (c) => c.focusFlag * 0.005,
    inSiblingBucket: false,
  },
] as const;

const SIBLING_BUCKET_KEYS: readonly (keyof SearchRankingKeys)[] =
  SEARCH_RANKING_SPEC.filter((d) => d.inSiblingBucket).map((d) => d.key);

export { normalizeExactTitle };

interface TextSpan {
  start: number;
  end: number;
}

const DIACRITIC_FOLD_BODY_RE =
  /(?![\u3099\u309a])\p{Mn}|[\u00c0-\u024f\u1e00-\u1eff]/u;

function collectFullBodyIdentifierSpans(
  bodyForScore: string,
  matchRegex: RegExp,
  foldMap?: DiacriticFoldMap | null,
): TextSpan[] {
  const globalFlags = matchRegex.flags.includes("g")
    ? matchRegex.flags
    : `${matchRegex.flags}g`;
  const re = new RegExp(matchRegex.source, globalFlags);
  const target = foldMap ? foldMap.folded : bodyForScore;
  const spans: TextSpan[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(target)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    if (foldMap) {
      const s = foldMap.startMap[m.index];
      const e = foldMap.endMap[m.index + m[0].length - 1];
      if (s !== undefined && e !== undefined) {
        spans.push({ start: s, end: e });
      }
    } else {
      spans.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return spans;
}

function hasIdentifierSpanInWindow(
  spans: readonly TextSpan[],
  wStart: number,
  wEnd: number,
): boolean {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (spans[mid]!.start < wStart) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo < spans.length && spans[lo]!.end <= wEnd;
}

/**
 * Pure request-parameter-only message for empty recall/search results (zero hidden-hit probing).
 * Explicitly lists only opt-in request switches that were off for this call.
 */
function formatEmptyRecallMessage(params: {
  includeSuperseded: boolean;
  includeDescendantSeabed: boolean;
  capped?: boolean;
}): string {
  const excluded: string[] = [];
  if (!params.includeSuperseded) {
    excluded.push("superseded history [--history]");
  }
  if (!params.includeDescendantSeabed) {
    excluded.push("descendant raw seabed [--include-descendant-seabed]");
  }
  const prefix = params.capped
    ? "No verified matches within the scanned candidates in searched scope"
    : "No matching entries found in searched scope";
  if (excluded.length === 0) {
    return `${prefix}.`;
  }
  return `${prefix} (excluded by request flags: ${excluded.join(", ")}).`;
}

export function buildSiblingBucketKey(c: SearchRankingKeys): string {
  let key = "";
  for (let i = 0; i < SIBLING_BUCKET_KEYS.length; i += 1) {
    if (i > 0) key += ":";
    key += String(c[SIBLING_BUCKET_KEYS[i]!]);
  }
  return key;
}

export function compareRankedCandidatesNonRecency(
  a: SearchRankingKeys,
  b: SearchRankingKeys,
): number {
  for (let i = 0; i < SEARCH_RANKING_SPEC.length; i += 1) {
    const dim = SEARCH_RANKING_SPEC[i]!;
    const av = a[dim.key];
    const bv = b[dim.key];
    if (av !== bv) {
      return dim.direction === "desc" ? bv - av : av - bv;
    }
  }
  return 0;
}

export function computeRankedCandidateDisplayScore(
  c: SearchRankingKeys,
): number {
  let score = 0;
  for (let i = 0; i < SEARCH_RANKING_SPEC.length; i += 1) {
    score += SEARCH_RANKING_SPEC[i]!.scoreTerm(c);
  }
  return score;
}

const VALID_RECORD_KINDS_SET = ALL_RECORD_KINDS_SET;

const VALID_SEABED_KINDS_SET = new Set<string>([
  "message",
  "artifact",
  "evidence",
  "signal",
]);

function parseNumericCursor(cursor?: string): number {
  if (cursor === undefined || cursor === null || cursor.trim() === "") return 0;
  const trimmed = cursor.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid cursor "${cursor}": expected non-negative integer offset`,
    );
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n)) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid cursor "${cursor}": expected non-negative safe integer offset`,
    );
  }
  return n;
}

function parseSearchSort(raw: SearchSort | string | undefined): SearchSort {
  if (raw === undefined) return "relevance";
  if (raw === "relevance" || raw === "recent") return raw;
  throw new MindError(
    "INVALID_INPUT",
    `Invalid --sort value "${String(raw)}". Allowed values: relevance, recent`,
    { try: 'meru-mind search "<query>" --sort recent' },
  );
}

/**
 * Materializes a detached copy of a bounded string slice so V8 cannot retain a hidden
 * `SlicedString` parent pointer to a multi-hundred-KiB concatenated attachment body across
 * streaming search batches.
 */
export function detachBoundedString(s: string): string {
  return s.length === 0 ? "" : Buffer.from(s, "utf8").toString("utf8");
}

function hashSortedEntryIds(ids: readonly string[] | undefined): string | null {
  if (ids === undefined) return null;
  const sorted = Array.from(new Set(ids)).sort(compareByteOrder);
  const hash = crypto.createHash("sha256");
  for (const id of sorted) {
    hash.update(id);
    hash.update("\0");
  }
  return hash.digest("hex");
}

interface RelevanceCursorScopeInput {
  viewerRealmId: string;
  policy: OrgPolicy;
  candidateLedgerIds: string[];
  candidateSeabedIds: string[];
  query: string;
  in: string | null;
  about: string | null;
  kind: string | null;
  since: string | null;
  until: string | null;
  history: boolean;
  layeredQuota: boolean;
}

interface RelevanceCursorEmbeddingProfile {
  model: string;
  dimensions: number;
}

function computeVisibleTopologyHash(params: {
  policy: OrgPolicy;
  orgRealms: readonly Realm[];
  mounts: readonly RealmMount[];
  scope: AccessScope;
}): string {
  const ledgerSet = new Set(params.scope.readableLedgerIds);
  const seabedSet = new Set(params.scope.readableSeabedIds);
  const driveSet = new Set(params.scope.readableDriveIds);
  const visibleRealmIds = new Set<string>([
    ...ledgerSet,
    ...seabedSet,
    ...driveSet,
  ]);
  const orgRealmsList = [...params.orgRealms];
  const visibleRealms = orgRealmsList
    .filter((r) => visibleRealmIds.has(r.id))
    .map((r) => ({
      id: r.id,
      path: r.path,
      status:
        r.archivedAt !== null
          ? "archived"
          : isRealmEffectivelyArchived(orgRealmsList, r.id)
            ? "effectively_archived"
            : "active",
      ledger: ledgerSet.has(r.id),
      seabed: seabedSet.has(r.id),
      drive: driveSet.has(r.id),
    }))
    .sort((a, b) => compareByteOrder(a.id, b.id));
  const visibleMounts = params.mounts
    .filter(
      (m) =>
        visibleRealmIds.has(m.viewerRealmId) &&
        visibleRealmIds.has(m.targetRealmId),
    )
    .map((m) => ({
      id: m.id,
      sourceRealmId: m.viewerRealmId,
      targetRealmId: m.targetRealmId,
      mode: m.scope,
    }))
    .sort((a, b) => compareByteOrder(a.id, b.id));
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        policy: params.policy,
        realms: visibleRealms,
        mounts: visibleMounts,
      }),
    )
    .digest("hex");
}

function computeRelevanceCursorTags(
  input: RelevanceCursorScopeInput & {
    offset: number;
    mode: RecallRetrievalMode;
    scopedRev: string;
    visibleTopologyHash: string;
    allowedEntryIdsHash: string | null;
    historicalAllowedEntryIdsHash: string | null;
    aliasExpansionSig: string;
    embeddingProfile: RelevanceCursorEmbeddingProfile | null;
  },
): { scopeTag: string; revTag: string; binding: string } {
  const scopeCanonical = JSON.stringify({
    v: 5,
    part: "scope",
    sort: "relevance",
    offset: input.offset,
    mode: input.mode,
    viewerRealmId: input.viewerRealmId,
    policy: input.policy,
    candidateLedgerIds: input.candidateLedgerIds,
    candidateSeabedIds: input.candidateSeabedIds,
    query: input.query,
    in: input.in,
    about: input.about,
    kind: input.kind,
    since: input.since,
    until: input.until,
    history: input.history,
    layeredQuota: input.layeredQuota,
  });
  const scopeTag = crypto
    .createHash("sha256")
    .update(scopeCanonical)
    .digest("hex")
    .slice(0, 8);
  const revCanonical = JSON.stringify({
    v: 5,
    part: "rev",
    scopedRev: input.scopedRev,
    visibleTopologyHash: input.visibleTopologyHash,
    allowedEntryIdsHash: input.allowedEntryIdsHash,
    historicalAllowedEntryIdsHash: input.historicalAllowedEntryIdsHash,
    aliasExpansionSig: input.aliasExpansionSig,
    embeddingProfile:
      input.mode === "hybrid" ? input.embeddingProfile : null,
    scopeTag,
  });
  const revTag = crypto
    .createHash("sha256")
    .update(revCanonical)
    .digest("hex")
    .slice(0, 8);
  return { scopeTag, revTag, binding: `${scopeTag}${revTag}` };
}

function encodeRelevanceCursor(
  offset: number,
  mode: RecallRetrievalMode,
  binding: string,
): string {
  return `s2:${offset}:${mode}:${binding}`;
}

function parseRelevanceCursorSyntax(
  cursor: string | undefined,
): { offset: number; mode: RecallRetrievalMode; binding: string } | null {
  if (cursor === undefined || cursor === null || cursor.trim() === "") {
    return null;
  }
  const trimmed = cursor.trim();
  const match = RELEVANCE_CURSOR_RE.exec(trimmed);
  if (!match) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid cursor "${cursor}": expected s2:<offset>:<lexical|hybrid>:<binding> cursor issued by search`,
      { try: "Restart from page 1 without --cursor" },
    );
  }
  const offset = parseStrictInt("cursor offset", match[1]!, { min: 0 });
  const mode = match[2] as RecallRetrievalMode;
  const binding = match[3]!;
  return { offset, mode, binding };
}

function assertRelevanceCursorBinding(
  rawCursor: string,
  parsed: { offset: number; mode: RecallRetrievalMode; binding: string },
  scopeInput: RelevanceCursorScopeInput,
  revState: {
    scopedRev: string;
    visibleTopologyHash: string;
    allowedEntryIdsHash: string | null;
    historicalAllowedEntryIdsHash: string | null;
    aliasExpansionSig: string;
    embeddingProfile: RelevanceCursorEmbeddingProfile | null;
  },
): void {
  const expected = computeRelevanceCursorTags({
    ...scopeInput,
    offset: parsed.offset,
    mode: parsed.mode,
    scopedRev: revState.scopedRev,
    visibleTopologyHash: revState.visibleTopologyHash,
    allowedEntryIdsHash: revState.allowedEntryIdsHash,
    historicalAllowedEntryIdsHash: revState.historicalAllowedEntryIdsHash,
    aliasExpansionSig: revState.aliasExpansionSig,
    embeddingProfile: revState.embeddingProfile,
  });
  if (parsed.binding.slice(0, 8) !== expected.scopeTag) {
    throw new MindError(
      "CONFLICT",
      `Cursor "${rawCursor}" does not match the current search query, filter, offset, or viewer scope`,
      {
        reason: "cursor_scope_mismatch",
        try: "Restart from page 1 without --cursor when changing query, filters, or scope",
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

function computeRecentCursorBinding(input: {
  viewerRealmId: string;
  policy: OrgPolicy;
  candidateLedgerIds: string[];
  candidateSeabedIds: string[];
  query: string;
  in: string | null;
  about: string | null;
  kind: string | null;
  since: string | null;
  until: string | null;
  history: boolean;
  includeDescendantSeabed: boolean;
  aliasExpansionSig: string;
}): string {
  const canonical = JSON.stringify({
    v: 1,
    sort: "recent",
    viewerRealmId: input.viewerRealmId,
    policy: input.policy,
    candidateLedgerIds: input.candidateLedgerIds,
    candidateSeabedIds: input.candidateSeabedIds,
    query: input.query,
    in: input.in,
    about: input.about,
    kind: input.kind,
    since: input.since,
    until: input.until,
    history: input.history,
    includeDescendantSeabed: input.includeDescendantSeabed,
    aliasExpansionSig: input.aliasExpansionSig,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

function encodeRecentCursor(offset: number, binding: string): string {
  return `r1:${offset}:${binding}`;
}

function parseRecentCursor(
  cursor: string | undefined,
  expectedBinding: string,
): number {
  if (cursor === undefined || cursor === null || cursor.trim() === "") return 0;
  const trimmed = cursor.trim();
  const match = RECENT_CURSOR_RE.exec(trimmed);
  if (!match) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid cursor "${cursor}" for --sort recent: expected r1:<offset>:<binding> cursor issued by a --sort recent search`,
      { try: "Restart from page 1 without --cursor using --sort recent" },
    );
  }
  const offset = parseStrictInt("cursor offset", match[1]!, { min: 0 });
  if (match[2]! !== expectedBinding) {
    throw new MindError(
      "INVALID_INPUT",
      `Cursor "${cursor}" does not match the current --sort recent query parameters`,
      {
        try: "Restart from page 1 without --cursor when changing query or filter flags",
      },
    );
  }
  return offset;
}

interface RecentOrderKey {
  occMs: number | null;
  createdMs: number | null;
  id: string;
}

function makeRecentOrderKey(item: {
  occurredAt: string | null;
  createdAt: string | null;
  id: string;
}): RecentOrderKey {
  return {
    occMs: parseStrictSqlCompatibleIsoMs(item.occurredAt),
    createdMs: parseStrictSqlCompatibleIsoMs(item.createdAt),
    id: item.id,
  };
}

function compareRecentOrderKeys(a: RecentOrderKey, b: RecentOrderKey): number {
  const hasOccA = a.occMs !== null ? 1 : 0;
  const hasOccB = b.occMs !== null ? 1 : 0;
  if (hasOccB !== hasOccA) return hasOccB - hasOccA;
  if (a.occMs !== null && b.occMs !== null && a.occMs !== b.occMs) {
    return b.occMs - a.occMs;
  }
  const hasCrA = a.createdMs !== null ? 1 : 0;
  const hasCrB = b.createdMs !== null ? 1 : 0;
  if (hasCrB !== hasCrA) return hasCrB - hasCrA;
  if (
    a.createdMs !== null &&
    b.createdMs !== null &&
    a.createdMs !== b.createdMs
  ) {
    return b.createdMs - a.createdMs;
  }
  return compareByteOrder(b.id, a.id);
}

function clampBudget(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new MindError(
      "INVALID_INPUT",
      `Budget limit must be a positive integer, got ${value}`,
    );
  }
  return Math.min(value, 200);
}

export class SeaEngine {
  constructor(
    private readonly db: DbPort,
    private readonly blobs: BlobPort,
    private readonly drive: DrivePort,
    private readonly embedder: EmbedderPort,
    private readonly attachmentStorage?: AttachmentStoragePort,
  ) {}

  async close(): Promise<void> {
    const stats = getDefaultGrepExecutor().getStats();
    if (!stats.inFlight && stats.queuedBatches === 0) {
      await closeGrepWorker();
    }
  }

  private async extractAttachmentBodyUpdate(
    blob: EntryAttachmentRecord,
  ): Promise<
    | { status: "update"; blobId: string; bodyText: string }
    | { status: "skippedNonText" | "skippedSecret" | "skippedMissing" | "skippedIntegrityMismatch" }
  > {
    if (!isIndexableAttachmentCandidate(blob.filename, blob.mime)) {
      return { status: "skippedNonText" };
    }
    let verified: Awaited<ReturnType<typeof readVerifiedAttachmentPrefix>>;
    try {
      verified = await readVerifiedAttachmentPrefix(
        this.attachmentStorage!.openReadStream!(blob.storageKey),
        { bytes: blob.bytes, sha256: blob.sha256 },
        MAX_INDEXABLE_ATTACHMENT_BODY_BYTES,
      );
    } catch {
      return { status: "skippedMissing" };
    }
    if (!verified.ok) {
      return { status: "skippedIntegrityMismatch" };
    }
    const classified = classifyAndExtractAttachmentBodyText({
      filename: blob.filename,
      mime: blob.mime,
      buffer: verified.buffer,
      streamTruncated: verified.streamTruncated,
    });
    if (classified.status === "non_indexable") {
      return { status: "skippedNonText" };
    }
    if (classified.status === "extracted") {
      if (
        detectPlaintextSecret(blob.filename) ||
        detectPlaintextSecret(classified.text)
      ) {
        return { status: "skippedSecret" };
      }
      return { status: "update", blobId: blob.id, bodyText: classified.text };
    }
    // Permanently empty/whitespace-only text file: record empty string sentinel `""`
    // so Doctor and future backfill scans do not re-process it as missing (`NULL`).
    return { status: "update", blobId: blob.id, bodyText: "" };
  }

  private async scanAndStageMissingAttachmentBodyTextsToDisk(): Promise<{
    stagePath: string | null;
    fd: number;
    totalStaged: number;
  } | null> {
    if (
      !this.attachmentStorage ||
      this.attachmentStorage.kind !== "local" ||
      typeof this.attachmentStorage.openReadStream !== "function"
    ) {
      return null;
    }

    let stagePath: string | null = null;
    let fd: number | null = null;
    let totalStaged = 0;

    const ensureStageFile = (): number => {
      if (fd !== null) return fd;
      const createdPath = path.join(
        os.tmpdir(),
        `.meru-rebuild-bodies-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.jsonl`,
      );
      const openedFd = fs.openSync(
        createdPath,
        fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_RDWR,
        0o600,
      );
      fd = openedFd;
      stagePath = createdPath;
      try {
        fs.fchmodSync(openedFd, 0o600);
      } catch {
        // ignore if platform does not support fchmod
      }
      // On POSIX, immediately unlink the directory entry BEFORE writing the first plaintext
      // record so zero named plaintext file ever exists on disk (anonymous kernel inode).
      if (process.platform !== "win32") {
        fs.unlinkSync(createdPath);
        stagePath = null;
      }
      return openedFd;
    };

    const writeAllSync = (targetFd: number, line: string): void => {
      const buf = Buffer.from(line, "utf8");
      let offset = 0;
      while (offset < buf.length) {
        offset += fs.writeSync(targetFd, buf, offset, buf.length - offset);
      }
    };

    try {
      let afterEntryId = "";
      const ENTRY_BATCH = 50;
      while (true) {
        const entryIds = this.db.listEntryIdsWithActiveBlobsMissingBodyText(
          afterEntryId,
          ENTRY_BATCH,
        );
        if (entryIds.length === 0) break;
        const blobsByEntry =
          this.db.listActiveEntryBlobsMissingBodyTextByEntryIds(entryIds);
        for (const entryId of entryIds) {
          const entryBlobs = blobsByEntry.get(entryId) ?? [];
          for (const blob of entryBlobs) {
            const outcome = await this.extractAttachmentBodyUpdate(blob);
            if (outcome.status === "update") {
              const targetFd = ensureStageFile();
              const line = `${JSON.stringify({
                entryId: blob.entryId,
                blobId: outcome.blobId,
                bytes: blob.bytes,
                sha256: blob.sha256,
                bodyText: outcome.bodyText,
              })}\n`;
              writeAllSync(targetFd, line);
              totalStaged += 1;
            }
          }
        }
        afterEntryId = entryIds[entryIds.length - 1]!;
        if (entryIds.length < ENTRY_BATCH) break;
      }

      if (fd === null) {
        return null;
      }
      return { stagePath, fd, totalStaged };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
      }
      if (stagePath !== null) {
        try {
          fs.rmSync(stagePath, { force: true });
        } catch {
          // ignore cleanup error
        }
      }
      throw err;
    }
  }

  /**
   * Backfills `entry_blobs.body_text` for existing local `.md`/`.markdown`/`.txt` attachments
   * where `body_text IS NULL AND redacted_at IS NULL AND purged_at IS NULL`.
   * Pages strictly by `entry_id` (NEVER splitting a multi-attachment entry across commits),
   * streams each blob to EOF verifying exact byte count + SHA-256 before extraction,
   * writes empty-string sentinel `""` for permanently empty text files, skips secrets and
   * corrupted blobs safely, and commits ALL missing blobs + FTS + `vec_pending` for each
   * entry atomically inside ONE single SQLite transaction.
   * Even when `options.reindex === false`, invalidates all models' stale vectors via
   * `markVectorPending` and bumps the entry's lexical revision so active cursors never
   * observe inconsistent strong/weak transitions.
   */
  async backfillAttachmentBodyTexts(options?: {
    reindex?: boolean;
  }): Promise<BackfillAttachmentBodyTextsResult> {
    let scanned = 0;
    let updated = 0;
    let skippedNonText = 0;
    let skippedSecret = 0;
    let skippedMissing = 0;
    let skippedIntegrityMismatch = 0;
    let reindexedEntries = 0;

    if (
      !this.attachmentStorage ||
      this.attachmentStorage.kind !== "local" ||
      typeof this.attachmentStorage.openReadStream !== "function"
    ) {
      return {
        scanned,
        updated,
        skippedNonText,
        skippedSecret,
        skippedMissing,
        skippedIntegrityMismatch,
        reindexedEntries,
      };
    }

    const commitEntryUpdates = (
      entryId: string,
      updates: Array<{
        blobId: string;
        bytes: number;
        sha256: string;
        bodyText: string;
      }>,
    ): void => {
      if (updates.length === 0) return;
      const now = new Date().toISOString();
      const shouldReindex = options?.reindex !== false;
      this.db.transaction(() => {
        let entryUpdated = 0;
        for (const u of updates) {
          if (
            this.db.updateEntryBlobBodyTextVerified({
              blobId: u.blobId,
              entryId,
              expectedBytes: u.bytes,
              expectedSha256: u.sha256,
              bodyText: u.bodyText,
              requireBodyTextNull: true,
            })
          ) {
            entryUpdated += 1;
          }
        }
        if (entryUpdated === 0) return;
        updated += entryUpdated;

        const rec = this.db.getRecord(entryId);
        if (rec) {
          if (
            rec.redactedAt !== null ||
            rec.sensitivity === "secret" ||
            rec.status === "retracted"
          ) {
            return;
          }
          const orgId = rec.orgId || this.db.getRealm(rec.realmId)?.orgId || "";
          if (shouldReindex) {
            const atts = this.db.listEntryBlobsByEntryId(rec.id);
            const body = appendAttachmentText(
              buildRecordFtsBody(rec.payload),
              atts,
            );
            this.db.upsertFtsItem({
              itemId: rec.id,
              orgId,
              sourceType: "record",
              realmId: rec.realmId,
              status: rec.status,
              kind: rec.kind,
              occurredAt: rec.occurredAt,
              title: rec.title,
              body,
            });
            reindexedEntries += 1;
          } else {
            this.db.bumpEntryLexicalRev(rec.id, rec.realmId, "record");
          }
          // Always invalidate ALL models' stale vectors and requeue even when reindex === false
          this.db.markVectorPending({
            itemId: rec.id,
            sourceType: "record",
            orgId,
            realmId: rec.realmId,
            status: rec.status,
            text: "",
            queuedAt: now,
          });
          return;
        }

        const sea = this.db.getSeabedEntry(entryId);
        if (sea) {
          if (sea.redactedAt !== null || sea.sensitivity === "secret") return;
          const orgId = sea.orgId || this.db.getRealm(sea.realmId)?.orgId || "";
          const status = sea.archivedAt !== null ? "archived" : "evidence";
          if (shouldReindex) {
            const title = `${sea.kind}:${sea.topicId ?? sea.realmId}`;
            const atts = this.db.listEntryBlobsByEntryId(sea.id);
            const body = appendAttachmentText(sea.text, atts);
            this.db.upsertFtsItem({
              itemId: sea.id,
              orgId,
              sourceType: "seabed",
              realmId: sea.realmId,
              status,
              kind: sea.kind,
              occurredAt: sea.occurredAt,
              title,
              body,
            });
            reindexedEntries += 1;
          } else {
            this.db.bumpEntryLexicalRev(sea.id, sea.realmId, "seabed");
          }
          this.db.markVectorPending({
            itemId: sea.id,
            sourceType: "seabed",
            orgId,
            realmId: sea.realmId,
            status,
            text: "",
            queuedAt: now,
          });
        }
      });
    };

    let afterEntryId = "";
    const ENTRY_BATCH = 50;

    while (true) {
      const entryIds = this.db.listEntryIdsWithActiveBlobsMissingBodyText(
        afterEntryId,
        ENTRY_BATCH,
      );
      if (entryIds.length === 0) break;
      const blobsByEntry =
        this.db.listActiveEntryBlobsMissingBodyTextByEntryIds(entryIds);

      for (const entryId of entryIds) {
        const entryBlobs = blobsByEntry.get(entryId) ?? [];
        const entryUpdates: Array<{
          blobId: string;
          bytes: number;
          sha256: string;
          bodyText: string;
        }> = [];
        for (const blob of entryBlobs) {
          scanned += 1;
          const outcome = await this.extractAttachmentBodyUpdate(blob);
          if (outcome.status === "update") {
            entryUpdates.push({
              blobId: outcome.blobId,
              bytes: blob.bytes,
              sha256: blob.sha256,
              bodyText: outcome.bodyText,
            });
          } else if (outcome.status === "skippedNonText") {
            skippedNonText += 1;
          } else if (outcome.status === "skippedSecret") {
            skippedSecret += 1;
          } else if (outcome.status === "skippedMissing") {
            skippedMissing += 1;
          } else {
            skippedIntegrityMismatch += 1;
          }
        }
        commitEntryUpdates(entryId, entryUpdates);
      }

      afterEntryId = entryIds[entryIds.length - 1]!;
      if (entryIds.length < ENTRY_BATCH) break;
    }

    return {
      scanned,
      updated,
      skippedNonText,
      skippedSecret,
      skippedMissing,
      skippedIntegrityMismatch,
      reindexedEntries,
    };
  }

  private getOrgPolicy(orgId: string | undefined): OrgPolicy {
    if (!orgId) return "tree";
    return this.db.getOrg(orgId)?.policy ?? "tree";
  }

  private buildVisibilityHelpers(params: {
    realms: Realm[];
    mounts: RealmMount[];
    actor: Actor;
    viewerRealmId: string;
    scope: AccessScope;
    ledgerRealmIds: string[];
    seabedRealmIds: string[];
    includeDescendantSeabed: boolean;
    excludeSensitivities?: readonly Sensitivity[];
  }): VisibilityHelpers {
    return createVisibilityHelpers({
      db: this.db,
      ...params,
    });
  }

  // ---- Brief (Kind Histogram, occurred_at Recency, Batch GROUP BY SQL, Bounded Child Summaries) ----

  brief(params: {
    actor: Actor;
    viewerRealmId: string;
    target?: string;
    budget?: BriefBudget;
    includeDescendantSeabed?: boolean;
    scopeCeiling?: AccessScope;
    excludeSensitivities?: Sensitivity[];
  }): BriefOutput {
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const realmsById = new Map(realms.map((r) => [r.id, r]));
    const viewerRealm = realmsById.get(params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError(
        "NOT_FOUND",
        `Realm not found: ${params.viewerRealmId}`,
      );
    }

    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
    const includeDescendantSeabed = Boolean(params.includeDescendantSeabed);
    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy,
      includeDescendantSeabed,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    const targetRealm = params.target
      ? resolveVisibleRealm({
          realms,
          orgId: viewerRealm.orgId,
          ref: params.target,
          scope,
        })
      : viewerRealm;

    // For brief center on targetRealm, compute ancestor/descendant view bounded by effective scope
    const centerScope =
      targetRealm.id === viewerRealm.id
        ? scope
        : intersectAccessScopes(
            resolveAccessScope({
              realms,
              mounts,
              viewerRealmId: targetRealm.id,
              orgPolicy,
              includeDescendantSeabed,
            }),
            scope,
          );

    const excludeSensitivities: Sensitivity[] = Array.from(
      new Set<Sensitivity>(["secret", ...(params.excludeSensitivities ?? [])]),
    );
    const excludedSensitivities = new Set(excludeSensitivities);
    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      includeDescendantSeabed,
      excludeSensitivities,
    });

    const sanitizedCenterRealm = vis.sanitizeRealm(targetRealm);

    const recentMessagesLimit = clampBudget(params.budget?.recentMessages, 10);
    const maxQuestions = clampBudget(params.budget?.maxQuestions, 5);
    const maxActiveThings = clampBudget(params.budget?.maxActiveThings, 5);
    const maxDecisions = clampBudget(params.budget?.maxDecisions, 20);
    const maxRecentConclusions = clampBudget(
      params.budget?.maxRecentConclusions,
      10,
    );
    // Rules are NEVER silently truncated in default L1 brief (1000 ceiling; explicit warning if >50 or truncated)
    const maxRules =
      params.budget?.maxRules !== undefined
        ? clampBudget(params.budget.maxRules, 1000)
        : 1000;
    const maxChildSummaries = clampBudget(params.budget?.maxChildSummaries, 20);

    const canSeeSelfLedger = scope.readableLedgerIds.includes(targetRealm.id);
    const canSeeSelfSeabed = scope.readableSeabedIds.includes(targetRealm.id);

    // 1. Surface: recent messages in target realm
    const msgRes = canSeeSelfSeabed
      ? this.db.listSeabedEntries({
          realmIds: [targetRealm.id],
          kinds: ["message"],
          excludeSensitivities,
          limit: recentMessagesLimit,
        })
      : { items: [], total: 0 };

    // 2. Upper Ledger: pending questions, active things, self active decisions (ancestors folded per L1 spec), recent findings & conclusions
    const visibleAncestors = centerScope.ancestorIds.filter((id) =>
      scope.readableLedgerIds.includes(id),
    );
    const selfAndAncestors = [targetRealm.id, ...visibleAncestors].filter((id) =>
      scope.readableLedgerIds.includes(id),
    );
    const nowMs = Date.now();
    const pendingQuestionsRes = canSeeSelfLedger
      ? this.db.listPendingHumanQuestions({
          realmIds: [targetRealm.id],
          excludeSensitivities,
          limit: maxQuestions,
          nowMs,
          windowDays: RECENT_PROPOSAL_WINDOW_DAYS,
        })
      : {
          items: [],
          total: 0,
          olderCount: 0,
          windowDays: RECENT_PROPOSAL_WINDOW_DAYS,
        };

    const thingsRes = canSeeSelfLedger
      ? this.db.listRecords({
          realmIds: [targetRealm.id],
          kinds: ["thing"],
          includeSuperseded: false,
          excludeSensitivities,
          limit: maxActiveThings,
        })
      : { items: [], total: 0 };

    // Target realm's own active decisions are never crowded out by ancestor decisions
    const decisionsRes = canSeeSelfLedger
      ? this.db.listRecords({
          realmIds: [targetRealm.id],
          kinds: ["decision"],
          includeSuperseded: false,
          excludeSensitivities,
          limit: maxDecisions,
        })
      : { items: [], total: 0 };

    const inheritedDecisionsCount =
      visibleAncestors.length > 0
        ? this.db.listRecords({
            realmIds: visibleAncestors,
            kinds: ["decision"],
            includeSuperseded: false,
            excludeSensitivities,
            limit: 1,
          }).total
        : 0;

    const recentFindingsRes = canSeeSelfLedger
      ? this.db.listRecords({
          realmIds: [targetRealm.id],
          kinds: ["finding"],
          includeSuperseded: false,
          excludeSensitivities,
          limit: maxRecentConclusions,
        })
      : { items: [], total: 0 };

    const recentConclusionsRes = canSeeSelfLedger
      ? this.db.listRecords({
          realmIds: [targetRealm.id],
          kinds: [...BRIEF_RECENT_CONCLUSION_KINDS],
          includeSuperseded: false,
          excludeSensitivities,
          limit: maxRecentConclusions,
        })
      : { items: [], total: 0 };

    const rawRuleRecords = this.db.listRecords({
      realmIds: selfAndAncestors,
      kinds: ["rule"],
      includeSuperseded: false,
      excludeSensitivities,
      limit: null,
    }).items;
    const visibleBriefRuleAssets = rawRuleRecords.filter(
      (r) =>
        r.orgId === targetRealm.orgId &&
        r.status === "active" &&
        r.redactedAt === null &&
        !excludedSensitivities.has(r.sensitivity) &&
        vis.canSeeRecord(r),
    );
    const allBindingRules = visibleBriefRuleAssets.filter((r) => isBindingRule(r));
    const allBriefMethodologies = visibleBriefRuleAssets.filter((r) =>
      isMethodologyRule(r),
    );
    const totalBindingRules = allBindingRules.length;
    const bindingRulesPage = allBindingRules.slice(0, maxRules);
    const allVisibleBriefObjects = vis.sanitizeObjects(
      this.db.listObjects({
        orgId: targetRealm.orgId,
        realmIds: scope.readableLedgerIds,
      }),
    );
    const visibleBriefObjectsById = new Map(
      allVisibleBriefObjects.map((o) => [o.id, o]),
    );
    const briefDupKeys = computeDuplicateObjectKeys(allVisibleBriefObjects);
    const briefAssetIds = visibleBriefRuleAssets.map((r) => r.id);
    const briefRawObjIdsByEntry =
      briefAssetIds.length > 0
        ? this.db.listObjectIdsByEntryIds(targetRealm.orgId, briefAssetIds)
        : new Map<string, string[]>();
    const briefRawTagsByEntry =
      briefAssetIds.length > 0
        ? this.db.listResourceTagsByEntryIds(targetRealm.orgId, briefAssetIds)
        : new Map<string, string[]>();
    const classifiedBriefRules = classifyRulesForViewer({
      db: this.db,
      orgId: targetRealm.orgId,
      rules: bindingRulesPage,
      visibleObjectsById: visibleBriefObjectsById,
      duplicateObjectKeys: briefDupKeys,
      vis,
      excludeSensitivities,
    });
    const briefMethodologies = collectBriefMethodologiesForRealm({
      db: this.db,
      orgId: targetRealm.orgId,
      targetRealmId: targetRealm.id,
      methodologies: allBriefMethodologies,
      visibleObjectsById: visibleBriefObjectsById,
      duplicateObjectKeys: briefDupKeys,
      vis,
      rawObjIdsByEntry: briefRawObjIdsByEntry,
      rawTagsByEntry: briefRawTagsByEntry,
      excludeSensitivities,
    });
    const briefApplicableGuidance = collectApplicableGuidance({
      db: this.db,
      realms,
      orgId: targetRealm.orgId,
      scope,
      vis,
      sanitizedVisibleObjects: allVisibleBriefObjects,
      primaryScope: {
        realmId: targetRealm.id,
        realmPath: sanitizedCenterRealm.path,
      },
      scopeLabel: sanitizedCenterRealm.path,
      excludeSensitivities,
    });
    const briefGovernanceStats = computeGovernanceInventoryForRealm({
      db: this.db,
      realms,
      orgId: targetRealm.orgId,
      targetRealmId: targetRealm.id,
      scope,
      vis,
      sanitizedVisibleObjects: allVisibleBriefObjects,
      nowMs,
      excludeSensitivities,
      preloaded: {
        bindingAssetsInGoverning: allBindingRules,
        methodologyAssetsInGoverning: allBriefMethodologies,
        rawObjIdsByEntry: briefRawObjIdsByEntry,
        rawTagsByEntry: briefRawTagsByEntry,
        recentProposalsCount: pendingQuestionsRes.total,
        staleProposalsCount: pendingQuestionsRes.olderCount,
      },
    });
    const scopedRefsByRuleId = new Map<string, string[]>();
    for (const s of classifiedBriefRules.scopedRules) {
      scopedRefsByRuleId.set(s.rule.id, s.objectRefs);
    }
    const ruleSummaries = bindingRulesPage.map((r) => {
      const refs = scopedRefsByRuleId.get(r.id);
      return {
        id: r.id,
        realmId: r.realmId,
        inherited: r.realmId !== targetRealm.id,
        title: r.title,
        ...(refs && refs.length > 0 ? { scopedObjectRefs: refs } : {}),
      };
    });
    const realmRules = classifiedBriefRules.wallRules.map((r) => ({
      id: r.id,
      realmId: r.realmId,
      realmPath: vis.getSanitizedRealmPath(r.realmId),
      inherited: r.realmId !== targetRealm.id,
      title: r.title,
    }));
    const scopedObjectRules = classifiedBriefRules.scopedRules.map(
      ({ rule: r, objectRefs }) => ({
        id: r.id,
        realmId: r.realmId,
        realmPath: vis.getSanitizedRealmPath(r.realmId),
        inherited: r.realmId !== targetRealm.id,
        title: r.title,
        objectRefs,
      }),
    );

    // 3. Batch fetch cognitive cards for self + ancestors + capped visible descendants (1 query!)
    const visibleDescendants = centerScope.descendantIds.filter((id) =>
      scope.readableLedgerIds.includes(id),
    );
    const totalChildRealmsCount = visibleDescendants.length;
    const cappedDescendantIds = visibleDescendants.slice(0, maxChildSummaries);
    const omittedChildRealmsCount = Math.max(
      0,
      totalChildRealmsCount - cappedDescendantIds.length,
    );

    const cardRealmIds = Array.from(
      new Set([
        ...(canSeeSelfLedger ? [targetRealm.id] : []),
        ...centerScope.ancestorIds.filter((id) =>
          scope.readableLedgerIds.includes(id),
        ),
        ...cappedDescendantIds,
      ]),
    );
    const latestCardsMap = this.db.getLatestDistillationsByRealms(
      cardRealmIds,
      "card_realm",
    );
    const latestCards = Array.from(latestCardsMap.values());
    if (latestCards.length > 0) {
      vis.preloadRefVisibilityMeta(
        collectDistillationRefsForPreload(latestCards),
      );
    }
    const getSafeCard = (rid: string): Distillation | null => {
      const card = latestCardsMap.get(rid) ?? null;
      if (!card || !vis.canSeeDistillation(card)) return null;
      return card;
    };

    const rawRealmCard = canSeeSelfLedger ? getSafeCard(targetRealm.id) : null;

    // Preload all refs across brief items in 1 batched pass (O(1) queries)
    const refsToPreload = collectRecordRefsForPreload([
      ...pendingQuestionsRes.items,
      ...thingsRes.items,
      ...decisionsRes.items,
      ...recentFindingsRes.items,
      ...recentConclusionsRes.items,
    ]);
    for (const m of msgRes.items) {
      if (m.sourceRef) refsToPreload.push(m.sourceRef);
    }
    if (rawRealmCard) {
      collectDistillationRefsForPreload([rawRealmCard], refsToPreload);
    }
    vis.preloadRefs(refsToPreload);

    const realmCard = rawRealmCard ? vis.sanitizeDistillation(rawRealmCard) : null;

    const ancestorSummaries = centerScope.ancestorIds
      .filter((aid) => scope.readableLedgerIds.includes(aid))
      .map((aid) => {
        const aRealm = vis.sanitizeRealm(realmsById.get(aid)!);
        const rawCard = getSafeCard(aid);
        const card = rawCard ? vis.sanitizeDistillation(rawCard) : null;
        const summary = card
          ? buildSnippet({
              text: card.narrativeMd || JSON.stringify(card.hardFacts),
              maxLen: 140,
            })
          : `Ancestor realm "${aRealm.name}" (${aRealm.path})`;
        return {
          realmId: aid,
          realmPath: aRealm.path,
          summary,
        };
      });

    // Batch GROUP BY counts for capped child summaries (ZERO per-child N+1 loops!)
    const childRecordCounts =
      cappedDescendantIds.length > 0
        ? this.db.countActiveRecordsByRealm({
            realmIds: cappedDescendantIds,
            excludeSensitivities,
          })
        : new Map();
    const childPendingCounts =
      cappedDescendantIds.length > 0
        ? this.db.countPendingQuestionsByRealm({
            realmIds: cappedDescendantIds,
            excludeSensitivities,
            nowMs,
            windowDays: RECENT_PROPOSAL_WINDOW_DAYS,
          })
        : new Map();
    const childObjectCounts =
      cappedDescendantIds.length > 0
        ? this.db.countObjectsByRealm({
            orgId: targetRealm.orgId,
            realmIds: cappedDescendantIds,
          })
        : new Map<string, number>();

    const childSlice: ChildRealmSummary[] = cappedDescendantIds.map((cid) => {
      const cRealm = vis.sanitizeRealm(realmsById.get(cid)!);
      const counts = childRecordCounts.get(cid);
      const cCard = getSafeCard(cid);
      return {
        realmId: cid,
        realmPath: cRealm.path,
        realmName: cRealm.name,
        activeRules: counts?.rules ?? 0,
        activeConclusions: counts?.conclusions ?? 0,
        activeObjects: childObjectCounts.get(cid) ?? 0,
        activeThings: counts?.things ?? 0,
        pendingQuestions: childPendingCounts.get(cid) ?? 0,
        activeDecisions: counts?.decisions ?? 0,
        latestCardSummary: cCard
          ? buildSnippet({ text: cCard.narrativeMd, maxLen: 120 })
          : null,
      };
    });

    // Exact kind histogram & 3-bucket counts (rules / conclusions / raw) excluding secret entries
    const kindHistogram = canSeeSelfLedger
      ? this.db.countRecordsByKind({
          realmIds: [targetRealm.id],
          includeSuperseded: false,
          excludeSensitivities,
        })
      : {};
    let conclusionsCount = 0;
    for (const [k, c] of Object.entries(kindHistogram)) {
      if (!isRuleAsset({ kind: k })) conclusionsCount += c;
    }
    const rawTotal = canSeeSelfSeabed
      ? (this.db
          .countSeabedByRealm({
            realmIds: [targetRealm.id],
            excludeSensitivities,
          })
          .get(targetRealm.id) ?? 0)
      : 0;

    const totalReceiptsCount = kindHistogram.receipt ?? 0;
    const recentReceipts7dCount =
      canSeeSelfLedger && totalReceiptsCount > 0
        ? this.db.countRecentReceipts({
            realmIds: [targetRealm.id],
            sinceIso: new Date(nowMs - 7 * 24 * 60 * 60 * 1000).toISOString(),
            untilIso: new Date(nowMs).toISOString(),
            excludeSensitivities,
          })
        : 0;
    const recentReceiptsSummary = {
      count7d: recentReceipts7dCount,
      totalCount: totalReceiptsCount,
    };

    const generation = this.db.getChangeLogGeneration();
    const currentSeq = this.db.getLatestVisibleChangeLogSeq({
      orgId: targetRealm.orgId,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      driveRealmIds: scope.readableDriveIds,
      includeSecret: false,
    });
    const cardSeq = realmCard
      ? this.db.getChangeLogSeqForEntity("distillation", realmCard.id)
      : null;
    const changesSinceCard =
      cardSeq !== null
        ? this.db.countChangeLogSince({
            orgId: targetRealm.orgId,
            realmIds: [targetRealm.id],
            ledgerRealmIds: scope.readableLedgerIds,
            seabedRealmIds: scope.readableSeabedIds,
            driveRealmIds: scope.readableDriveIds,
            sinceSeq: cardSeq,
            generation,
            includeSecret: false,
          })
        : 0;

    const targetRealmArchived = isRealmEffectivelyArchived(
      realms,
      targetRealm.id,
    );

    // Root-kind-grouped object index for objects owned directly by targetRealm (omitted when 0)
    let objectIndex: BriefObjectIndexGroup[] | undefined;
    if (canSeeSelfLedger) {
      const allVisObjs = vis.sanitizeObjects(
        this.db.listObjects({
          orgId: targetRealm.orgId,
          realmIds: scope.readableLedgerIds,
        }),
      );
      const realmObjs = allVisObjs.filter((o) => o.realmId === targetRealm.id);
      if (realmObjs.length > 0) {
        const dupKeys = computeDuplicateObjectKeys(allVisObjs);
        const visObjById = new Map(allVisObjs.map((o) => [o.id, o]));
        const groupsMap = new Map<string, BriefObjectIndexItem[]>();
        for (const o of realmObjs) {
          let cur = o;
          const seen = new Set<string>([cur.id]);
          while (cur.parentObjectId && !seen.has(cur.parentObjectId)) {
            const parent = visObjById.get(cur.parentObjectId);
            if (!parent) break;
            seen.add(parent.id);
            cur = parent;
          }
          const rootKind = cur.kind;
          const item: BriefObjectIndexItem = {
            id: o.id,
            ref: formatCanonicalObjectRef(o, sanitizedCenterRealm.path, dupKeys),
            kind: o.kind,
            name: o.name,
            ...(o.scope ? { scope: o.scope } : {}),
            ...(isObjectInactive(o)
              ? { state: o.state, stateLabel: o.stateLabel ?? null }
              : {}),
          };
          const bucket = groupsMap.get(rootKind);
          if (bucket) {
            bucket.push(item);
          } else {
            groupsMap.set(rootKind, [item]);
          }
        }
        objectIndex = Array.from(groupsMap.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([rootKind, items]) => ({
            rootKind,
            items: items.sort((a, b) => a.ref.localeCompare(b.ref)),
          }));
      }
    }

    // Bounded relative-to-visibility unfiled count (LIMIT 1001; omitted when 0)
    const unfiledBrief = canSeeSelfLedger
      ? this.db.countUnfiledRecordsBounded({
          orgId: targetRealm.orgId,
          targetRealmId: targetRealm.id,
          visibleRealmIds: scope.readableLedgerIds,
          cap: BRIEF_UNFILED_COUNT_CAP,
        })
      : { count: 0, capped: false };

    const eligibleBriefAttachmentIds: string[] = [];
    for (const r of [
      ...pendingQuestionsRes.items,
      ...thingsRes.items,
      ...decisionsRes.items,
      ...recentFindingsRes.items,
      ...recentConclusionsRes.items,
    ]) {
      if (isRecordEligibleForAttachments(r, targetRealm.orgId, vis.canSeeRecord)) {
        eligibleBriefAttachmentIds.push(r.id);
      }
    }
    for (const m of msgRes.items) {
      if (isSeabedEligibleForAttachments(m, targetRealm.orgId, vis.canSeeSeabed)) {
        eligibleBriefAttachmentIds.push(m.id);
      }
    }
    const briefAttachmentCounts =
      eligibleBriefAttachmentIds.length > 0
        ? this.db.countActiveAttachmentsByEntryIds(
            targetRealm.orgId,
            eligibleBriefAttachmentIds,
          )
        : new Map<string, number>();

    const toBriefRecord = (rec: LedgerRecord): BriefLedgerRecord => {
      const clean = vis.sanitizeRecord(rec);
      const cnt = briefAttachmentCounts.get(clean.id);
      return cnt && cnt > 0 ? { ...clean, attachmentCount: cnt } : clean;
    };

    const toBriefSeabed = (sea: SeabedEntry): BriefSeabedEntry => {
      const clean = vis.sanitizeSeabed(sea);
      const cnt = briefAttachmentCounts.get(clean.id);
      return cnt && cnt > 0 ? { ...clean, attachmentCount: cnt } : clean;
    };

    const sanitizedRecentProposals = pendingQuestionsRes.items.map(
      toBriefRecord,
    );
    const recentProposalsSection: RecentProposalsBriefSection<BriefLedgerRecord> = {
      items: sanitizedRecentProposals,
      totalCount: pendingQuestionsRes.total,
      omittedCount: Math.max(
        0,
        pendingQuestionsRes.total - sanitizedRecentProposals.length,
      ),
      olderCount: pendingQuestionsRes.olderCount,
      windowDays: pendingQuestionsRes.windowDays,
    };

    let mountedRealms: BriefMountedRealm[] | undefined;
    if (canSeeSelfLedger) {
      const mountedLedgerSet = new Set(centerScope.mountedLedgerIds);
      const mountedDriveSet = new Set(centerScope.mountedDriveIds);
      const mountedSeabedSet = new Set(centerScope.mountedSeabedIds);
      const candidateMountIds = Array.from(
        new Set<string>([
          ...centerScope.mountedLedgerIds,
          ...centerScope.mountedDriveIds,
          ...centerScope.mountedSeabedIds,
        ]),
      );
      if (candidateMountIds.length > 0) {
        const orgRealms = realms.filter((r) => r.orgId === targetRealm.orgId);
        const orgRealmsById = new Map(orgRealms.map((r) => [r.id, r]));
        const sanitizedMap = new Map(
          vis.sanitizeRealms(orgRealms).map((r) => [r.id, r]),
        );
        const readableLedgerSet = new Set(scope.readableLedgerIds);
        const readableDriveSet = new Set(scope.readableDriveIds);
        const readableSeabedSet = new Set(scope.readableSeabedIds);

        const visibleMounts: BriefMountedRealm[] = [];
        for (const tid of candidateMountIds) {
          if (!orgRealmsById.has(tid)) continue;
          const sanitizedTarget = sanitizedMap.get(tid);
          if (!sanitizedTarget) continue;

          const visibleScopes: Array<"ledger" | "drive" | "seabed"> = [];
          if (
            mountedLedgerSet.has(tid) &&
            readableLedgerSet.has(tid) &&
            resolveAccess({
              realms,
              mounts,
              actor: params.actor,
              viewerRealmId: viewerRealm.id,
              targetRealmId: tid,
              assetKind: "ledger",
              explicitDescendantDive: includeDescendantSeabed,
              orgPolicy,
            }) !== "none"
          ) {
            visibleScopes.push("ledger");
          }
          if (
            mountedDriveSet.has(tid) &&
            readableDriveSet.has(tid) &&
            vis.canSeeDriveRealm(tid)
          ) {
            visibleScopes.push("drive");
          }
          if (
            mountedSeabedSet.has(tid) &&
            readableSeabedSet.has(tid) &&
            resolveAccess({
              realms,
              mounts,
              actor: params.actor,
              viewerRealmId: viewerRealm.id,
              targetRealmId: tid,
              assetKind: "seabed",
              explicitDescendantDive: includeDescendantSeabed,
              orgPolicy,
            }) !== "none"
          ) {
            visibleScopes.push("seabed");
          }
          if (visibleScopes.length === 0) continue;

          const archived = isRealmEffectivelyArchived(realms, tid);
          visibleMounts.push({
            realmPath: sanitizedTarget.path,
            visibleScopes,
            ...(archived ? { archived: true as const } : {}),
          });
        }
        if (visibleMounts.length > 0) {
          visibleMounts.sort((a, b) =>
            compareByteOrder(a.realmPath, b.realmPath),
          );
          mountedRealms = visibleMounts;
        }
      }
    }

    return {
      realm: sanitizedCenterRealm,
      ...(targetRealmArchived ? { realmArchived: true } : {}),
      generatedAt: new Date(nowMs).toISOString(),
      kindHistogram,
      buckets: {
        rules: totalBindingRules,
        conclusions: conclusionsCount,
        raw: rawTotal,
      },
      ...(objectIndex && objectIndex.length > 0 ? { objectIndex } : {}),
      ...(unfiledBrief.count > 0
        ? {
            unfiledCount: unfiledBrief.count,
            unfiledCountDisplay: unfiledBrief.capped
              ? `${BRIEF_UNFILED_COUNT_CAP}+`
              : String(unfiledBrief.count),
          }
        : {}),
      recentConclusions: {
        items: recentConclusionsRes.items.map(toBriefRecord),
        totalCount: recentConclusionsRes.total,
        omittedCount: Math.max(
          0,
          recentConclusionsRes.total - recentConclusionsRes.items.length,
        ),
      },
      omittedChildRealmsCount,
      surface: {
        recentMessages: {
          items: msgRes.items.map(toBriefSeabed),
          totalCount: msgRes.total,
          omittedCount: Math.max(0, msgRes.total - msgRes.items.length),
        },
      },
      upperLedger: {
        recentProposals: recentProposalsSection,
        pendingQuestions: {
          ...recentProposalsSection,
          items: [...sanitizedRecentProposals],
        },
        activeThings: {
          items: thingsRes.items.map(toBriefRecord),
          totalCount: thingsRes.total,
          omittedCount: Math.max(0, thingsRes.total - thingsRes.items.length),
        },
        activeDecisions: {
          items: decisionsRes.items.map(toBriefRecord),
          totalCount: decisionsRes.total,
          omittedCount: Math.max(
            0,
            decisionsRes.total - decisionsRes.items.length,
          ),
        },
        inheritedDecisionsCount,
        recentFindings: {
          items: recentFindingsRes.items.map(toBriefRecord),
          totalCount: recentFindingsRes.total,
          omittedCount: Math.max(
            0,
            recentFindingsRes.total - recentFindingsRes.items.length,
          ),
        },
        recentReceiptsSummary,
      },
      middleMind: {
        realmCard,
        realmCardMeta: {
          cardSeq,
          changesSinceCard,
          currentSeq,
          generation,
        },
        rules: {
          items: ruleSummaries,
          totalCount: totalBindingRules,
          omittedCount: Math.max(0, totalBindingRules - ruleSummaries.length),
        },
        realmRules,
        scopedObjectRules,
        methodologies: briefMethodologies,
        ancestorSummaries,
        childSummaries: {
          items: childSlice,
          totalCount: totalChildRealmsCount,
          omittedCount: omittedChildRealmsCount,
        },
        ...(mountedRealms ? { mountedRealms } : {}),
      },
      ...(shouldAttachApplicableGuidance(briefApplicableGuidance)
        ? { applicableGuidance: briefApplicableGuidance }
        : {}),
      governanceStats: briefGovernanceStats,
      drilldownHint:
        this.db.vecEnabled && this.embedder.configured
          ? "Use show <id> for exact inspection, ls/tree for browsing, changes --since <seq> for updates, or search <query> for FTS5+vector search."
          : "Use show <id> for exact inspection, ls/tree for browsing, changes --since <seq> for updates, or search <query> for FTS5 search.",
    };
  }

  // ---- Recall (4-Stage Pipeline: ID -> Filter -> Staged FTS5 + Vector -> Strict Lexicographic Rank) ----

  async recall(query: RecallQuery): Promise<RecallResult> {
    return (await this.recallInternal(query)).result;
  }

  private async recallInternal(
    query: RecallQuery,
  ): Promise<{
    result: RecallResult;
    hasMore: boolean;
    preloadedObjIdsByEntry?: Map<string, string[]>;
    preloadedSanitizedVisibleObjects?: MindObject[];
  }> {
    const sort = parseSearchSort(query.sort);
    const trimmedQuery = query.query?.trim() ?? "";
    let precomputedQueryEmbedding: Float32Array | null = null;
    if (
      !query.id &&
      trimmedQuery &&
      sort !== "recent" &&
      query.retrievalMode !== "lexical" &&
      !(query.allowedEntryIds && query.allowedEntryIds.length === 0) &&
      this.db.vecEnabled &&
      this.embedder.configured &&
      this.embedder.isAvailable?.() !== false
    ) {
      const parsedPre = parseSearchQuery(trimmedQuery, { extractDates: true });
      const isPureDatePre =
        (parsedPre.dateConcepts?.length ?? 0) > 0 &&
        parsedPre.concepts.length === 0;
      if (!isPureDatePre) {
        precomputedQueryEmbedding = await this.embedder
          .embed(query.query!, { purpose: "query" })
          .catch(() => null);
      }
    }
    return this.db.readTransaction(() =>
      this.recallInternalSync(query, precomputedQueryEmbedding),
    );
  }

  private recallInternalSync(
    query: RecallQuery,
    precomputedQueryEmbedding: Float32Array | null,
    precomputedAliasMatch?: VisibleAliasMatchResult,
  ): {
    result: RecallResult;
    hasMore: boolean;
    preloadedObjIdsByEntry?: Map<string, string[]>;
    preloadedSanitizedVisibleObjects?: MindObject[];
  } {
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const sort = parseSearchSort(query.sort);
    const isoRange = validateIsoRange(query.since, query.until);
    const matchesOccurredAtRange = (rawOccurredAt: string | null): boolean => {
      if (isoRange.sinceMs === undefined && isoRange.untilMs === undefined) {
        return true;
      }
      const occMs = parseStrictSqlCompatibleIsoMs(rawOccurredAt);
      if (occMs === null) return false;
      if (isoRange.sinceMs !== undefined && occMs < isoRange.sinceMs) {
        return false;
      }
      if (isoRange.untilMs !== undefined && occMs > isoRange.untilMs) {
        return false;
      }
      return true;
    };
    const includeSuperseded = Boolean(
      query.includeSuperseded || query.includeHistory,
    );
    const isTextSearch = Boolean(query.query && query.query.trim());
    // v0.10.0: text `search` discovers active (non-archived) authorized descendant seabed by default
    // unless caller explicitly opts out with `includeDescendantSeabed: false`;
    // structured/ID lookups & other verbs keep explicit opt-in semantics.
    const includeDescendantSeabed =
      query.includeDescendantSeabed !== undefined
        ? Boolean(query.includeDescendantSeabed)
        : isTextSearch;
    const emptyRecallMessage = formatEmptyRecallMessage({
      includeSuperseded,
      includeDescendantSeabed,
    });
    const limit = Math.max(1, Math.min(query.limit ?? 20, 200));
    const offset = Math.max(0, query.offset ?? 0);

    const viewerRealm = realms.find((r) => r.id === query.viewerRealmId);
    const orgPolicy = this.getOrgPolicy(viewerRealm?.orgId);

    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: query.viewerRealmId,
      orgPolicy,
      includeDescendantSeabed,
    });
    const scope = query.scopeCeiling
      ? intersectAccessScopes(baseScope, query.scopeCeiling)
      : baseScope;

    const allowedLedgerSet = new Set(scope.readableLedgerIds);
    const allowedSeabedSet = new Set(scope.readableSeabedIds);

    // Narrow to targetRealmId or realmIdsFilter if specified (never widens visibility!)
    let ledgerRealmIds = scope.readableLedgerIds;
    let seabedRealmIds = scope.readableSeabedIds;
    if (query.realmIdsFilter) {
      const filterSet = new Set(query.realmIdsFilter);
      ledgerRealmIds = ledgerRealmIds.filter((id) => filterSet.has(id));
      seabedRealmIds = seabedRealmIds.filter((id) => filterSet.has(id));
    }
    if (query.targetRealmId) {
      ledgerRealmIds = ledgerRealmIds.includes(query.targetRealmId)
        ? [query.targetRealmId]
        : [];
      seabedRealmIds = seabedRealmIds.includes(query.targetRealmId)
        ? [query.targetRealmId]
        : [];
    }
    const allowedEntrySet =
      query.allowedEntryIds !== undefined
        ? new Set(query.allowedEntryIds)
        : null;
    const historicalAllowedEntryIds =
      query.historicalAllowedEntryIds ?? query.allowedEntryIds;
    const historicalAllowedEntrySet =
      historicalAllowedEntryIds !== undefined
        ? new Set(historicalAllowedEntryIds)
        : null;

    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: query.actor,
      viewerRealmId: query.viewerRealmId,
      scope,
      ledgerRealmIds,
      seabedRealmIds,
      includeDescendantSeabed,
    });
    const ledgerRealmSet = new Set(ledgerRealmIds);
    const distScope = query.distillationScope ?? scope;
    const distVis =
      distScope === scope
        ? vis
        : this.buildVisibilityHelpers({
            realms,
            mounts,
            actor: query.actor,
            viewerRealmId: query.viewerRealmId,
            scope: distScope,
            ledgerRealmIds: distScope.readableLedgerIds,
            seabedRealmIds: distScope.readableSeabedIds,
            includeDescendantSeabed,
          });
    const canSeeScopedDistillation = (dist: Distillation): boolean =>
      ledgerRealmSet.has(dist.realmId) && distVis.canSeeDistillation(dist);

    const orgRealmsForArchive = viewerRealm
      ? realms.filter((r) => r.orgId === viewerRealm.orgId)
      : [];
    const archivedRealmIds = new Set<string>(
      orgRealmsForArchive
        .filter((r) => isRealmEffectivelyArchived(orgRealmsForArchive, r.id))
        .map((r) => r.id),
    );

    const toRecordItem = (
      rec: LedgerRecord,
      matchedBy: RecallItem["matchedBy"],
      score: number,
      concepts?: SearchConcept[],
      passage?: { text: string; start: number; end: number; totalLen: number },
      conceptDf?: Int32Array,
    ): RecallItem => {
      const clean = vis.sanitizeRecord(rec);
      const originSessionHash = vis.projectEntryOriginSessionHash(clean);
      const isSuperseded = rec.status === "superseded";
      const currentHeadId = isSuperseded
        ? vis.resolveCurrentHeadId(rec)
        : undefined;
      const orphanSuperseded = isSuperseded
        ? vis.isOrphanSuperseded(rec)
        : undefined;
      const reservedEdgeChars = passage
        ? (passage.start > 0 ? 3 : 0) + (passage.end < passage.totalLen ? 3 : 0)
        : 0;
      const snippetMeta = passage
        ? buildSnippetWithMeta({
            title: clean.title,
            text: passage.text,
            concepts,
            conceptDf,
            reservedEdgeChars,
          })
        : buildSnippetWithMeta({
            title: clean.title,
            payload: clean.payload,
            concepts,
            conceptDf,
          });
      let snippet = snippetMeta.snippet;
      if (passage && snippet) {
        if (passage.start > 0 && !snippet.startsWith("...")) {
          snippet = `...${snippet}`;
        }
        if (passage.end < passage.totalLen && !snippet.endsWith("...")) {
          snippet = `${snippet}...`;
        }
      }
      const canonical = buildCanonicalEntryContent({
        kind: "record",
        payload: clean.payload,
      });
      const guidanceKind = getRuleGuidanceKind(clean);
      const isMeth = isMethodologyRule(clean);
      // Anti-leak: NEVER expose methodology body text OR body length via search snippets —
      // caller sees trigger title + `show <id>`.
      const contentChars = isMeth
        ? clean.title.length
        : passage
          ? passage.totalLen
          : canonical.trim().length > 0
            ? Math.max(canonical.length, snippetMeta.sourceChars)
            : snippetMeta.sourceChars > 0
              ? snippetMeta.sourceChars
              : clean.title.length;
      const finalSnippet = isMeth ? "" : snippet;
      const finalShownChars = isMeth ? 0 : finalSnippet.length;
      const finalTruncated = isMeth
        ? false
        : snippetMeta.truncated || Boolean(passage);
      return {
        id: clean.id,
        behaviorClass: isRuleAsset(clean) ? "rule" : "conclusion",
        sourceType: "record",
        kind: clean.kind,
        ...(clean.extKind ? { extKind: clean.extKind } : {}),
        ...(guidanceKind ? { guidanceKind } : {}),
        realmId: clean.realmId,
        realmPath: vis.getSanitizedRealmPath(clean.realmId),
        status: clean.status,
        title: clean.title,
        snippet: finalSnippet,
        contentChars,
        shownChars: finalShownChars,
        truncated: finalTruncated,
        authorId: clean.authorId,
        ...(originSessionHash ? { originSessionHash } : {}),
        createdAt: clean.createdAt,
        occurredAt: clean.occurredAt,
        sourceRefs: clean.refs,
        supersedesId: clean.supersedesId,
        supersedesIds: clean.supersedesIds,
        supersededById: clean.supersededById,
        ...(isSuperseded ? { currentHeadId, orphanSuperseded } : {}),
        ...(clean.aboutExplicitNone ? { aboutExplicitNone: true } : {}),
        ...(archivedRealmIds.has(clean.realmId) ? { realmArchived: true } : {}),
        layer: classifyItemLayer("record", clean.kind),
        matchedBy,
        score,
      };
    };

    const toSeabedItem = (
      sea: SeabedEntry,
      matchedBy: RecallItem["matchedBy"],
      score: number,
      concepts?: SearchConcept[],
      passage?: { text: string; start: number; end: number; totalLen: number },
      conceptDf?: Int32Array,
    ): RecallItem => {
      const clean = vis.sanitizeSeabed(sea);
      const originSessionHash = vis.projectEntryOriginSessionHash(clean);
      const reservedEdgeChars = passage
        ? (passage.start > 0 ? 3 : 0) + (passage.end < passage.totalLen ? 3 : 0)
        : 0;
      const snippetMeta = buildSnippetWithMeta({
        text: passage ? passage.text : clean.text,
        concepts,
        conceptDf,
        reservedEdgeChars,
      });
      let snippet = snippetMeta.snippet;
      if (passage && snippet) {
        if (passage.start > 0 && !snippet.startsWith("...")) {
          snippet = `...${snippet}`;
        }
        if (passage.end < passage.totalLen && !snippet.endsWith("...")) {
          snippet = `${snippet}...`;
        }
      }
      return {
        id: clean.id,
        behaviorClass: "raw",
        sourceType: "seabed",
        kind: clean.kind,
        realmId: clean.realmId,
        realmPath: vis.getSanitizedRealmPath(clean.realmId),
        status: clean.redactedAt
          ? "retracted"
          : clean.archivedAt
            ? "archived"
            : "evidence",
        title: `${clean.kind}${clean.topicId ? ` (${clean.topicId})` : ""}`,
        snippet,
        contentChars: passage
          ? passage.totalLen
          : Math.max(clean.text.length, snippetMeta.sourceChars),
        shownChars: snippet.length,
        truncated: snippetMeta.truncated || Boolean(passage),
        authorId: clean.authorId,
        ...(originSessionHash ? { originSessionHash } : {}),
        createdAt: clean.createdAt,
        occurredAt: clean.occurredAt,
        sourceRefs: clean.sourceRef
          ? [
              formatStoredSourceRef(
                clean.sourceRef,
                vis.getSanitizedRealmPath,
              ) ?? clean.sourceRef,
            ]
          : [],
        ...(archivedRealmIds.has(clean.realmId) ? { realmArchived: true } : {}),
        layer: "material",
        matchedBy,
        score,
      };
    };

    const toDistillationItem = (
      dist: Distillation,
      matchedBy: RecallItem["matchedBy"],
      score: number,
      concepts?: SearchConcept[],
      passage?: { text: string; start: number; end: number; totalLen: number },
      conceptDf?: Int32Array,
    ): RecallItem => {
      const clean = distVis.sanitizeDistillation(dist);
      const canonical = clean.narrativeMd || JSON.stringify(clean.hardFacts);
      const reservedEdgeChars = passage
        ? (passage.start > 0 ? 3 : 0) + (passage.end < passage.totalLen ? 3 : 0)
        : 0;
      const snippetMeta = buildSnippetWithMeta({
        text: passage ? passage.text : canonical,
        concepts,
        conceptDf,
        reservedEdgeChars,
      });
      let snippet = snippetMeta.snippet;
      if (passage && snippet) {
        if (passage.start > 0 && !snippet.startsWith("...")) {
          snippet = `...${snippet}`;
        }
        if (passage.end < passage.totalLen && !snippet.endsWith("...")) {
          snippet = `${snippet}...`;
        }
      }
      return {
        id: clean.id,
        behaviorClass: "conclusion",
        sourceType: "distillation",
        kind: clean.layer,
        realmId: clean.realmId,
        realmPath: distVis.getSanitizedRealmPath(clean.realmId),
        status: clean.status,
        title: `${clean.layer} (${clean.periodKey})`,
        snippet,
        contentChars: canonical.length,
        shownChars: snippet.length,
        truncated: snippetMeta.truncated || Boolean(passage),
        authorId: "system",
        createdAt: clean.createdAt,
        occurredAt: clean.createdAt,
        sourceRefs: clean.sourceIds,
        ...(archivedRealmIds.has(clean.realmId) ? { realmArchived: true } : {}),
        layer: "conclusion",
        matchedBy,
        score,
      };
    };

    const compareRecencyDesc = (
      a: { occurredAt: string | null; createdAt: string; id: string },
      b: { occurredAt: string | null; createdAt: string; id: string },
    ): number => {
      const hasA = a.occurredAt !== null ? 1 : 0;
      const hasB = b.occurredAt !== null ? 1 : 0;
      if (hasB !== hasA) return hasB - hasA;
      if (a.occurredAt !== null && b.occurredAt !== null && b.occurredAt !== a.occurredAt) {
        return b.occurredAt.localeCompare(a.occurredAt);
      }
      if (b.createdAt !== a.createdAt) {
        return b.createdAt.localeCompare(a.createdAt);
      }
      return b.id.localeCompare(a.id);
    };

    let annotatedObjIdsByEntry: Map<string, string[]> | undefined;
    let annotatedVisibleObjects: MindObject[] | undefined;

    const annotateRecallPage = (
      items: RecallItem[],
      preloaded?: {
        objIdsByEntry?: Map<string, string[]>;
        visibleObjById?: Map<string, MindObject>;
        recordsById?: Map<string, LedgerRecord>;
        seabedById?: Map<string, SeabedEntry>;
        attachmentsByEntry?: Map<string, EntryAttachmentRecord[]>;
        lexicalQuery?: string;
      },
    ): RecallItem[] => {
      if (items.length === 0 || !viewerRealm) return items;

      const entryItemIds = items
        .filter((it) => it.sourceType !== "distillation")
        .map((it) => it.id);

      let objIdsByEntry = preloaded?.objIdsByEntry;
      let visibleObjById = preloaded?.visibleObjById;

      if (entryItemIds.length > 0 && !objIdsByEntry) {
        objIdsByEntry = this.db.listObjectIdsByEntryIds(
          viewerRealm.orgId,
          entryItemIds,
        );
      }
      if (entryItemIds.length > 0 && objIdsByEntry) {
        annotatedObjIdsByEntry = new Map<string, string[]>();
        for (const eid of entryItemIds) {
          annotatedObjIdsByEntry.set(eid, objIdsByEntry.get(eid) ?? []);
        }
      }
      if (entryItemIds.length > 0 && objIdsByEntry && !visibleObjById) {
        const linkedIds = Array.from(
          new Set(entryItemIds.flatMap((id) => objIdsByEntry!.get(id) ?? [])),
        );
        visibleObjById = new Map<string, MindObject>();
        if (linkedIds.length > 0) {
          for (const o of this.db.getObjectsByIds(linkedIds)) {
            if (
              o.orgId === viewerRealm.orgId &&
              allowedLedgerSet.has(o.realmId)
            ) {
              visibleObjById.set(o.id, o);
            }
          }
        }
      }

      const pageVisibleObjs: MindObject[] = [];
      const seenPageObjIds = new Set<string>();
      if (objIdsByEntry && visibleObjById) {
        for (const it of items) {
          if (it.sourceType === "distillation") continue;
          for (const oid of objIdsByEntry.get(it.id) ?? []) {
            if (seenPageObjIds.has(oid)) continue;
            const obj = visibleObjById.get(oid);
            if (obj) {
              seenPageObjIds.add(oid);
              pageVisibleObjs.push(obj);
            }
          }
        }
      }

      const { refById, preloadedInactiveObjects, rawScopeObjects } =
        this.resolveEntryObjectRefMap({
          orgId: viewerRealm.orgId,
          visibleObjects: pageVisibleObjs,
          readableLedgerIds: scope.readableLedgerIds,
          vis,
        });
      if (rawScopeObjects) {
        annotatedVisibleObjects = vis.sanitizeObjects(rawScopeObjects);
      }

      if (objIdsByEntry && refById.size > 0) {
        for (const it of items) {
          if (it.sourceType === "distillation") continue;
          const refs: EntryLinkedObjectRef[] = [];
          const seenRefs = new Set<string>();
          for (const oid of objIdsByEntry.get(it.id) ?? []) {
            if (seenRefs.has(oid)) continue;
            const ref = refById.get(oid);
            if (ref) {
              seenRefs.add(oid);
              refs.push(ref);
            }
          }
          if (refs.length > 0) {
            it.objectRefs = refs;
          }
        }
      }

      // Compute authoritative relative-to-visibility `unfiled` aligned 100% with SQL `ls --unfiled`
      // and `isRecordUnfiledRelativeToVisibleObjects` (batch resource_tags fetch only for eligible
      // entries with zero visible links; reuse already-fetched visible objects to avoid redundant SQL).
      const tagCandidateIds: string[] = [];
      for (const it of items) {
        if (it.sourceType === "distillation") continue;
        const rawLinkedIds = objIdsByEntry?.get(it.id) ?? [];
        if (rawLinkedIds.some((oid) => visibleObjById?.has(oid))) continue;
        if (it.sourceType === "record") {
          const rec = preloaded?.recordsById?.get(it.id);
          if (
            rec &&
            rec.status === "active" &&
            rec.redactedAt === null &&
            rec.sensitivity !== "secret" &&
            !isRuleAsset(rec) &&
            rec.kind !== "thing" &&
            rec.thingId === null &&
            rec.aboutExplicitNone !== true &&
            rec.sourceRef == null
          ) {
            tagCandidateIds.push(it.id);
          }
        } else if (it.sourceType === "seabed") {
          const sea = preloaded?.seabedById?.get(it.id);
          if (
            sea &&
            sea.redactedAt === null &&
            sea.sensitivity !== "secret" &&
            sea.sourceRef == null
          ) {
            tagCandidateIds.push(it.id);
          }
        }
      }

      const tagsByEntry =
        tagCandidateIds.length > 0
          ? this.db.listResourceTagsByEntryIds(
              viewerRealm.orgId,
              tagCandidateIds,
            )
          : new Map<string, string[]>();
      const anyCandidateHasTags = Array.from(tagsByEntry.values()).some(
        (tags) => tags.length > 0,
      );

      let effectivePreloadedInactive = preloadedInactiveObjects;
      let visibleObjectIdSet: Set<string>;
      let visibleObjectKeySet: Set<string>;
      if (anyCandidateHasTags) {
        const allVisibleObjects =
          rawScopeObjects ??
          this.db.listObjects({
            orgId: viewerRealm.orgId,
            realmIds: scope.readableLedgerIds,
          });
        if (effectivePreloadedInactive === undefined) {
          effectivePreloadedInactive = allVisibleObjects.filter(isObjectInactive);
        }
        const lookup = buildVisibleObjectLookup(allVisibleObjects);
        visibleObjectIdSet = lookup.visibleObjectIdSet;
        visibleObjectKeySet = lookup.visibleObjectKeySet;
      } else {
        visibleObjectIdSet = new Set(visibleObjById?.keys() ?? []);
        visibleObjectKeySet = new Set<string>();
      }

      for (const it of items) {
        if (it.sourceType === "distillation") {
          it.unfiled = false;
          continue;
        }
        const rawLinkedIds = objIdsByEntry?.get(it.id) ?? [];
        const entryTags = tagsByEntry.get(it.id) ?? [];
        if (it.sourceType === "record") {
          const rec = preloaded?.recordsById?.get(it.id);
          it.unfiled = rec
            ? isRecordUnfiledRelativeToVisibleObjects({
                record: rec,
                linkedObjectIds: rawLinkedIds,
                resourceTags: entryTags,
                visibleObjectIdSet,
                visibleObjectKeySet,
                includeImported: false,
              })
            : false;
        } else {
          const sea = preloaded?.seabedById?.get(it.id);
          it.unfiled = sea
            ? sea.redactedAt === null &&
              sea.sensitivity !== "secret" &&
              sea.sourceRef == null &&
              !rawLinkedIds.some((oid) => visibleObjectIdSet.has(oid)) &&
              !entryTags.some((t) =>
                visibleObjectKeySet.has(normalizeObjectTagKey(t)),
              )
            : false;
        }
      }

      const eligibleAttachmentIds: string[] = [];
      for (const it of items) {
        if (it.sourceType === "record") {
          const rec = preloaded?.recordsById?.get(it.id);
          if (
            isRecordEligibleForAttachments(
              rec,
              viewerRealm.orgId,
              vis.canSeeRecord,
            )
          ) {
            eligibleAttachmentIds.push(it.id);
          }
        } else if (it.sourceType === "seabed") {
          const sea = preloaded?.seabedById?.get(it.id);
          if (
            isSeabedEligibleForAttachments(
              sea,
              viewerRealm.orgId,
              vis.canSeeSeabed,
            )
          ) {
            eligibleAttachmentIds.push(it.id);
          }
        }
      }
      if (eligibleAttachmentIds.length > 0) {
        let attachmentCountsByEntry: Map<string, number>;
        if (preloaded?.attachmentsByEntry) {
          attachmentCountsByEntry = new Map<string, number>();
          for (const id of eligibleAttachmentIds) {
            const blobs = preloaded.attachmentsByEntry.get(id);
            if (!blobs || blobs.length === 0) continue;
            let cnt = 0;
            for (const b of blobs) {
              if (b.orgId === viewerRealm.orgId && b.redactedAt === null) {
                cnt += 1;
              }
            }
            if (cnt > 0) {
              attachmentCountsByEntry.set(id, cnt);
            }
          }
        } else {
          attachmentCountsByEntry = this.db.countActiveAttachmentsByEntryIds(
            viewerRealm.orgId,
            eligibleAttachmentIds,
          );
        }
        for (const it of items) {
          const cnt = attachmentCountsByEntry.get(it.id);
          if (cnt && cnt > 0) {
            it.attachmentCount = cnt;
          }
        }
        if (
          preloaded?.attachmentsByEntry &&
          preloaded.lexicalQuery &&
          preloaded.lexicalQuery.trim()
        ) {
          const eligibleAttachmentSet = new Set(eligibleAttachmentIds);
          const ftsPageItems: RecallItem[] = [];
          const needBodyEntryIds: string[] = [];
          for (const it of items) {
            if (
              !eligibleAttachmentSet.has(it.id) ||
              !it.matchedBy.includes("fts")
            ) {
              continue;
            }
            const blobs = preloaded.attachmentsByEntry.get(it.id);
            if (!blobs || blobs.length === 0) continue;
            const visibleBlobs = blobs.filter(
              (b) => b.orgId === viewerRealm.orgId && b.redactedAt === null,
            );
            if (visibleBlobs.length === 0) continue;
            ftsPageItems.push(it);
            if (
              visibleBlobs.some(
                (b) =>
                  b.bodyText === undefined &&
                  isIndexableAttachmentCandidate(b.filename, b.mime),
              )
            ) {
              needBodyEntryIds.push(it.id);
            }
          }

          const matchOpts =
            this.db.matchFtsTextsBatch || this.db.matchFtsTexts
              ? {
                  ...(this.db.matchFtsTextsBatch
                    ? {
                        matchFtsTextsBatch: (
                          exprs: readonly string[],
                          texts: readonly string[],
                        ) => this.db.matchFtsTextsBatch!(exprs, texts),
                      }
                    : {}),
                  ...(this.db.matchFtsTexts
                    ? {
                        matchFtsTexts: (
                          expr: string,
                          texts: readonly string[],
                        ) => this.db.matchFtsTexts!(expr, texts),
                      }
                    : {}),
                }
              : undefined;

          const bodySizeMap =
            needBodyEntryIds.length > 0
              ? this.db.listEntryBlobBodyTextSizesByEntryIds(needBodyEntryIds)
              : new Map<string, number>();
          const pageWithBodyIds = needBodyEntryIds.filter((id) =>
            bodySizeMap.has(id),
          );
          const pageWithBodySet = new Set(pageWithBodyIds);
          const ftsPageItemById = new Map(ftsPageItems.map((it) => [it.id, it]));

          // Entries without persisted body_text: match directly on metadata (zero extra SQL)
          for (const it of ftsPageItems) {
            if (pageWithBodySet.has(it.id)) continue;
            const visibleBlobs = (
              preloaded.attachmentsByEntry.get(it.id) ?? []
            ).filter(
              (b) => b.orgId === viewerRealm.orgId && b.redactedAt === null,
            );
            if (visibleBlobs.length === 0) continue;
            const matched = findLexicalMatchedAttachments(
              preloaded.lexicalQuery,
              visibleBlobs,
              undefined,
              matchOpts,
            );
            if (matched.length > 0) {
              it.matchedAttachments = matched;
            }
          }

          // Final-page entries with persisted body_text: stream in byte-bounded batches & drop immediately
          if (pageWithBodyIds.length > 0) {
            const pageBatches = buildByteBoundedEntryBatches(
              pageWithBodyIds,
              bodySizeMap,
            );
            for (const batchIds of pageBatches) {
              const fullBatchMap = this.db.listEntryBlobsByEntryIds(batchIds, {
                includeBodyText: true,
              });
              for (const eid of batchIds) {
                const it = ftsPageItemById.get(eid);
                if (!it) continue;
                const visibleBlobs = (fullBatchMap.get(eid) ?? []).filter(
                  (b) => b.orgId === viewerRealm.orgId && b.redactedAt === null,
                );
                if (visibleBlobs.length === 0) continue;
                const matched = findLexicalMatchedAttachments(
                  preloaded.lexicalQuery,
                  visibleBlobs,
                  undefined,
                  matchOpts,
                );
                if (matched.length > 0) {
                  it.matchedAttachments = matched;
                }
              }
            }
          }
        }
      }

      const resolver = createInactiveBadgeResolver(
        this.db,
        viewerRealm.orgId,
        scope.readableLedgerIds,
        effectivePreloadedInactive,
      );
      if (!resolver) return items;
      for (const it of items) {
        const badges = resolver.resolveForItem({
          itemId: it.id,
          linkedObjectIds: objIdsByEntry?.get(it.id) ?? [],
          text: `${it.title}\n${it.snippet}`,
        });
        if (badges.length > 0) {
          it.inactive = badges;
        }
      }
      return items;
    };

    // Stage 1: Direct ID lookup (explicitly allows secret entries if visible in scope)
    if (query.id) {
      const items: RecallItem[] = [];
      const rec = this.db.getRecord(query.id);
      if (rec && vis.canSeeRecord(rec)) {
        vis.preloadRefs(collectRecordRefsForPreload([rec]));
        items.push(toRecordItem(rec, ["id"], 1));
      }
      const sea = this.db.getSeabedEntry(query.id);
      if (sea && vis.canSeeSeabed(sea)) {
        if (sea.sourceRef) vis.preloadRefs([sea.sourceRef]);
        items.push(toSeabedItem(sea, ["id"], 1));
      }
      const dist = this.db.getDistillation(query.id);
      if (dist && canSeeScopedDistillation(dist)) {
        distVis.preloadRefs(collectDistillationRefsForPreload([dist]));
        let safeDist = dist;
        if (dist.layer === "card_object" && viewerRealm) {
          const targetObj = this.db.getObject(dist.periodKey);
          if (targetObj && targetObj.orgId === viewerRealm.orgId) {
            const allVisObjs = distVis.sanitizeObjects(
              this.db.listObjects({
                orgId: viewerRealm.orgId,
                realmIds: distScope.readableLedgerIds,
              }),
            );
            const freshness = evaluateCardObjectFreshness({
              db: this.db,
              realms,
              orgId: viewerRealm.orgId,
              dist,
              object: targetObj,
              scope: distScope,
              vis: distVis,
              sanitizedVisibleObjects: allVisObjs,
            });
            if (freshness.status === "hard_stale") {
              safeDist = {
                ...dist,
                narrativeMd: freshness.summaryLine ?? "已过时（需重新 settle）",
              };
            } else {
              safeDist = {
                ...dist,
                narrativeMd: sanitizeNarrativeForAgent(dist.narrativeMd),
              };
            }
          }
        }
        items.push(toDistillationItem(safeDist, ["id"], 1));
      }
      const stage1RecordsById = new Map<string, LedgerRecord>();
      const stage1SeabedById = new Map<string, SeabedEntry>();
      if (rec && vis.canSeeRecord(rec)) stage1RecordsById.set(rec.id, rec);
      if (sea && vis.canSeeSeabed(sea)) stage1SeabedById.set(sea.id, sea);
      annotateRecallPage(items, {
        recordsById: stage1RecordsById,
        seabedById: stage1SeabedById,
      });
      return {
        result: {
          viewerRealmId: query.viewerRealmId,
          items,
          totalMatched: items.length,
          omittedCount: 0,
          vectorUsed: false,
          message:
            items.length > 0
              ? `Resolved exact entry ${query.id}.`
              : emptyRecallMessage,
        },
        hasMore: false,
      };
    }

    // Stage 1b: Direct thingId timeline lookup (excludes secret in SQL + JS)
    if (query.thingId && !query.query) {
      const res = this.db.listRecords({
        realmIds: ledgerRealmIds,
        thingId: query.thingId,
        kinds: query.recordKinds,
        authorId: query.authorId,
        includeSuperseded,
        since: query.since,
        until: query.until,
        excludeSensitivities: ["secret"],
        limit,
        offset,
      });
      const visible = res.items.filter(
        (r) => r.sensitivity !== "secret" && vis.canSeeRecord(r),
      );
      const refsToPreload = collectRecordRefsForPreload(visible);
      vis.preloadRefs(refsToPreload);
      const items = annotateRecallPage(
        visible.map((r) => toRecordItem(r, ["id", "filter"], 1)),
        { recordsById: new Map(visible.map((r) => [r.id, r])) },
      );
      return {
        result: {
          viewerRealmId: query.viewerRealmId,
          items,
          totalMatched: res.total,
          omittedCount: Math.max(0, res.total - offset - items.length),
          vectorUsed: false,
          message:
            items.length > 0
              ? `Found ${res.total} ledger record(s) for thing ${query.thingId}.`
              : res.total > 0
                ? "No more results at this cursor."
                : emptyRecallMessage,
        },
        hasMore: items.length > 0 && offset + items.length < res.total,
      };
    }

    // Stage 2: Pure structured filter with exact SQL COUNT(*) (excludes secret, filters occurred_at)
    if (!query.query || !query.query.trim()) {
      const wantRecords =
        !query.seabedKinds || (query.recordKinds && query.recordKinds.length > 0);
      const wantSeabed =
        !query.recordKinds || (query.seabedKinds && query.seabedKinds.length > 0);

      const fetchWindow = offset + limit;
      let totalMatched = 0;
      const rawRecs: LedgerRecord[] = [];
      const rawSeas: SeabedEntry[] = [];

      if (wantRecords && ledgerRealmIds.length > 0) {
        const recRes = this.db.listRecords({
          realmIds: ledgerRealmIds,
          kinds: query.recordKinds,
          authorId: query.authorId,
          includeSuperseded,
          since: query.since,
          until: query.until,
          excludeSensitivities: ["secret"],
          limit: fetchWindow,
          offset: 0,
        });
        totalMatched += recRes.total;
        for (const r of recRes.items) {
          if (r.sensitivity !== "secret" && vis.canSeeRecord(r)) {
            rawRecs.push(r);
          }
        }
      }

      if (wantSeabed && seabedRealmIds.length > 0) {
        const seaRes = this.db.listSeabedEntries({
          realmIds: seabedRealmIds,
          kinds: query.seabedKinds,
          authorId: query.authorId,
          since: query.since,
          until: query.until,
          includeArchived: includeSuperseded,
          excludeSensitivities: ["secret"],
          limit: fetchWindow,
          offset: 0,
        });
        totalMatched += seaRes.total;
        for (const s of seaRes.items) {
          if (s.sensitivity !== "secret" && vis.canSeeSeabed(s)) {
            rawSeas.push(s);
          }
        }
      }

      const refsToPreload = collectRecordRefsForPreload(rawRecs);
      for (const s of rawSeas) {
        if (s.sourceRef) refsToPreload.push(s.sourceRef);
      }
      vis.preloadRefs(refsToPreload);

      const combined: RecallItem[] = [
        ...rawRecs.map((r) => toRecordItem(r, ["filter"], 1)),
        ...rawSeas.map((s) => toSeabedItem(s, ["filter"], 0.9)),
      ];
      if (sort === "recent") {
        combined.sort((a, b) =>
          compareRecentOrderKeys(makeRecentOrderKey(a), makeRecentOrderKey(b)),
        );
      } else {
        combined.sort(compareRecencyDesc);
      }
      const page = annotateRecallPage(combined.slice(offset, offset + limit), {
        recordsById: new Map(rawRecs.map((r) => [r.id, r])),
        seabedById: new Map(rawSeas.map((s) => [s.id, s])),
      });
      return {
        result: {
          viewerRealmId: query.viewerRealmId,
          items: page,
          totalMatched,
          omittedCount: Math.max(0, totalMatched - offset - page.length),
          vectorUsed: false,
          message:
            page.length > 0
              ? `Returned ${page.length} of ${totalMatched} filtered entries.`
              : totalMatched > 0
                ? "No more results at this cursor."
                : emptyRecallMessage,
        },
        hasMore: page.length > 0 && offset + page.length < totalMatched,
      };
    }

    // Stages 3 & 4: Comparable Staged FTS5 (Pass 1 AND + Pass 2 OR via unified fts_docs) + Vector + Strict Total-Order Lexicographic Rank
    const canTryAboutHistoricalFallback =
      sort !== "recent" &&
      !includeSuperseded &&
      offset === 0 &&
      historicalAllowedEntrySet !== null &&
      historicalAllowedEntrySet.size > 0;
    if (
      allowedEntrySet &&
      allowedEntrySet.size === 0 &&
      !canTryAboutHistoricalFallback
    ) {
      return {
        result: {
          viewerRealmId: query.viewerRealmId,
          items: [],
          totalMatched: 0,
          omittedCount: 0,
          vectorUsed: false,
          message: emptyRecallMessage,
        },
        hasMore: false,
      };
    }

    // Query-time visible `object_aliases` bridging (strictly inside caller-visible scope; max 3 resolved objects).
    const aliasMatchResult =
      precomputedAliasMatch ??
      (viewerRealm
        ? matchVisibleObjectAliasesInText({
            db: this.db,
            orgId: viewerRealm.orgId,
            readableLedgerIds: scope.readableLedgerIds,
            vis,
            rawText: query.query,
          })
        : { resolved: [], ambiguous: [], hints: [] });
    const aliasHints: SearchAliasHint[] = aliasMatchResult.hints;
    const aliasExpansions: SearchAliasExpansionInput[] =
      aliasMatchResult.resolved.map((r) => {
        const alternatives: string[] = [];
        const matchedCanonicalDirectly =
          r.alias.toLowerCase() === r.canonicalName.toLowerCase();
        if (r.canonicalNameUnique) {
          alternatives.push(r.canonicalName);
          // Only expand space-split normalized canonical name (e.g. `andy hu` for `andy-hu`)
          // when matched via a distinct explicit alias (e.g. `老胡`); when the user queried the
          // canonical identifier itself (e.g. `billing-center`), keep strict identifier boundaries
          // so `billing-center` NEVER degrades into loose `billing AND center` matching `billing-center-v2`.
          if (!matchedCanonicalDirectly) {
            const normCanonical = normalizeAlias(r.canonicalName);
            if (
              normCanonical &&
              normCanonical.toLowerCase() !== r.canonicalName.toLowerCase()
            ) {
              alternatives.push(normCanonical);
            }
          }
        }
        // Only expand unambiguous visible explicit aliases so an alias shared with another
        // visible object never pulls unrelated records into this concept.
        alternatives.push(...r.expandableOtherAliases);
        return {
          matchedAlias: r.alias,
          alternatives,
          objectId: r.objectId,
          objectRef: r.objectRef,
        };
      });

    const parsedQuery = parseSearchQuery(query.query, {
      extractDates: true,
      ...(aliasExpansions.length > 0 ? { aliasExpansions } : {}),
    });
    const concepts = parsedQuery.concepts;
    const dateConcepts = parsedQuery.dateConcepts ?? [];
    const hasDates = dateConcepts.length > 0;
    const isPureDateQuery = hasDates && concepts.length === 0;

    // Fixed offset-independent candidate window so cursor pagination traverses one deterministic
    // ranked snapshot with zero duplicates or skips between pages and single-shot queries.
    const candidateLimit = Math.max(SEARCH_CANDIDATE_POOL_CAP, limit);

    // Bounded object-linked candidate recall for uniquely resolved visible alias objects (max 3).
    // When > 200 matching entries exist, take the newest 200 strictly for additional recall,
    // flag resultsCapped, and mark the concept as capped (`atLeast: true`).
    // Scoring object-link credit is decoupled and resolved from real visible links across all
    // pooled candidates before `evaluateCandidate()`.
    const ALIAS_OBJECT_LINK_RECALL_CAP = 200;
    const aliasLinkedCandidates = new Map<
      string,
      "record" | "seabed"
    >();
    const aliasLinkedConceptIdxsByEntryId = new Map<string, Set<number>>();
    const aliasLinkedVisibleCountByConceptIdx = new Map<number, number>();
    const aliasLinkedRefsByConceptIdx = new Map<
      number,
      Array<{ itemId: string; sourceType: "record" | "seabed" }>
    >();
    const aliasLinkedCappedByConceptIdx = new Set<number>();
    const aliasConceptIdxsByObjectId = new Map<string, number[]>();
    let aliasLinkedCapped = false;
    if (viewerRealm && concepts.length > 0) {
      for (let i = 0; i < concepts.length; i += 1) {
        const c = concepts[i]!;
        if (!c.aliasObjectId) continue;
        const objConceptList =
          aliasConceptIdxsByObjectId.get(c.aliasObjectId) ?? [];
        objConceptList.push(i);
        aliasConceptIdxsByObjectId.set(c.aliasObjectId, objConceptList);
        const linkedRefs = this.db.listVisibleLinkedEntryRefsForObject({
          orgId: viewerRealm.orgId,
          objectId: c.aliasObjectId,
          ledgerRealmIds,
          seabedRealmIds,
          includeSuperseded,
          recordKinds: query.recordKinds,
          seabedKinds: query.seabedKinds,
          since: query.since,
          until: query.until,
          allowedEntryIds: query.allowedEntryIds,
          limit: ALIAS_OBJECT_LINK_RECALL_CAP + 1,
        });
        if (linkedRefs.length === 0) continue;
        const capped = linkedRefs.length > ALIAS_OBJECT_LINK_RECALL_CAP;
        const selectedRefs = capped
          ? linkedRefs.slice(0, ALIAS_OBJECT_LINK_RECALL_CAP)
          : linkedRefs;
        if (capped) {
          aliasLinkedCappedByConceptIdx.add(i);
          aliasLinkedCapped = true;
        }
        aliasLinkedVisibleCountByConceptIdx.set(i, selectedRefs.length);
        aliasLinkedRefsByConceptIdx.set(i, selectedRefs);
        for (const ref of selectedRefs) {
          if (!aliasLinkedCandidates.has(ref.itemId)) {
            aliasLinkedCandidates.set(ref.itemId, ref.sourceType);
          }
          let conceptSet = aliasLinkedConceptIdxsByEntryId.get(ref.itemId);
          if (!conceptSet) {
            conceptSet = new Set<number>();
            aliasLinkedConceptIdxsByEntryId.set(ref.itemId, conceptSet);
          }
          conceptSet.add(i);
        }
      }
    }

    // Pre-filter invisible distillations (full-layer source closure) BEFORE SQL term stats,
    // FTS candidate pools, vector search, counts, and resultsCapped so hidden distillations
    // can NEVER leak through IDF, absentTerms, sqlTotal, or cap signals.
    let excludedDistillationIds: string[] | undefined;
    if (
      ledgerRealmIds.length > 0 &&
      !query.recordKinds &&
      !query.seabedKinds
    ) {
      const searchableDists =
        this.db.listSearchableDistillationsByRealms(ledgerRealmIds);
      if (searchableDists.length > 0) {
        distVis.preloadRefVisibilityMeta(
          collectDistillationRefsForPreload(searchableDists),
        );
        const hiddenDistIds = searchableDists
          .filter((d) => !canSeeScopedDistillation(d))
          .map((d) => d.id);
        if (hiddenDistIds.length > 0) {
          excludedDistillationIds = hiddenDistIds;
        }
      }
    }

    // Compute visible-scoped N_vis & df_vis (strictly inside caller's authorized scope: zero sibling oracle!)
    const aliasStatsKey = (conceptIdx: number): string =>
      `__alias_concept_${conceptIdx}`;
    const visibleStatsTerms: Array<{ key: string; ftsExpr: string }> = [];
    for (let i = 0; i < concepts.length; i += 1) {
      const c = concepts[i]!;
      if (c.aliasVariants && c.aliasVariants.length > 0) {
        visibleStatsTerms.push({
          key: aliasStatsKey(i),
          ftsExpr: c.ftsGroupExpr,
        });
      } else if (c.isCjk) {
        for (const t of c.terms) {
          visibleStatsTerms.push({ key: t, ftsExpr: formatCjkFtsTerm(t) });
        }
      } else {
        visibleStatsTerms.push({ key: c.raw, ftsExpr: c.ftsGroupExpr });
      }
    }
    const visibleTermStats =
      concepts.length > 0 &&
      (ledgerRealmIds.length > 0 || seabedRealmIds.length > 0)
        ? this.db.computeVisibleTermStats({
            orgId: viewerRealm?.orgId,
            ledgerRealmIds,
            seabedRealmIds,
            includeSuperseded,
            terms: visibleStatsTerms,
            recordKinds: query.recordKinds,
            seabedKinds: query.seabedKinds,
            since: query.since,
            until: query.until,
            allowedEntryIds: query.allowedEntryIds,
            excludedItemIds: excludedDistillationIds,
          })
        : { totalDocs: 0, termDf: new Map<string, number>() };

    const totalVisibleDocs = visibleTermStats.totalDocs;
    const idfOf = (df: number): number =>
      1 + Math.log((totalVisibleDocs + 1) / (df + 1));
    const rareIdentifierFloor = idfOf(1);
    const useCoh = query.disableCoh !== true;
    const termWeights = new Map<string, number>();
    const cjkSeamNoiseByTerm = new Map<string, boolean>();

    for (let i = 0; i < concepts.length; i += 1) {
      const c = concepts[i]!;
      if (c.aliasVariants && c.aliasVariants.length > 0) {
        const df = Math.max(
          visibleTermStats.termDf.get(aliasStatsKey(i)) ?? 0,
          aliasLinkedVisibleCountByConceptIdx.get(i) ?? 0,
        );
        termWeights.set(c.raw, idfOf(df));
      } else if (c.isCjk) {
        if (useCoh && c.cjkRuns && c.cjkRuns.length > 0) {
          for (const run of c.cjkRuns) {
            const runChars = Array.from(run);
            if (runChars.length <= 2) {
              const df = visibleTermStats.termDf.get(run) ?? 0;
              const w = idfOf(df);
              const prev = termWeights.get(run);
              if (prev === undefined || w > prev) termWeights.set(run, w);
              cjkSeamNoiseByTerm.set(run, false);
            } else {
              const runBigrams: string[] = [];
              for (let j = 0; j <= runChars.length - 2; j += 1) {
                runBigrams.push(`${runChars[j]!}${runChars[j + 1]!}`);
              }
              for (let j = 0; j < runBigrams.length; j += 1) {
                const bg = runBigrams[j]!;
                const df = visibleTermStats.termDf.get(bg) ?? 0;
                let coh = 1.0;
                let isZeroDfInternalSeam = false;
                let isLowDfCrossBoundaryNoise = false;
                if (j > 0 && j < runBigrams.length - 1) {
                  const dfPrev =
                    visibleTermStats.termDf.get(runBigrams[j - 1]!) ?? 0;
                  const dfNext =
                    visibleTermStats.termDf.get(runBigrams[j + 1]!) ?? 0;
                  if (dfPrev > 0 && dfNext > 0) {
                    if (df === 0) {
                      // Internal df=0 seam bigram flanked on both sides by present bigrams
                      // (e.g. `得缓`, `存还`): exclude from scoring/coverage denominator while
                      // keeping absentTerms/matchedTerms truthful and genuinely absent terms intact.
                      isZeroDfInternalSeam = true;
                    } else {
                      const minNeighborDf = Math.min(dfPrev, dfNext);
                      if (df <= 5 && df * 4 < minNeighborDf) {
                        isLowDfCrossBoundaryNoise = true;
                      }
                      coh = Math.max(
                        0.25,
                        Math.min(1, (df + 1) / (minNeighborDf + 1)),
                      );
                    }
                  }
                }
                const prevSeam = cjkSeamNoiseByTerm.get(bg);
                cjkSeamNoiseByTerm.set(
                  bg,
                  (prevSeam ?? true) && isLowDfCrossBoundaryNoise,
                );
                const w = isZeroDfInternalSeam ? 0 : idfOf(df) * coh;
                const prev = termWeights.get(bg);
                if (prev === undefined || w > prev) termWeights.set(bg, w);
              }
            }
          }
        }
        for (const t of c.terms) {
          if (!termWeights.has(t)) {
            const df = visibleTermStats.termDf.get(t) ?? 0;
            termWeights.set(t, idfOf(df));
          }
        }
      } else {
        const df = visibleTermStats.termDf.get(c.raw) ?? 0;
        termWeights.set(c.raw, idfOf(df));
      }
    }

    const conceptWeights = new Float64Array(concepts.length);
    let lexicalConceptWeightSum = 0;
    for (let i = 0; i < concepts.length; i += 1) {
      const c = concepts[i]!;
      let cw = 1;
      if (c.aliasVariants && c.aliasVariants.length > 0) {
        cw = c.isIdentifier
          ? Math.max(termWeights.get(c.raw) ?? 1, rareIdentifierFloor)
          : (termWeights.get(c.raw) ?? 1);
      } else if (c.isCjk) {
        let maxW = 0;
        for (const t of c.terms) {
          const w = termWeights.get(t) ?? 1;
          if (w > maxW) maxW = w;
        }
        cw = maxW > 0 ? maxW : 1;
      } else if (c.isIdentifier) {
        cw = Math.max(termWeights.get(c.raw) ?? 1, rareIdentifierFloor);
      } else {
        cw = termWeights.get(c.raw) ?? 1;
      }
      conceptWeights[i] = cw;
      lexicalConceptWeightSum += cw;
    }
    const dateConceptWeight =
      concepts.length > 0 ? lexicalConceptWeightSum / concepts.length : 1.0;
    const totalQueryWeight =
      lexicalConceptWeightSum + dateConcepts.length * dateConceptWeight;

    const pass1Map = new Map<
      string,
      { sourceType: "record" | "seabed" | "distillation"; rank: number }
    >();
    const pass2Map = new Map<
      string,
      { sourceType: "record" | "seabed" | "distillation"; rank: number }
    >();
    const dateWindowMap = new Map<
      string,
      { sourceType: "record" | "seabed" | "distillation" }
    >();

    let sqlTotal = 0;
    let ftsCapped = false;

    const dateWindows = hasDates ? dateConcepts.map((d) => d.window) : [];
    const combinedDateLiteralExpr = hasDates
      ? dateConcepts.length === 1
        ? dateConcepts[0]!.ftsLiteralExpr
        : dateConcepts.map((d) => `(${d.ftsLiteralExpr})`).join(" OR ")
      : null;

    let vectorUsed = false;
    let vectorCapped = false;
    const vecThresholds = resolveHybridCosineThresholds();
    const embedderModel = this.embedder.modelId?.trim() || "default";
    const vecMap = new Map<
      string,
      { sourceType: "record" | "seabed" | "distillation"; cosine: number }
    >();
    const candidateSourceMap = new Map<
      string,
      "record" | "seabed" | "distillation"
    >();
    let hydratedRecords = new Map<string, LedgerRecord>();
    let hydratedSeabed = new Map<string, SeabedEntry>();
    let hydratedDists = new Map<string, Distillation>();
    const hydratedAttachmentsMeta = new Map<string, EntryAttachmentRecord[]>();
    let hydratedAttachmentsIncludeBodies = false;
    const preloadedEntryObjMap = new Map<string, string[]>();
    const preloadedEntryObjFetched = new Set<string>();

    let recentSqlRows: FtsRecentMatch[] = [];

    if (sort === "recent") {
      // Explicit recency retrieval: single-pass global recency SQL prefix, skipping vector stage completely.
      if (isPureDateQuery) {
        const windowRes = this.db.searchFtsRecent({
          dateWindows,
          ledgerRealmIds,
          seabedRealmIds,
          includeSuperseded,
          recordKinds: query.recordKinds,
          seabedKinds: query.seabedKinds,
          authorId: query.authorId,
          thingId: query.thingId,
          since: query.since,
          until: query.until,
          allowedEntryIds: query.allowedEntryIds,
          excludedItemIds: excludedDistillationIds,
          limit: RECENT_SQL_SCAN_CAP,
        });
        const literalRes = combinedDateLiteralExpr
          ? this.db.searchFtsRecent({
              ftsExpression: combinedDateLiteralExpr,
              ledgerRealmIds,
              seabedRealmIds,
              includeSuperseded,
              recordKinds: query.recordKinds,
              seabedKinds: query.seabedKinds,
              authorId: query.authorId,
              thingId: query.thingId,
              since: query.since,
              until: query.until,
              allowedEntryIds: query.allowedEntryIds,
              excludedItemIds: excludedDistillationIds,
              limit: RECENT_SQL_SCAN_CAP,
            })
          : { rows: [], total: 0 };

        const windowCapped = windowRes.total > windowRes.rows.length;
        const literalCapped = literalRes.total > literalRes.rows.length;
        let watermark: RecentOrderKey | null = null;
        if (windowCapped && windowRes.rows.length > 0) {
          const tail = windowRes.rows[windowRes.rows.length - 1]!;
          watermark = makeRecentOrderKey({
            occurredAt: tail.occurredAt,
            createdAt: tail.createdAt,
            id: tail.itemId,
          });
        }
        if (literalCapped && literalRes.rows.length > 0) {
          const tail = literalRes.rows[literalRes.rows.length - 1]!;
          const litKey = makeRecentOrderKey({
            occurredAt: tail.occurredAt,
            createdAt: tail.createdAt,
            id: tail.itemId,
          });
          if (!watermark || compareRecentOrderKeys(litKey, watermark) < 0) {
            watermark = litKey;
          }
        }

        const mergedById = new Map<string, FtsRecentMatch>();
        for (const m of windowRes.rows) {
          dateWindowMap.set(m.itemId, { sourceType: m.sourceType });
          mergedById.set(m.itemId, m);
        }
        for (const m of literalRes.rows) {
          pass1Map.set(m.itemId, { sourceType: m.sourceType, rank: m.rank });
          if (!mergedById.has(m.itemId)) {
            mergedById.set(m.itemId, m);
          }
        }

        let merged = Array.from(mergedById.values());
        if (watermark) {
          merged = merged.filter((m) => {
            const key = makeRecentOrderKey({
              occurredAt: m.occurredAt,
              createdAt: m.createdAt,
              id: m.itemId,
            });
            return compareRecentOrderKeys(key, watermark!) <= 0;
          });
        }
        merged.sort((a, b) =>
          compareRecentOrderKeys(
            makeRecentOrderKey({
              occurredAt: a.occurredAt,
              createdAt: a.createdAt,
              id: a.itemId,
            }),
            makeRecentOrderKey({
              occurredAt: b.occurredAt,
              createdAt: b.createdAt,
              id: b.itemId,
            }),
          ),
        );

        let overlapCount = 0;
        if (
          windowRes.total > 0 &&
          literalRes.total > 0 &&
          combinedDateLiteralExpr
        ) {
          if (!windowCapped && !literalCapped) {
            for (const id of dateWindowMap.keys()) {
              if (pass1Map.has(id)) overlapCount += 1;
            }
          } else {
            overlapCount = this.db.searchFtsRecent({
              ftsExpression: combinedDateLiteralExpr,
              dateWindows,
              ledgerRealmIds,
              seabedRealmIds,
              includeSuperseded,
              recordKinds: query.recordKinds,
              seabedKinds: query.seabedKinds,
              authorId: query.authorId,
              thingId: query.thingId,
              since: query.since,
              until: query.until,
              allowedEntryIds: query.allowedEntryIds,
              excludedItemIds: excludedDistillationIds,
              limit: 1,
            }).total;
          }
        }
        sqlTotal = Math.max(0, windowRes.total + literalRes.total - overlapCount);
        if (merged.length > RECENT_SQL_SCAN_CAP) {
          recentSqlRows = merged.slice(0, RECENT_SQL_SCAN_CAP);
          ftsCapped = true;
        } else {
          recentSqlRows = merged;
          ftsCapped = windowCapped || literalCapped;
        }
      } else {
        const recentExpr =
          parsedQuery.ftsOrExpression ?? parsedQuery.ftsAndExpression;
        if (recentExpr) {
          const recentRes = this.db.searchFtsRecent({
            ftsExpression: recentExpr,
            ledgerRealmIds,
            seabedRealmIds,
            includeSuperseded,
            recordKinds: query.recordKinds,
            seabedKinds: query.seabedKinds,
            authorId: query.authorId,
            thingId: query.thingId,
            since: query.since,
            until: query.until,
            allowedEntryIds: query.allowedEntryIds,
            excludedItemIds: excludedDistillationIds,
            limit: RECENT_SQL_SCAN_CAP,
          });
          recentSqlRows = recentRes.rows;
          sqlTotal = recentRes.total;
          ftsCapped = recentRes.total > recentRes.rows.length;

          const usePass1 =
            !parsedQuery.ftsOrExpression ||
            parsedQuery.ftsOrExpression === parsedQuery.ftsAndExpression ||
            `(${parsedQuery.ftsOrExpression})` === parsedQuery.ftsAndExpression;
          const targetMap = usePass1 ? pass1Map : pass2Map;
          for (const m of recentRes.rows) {
            targetMap.set(m.itemId, { sourceType: m.sourceType, rank: m.rank });
          }
        }
        if (aliasLinkedCandidates.size > 0) {
          const existingRecentIds = new Set(recentSqlRows.map((r) => r.itemId));
          const extraRecIds: string[] = [];
          const extraSeaIds: string[] = [];
          for (const [eid, st] of aliasLinkedCandidates.entries()) {
            if (existingRecentIds.has(eid)) continue;
            if (st === "record") extraRecIds.push(eid);
            else extraSeaIds.push(eid);
          }
          const extraRows: FtsRecentMatch[] = [];
          if (extraRecIds.length > 0) {
            for (const r of this.db.getRecordsByIds(extraRecIds)) {
              extraRows.push({
                itemId: r.id,
                sourceType: "record",
                realmId: r.realmId,
                status: r.status,
                rank: 0,
                occurredAt: r.occurredAt,
                createdAt: r.createdAt,
              });
            }
          }
          if (extraSeaIds.length > 0) {
            for (const s of this.db.getSeabedEntriesByIds(extraSeaIds)) {
              extraRows.push({
                itemId: s.id,
                sourceType: "seabed",
                realmId: s.realmId,
                status: s.archivedAt ? "archived" : "evidence",
                rank: 0,
                occurredAt: s.occurredAt,
                createdAt: s.createdAt,
              });
            }
          }
          if (extraRows.length > 0) {
            const combinedRecent = [...recentSqlRows, ...extraRows];
            combinedRecent.sort((a, b) =>
              compareRecentOrderKeys(
                makeRecentOrderKey({
                  occurredAt: a.occurredAt,
                  createdAt: a.createdAt,
                  id: a.itemId,
                }),
                makeRecentOrderKey({
                  occurredAt: b.occurredAt,
                  createdAt: b.createdAt,
                  id: b.itemId,
                }),
              ),
            );
            sqlTotal += extraRows.length;
            if (combinedRecent.length > RECENT_SQL_SCAN_CAP) {
              recentSqlRows = combinedRecent.slice(0, RECENT_SQL_SCAN_CAP);
              ftsCapped = true;
            } else {
              recentSqlRows = combinedRecent;
            }
          }
        }
      }
    } else {
      if (isPureDateQuery) {
      // Pure date-only query: union structured occurred_at ±1 day window WITH literal date phrase FTS
      const windowRes = this.db.listEntriesByDateWindow({
        dateWindows,
        ledgerRealmIds,
        seabedRealmIds,
        includeSuperseded,
        recordKinds: query.recordKinds,
        seabedKinds: query.seabedKinds,
        since: query.since,
        until: query.until,
        allowedEntryIds: query.allowedEntryIds,
        excludedItemIds: excludedDistillationIds,
        perBucketLimit: candidateLimit,
      });
      for (const m of windowRes.rows) {
        dateWindowMap.set(m.itemId, { sourceType: m.sourceType });
      }

      const literalRes = combinedDateLiteralExpr
        ? this.db.searchFtsUnified({
            ftsExpression: combinedDateLiteralExpr,
            ledgerRealmIds,
            seabedRealmIds,
            includeSuperseded,
            recordKinds: query.recordKinds,
            seabedKinds: query.seabedKinds,
            since: query.since,
            until: query.until,
            allowedEntryIds: query.allowedEntryIds,
            excludedItemIds: excludedDistillationIds,
            perBucketLimit: candidateLimit,
          })
        : { rows: [], total: 0, ledgerCount: 0, seabedCount: 0 };
      for (const m of literalRes.rows) {
        pass1Map.set(m.itemId, { sourceType: m.sourceType, rank: m.rank });
      }

      // Deduplicate overlap in totalMatched via inclusion-exclusion (exact even above perBucketLimit)
      let overlapCount = 0;
      if (windowRes.total > 0 && literalRes.total > 0 && combinedDateLiteralExpr) {
        if (
          windowRes.total === windowRes.rows.length &&
          literalRes.total === literalRes.rows.length
        ) {
          for (const id of dateWindowMap.keys()) {
            if (pass1Map.has(id)) overlapCount += 1;
          }
        } else {
          overlapCount = this.db.searchFtsUnified({
            ftsExpression: combinedDateLiteralExpr,
            dateWindows,
            ledgerRealmIds,
            seabedRealmIds,
            includeSuperseded,
            recordKinds: query.recordKinds,
            seabedKinds: query.seabedKinds,
            since: query.since,
            until: query.until,
            allowedEntryIds: query.allowedEntryIds,
            excludedItemIds: excludedDistillationIds,
            perBucketLimit: 1,
          }).total;
        }
      }
      sqlTotal = Math.max(0, windowRes.total + literalRes.total - overlapCount);
      ftsCapped =
        windowRes.total > windowRes.rows.length ||
        literalRes.total > literalRes.rows.length;
    } else {
      // Pass 1: All-concept AND (single unified SQL statement over fts_index + fts_docs)
      const pass1Res = parsedQuery.ftsAndExpression
        ? this.db.searchFtsUnified({
            ftsExpression: parsedQuery.ftsAndExpression,
            ledgerRealmIds,
            seabedRealmIds,
            includeSuperseded,
            recordKinds: query.recordKinds,
            seabedKinds: query.seabedKinds,
            since: query.since,
            until: query.until,
            allowedEntryIds: query.allowedEntryIds,
            excludedItemIds: excludedDistillationIds,
            perBucketLimit: candidateLimit,
          })
        : { rows: [], total: 0, ledgerCount: 0, seabedCount: 0 };
      for (const m of pass1Res.rows) {
        pass1Map.set(m.itemId, { sourceType: m.sourceType, rank: m.rank });
      }

      // Pass 2: Broad partial OR (only run separately when semantically distinct from Pass 1;
      // single-concept multi-bigram CJK expressions differ only by outer parentheses).
      const hasDistinctPass2 =
        parsedQuery.ftsOrExpression !== null &&
        parsedQuery.ftsOrExpression !== parsedQuery.ftsAndExpression &&
        `(${parsedQuery.ftsOrExpression})` !== parsedQuery.ftsAndExpression;
      const pass2Res =
        hasDistinctPass2 && parsedQuery.ftsOrExpression
          ? this.db.searchFtsUnified({
              ftsExpression: parsedQuery.ftsOrExpression,
              ledgerRealmIds,
              seabedRealmIds,
              includeSuperseded,
              recordKinds: query.recordKinds,
              seabedKinds: query.seabedKinds,
              since: query.since,
              until: query.until,
              allowedEntryIds: query.allowedEntryIds,
              excludedItemIds: excludedDistillationIds,
              perBucketLimit: candidateLimit,
            })
          : pass1Res;
      if (hasDistinctPass2) {
        for (const m of pass2Res.rows) {
          pass2Map.set(m.itemId, { sourceType: m.sourceType, rank: m.rank });
        }
      }

      // Mixed query with date concepts: run supplemental Date-Window Pass AND Literal-Date Pass,
      // merging insert-if-absent so Pass 2's BM25 rank is never overwritten.
      if (hasDates && parsedQuery.ftsOrExpression) {
        const dateTargetMap = hasDistinctPass2 ? pass2Map : pass1Map;
        const dateWindowFtsRes = this.db.searchFtsUnified({
          ftsExpression: parsedQuery.ftsOrExpression,
          dateWindows,
          ledgerRealmIds,
          seabedRealmIds,
          includeSuperseded,
          recordKinds: query.recordKinds,
          seabedKinds: query.seabedKinds,
          since: query.since,
          until: query.until,
          allowedEntryIds: query.allowedEntryIds,
          excludedItemIds: excludedDistillationIds,
          perBucketLimit: candidateLimit,
        });
        for (const m of dateWindowFtsRes.rows) {
          if (!dateTargetMap.has(m.itemId)) {
            dateTargetMap.set(m.itemId, {
              sourceType: m.sourceType,
              rank: m.rank,
            });
          }
        }

        if (combinedDateLiteralExpr) {
          const dateLiteralFtsRes = this.db.searchFtsUnified({
            ftsExpression: `(${parsedQuery.ftsOrExpression}) AND (${combinedDateLiteralExpr})`,
            ledgerRealmIds,
            seabedRealmIds,
            includeSuperseded,
            recordKinds: query.recordKinds,
            seabedKinds: query.seabedKinds,
            since: query.since,
            until: query.until,
            allowedEntryIds: query.allowedEntryIds,
            excludedItemIds: excludedDistillationIds,
            perBucketLimit: candidateLimit,
          });
          for (const m of dateLiteralFtsRes.rows) {
            if (!dateTargetMap.has(m.itemId)) {
              dateTargetMap.set(m.itemId, {
                sourceType: m.sourceType,
                rank: m.rank,
              });
            }
          }
        }
      }

      // Exact SQL total from Pass 2 (OR) when Pass 2 executes, else from Pass 1
      sqlTotal = pass2Res.total;
      const pass1Capped = pass1Res.total > pass1Res.rows.length;
      const pass2Capped = hasDistinctPass2 && pass2Res.total > pass2Res.rows.length;
      ftsCapped = pass1Capped || pass2Capped;

      // Visible title-match supplement pass (strictly zero global bm25; deterministic visible-only ordering):
      // preserves top title hits on large corpora when Pass 1 AND or Pass 2 OR exceeds `perBucketLimit`
      // (at most 1 bounded SQL query when capped; 0 when uncapped).
      const titleBaseExpr = pass1Capped
        ? parsedQuery.ftsAndExpression
        : pass2Capped
          ? parsedQuery.ftsOrExpression
          : null;
      if (titleBaseExpr) {
        const titleTargetMap = pass1Capped ? pass1Map : pass2Map;
        const titleRes = this.db.searchFtsUnified({
          ftsExpression: `{title} : (${titleBaseExpr})`,
          ledgerRealmIds,
          seabedRealmIds,
          includeSuperseded,
          recordKinds: query.recordKinds,
          seabedKinds: query.seabedKinds,
          since: query.since,
          until: query.until,
          allowedEntryIds: query.allowedEntryIds,
          excludedItemIds: excludedDistillationIds,
          perBucketLimit: candidateLimit,
        });
        for (const m of titleRes.rows) {
          if (!titleTargetMap.has(m.itemId)) {
            titleTargetMap.set(m.itemId, { sourceType: m.sourceType, rank: m.rank });
          }
        }
      }

      // Authoritative supplement pool: when FTS was capped and caller did not pass an explicit
      // kind filter, run one bounded rule/decision pass with the same FTS expression so low-TF
      // normative rules/decisions are not truncated out before JS ranking (zero extra queries when uncapped).
      if (
        ftsCapped &&
        !query.recordKinds &&
        !query.seabedKinds &&
        ledgerRealmIds.length > 0
      ) {
        const authExpr = pass1Capped
          ? parsedQuery.ftsAndExpression
          : parsedQuery.ftsOrExpression;
        const authTargetMap = pass1Capped
          ? pass1Map
          : hasDistinctPass2
            ? pass2Map
            : pass1Map;
        if (authExpr) {
          const authRes = this.db.searchFtsUnified({
            ftsExpression: authExpr,
            ledgerRealmIds,
            seabedRealmIds: [],
            includeSuperseded,
            recordKinds: ["rule", "decision"],
            since: query.since,
            until: query.until,
            allowedEntryIds: query.allowedEntryIds,
            excludedItemIds: excludedDistillationIds,
            perBucketLimit: candidateLimit,
          });
          const candidateNewIds = authRes.rows
            .filter((m) => !authTargetMap.has(m.itemId))
            .map((m) => m.itemId);
          const candidateRecById =
            candidateNewIds.length > 0
              ? new Map(
                  this.db.getRecordsByIds(candidateNewIds).map((r) => [r.id, r]),
                )
              : new Map<string, LedgerRecord>();
          for (const m of authRes.rows) {
            if (!authTargetMap.has(m.itemId)) {
              const rec = candidateRecById.get(m.itemId);
              if (rec && isMethodologyRule(rec)) continue;
              authTargetMap.set(m.itemId, {
                sourceType: m.sourceType,
                rank: m.rank,
              });
            }
          }
        }
      }

      // Visible-scope candidate pool protection whenever the broadest FTS pass was truncated
      // (covers BOTH multi-concept Pass 2 OR and single-concept contiguous CJK Pass 1):
      //   A1/B. Shared-budget (<= 128 global unique IDs) 2-round rare-term protection (0 < df <= 32)
      //   A2. Selective non-CJK intersection & title rescue when Pass 1 did not fill the cap
      //   C. Contiguous CJK full-FTS phrase protection when no bigram in a run was protected
      //   D. Retained mid-frequency supplement (32 < df <= rareCeiling)
      const broadestRes = hasDistinctPass2 ? pass2Res : pass1Res;
      const broadestCapped =
        broadestRes.total > broadestRes.rows.length || pass1Capped;
      if (broadestCapped && concepts.length > 0) {
        const supplementTargetMap = hasDistinctPass2 ? pass2Map : pass1Map;
        const mergeSupplement = (
          ftsExpression: string,
          perBucketLimit: number,
        ): {
          total: number;
          rows: Array<{
            itemId: string;
            sourceType: "record" | "seabed" | "distillation";
            rank: number;
          }>;
          fetchedIds: string[];
        } => {
          const res = this.db.searchFtsUnified({
            ftsExpression,
            ledgerRealmIds,
            seabedRealmIds,
            includeSuperseded,
            recordKinds: query.recordKinds,
            seabedKinds: query.seabedKinds,
            since: query.since,
            until: query.until,
            allowedEntryIds: query.allowedEntryIds,
            excludedItemIds: excludedDistillationIds,
            perBucketLimit,
          });
          const fetchedIds: string[] = [];
          for (const m of res.rows) {
            fetchedIds.push(m.itemId);
            if (!supplementTargetMap.has(m.itemId)) {
              supplementTargetMap.set(m.itemId, {
                sourceType: m.sourceType,
                rank: m.rank,
              });
            }
          }
          return { total: res.total, rows: res.rows, fetchedIds };
        };

        interface SupplementTerm {
          key: string;
          ftsExpr: string;
          df: number;
          isSeamNoise: boolean;
          isCjk: boolean;
        }

        const visibleNonCjk: SupplementTerm[] = [];
        const seenNonCjk = new Set<string>();
        const visibleCjk: SupplementTerm[] = [];
        const seenCjk = new Set<string>();

        for (let i = 0; i < concepts.length; i += 1) {
          const c = concepts[i]!;
          if (c.aliasVariants && c.aliasVariants.length > 0) {
            const key = aliasStatsKey(i);
            if (!seenNonCjk.has(key)) {
              seenNonCjk.add(key);
              const df = visibleTermStats.termDf.get(key) ?? 0;
              if (df > 0) {
                visibleNonCjk.push({
                  key,
                  ftsExpr: c.ftsGroupExpr,
                  df,
                  isSeamNoise: false,
                  isCjk: false,
                });
              }
            }
          } else if (c.isCjk) {
            for (const t of c.terms) {
              if (seenCjk.has(t)) continue;
              seenCjk.add(t);
              const df = visibleTermStats.termDf.get(t) ?? 0;
              if (df > 0) {
                visibleCjk.push({
                  key: t,
                  ftsExpr: formatCjkFtsTerm(t),
                  df,
                  isSeamNoise: cjkSeamNoiseByTerm.get(t) === true,
                  isCjk: true,
                });
              }
            }
          } else {
            const key = c.raw;
            if (!seenNonCjk.has(key)) {
              seenNonCjk.add(key);
              const df = visibleTermStats.termDf.get(key) ?? 0;
              if (df > 0) {
                visibleNonCjk.push({
                  key,
                  ftsExpr: c.ftsGroupExpr,
                  df,
                  isSeamNoise: false,
                  isCjk: false,
                });
              }
            }
          }
        }

        const sortByDfAsc = (a: SupplementTerm, b: SupplementTerm): number =>
          a.df - b.df || a.key.localeCompare(b.key);
        visibleNonCjk.sort(sortByDfAsc);
        visibleCjk.sort(sortByDfAsc);

        const RARE_DF_CAP = 32;
        const RARE_ROW_BUDGET = 128;
        const RARE_TERM_CAP = 32;
        const fullyProtectedKeys = new Set<string>();
        const protectedCjkKeys = new Set<string>();
        const markFullyProtected = (t: SupplementTerm): void => {
          fullyProtectedKeys.add(t.key);
          if (t.isCjk) {
            protectedCjkKeys.add(t.key);
          }
        };

        // Unified 2-round actual-unique-ID rare-term protection with a strict shared
        // global unique-ID cap <= 128 across non-CJK (A1) and CJK (B).
        // Round 1 packs clean rare terms (`df <= 32`, sorted by `df ASC, non-CJK first`);
        // Round 2 (at most 1 extra SQL) recovers unused unique-ID budget for remaining
        // unpacked clean rare terms first, then seam-flagged terms if budget still remains.
        const sortRarePriority = (
          a: SupplementTerm,
          b: SupplementTerm,
        ): number =>
          a.df - b.df ||
          (a.isCjk ? 1 : 0) - (b.isCjk ? 1 : 0) ||
          compareByteOrder(a.key, b.key);
        const rareCleanAll = [...visibleNonCjk, ...visibleCjk]
          .filter((t) => t.df > 0 && t.df <= RARE_DF_CAP && !t.isSeamNoise)
          .sort(sortRarePriority);
        const rareSeamAll = visibleCjk
          .filter((t) => t.df > 0 && t.df <= RARE_DF_CAP && t.isSeamNoise)
          .sort(sortRarePriority);
        const packRareWithBudget = (
          candidates: SupplementTerm[],
          rowBudget: number,
          termCap: number,
          excludeKeys: ReadonlySet<string>,
        ): SupplementTerm[] => {
          if (rowBudget <= 0 || termCap <= 0) return [];
          const picked: SupplementTerm[] = [];
          let budgetUsed = 0;
          for (const t of candidates) {
            if (excludeKeys.has(t.key)) continue;
            if (t.df <= 0 || t.df > RARE_DF_CAP) continue;
            if (picked.length >= termCap) break;
            if (budgetUsed + t.df > rowBudget) continue;
            picked.push(t);
            budgetUsed += t.df;
            if (budgetUsed >= rowBudget) break;
          }
          return picked;
        };

        const packedRareKeys = new Set<string>();
        const rareGlobalUniqueIds = new Set<string>();
        const round1Pool =
          rareCleanAll.length > 0 ? rareCleanAll : rareSeamAll;
        const round1Picked = packRareWithBudget(
          round1Pool,
          RARE_ROW_BUDGET,
          RARE_TERM_CAP,
          packedRareKeys,
        );
        if (round1Picked.length > 0) {
          const expr1 = round1Picked.map((t) => `(${t.ftsExpr})`).join(" OR ");
          const res1 = mergeSupplement(expr1, RARE_ROW_BUDGET);
          for (const id of res1.fetchedIds) rareGlobalUniqueIds.add(id);
          for (const t of round1Picked) {
            packedRareKeys.add(t.key);
            if (res1.total <= res1.rows.length) {
              markFullyProtected(t);
            }
          }
        }

        const remainingRareBudget = RARE_ROW_BUDGET - rareGlobalUniqueIds.size;
        if (remainingRareBudget > 0) {
          const round2Pool = [...rareCleanAll, ...rareSeamAll];
          const round2Picked = packRareWithBudget(
            round2Pool,
            remainingRareBudget,
            RARE_TERM_CAP,
            packedRareKeys,
          );
          if (round2Picked.length > 0) {
            const expr2 = round2Picked.map((t) => `(${t.ftsExpr})`).join(" OR ");
            const res2 = mergeSupplement(expr2, remainingRareBudget);
            for (const id of res2.fetchedIds) rareGlobalUniqueIds.add(id);
            for (const t of round2Picked) {
              packedRareKeys.add(t.key);
              if (res2.total <= res2.rows.length) {
                markFullyProtected(t);
              }
            }
          }
        }

        // A2. When Pass 2 OR was truncated and Pass 1 AND did not fill the cap
        // (typical mixed colloquial Chinese + identifiers where noisy spoken clauses
        // over-constrain Pass 1 AND even when pass1.total > 0), rescue selective
        // intersections (`Superset AND nicky_ye`, `OAuth AND client`, `404 AND 403`,
        // `Agent AND (队模 OR ...)`) and non-CJK title hits (`{title} : "Monta"`).
        if (!pass1Capped && visibleNonCjk.length > 0) {
          if (visibleNonCjk.length >= 2) {
            const t0 = visibleNonCjk[0]!;
            const t1 = visibleNonCjk[1]!;
            if (
              !fullyProtectedKeys.has(t0.key) ||
              !fullyProtectedKeys.has(t1.key)
            ) {
              const pairExpr = `(${t0.ftsExpr}) AND (${t1.ftsExpr})`;
              mergeSupplement(pairExpr, 128);
            }
          } else {
            const t0 = visibleNonCjk[0]!;
            if (!fullyProtectedKeys.has(t0.key)) {
              if (t0.df <= 200) {
                const a2SingleRes = mergeSupplement(t0.ftsExpr, 64);
                if (
                  t0.df <= 64 &&
                  a2SingleRes.total <= a2SingleRes.rows.length
                ) {
                  markFullyProtected(t0);
                }
              }
              if (t0.df > 64 && visibleCjk.length > 0) {
                const cleanCjk = visibleCjk.filter((t) => !t.isSeamNoise);
                const cjkPool = cleanCjk.length > 0 ? cleanCjk : visibleCjk;
                const selectiveCjk = cjkPool
                  .filter((t) => !protectedCjkKeys.has(t.key))
                  .slice(0, 3);
                const fallbackCjk =
                  selectiveCjk.length > 0 ? selectiveCjk : cjkPool.slice(0, 3);
                if (fallbackCjk.length > 0) {
                  const cjkInner =
                    fallbackCjk.length === 1
                      ? fallbackCjk[0]!.ftsExpr
                      : `(${fallbackCjk.map((t) => t.ftsExpr).join(" OR ")})`;
                  mergeSupplement(`(${t0.ftsExpr}) AND ${cjkInner}`, 128);
                }
              }
            }
          }

          // Dedicated non-CJK title supplement for uncovered non-CJK entities (`df > 32`),
          // preventing ubiquitous CJK bigrams from crowding out entity title hits like `Monta` / `OAuth`.
          const uncoveredNonCjk = visibleNonCjk
            .filter((t) => !fullyProtectedKeys.has(t.key))
            .slice(0, 2);
          if (uncoveredNonCjk.length > 0) {
            const titleInner =
              uncoveredNonCjk.length === 1
                ? uncoveredNonCjk[0]!.ftsExpr
                : `(${uncoveredNonCjk.map((t) => `(${t.ftsExpr})`).join(" OR ")})`;
            mergeSupplement(`{title} : ${titleInner}`, 128);
          }
        }

        // C. Contiguous CJK full-FTS (`title` + `body`) phrase protection for runs (>=3 chars) with
        // zero protected `0 < df <= 32` terms and all bigrams present (`df > 0`), so common-bigram
        // combos like `账单容量水位`, body-only `蓝鸟仓白鹿`, and long >=25-char contiguous phrases
        // survive 500-row truncation. Runs >24 chars use bounded leading+trailing 16-char windows.
        const CJK_PHRASE_WINDOW_BIGRAMS = 15; // 16 contiguous CJK chars
        const phraseClauses: string[] = [];
        const seenPhrases = new Set<string>();
        for (const c of concepts) {
          if (!c.isCjk || (c.aliasVariants && c.aliasVariants.length > 0)) {
            continue;
          }
          const runs =
            c.cjkRuns && c.cjkRuns.length > 0 ? c.cjkRuns : [c.raw];
          for (const run of runs) {
            const runChars = Array.from(run);
            if (runChars.length < 3) continue;
            const bgs: string[] = [];
            let allPresent = true;
            let anyProtected = false;
            for (let j = 0; j <= runChars.length - 2; j += 1) {
              const bg = `${runChars[j]!}${runChars[j + 1]!}`;
              const df = visibleTermStats.termDf.get(bg) ?? 0;
              if (df === 0) {
                allPresent = false;
                break;
              }
              if (protectedCjkKeys.has(bg)) {
                anyProtected = true;
                break;
              }
              bgs.push(bg);
            }
            if (allPresent && !anyProtected && bgs.length >= 2) {
              const phraseExpr =
                runChars.length <= 24
                  ? quoteFtsPhrase(bgs.join(" "))
                  : `(${quoteFtsPhrase(
                      bgs.slice(0, CJK_PHRASE_WINDOW_BIGRAMS).join(" "),
                    )} AND ${quoteFtsPhrase(
                      bgs.slice(bgs.length - CJK_PHRASE_WINDOW_BIGRAMS).join(" "),
                    )})`;
              if (!seenPhrases.has(phraseExpr)) {
                seenPhrases.add(phraseExpr);
                phraseClauses.push(phraseExpr);
                if (phraseClauses.length >= 3) break;
              }
            }
          }
          if (phraseClauses.length >= 3) break;
        }
        if (phraseClauses.length > 0) {
          const inner =
            phraseClauses.length === 1
              ? phraseClauses[0]!
              : `(${phraseClauses.join(" OR ")})`;
          mergeSupplement(inner, 32);
        }

        // D. Mid-frequency supplement (32 < df <= rareCeiling) for remaining uncovered terms.
        const rareCeiling = Math.min(
          Math.floor(broadestRes.total * 0.5),
          Math.max(0, totalVisibleDocs - 1),
        );
        const midCandidatesAll: SupplementTerm[] = [];
        for (const t of visibleNonCjk) {
          if (
            t.df > RARE_DF_CAP &&
            t.df <= rareCeiling &&
            !fullyProtectedKeys.has(t.key)
          ) {
            midCandidatesAll.push(t);
          }
        }
        for (const t of visibleCjk) {
          if (
            t.df > RARE_DF_CAP &&
            t.df <= rareCeiling &&
            !fullyProtectedKeys.has(t.key)
          ) {
            midCandidatesAll.push(t);
          }
        }
        const midClean = midCandidatesAll.filter((t) => !t.isSeamNoise);
        const midPool = (midClean.length > 0 ? midClean : midCandidatesAll)
          .sort(sortByDfAsc)
          .slice(0, 4);
        if (midPool.length > 0) {
          const midExpr = midPool.map((t) => `(${t.ftsExpr})`).join(" OR ");
          const midRes = mergeSupplement(midExpr, candidateLimit);
          if (midRes.total <= midRes.rows.length) {
            for (const t of midPool) {
              markFullyProtected(t);
            }
          }
        }
      }
    }

    const allowVectorStage =
      !isPureDateQuery &&
      !(allowedEntrySet && allowedEntrySet.size === 0) &&
      query.retrievalMode !== "lexical" &&
      this.db.vecEnabled &&
      this.embedder.configured &&
      precomputedQueryEmbedding !== null;

    if (allowVectorStage) {
      const qVec = precomputedQueryEmbedding;
      if (qVec) {
        vectorUsed = true;
        const maxVecDistance =
          Math.sqrt(Math.max(0, 2 * (1 - vecThresholds.candidate))) + 1e-6;
        const wantLedgerVec =
          ledgerRealmIds.length > 0 &&
          (!query.seabedKinds ||
            (query.recordKinds !== undefined && query.recordKinds.length > 0));
        const wantSeabedVec =
          seabedRealmIds.length > 0 &&
          (!query.recordKinds ||
            (query.seabedKinds !== undefined && query.seabedKinds.length > 0));
        const ledgerVecRaw = wantLedgerVec
          ? this.db.searchVectors({
              embedding: qVec,
              realmIds: ledgerRealmIds,
              sourceTypes: ["record", "distillation"],
              includeSuperseded,
              recordKinds: query.recordKinds,
              allowedEntryIds: query.allowedEntryIds,
              excludedItemIds: excludedDistillationIds,
              since: query.since,
              until: query.until,
              model: embedderModel,
              limit: candidateLimit + 1,
            })
          : [];
        const seabedVecRaw = wantSeabedVec
          ? this.db.searchVectors({
              embedding: qVec,
              realmIds: seabedRealmIds,
              sourceTypes: ["seabed"],
              includeSuperseded,
              seabedKinds: query.seabedKinds,
              allowedEntryIds: query.allowedEntryIds,
              since: query.since,
              until: query.until,
              model: embedderModel,
              limit: candidateLimit + 1,
            })
          : [];
        const ledgerVec =
          ledgerVecRaw.length > candidateLimit
            ? ledgerVecRaw.slice(0, candidateLimit)
            : ledgerVecRaw;
        const seabedVec =
          seabedVecRaw.length > candidateLimit
            ? seabedVecRaw.slice(0, candidateLimit)
            : seabedVecRaw;
        if (
          (ledgerVecRaw.length > candidateLimit &&
            ledgerVecRaw[candidateLimit]!.distance <= maxVecDistance) ||
          (seabedVecRaw.length > candidateLimit &&
            seabedVecRaw[candidateLimit]!.distance <= maxVecDistance)
        ) {
          vectorCapped = true;
        }
        for (const m of [...ledgerVec, ...seabedVec]) {
          if (m.distance > maxVecDistance) continue;
          const cosine = Math.max(-1, Math.min(1, 1 - (m.distance * m.distance) / 2));
          const prev = vecMap.get(m.itemId);
          if (!prev || cosine > prev.cosine) {
            vecMap.set(m.itemId, { sourceType: m.sourceType, cosine });
          }
        }
      }
    }

      // Collect unique candidate IDs by sourceType for O(1) batched hydration
      const recordCandIds: string[] = [];
      const seabedCandIds: string[] = [];
      const distCandIds: string[] = [];

      for (const [id, info] of pass1Map.entries()) {
        candidateSourceMap.set(id, info.sourceType);
      }
      for (const [id, info] of pass2Map.entries()) {
        if (!candidateSourceMap.has(id)) {
          candidateSourceMap.set(id, info.sourceType);
        }
      }
      for (const [id, info] of dateWindowMap.entries()) {
        if (!candidateSourceMap.has(id)) {
          candidateSourceMap.set(id, info.sourceType);
        }
      }
      for (const [id, info] of vecMap.entries()) {
        if (!candidateSourceMap.has(id)) {
          candidateSourceMap.set(id, info.sourceType);
        }
      }
      for (const [id, sourceType] of aliasLinkedCandidates.entries()) {
        if (!candidateSourceMap.has(id)) {
          candidateSourceMap.set(id, sourceType);
        }
      }

      for (const [id, sourceType] of candidateSourceMap.entries()) {
        if (sourceType === "record") recordCandIds.push(id);
        else if (sourceType === "seabed") seabedCandIds.push(id);
        else distCandIds.push(id);
      }

      hydratedRecords = new Map(
        this.db.getRecordsByIds(recordCandIds).map((r) => [r.id, r]),
      );
      hydratedSeabed = new Map(
        this.db.getSeabedEntriesByIds(seabedCandIds).map((s) => [s.id, s]),
      );
      hydratedDists = new Map(
        this.db.getDistillationsByIds(distCandIds).map((d) => [d.id, d]),
      );
      const attachmentCandIds = [...recordCandIds, ...seabedCandIds];
      if (
        viewerRealm &&
        aliasConceptIdxsByObjectId.size > 0 &&
        attachmentCandIds.length > 0
      ) {
        const fetchedObjMap = this.db.listObjectIdsByEntryIds(
          viewerRealm.orgId,
          attachmentCandIds,
        );
        for (const eid of attachmentCandIds) {
          preloadedEntryObjFetched.add(eid);
        }
        for (const [eid, oids] of fetchedObjMap.entries()) {
          preloadedEntryObjMap.set(eid, oids);
          for (const oid of oids) {
            const conceptIdxs = aliasConceptIdxsByObjectId.get(oid);
            if (!conceptIdxs) continue;
            let conceptSet = aliasLinkedConceptIdxsByEntryId.get(eid);
            if (!conceptSet) {
              conceptSet = new Set<number>();
              aliasLinkedConceptIdxsByEntryId.set(eid, conceptSet);
            }
            for (const ci of conceptIdxs) {
              conceptSet.add(ci);
            }
          }
        }
      }
      if (attachmentCandIds.length > 0) {
        let useSmallFastPath = false;
        if (attachmentCandIds.length <= ATTACHMENT_SMALL_FAST_PATH_MAX_ENTRIES) {
          const smallSizes =
            this.db.listEntryBlobBodyTextSizesByEntryIds(attachmentCandIds);
          let totalBodyBytes = 0;
          for (const sz of smallSizes.values()) totalBodyBytes += sz;
          useSmallFastPath =
            totalBodyBytes <= ATTACHMENT_SMALL_FAST_PATH_MAX_BYTES;
        }
        hydratedAttachmentsIncludeBodies = useSmallFastPath;
        for (const [eid, atts] of this.db
          .listEntryBlobsByEntryIds(attachmentCandIds, {
            includeBodyText: useSmallFastPath,
          })
          .entries()) {
          hydratedAttachmentsMeta.set(eid, atts);
        }
      }
    }

    type MatchSource = "pass1" | "pass2" | "vector" | "filter";
    interface RankedCandidate extends SearchRankingKeys {
      id: string;
      sourceType: "record" | "seabed" | "distillation";
      layer: RecallItemLayer;
      record?: LedgerRecord;
      seabed?: SeabedEntry;
      distillation?: Distillation;
      realmId: string;
      occurredAt: string | null;
      createdAt: string;
      matchedBy: Array<"filter" | "fts" | "vector">;
      matchSource: MatchSource;
      rawRelevance: number;
      structuralCoverage: number;
      diversitySig?: string;
      objectIds: string[];
      bestPassage?: { text: string; start: number; end: number; totalLen: number };
    }

    const PASSAGE_WINDOW_CHARS = 2000;
    const PASSAGE_STRIDE_CHARS = 1000;
    const PASSAGE_DATE_LEFT_PAD = 8;

    const totalConceptCount = concepts.length + dateConcepts.length;
    const hasCjkConcept = concepts.some(
      (c) => c.isCjk && !(c.aliasVariants && c.aliasVariants.length > 0),
    );
    const totalCjkTermCount = concepts.reduce(
      (acc, c) =>
        acc +
        (c.isCjk && !(c.aliasVariants && c.aliasVariants.length > 0)
          ? c.terms.length
          : 0),
      0,
    );
    const conceptStructuralUnits = new Int32Array(concepts.length);
    let totalStructuralUnits = dateConcepts.length;
    for (let i = 0; i < concepts.length; i += 1) {
      const c = concepts[i]!;
      if (c.isCjk && !(c.aliasVariants && c.aliasVariants.length > 0)) {
        let active = 0;
        for (const t of c.terms) {
          const w = termWeights.get(t) ?? termWeights.get(t.toLowerCase()) ?? 1;
          if (w > 0) active += 1;
        }
        const units = active > 0 ? active : c.terms.length;
        conceptStructuralUnits[i] = units;
        totalStructuralUnits += units;
      } else {
        conceptStructuralUnits[i] = 1;
        totalStructuralUnits += 1;
      }
    }
    const normalizedRawQuery = normalizeExactTitle(query.query);
    const conceptDf = new Int32Array(concepts.length);
    const preparedCjkLex =
      sort === "recent"
        ? undefined
        : prepareCjkLexRelevanceMap(concepts, termWeights);
    const fullPassVerified =
      !ftsCapped &&
      sort !== "recent" &&
      !query.authorId &&
      !query.thingId;
    const isCjkRunRawAllZero = (run: string, chars: readonly string[]): boolean => {
      if (chars.length <= 2) {
        return (visibleTermStats.termDf.get(run) ?? 0) === 0;
      }
      for (let j = 0; j <= chars.length - 2; j += 1) {
        const bg = `${chars[j]!}${chars[j + 1]!}`;
        if ((visibleTermStats.termDf.get(bg) ?? 0) > 0) {
          return false;
        }
      }
      return true;
    };
    let cjkRunSpanAccumulator: CjkRunSpanBatchAccumulator | null = null;
    if (fullPassVerified) {
      const fullPassRuns: string[] = [];
      const seenFullPassRuns = new Set<string>();
      let fullPassChars = 0;
      for (const c of concepts) {
        if (!c.isCjk) continue;
        const runs = c.cjkRuns && c.cjkRuns.length > 0 ? c.cjkRuns : [c.raw];
        for (const run of runs) {
          if (!run || seenFullPassRuns.has(run)) continue;
          seenFullPassRuns.add(run);
          const chars = Array.from(run);
          if (chars.length === 0 || isCjkRunRawAllZero(run, chars)) continue;
          const runCost = Math.min(chars.length, MAX_CJK_SPAN_SCANNED_CHARS);
          if (
            fullPassRuns.length >= MAX_CJK_PROBE_RUNS ||
            (fullPassRuns.length > 0 &&
              fullPassChars + runCost > MAX_CJK_PROBE_TOTAL_CHARS)
          ) {
            continue;
          }
          fullPassRuns.push(run);
          fullPassChars += runCost;
        }
      }
      if (fullPassRuns.length > 0) {
        cjkRunSpanAccumulator = new CjkRunSpanBatchAccumulator(fullPassRuns);
      }
    }
    let ftsRejectedByJsCount = 0;

    const evaluateCandidate = (params: {
      id: string;
      sourceType: "record" | "seabed" | "distillation";
      record?: LedgerRecord;
      seabed?: SeabedEntry;
      distillation?: Distillation;
      realmId: string;
      status: string;
      occurredAt: string | null;
      createdAt: string;
      titleText: string;
      bodyText: string;
      isFallback?: boolean;
      overrideFtsHit?: { sourceType: "record" | "seabed" | "distillation"; rank: number };
    }): RankedCandidate | null => {
      const p1 = params.overrideFtsHit ? undefined : pass1Map.get(params.id);
      const p2 = params.overrideFtsHit ?? pass2Map.get(params.id);
      const vec = params.isFallback ? undefined : vecMap.get(params.id);
      const inDateWindow = params.isFallback ? false : dateWindowMap.has(params.id);
      const linkedAliasConceptSet = params.isFallback
        ? undefined
        : aliasLinkedConceptIdxsByEntryId.get(params.id);
      const hasFts = Boolean(p1 || p2);
      const hasVector = Boolean(vec);
      let hasVerifiedAliasLink = false;

      // Pre-compute NFKC-normalized & lowercased title & body ONCE per candidate while preserving
      // fullwidth delimiter provenance (`：` -> `\uFF1A`, `／` -> `\uFF0F`) so prose labels
      // (`DBA：redis:6381`) never fuse with adjacent identifiers while interior/leading fullwidth
      // identifiers (`redis：6379`, `目录：／baz／qux`) match and highlight identically to buildDiacriticFoldMap.
      const titleForScore = normalizePreservingFullwidthDelimiters(
        params.titleText,
      );
      const bodyForScore = normalizePreservingFullwidthDelimiters(
        params.bodyText,
      );
      const titleLower = titleForScore.toLowerCase();
      const bodyLower = bodyForScore.toLowerCase();

      // Title coverage & occurredAt date matches apply globally across all passages
      const titleScores: number[] = [];
      const titleCovered: boolean[] = [];
      const titleMatchedUnits: number[] = [];
      let textTitleAllCovered = concepts.length > 0;
      for (const c of concepts) {
        const ev = c.evaluateText(titleForScore, titleLower, termWeights);
        titleScores.push(ev.ratio);
        titleCovered.push(ev.covered);
        titleMatchedUnits.push(ev.matchedUnits ?? (ev.covered ? 1 : 0));
        if (!ev.covered) {
          textTitleAllCovered = false;
        }
      }

      const dateTitleHits: boolean[] = [];
      const dateTitleLiteralHits: boolean[] = [];
      let dateTitleAllSatisfied = hasDates;
      if (hasDates) {
        for (const dc of dateConcepts) {
          const occHit = dc.matchOccurredAt(params.occurredAt);
          const litHit = dc.matchLiteralText(titleForScore);
          const titleHit = occHit || litHit;
          dateTitleHits.push(titleHit);
          dateTitleLiteralHits.push(litHit);
          if (!titleHit) {
            dateTitleAllSatisfied = false;
          }
        }
      }

      let textFullAllCovered = concepts.length > 0;
      let scoreSum = 0;
      let matchedStructuralUnits = 0;
      let dateSatisfiedCount = 0;
      let dateAllSatisfied = hasDates;
      let dateLiteralSatisfied = dateTitleLiteralHits.some(Boolean);
      let bestPassage:
        | { text: string; start: number; end: number; totalLen: number }
        | undefined;
      const matchedConceptFlags = new Uint8Array(concepts.length);
      const fullTextConceptMatchedFlags = new Uint8Array(concepts.length);
      const checkedFullBodyIdentifier = new Uint8Array(concepts.length);
      let fullCombinedNormCached: string | undefined;
      let fullCombinedLowerCached: string | undefined;

      const bodyLen = bodyForScore.length;
      if (bodyLen <= PASSAGE_WINDOW_CHARS) {
        const fullText = `${titleForScore}\n${bodyForScore}`;
        const fullLower = `${titleLower}\n${bodyLower}`;
        fullCombinedNormCached = fullText;
        fullCombinedLowerCached = fullLower;
        for (let i = 0; i < concepts.length; i += 1) {
          const c = concepts[i]!;
          if (linkedAliasConceptSet?.has(i)) {
            hasVerifiedAliasLink = true;
            matchedConceptFlags[i] = 1;
            fullTextConceptMatchedFlags[i] = 1;
            scoreSum += conceptWeights[i]! * 1.0;
            matchedStructuralUnits += conceptStructuralUnits[i]!;
            continue;
          }
          const ev = c.evaluateText(fullText, fullLower, termWeights);
          if (!ev.covered) {
            textFullAllCovered = false;
          } else {
            matchedConceptFlags[i] = 1;
            fullTextConceptMatchedFlags[i] = 1;
          }
          scoreSum += conceptWeights[i]! * ev.ratio;
          matchedStructuralUnits += ev.matchedUnits ?? (ev.covered ? 1 : 0);
        }
        if (hasDates) {
          for (let j = 0; j < dateConcepts.length; j += 1) {
            const dc = dateConcepts[j]!;
            const litHit =
              dateTitleLiteralHits[j]! || dc.matchLiteralText(bodyForScore);
            if (litHit) {
              dateLiteralSatisfied = true;
            }
            const fullHit = dateTitleHits[j]! || litHit;
            if (fullHit) {
              dateSatisfiedCount += 1;
            } else {
              dateAllSatisfied = false;
            }
          }
        }
      } else {
        // Fixed-stride overlapping local-passage evaluation (W=2000, stride=1000, threshold=W).
        // Pre-filter concepts absent from the entire body and reuse title scores to avoid redundant
        // per-window regex allocations on multi-hundred-KB documents (exact same mathematical result).
        let baseTitleScoreSum = 0;
        let baseTitleCoveredCount = 0;
        let baseTitleMatchedUnits = 0;
        let baseTitleLexAll = concepts.length > 0;
        let bodyFoldMap: DiacriticFoldMap | null | undefined;
        const getBodyFoldMap = (): DiacriticFoldMap | null => {
          if (bodyFoldMap === undefined) {
            bodyFoldMap = DIACRITIC_FOLD_BODY_RE.test(bodyForScore)
              ? buildDiacriticFoldMap(bodyForScore)
              : null;
          }
          return bodyFoldMap;
        };
        const activeBodyConcepts: Array<{
          conceptIdx: number;
          concept: SearchConcept;
          weight: number;
          titleScore: number;
          titleCovered: boolean;
          titleMatchedUnits: number;
          needsTitleUnion: boolean;
          identifierSpans?: TextSpan[];
        }> = [];
        for (let i = 0; i < concepts.length; i += 1) {
          const c = concepts[i]!;
          const cw = conceptWeights[i]!;
          const ts = titleScores[i]!;
          const tc = titleCovered[i]!;
          const tmu = titleMatchedUnits[i]!;
          if (linkedAliasConceptSet?.has(i)) {
            hasVerifiedAliasLink = true;
            baseTitleScoreSum += cw * 1.0;
            baseTitleCoveredCount += 1;
            baseTitleMatchedUnits += conceptStructuralUnits[i]!;
            matchedConceptFlags[i] = 1;
            fullTextConceptMatchedFlags[i] = 1;
            continue;
          }
          if (ts >= 1.0) {
            // Only ratio === 1.0 guarantees no later body window can improve ratio or coverage.
            baseTitleScoreSum += cw * ts;
            baseTitleCoveredCount += 1;
            baseTitleMatchedUnits += conceptStructuralUnits[i]!;
            matchedConceptFlags[i] = 1;
            fullTextConceptMatchedFlags[i] = 1;
            continue;
          }
          if (tc) {
            fullTextConceptMatchedFlags[i] = 1;
          }
          let identifierSpans: TextSpan[] | undefined;
          if (c.isIdentifier && c.matchRegex) {
            checkedFullBodyIdentifier[i] = 1;
            identifierSpans = collectFullBodyIdentifierSpans(
              bodyForScore,
              c.matchRegex,
              getBodyFoldMap(),
            );
            if (identifierSpans.length > 0) {
              fullTextConceptMatchedFlags[i] = 1;
            }
            if (identifierSpans.length === 0) {
              baseTitleScoreSum += cw * ts;
              baseTitleMatchedUnits += tmu;
              if (tc) {
                baseTitleCoveredCount += 1;
                matchedConceptFlags[i] = 1;
              } else {
                baseTitleLexAll = false;
              }
              continue;
            }
          } else if (
            hasDates &&
            c.scoreText(bodyForScore, bodyLower, termWeights) === 0
          ) {
            baseTitleScoreSum += cw * ts;
            baseTitleMatchedUnits += tmu;
            if (tc) {
              baseTitleCoveredCount += 1;
              matchedConceptFlags[i] = 1;
            } else {
              baseTitleLexAll = false;
            }
            continue;
          }
          activeBodyConcepts.push({
            conceptIdx: i,
            concept: c,
            weight: cw,
            titleScore: ts,
            titleCovered: tc,
            titleMatchedUnits: tmu,
            needsTitleUnion: ts > 0 && c.isCjk,
            ...(identifierSpans ? { identifierSpans } : {}),
          });
        }

        const activeBodyDates: DateConcept[] = [];
        let baseDateCount = 0;
        let baseDateAll = hasDates;
        if (hasDates) {
          for (let j = 0; j < dateConcepts.length; j += 1) {
            if (dateTitleHits[j]!) {
              baseDateCount += 1;
            } else if (dateConcepts[j]!.matchLiteralText(bodyForScore)) {
              activeBodyDates.push(dateConcepts[j]!);
            } else {
              baseDateAll = false;
            }
          }
        }

        if (activeBodyConcepts.length === 0 && activeBodyDates.length === 0) {
          textFullAllCovered = baseTitleLexAll;
          scoreSum = baseTitleScoreSum;
          matchedStructuralUnits = baseTitleMatchedUnits;
          dateSatisfiedCount = baseDateCount;
          dateAllSatisfied = baseDateAll;
        } else {
          const needTitleUnion = activeBodyConcepts.some((a) => a.needsTitleUnion);
          const titlePrefix = needTitleUnion ? `${titleForScore}\n` : "";
          const titleLowerPrefix = needTitleUnion ? `${titleLower}\n` : "";
          const numWindows = Math.max(
            1,
            Math.ceil((bodyLen - PASSAGE_WINDOW_CHARS) / PASSAGE_STRIDE_CHARS) +
              1,
          );
          let bestAllCovered = -1;
          let bestTotalScore = -1;
          let bestLexCoveredCount = -1;
          let bestStart = 0;
          let bestEnd = Math.min(bodyLen, PASSAGE_WINDOW_CHARS);
          const winHitScratch = new Uint8Array(activeBodyConcepts.length);

          const evaluateWindow = (w: number): void => {
            const start = w * PASSAGE_STRIDE_CHARS;
            const end = Math.min(bodyLen, start + PASSAGE_WINDOW_CHARS);
            const slice = bodyForScore.slice(start, end);
            const sliceLower = bodyLower.slice(start, end);
            let cachedBoundarySlice: string | undefined;
            const getBoundarySlice = (): string => {
              if (cachedBoundarySlice !== undefined) return cachedBoundarySlice;
              const leftWordPad =
                start > 0 &&
                slice.length > 0 &&
                PASSAGE_SEAM_WORD_RE.test(slice[0]!) &&
                PASSAGE_SEAM_WORD_RE.test(bodyForScore[start - 1]!)
                  ? bodyForScore[start - 1]!
                  : "";
              const rightWordPad =
                end < bodyLen &&
                slice.length > 0 &&
                PASSAGE_SEAM_WORD_RE.test(slice[slice.length - 1]!) &&
                PASSAGE_SEAM_WORD_RE.test(bodyForScore[end]!)
                  ? bodyForScore[end]!
                  : "";
              cachedBoundarySlice =
                leftWordPad || rightWordPad
                  ? `${leftWordPad}${slice}${rightWordPad}`
                  : slice;
              return cachedBoundarySlice;
            };
            const winText = needTitleUnion ? titlePrefix + slice : slice;
            const winLower = needTitleUnion ? titleLowerPrefix + sliceLower : sliceLower;

            let winLexAll = baseTitleLexAll;
            let winScoreSum = baseTitleScoreSum;
            let winLexCoveredCount = baseTitleCoveredCount;
            let winMatchedUnits = baseTitleMatchedUnits;
            for (let k = 0; k < activeBodyConcepts.length; k += 1) {
              const ac = activeBodyConcepts[k]!;
              let s: number;
              let covered: boolean;
              let units: number;
              if (ac.identifierSpans) {
                const hit = hasIdentifierSpanInWindow(
                  ac.identifierSpans,
                  start,
                  end,
                );
                s = hit ? 1.0 : ac.titleScore;
                covered = ac.titleCovered || hit;
                units = hit ? 1 : ac.titleMatchedUnits;
              } else if (ac.needsTitleUnion) {
                const ev = ac.concept.evaluateText(winText, winLower, termWeights);
                s = ev.ratio;
                covered = ev.covered;
                units = ev.matchedUnits ?? (ev.covered ? 1 : 0);
              } else {
                const sliceEv = ac.concept.isCjk
                  ? ac.concept.evaluateText(slice, sliceLower, termWeights)
                  : ac.concept.evaluateText(getBoundarySlice());
                s = Math.max(ac.titleScore, sliceEv.ratio);
                covered = ac.titleCovered || sliceEv.covered;
                units = Math.max(
                  ac.titleMatchedUnits,
                  sliceEv.matchedUnits ?? (sliceEv.covered ? 1 : 0),
                );
              }
              if (covered) {
                winLexCoveredCount += 1;
                winHitScratch[k] = 1;
              } else {
                winLexAll = false;
                winHitScratch[k] = 0;
              }
              winScoreSum += ac.weight * s;
              winMatchedUnits += units;
            }

            let winDateCount = baseDateCount;
            let winDateAll = baseDateAll;
            if (activeBodyDates.length > 0) {
              let dateSlice = slice;
              if (start > 0 && PASSAGE_DATE_LEFT_PAD > 0) {
                const lookBack = bodyForScore.slice(
                  Math.max(0, start - PASSAGE_DATE_LEFT_PAD),
                  start,
                );
                const lookAhead = slice.slice(0, PASSAGE_DATE_LEFT_PAD);
                const seam = lookBack + lookAhead;
                const seamRe = /(?<!\d)(\d{4}\s*(?:年\s*|[-/\uFF0F.]))/g;
                let match: RegExpExecArray | null;
                while ((match = seamRe.exec(seam)) !== null) {
                  const mStart = match.index;
                  const mEnd = mStart + match[0].length;
                  if (mStart < lookBack.length && mEnd >= lookBack.length) {
                    dateSlice = lookBack.slice(mStart) + slice;
                    break;
                  }
                }
              }
              for (let j = 0; j < activeBodyDates.length; j += 1) {
                if (activeBodyDates[j]!.matchLiteralText(dateSlice)) {
                  winDateCount += 1;
                } else {
                  winDateAll = false;
                }
              }
            }

            const winFullAll =
              concepts.length > 0 && hasDates
                ? winLexAll && winDateAll
                : concepts.length > 0
                  ? winLexAll
                  : hasDates
                    ? winDateAll
                    : false;
            const winAllFlag = winFullAll ? 1 : 0;
            const winTotalScore =
              winScoreSum + winDateCount * dateConceptWeight;

            if (
              winAllFlag > bestAllCovered ||
              (winAllFlag === bestAllCovered && winTotalScore > bestTotalScore) ||
              (winAllFlag === bestAllCovered &&
                winTotalScore === bestTotalScore &&
                winLexCoveredCount > bestLexCoveredCount) ||
              (winAllFlag === bestAllCovered &&
                winTotalScore === bestTotalScore &&
                winLexCoveredCount === bestLexCoveredCount &&
                start < bestStart)
            ) {
              bestAllCovered = winAllFlag;
              bestTotalScore = winTotalScore;
              bestLexCoveredCount = winLexCoveredCount;
              textFullAllCovered = winLexAll;
              scoreSum = winScoreSum;
              matchedStructuralUnits = winMatchedUnits;
              dateSatisfiedCount = winDateCount;
              dateAllSatisfied = winDateAll;
              bestStart = start;
              bestEnd = end;
              for (let k = 0; k < activeBodyConcepts.length; k += 1) {
                matchedConceptFlags[activeBodyConcepts[k]!.conceptIdx] = winHitScratch[k]!;
              }
            }
          };

          const hasDiacriticNonCjkBody =
            activeBodyConcepts.some(
              (a) => !a.concept.isCjk && !a.identifierSpans,
            ) && DIACRITIC_FOLD_BODY_RE.test(bodyForScore);
          if (
            !needTitleUnion &&
            activeBodyDates.length === 0 &&
            numWindows > 4 &&
            !hasDiacriticNonCjkBody
          ) {
            // Exact weighted branch-and-bound pre-filter: compute exact per-window upper bound
            // (`baseWindowFloor + winGainUpper[w]`) and uncovered-concept hit count, then scan
            // full-coverage candidates first in descending upper-bound order.
            let baseWindowFloor =
              baseTitleScoreSum + baseDateCount * dateConceptWeight;
            let neededUncoveredCount = 0;
            for (let k = 0; k < activeBodyConcepts.length; k += 1) {
              const ac = activeBodyConcepts[k]!;
              baseWindowFloor += ac.weight * ac.titleScore;
              if (!ac.titleCovered) neededUncoveredCount += 1;
            }
            const winHits = new Uint16Array(numWindows);
            const winUncoveredHits = new Uint16Array(numWindows);
            const winGainUpper = new Float64Array(numWindows);
            const winSeen = new Int32Array(numWindows).fill(-1);
            let anyWindowHit = false;
            for (let k = 0; k < activeBodyConcepts.length; k += 1) {
              const ac = activeBodyConcepts[k]!;
              const maxGain = ac.weight * (1 - ac.titleScore);
              const markWindow = (w: number): void => {
                if (winSeen[w] !== k) {
                  winSeen[w] = k;
                  winHits[w] = winHits[w]! + 1;
                  if (!ac.titleCovered) {
                    winUncoveredHits[w] = winUncoveredHits[w]! + 1;
                  }
                  winGainUpper[w] = winGainUpper[w]! + maxGain;
                  anyWindowHit = true;
                }
              };
              if (ac.identifierSpans) {
                for (let si = 0; si < ac.identifierSpans.length; si += 1) {
                  const span = ac.identifierSpans[si]!;
                  const wMax = Math.min(
                    numWindows - 1,
                    Math.floor(span.start / PASSAGE_STRIDE_CHARS),
                  );
                  const wMin = Math.max(
                    0,
                    Math.ceil(
                      (span.end - PASSAGE_WINDOW_CHARS) / PASSAGE_STRIDE_CHARS,
                    ),
                  );
                  for (let w = wMin; w <= wMax; w += 1) {
                    markWindow(w);
                  }
                }
                continue;
              }
              const seamPad = ac.concept.isCjk ? 0 : 1;
              const terms = ac.concept.prefilterTerms ?? ac.concept.terms;
              for (let ti = 0; ti < terms.length; ti += 1) {
                const needle = terms[ti]!.toLowerCase();
                if (!needle) continue;
                const nLen = needle.length;
                let pos = bodyLower.indexOf(needle, 0);
                while (pos !== -1) {
                  const wMax = Math.min(
                    numWindows - 1,
                    Math.floor((pos + seamPad) / PASSAGE_STRIDE_CHARS),
                  );
                  const wMin = Math.max(
                    0,
                    Math.ceil(
                      (pos + nLen - seamPad - PASSAGE_WINDOW_CHARS) /
                        PASSAGE_STRIDE_CHARS,
                    ),
                  );
                  for (let w = wMin; w <= wMax; w += 1) {
                    markWindow(w);
                  }
                  if (wMax >= numWindows - 1) break;
                  const nextFrom = Math.max(
                    pos + 1,
                    (wMax + 1) * PASSAGE_STRIDE_CHARS - seamPad,
                  );
                  if (nextFrom >= bodyLen) break;
                  pos = bodyLower.indexOf(needle, nextFrom);
                }
              }
            }

            if (!anyWindowHit) {
              evaluateWindow(0);
            } else {
              const candidateWindows: number[] = [];
              for (let w = 0; w < numWindows; w += 1) {
                if (winHits[w]! > 0) candidateWindows.push(w);
              }
              candidateWindows.sort((wa, wb) => {
                const canAllA =
                  baseTitleLexAll &&
                  winUncoveredHits[wa]! >= neededUncoveredCount
                    ? 1
                    : 0;
                const canAllB =
                  baseTitleLexAll &&
                  winUncoveredHits[wb]! >= neededUncoveredCount
                    ? 1
                    : 0;
                if (canAllB !== canAllA) return canAllB - canAllA;
                const diff = winGainUpper[wb]! - winGainUpper[wa]!;
                if (Math.abs(diff) > 1e-12) return diff > 0 ? 1 : -1;
                return wa - wb;
              });
              for (let idx = 0; idx < candidateWindows.length; idx += 1) {
                const w = candidateWindows[idx]!;
                const canAll =
                  baseTitleLexAll &&
                  winUncoveredHits[w]! >= neededUncoveredCount;
                const upperScore = baseWindowFloor + winGainUpper[w]!;
                if (bestAllCovered === 1 && !canAll) {
                  break;
                }
                if (
                  bestTotalScore > upperScore + 1e-12 &&
                  (bestAllCovered === 1 || !canAll)
                ) {
                  break;
                }
                evaluateWindow(w);
              }
            }
          } else {
            for (let w = 0; w < numWindows; w += 1) {
              evaluateWindow(w);
            }
          }

          if (bestTotalScore > 0) {
            const passageSource =
              bodyForScore.length === params.bodyText.length
                ? params.bodyText
                : bodyForScore;
            bestPassage = {
              text: detachBoundedString(passageSource.slice(bestStart, bestEnd)),
              start: bestStart,
              end: bestEnd,
              totalLen: passageSource.length,
            };
          }
          if (dateSatisfiedCount > baseDateCount) {
            dateLiteralSatisfied = true;
          }
        }
        if (!dateLiteralSatisfied && hasDates && hasFts && baseDateCount > 0) {
          dateLiteralSatisfied = dateConcepts.some((dc) =>
            dc.matchLiteralText(bodyForScore),
          );
        }
      }

      // Accumulate post-sanitization full-document concept presence (including concepts outside
      // the winning 2000-char passage window on long docs) and verbatim CJK run spans.
      if (!params.isFallback) {
        for (let i = 0; i < concepts.length; i += 1) {
          if (matchedConceptFlags[i] === 1) {
            fullTextConceptMatchedFlags[i] = 1;
          }
        }
        if (bodyLen > PASSAGE_WINDOW_CHARS) {
          for (let i = 0; i < concepts.length; i += 1) {
            if (
              fullTextConceptMatchedFlags[i] === 1 ||
              checkedFullBodyIdentifier[i] === 1
            ) {
              continue;
            }
            if (fullCombinedNormCached === undefined) {
              fullCombinedNormCached = `${titleForScore}\n${bodyForScore}`;
              fullCombinedLowerCached = `${titleLower}\n${bodyLower}`;
            }
            if (
              concepts[i]!.evaluateText(
                fullCombinedNormCached,
                fullCombinedLowerCached,
                termWeights,
              ).covered
            ) {
              fullTextConceptMatchedFlags[i] = 1;
            }
          }
        }
        for (let i = 0; i < concepts.length; i += 1) {
          if (fullTextConceptMatchedFlags[i] === 1) {
            conceptDf[i] = conceptDf[i]! + 1;
          }
        }
        if (fullPassVerified && cjkRunSpanAccumulator) {
          if (fullCombinedLowerCached === undefined) {
            fullCombinedLowerCached = `${titleLower}\n${bodyLower}`;
          }
          cjkRunSpanAccumulator.addDocument(fullCombinedLowerCached);
        }
      }

      const dateSatisfied = dateSatisfiedCount > 0;
      const hasFilterDate = inDateWindow && dateSatisfied;
      const hasVerifiedFts = hasFts && (scoreSum > 0 || dateLiteralSatisfied);
      const hasLexicalOrDate =
        hasVerifiedFts || hasFilterDate || hasVerifiedAliasLink;

      const titleAllCovered =
        concepts.length > 0 && hasDates
          ? textTitleAllCovered && dateTitleAllSatisfied
          : concepts.length > 0
            ? textTitleAllCovered
            : hasDates
              ? dateTitleAllSatisfied
              : false;
      const fullAllCovered =
        concepts.length > 0 && hasDates
          ? textFullAllCovered && dateAllSatisfied
          : concepts.length > 0
            ? textFullAllCovered
            : hasDates
              ? dateAllSatisfied
              : false;
      const coverageRatio =
        totalQueryWeight > 0
          ? Math.min(
              1,
              (scoreSum + dateSatisfiedCount * dateConceptWeight) /
                totalQueryWeight,
            )
          : 0;

      // Reject FTS false positives where JS lexical, identifier, or literal-date verification failed
      // (vector similarity or occurredAt-only overlap on mixed queries must never rescue an FTS-rejected mismatch).
      if (
        hasFts &&
        !hasVerifiedFts &&
        !hasFilterDate &&
        !hasVerifiedAliasLink &&
        totalConceptCount > 0
      ) {
        if (!params.isFallback) ftsRejectedByJsCount += 1;
        return null;
      }

      // Calibrated semantic score `sem` with strict identifier guard:
      // if the query contains strict identifiers and the candidate either fails identifier
      // coverage or collides with a super-identifier (`agent-worker-bridge`), zero out `sem`.
      let sem = hasVector
        ? computeCalibratedSem(vec!.cosine, vecThresholds)
        : 0;
      if (sem > 0 && parsedQuery.hasIdentifiers) {
        const anyIdentifierCovered = concepts.some(
          (c, i) => c.isIdentifier && matchedConceptFlags[i] === 1,
        );
        const hasIdentifierCollision = concepts.some(
          (c, i) =>
            c.isIdentifier &&
            matchedConceptFlags[i] === 0 &&
            Boolean(
              c.matchesUnbounded?.(titleForScore) ||
                c.matchesUnbounded?.(bodyForScore),
            ),
        );
        if (!anyIdentifierCovered || hasIdentifierCollision) {
          sem = 0;
        }
      }
      const hasEffectiveVector = hasVector && sem > 0;

      const matchedBy: Array<"filter" | "fts" | "vector"> = [];
      if (hasFilterDate || (hasVerifiedAliasLink && !hasVerifiedFts)) {
        matchedBy.push("filter");
      }
      if (hasVerifiedFts) matchedBy.push("fts");
      if (hasEffectiveVector) matchedBy.push("vector");

      const visibleLexRelevance =
        hasVerifiedFts && sort !== "recent"
          ? computeVisibleLexicalRelevance({
              concepts,
              conceptWeights,
              termWeights,
              titleLower,
              bodyLower,
              preparedCjkLex,
            })
          : 0;

      // Tier 4 is strictly reserved for active exact record title matches;
      // Tier 2 fuses weighted lexical coverage + calibrated semantic score via `rel = 1 - (1 - cov)(1 - sem)`;
      // Tier 0 vector-only noise (`coverageRatio === 0 && sem < 0.5`) is dropped cleanly.
      const exactTitleMatch =
        params.sourceType === "record" &&
        params.status === "active" &&
        normalizedRawQuery.length > 0 &&
        normalizeExactTitle(params.titleText) === normalizedRawQuery;

      let coverageTier = 0;
      let coverageRatioBand = 0;
      let lexicalMatchFlag = 0;
      let titleAllCoveredFlag = 0;
      let matchSource: MatchSource = "vector";
      let rawRelevance = 0;

      if (hasLexicalOrDate && exactTitleMatch) {
        coverageTier = 4;
        coverageRatioBand = 10;
        lexicalMatchFlag = hasVerifiedFts ? 1 : 0;
        titleAllCoveredFlag = 0;
        if (hasVerifiedFts) {
          matchSource = p1 ? "pass1" : "pass2";
          rawRelevance = visibleLexRelevance;
        } else {
          matchSource = "filter";
          rawRelevance = 0;
        }
      } else if (hasLexicalOrDate && (titleAllCovered || fullAllCovered)) {
        coverageTier = 3;
        coverageRatioBand = 10;
        lexicalMatchFlag = hasVerifiedFts ? 1 : 0;
        titleAllCoveredFlag = titleAllCovered ? 1 : 0;
        if (hasVerifiedFts) {
          matchSource = p1 ? "pass1" : "pass2";
          rawRelevance = visibleLexRelevance;
        } else {
          matchSource = "filter";
          rawRelevance = 0;
        }
      } else if (
        (hasLexicalOrDate && coverageRatio >= 0.5) ||
        (hasEffectiveVector && sem >= 0.5)
      ) {
        coverageTier = 2;
        const rel = 1 - (1 - coverageRatio) * (1 - sem);
        coverageRatioBand = Math.max(0, Math.min(10, Math.round(rel * 10)));
        lexicalMatchFlag = hasVerifiedFts && coverageRatio > 0 ? 1 : 0;
        if (hasEffectiveVector && sem >= 0.5) {
          matchSource = "vector";
          rawRelevance = Math.min(1, vec!.cosine * 0.7 + coverageRatio * 0.3);
        } else if (hasVerifiedFts) {
          matchSource = p2 ? "pass2" : "pass1";
          rawRelevance = visibleLexRelevance;
        } else {
          matchSource = "filter";
          rawRelevance = 0;
        }
      } else if (hasLexicalOrDate && coverageRatio > 0) {
        coverageTier = 1;
        coverageRatioBand = Math.max(
          0,
          Math.min(10, Math.round(coverageRatio * 10)),
        );
        lexicalMatchFlag = hasVerifiedFts ? 1 : 0;
        if (hasVerifiedFts) {
          matchSource = p2 ? "pass2" : "pass1";
          rawRelevance = visibleLexRelevance;
        } else {
          matchSource = "filter";
          rawRelevance = 0;
        }
      } else {
        return null;
      }

      let statusPriority: number;
      if (params.sourceType === "seabed") {
        statusPriority =
          params.status === "retracted"
            ? 0
            : params.status === "archived"
              ? 1
              : 2;
      } else if (isValidRecordStatus(params.status)) {
        statusPriority = RECORD_STATUS_META[params.status].searchStatusPriority;
      } else {
        statusPriority = 0;
      }

      const dated = params.occurredAt !== null;
      const recKind = params.record?.kind;
      const recKindMeta = recKind ? RECORD_KIND_META[recKind] : null;
      const recIsBindingRule = isBindingRule(params.record);
      const authorityBand =
        coverageTier === 4
          ? 0
          : recIsBindingRule
            ? RECORD_KIND_META.rule.datedAuthorityBand
            : recKindMeta && !isRuleAsset(params.record)
              ? dated
                ? recKindMeta.datedAuthorityBand
                : 0
              : dated || params.sourceType !== "record"
                ? 1
                : 0;
      const authorityTier =
        coverageTier === 4
          ? 0
          : recIsBindingRule
            ? RECORD_KIND_META.rule.authorityTier
            : recKindMeta && !isRuleAsset(params.record)
              ? recKindMeta.authorityTier
              : params.sourceType === "distillation"
                ? 3
                : params.sourceType === "seabed"
                  ? 0
                  : 2;

      const structuralCoverage =
        totalStructuralUnits > 0
          ? Math.min(
              1,
              (matchedStructuralUnits + dateSatisfiedCount) /
                totalStructuralUnits,
            )
          : 1;
      let coveredConceptCount = dateSatisfiedCount;
      for (let i = 0; i < concepts.length; i += 1) {
        if (matchedConceptFlags[i] === 1) coveredConceptCount += 1;
      }
      let diversitySig: string | undefined;
      if (
        sort !== "recent" &&
        !params.isFallback &&
        hasCjkConcept &&
        totalCjkTermCount <= 128 &&
        coverageTier < 3 &&
        structuralCoverage < 0.5 &&
        coveredConceptCount < 2
      ) {
        const winLowerForSig =
          bodyLen <= PASSAGE_WINDOW_CHARS
            ? (fullCombinedLowerCached ?? `${titleLower}\n${bodyLower}`)
            : bestPassage
              ? `${titleLower}\n${bestPassage.text.toLowerCase()}`
              : titleLower;
        const sigParts: string[] = [];
        for (let i = 0; i < concepts.length; i += 1) {
          const c = concepts[i]!;
          if (c.isCjk && !(c.aliasVariants && c.aliasVariants.length > 0)) {
            for (const t of c.terms) {
              const lowerT = t.toLowerCase();
              const w = termWeights.get(t) ?? termWeights.get(lowerT) ?? 1;
              if (w <= 0) continue;
              if (winLowerForSig.includes(lowerT)) {
                sigParts.push(`c${i}:${lowerT}`);
              }
            }
          } else if (matchedConceptFlags[i] === 1) {
            sigParts.push(`n${i}`);
          }
        }
        if (dateSatisfiedCount > 0) {
          sigParts.push(`d:${dateSatisfiedCount}`);
        }
        if (sigParts.length > 0) {
          diversitySig = sigParts.join("|");
        }
      }

      return {
        id: params.id,
        sourceType: params.sourceType,
        layer: classifyItemLayer(
          params.sourceType,
          params.record?.kind ??
            params.seabed?.kind ??
            params.distillation?.layer ??
            "",
        ),
        record: params.record,
        seabed: params.seabed,
        distillation: params.distillation,
        realmId: params.realmId,
        occurredAt: params.occurredAt,
        createdAt: params.createdAt,
        matchedBy,
        coverageTier,
        coverageRatioBand,
        lexicalMatchFlag,
        statusPriority,
        authorityBand,
        titleAllCoveredFlag,
        authorityTier,
        matchSource,
        rawRelevance,
        structuralCoverage,
        ...(diversitySig ? { diversitySig } : {}),
        relevanceBand: 1,
        isOlderSameObjectSibling: 0,
        focusFlag: 0,
        objectIds: [],
        bestPassage,
      };
    };

    const candidates: RankedCandidate[] = [];
    let recentFilteredWeakCount = 0;
    let recentRejectedSqlCount = 0;
    let recentScannedSqlCount = 0;
    let recentUnscannedSqlRemaining = false;

    const evaluateHydratedEntry = (
      itemId: string,
      sourceType: "record" | "seabed" | "distillation",
      recMap: Map<string, LedgerRecord>,
      seaMap: Map<string, SeabedEntry>,
      distMap: Map<string, Distillation>,
      attMap: Map<string, EntryAttachmentRecord[]>,
      onReject: () => void,
      overrideOpts?: {
        includeSuperseded?: boolean;
        isFallback?: boolean;
        overrideFtsHit?: {
          sourceType: "record" | "seabed" | "distillation";
          rank: number;
        };
      },
    ): RankedCandidate | null => {
      const allowHistorical =
        overrideOpts?.includeSuperseded ?? includeSuperseded;
      const effectiveAllowedSet = overrideOpts?.isFallback
        ? historicalAllowedEntrySet
        : allowedEntrySet;
      if (effectiveAllowedSet && !effectiveAllowedSet.has(itemId)) {
        onReject();
        return null;
      }
      if (sourceType === "record") {
        const rec = recMap.get(itemId);
        if (!rec || rec.sensitivity === "secret" || !vis.canSeeRecord(rec)) {
          onReject();
          return null;
        }
        const statusMeta = RECORD_STATUS_META[rec.status];
        if (!statusMeta.visibleInHistorySearch || rec.redactedAt !== null) {
          onReject();
          return null;
        }
        if (!allowHistorical && !statusMeta.visibleInDefaultSearch) {
          onReject();
          return null;
        }
        if (query.thingId && rec.thingId !== query.thingId) {
          onReject();
          return null;
        }
        if (query.seabedKinds && !query.recordKinds) {
          onReject();
          return null;
        }
        if (query.recordKinds && !query.recordKinds.includes(rec.kind)) {
          onReject();
          return null;
        }
        if (query.authorId && rec.authorId !== query.authorId) {
          onReject();
          return null;
        }
        if (!matchesOccurredAtRange(rec.occurredAt)) {
          onReject();
          return null;
        }

        const recRefs = collectRecordRefsForPreload([rec]);
        if (recRefs.length > 0) {
          vis.preloadRefVisibilityMeta(recRefs);
        }
        const cleanRec = vis.sanitizeRecord(rec);
        const bodyText = appendAttachmentText(
          buildRecordFtsBody(cleanRec.payload),
          attMap.get(rec.id) ?? [],
        );
        return evaluateCandidate({
          id: rec.id,
          sourceType: "record",
          record: cleanRec,
          realmId: cleanRec.realmId,
          status: cleanRec.status,
          occurredAt: cleanRec.occurredAt,
          createdAt: cleanRec.createdAt,
          titleText: cleanRec.title,
          bodyText,
          isFallback: overrideOpts?.isFallback,
          overrideFtsHit: overrideOpts?.overrideFtsHit,
        });
      }
      if (sourceType === "seabed") {
        if (query.thingId) {
          onReject();
          return null;
        }
        const sea = seaMap.get(itemId);
        if (!sea || sea.sensitivity === "secret" || !vis.canSeeSeabed(sea)) {
          onReject();
          return null;
        }
        if (sea.redactedAt !== null) {
          onReject();
          return null;
        }
        if (!allowHistorical && sea.archivedAt !== null) {
          onReject();
          return null;
        }
        if (query.recordKinds && !query.seabedKinds) {
          onReject();
          return null;
        }
        if (query.seabedKinds && !query.seabedKinds.includes(sea.kind)) {
          onReject();
          return null;
        }
        if (query.authorId && sea.authorId !== query.authorId) {
          onReject();
          return null;
        }
        if (!matchesOccurredAtRange(sea.occurredAt)) {
          onReject();
          return null;
        }

        const titleText = `${sea.kind}:${sea.topicId ?? sea.realmId}`;
        const seabedBodyText = appendAttachmentText(
          sea.text,
          attMap.get(sea.id) ?? [],
        );
        return evaluateCandidate({
          id: sea.id,
          sourceType: "seabed",
          seabed: sea,
          realmId: sea.realmId,
          status: sea.archivedAt !== null ? "archived" : "evidence",
          occurredAt: sea.occurredAt,
          createdAt: sea.createdAt,
          titleText,
          bodyText: seabedBodyText,
          isFallback: overrideOpts?.isFallback,
          overrideFtsHit: overrideOpts?.overrideFtsHit,
        });
      }
      if (query.thingId) {
        onReject();
        return null;
      }
      if (query.authorId && query.authorId !== "system") {
        onReject();
        return null;
      }
      const dist = distMap.get(itemId);
      if (!dist || !canSeeScopedDistillation(dist)) {
        onReject();
        return null;
      }
      if (dist.status === "retracted" || dist.layer === "card_object") {
        onReject();
        return null;
      }
      if (!allowHistorical && dist.status !== "active") {
        onReject();
        return null;
      }
      if (query.recordKinds || query.seabedKinds) {
        onReject();
        return null;
      }
      if (!matchesOccurredAtRange(dist.createdAt)) {
        onReject();
        return null;
      }

      const titleText = `${dist.layer}:${dist.periodKey}`;
      return evaluateCandidate({
        id: dist.id,
        sourceType: "distillation",
        distillation: dist,
        realmId: dist.realmId,
        status: dist.status,
        occurredAt: dist.createdAt,
        createdAt: dist.createdAt,
        titleText,
        bodyText: dist.narrativeMd,
        isFallback: overrideOpts?.isFallback,
        overrideFtsHit: overrideOpts?.overrideFtsHit,
      });
    };

    const collectPotentialBodyEntryIds = (
      entryIds: readonly string[],
      metaMap: ReadonlyMap<string, EntryAttachmentRecord[]>,
    ): string[] => {
      const out: string[] = [];
      for (const eid of entryIds) {
        const atts = metaMap.get(eid);
        if (!atts || atts.length === 0) continue;
        if (
          atts.some((b) => isIndexableAttachmentCandidate(b.filename, b.mime))
        ) {
          out.push(eid);
        }
      }
      return out;
    };

    if (sort === "recent") {
      const recentVerifiedCap = Math.max(RECENT_VERIFIED_CAP, limit);
      for (
        let batchStart = 0;
        batchStart < recentSqlRows.length;
        batchStart += RECENT_HYDRATE_BATCH_SIZE
      ) {
        if (candidates.length >= recentVerifiedCap) {
          recentUnscannedSqlRemaining = true;
          break;
        }
        const chunk = recentSqlRows.slice(
          batchStart,
          batchStart + RECENT_HYDRATE_BATCH_SIZE,
        );
        const batchRecIds: string[] = [];
        const batchSeaIds: string[] = [];
        const batchDistIds: string[] = [];
        for (const row of chunk) {
          if (row.sourceType === "record") batchRecIds.push(row.itemId);
          else if (row.sourceType === "seabed") batchSeaIds.push(row.itemId);
          else batchDistIds.push(row.itemId);
        }
        const batchRecMap =
          batchRecIds.length > 0
            ? new Map(
                this.db.getRecordsByIds(batchRecIds).map((r) => [r.id, r]),
              )
            : new Map<string, LedgerRecord>();
        const batchSeaMap =
          batchSeaIds.length > 0
            ? new Map(
                this.db
                  .getSeabedEntriesByIds(batchSeaIds)
                  .map((s) => [s.id, s]),
              )
            : new Map<string, SeabedEntry>();
        const batchDistMap =
          batchDistIds.length > 0
            ? new Map(
                this.db
                  .getDistillationsByIds(batchDistIds)
                  .map((d) => [d.id, d]),
              )
            : new Map<string, Distillation>();
        const batchAttIds = [...batchRecIds, ...batchSeaIds];
        if (
          viewerRealm &&
          aliasConceptIdxsByObjectId.size > 0 &&
          batchAttIds.length > 0
        ) {
          const missingBatchObjIds = batchAttIds.filter(
            (eid) => !preloadedEntryObjFetched.has(eid),
          );
          if (missingBatchObjIds.length > 0) {
            const fetchedBatchObjMap = this.db.listObjectIdsByEntryIds(
              viewerRealm.orgId,
              missingBatchObjIds,
            );
            for (const eid of missingBatchObjIds) {
              preloadedEntryObjFetched.add(eid);
            }
            for (const [eid, oids] of fetchedBatchObjMap.entries()) {
              preloadedEntryObjMap.set(eid, oids);
              for (const oid of oids) {
                const conceptIdxs = aliasConceptIdxsByObjectId.get(oid);
                if (!conceptIdxs) continue;
                let conceptSet = aliasLinkedConceptIdxsByEntryId.get(eid);
                if (!conceptSet) {
                  conceptSet = new Set<number>();
                  aliasLinkedConceptIdxsByEntryId.set(eid, conceptSet);
                }
                for (const ci of conceptIdxs) {
                  conceptSet.add(ci);
                }
              }
            }
          }
        }
        if (batchAttIds.length > 0) {
          for (const [eid, atts] of this.db
            .listEntryBlobsByEntryIds(batchAttIds, { includeBodyText: false })
            .entries()) {
            hydratedAttachmentsMeta.set(eid, atts);
          }
        }
        const potentialBodyIds = collectPotentialBodyEntryIds(
          batchAttIds,
          hydratedAttachmentsMeta,
        );
        const bodySizeMap =
          potentialBodyIds.length > 0
            ? this.db.listEntryBlobBodyTextSizesByEntryIds(potentialBodyIds)
            : new Map<string, number>();

        // Preserve exact recency order while bounding loaded attachment body_text <= 24 entries & <= 4 MiB per sub-batch
        let cursorIdx = 0;
        while (cursorIdx < chunk.length) {
          if (candidates.length >= recentVerifiedCap) {
            recentUnscannedSqlRemaining = true;
            break;
          }
          const subChunk: typeof chunk = [];
          const subBodyIds: string[] = [];
          let subBodyBytes = 0;
          while (cursorIdx < chunk.length) {
            const row = chunk[cursorIdx]!;
            const bBytes = bodySizeMap.get(row.itemId) ?? 0;
            if (
              bBytes > 0 &&
              subBodyIds.length > 0 &&
              (subBodyIds.length >= ATTACHMENT_HYDRATE_MAX_ENTRIES ||
                subBodyBytes + bBytes > ATTACHMENT_HYDRATE_MAX_BYTES)
            ) {
              break;
            }
            subChunk.push(row);
            if (bBytes > 0) {
              subBodyIds.push(row.itemId);
              subBodyBytes += bBytes;
            }
            cursorIdx += 1;
            if (
              subBodyIds.length >= ATTACHMENT_HYDRATE_MAX_ENTRIES ||
              subBodyBytes >= ATTACHMENT_HYDRATE_MAX_BYTES
            ) {
              break;
            }
          }
          const subBodyBlobs =
            subBodyIds.length > 0
              ? this.db.listEntryBlobsByEntryIds(subBodyIds, {
                  includeBodyText: true,
                })
              : null;

          for (const row of subChunk) {
            if (candidates.length >= recentVerifiedCap) {
              recentUnscannedSqlRemaining = true;
              break;
            }
            recentScannedSqlCount += 1;
            let preRejected = false;
            const entryAttMap =
              subBodyBlobs && subBodyBlobs.has(row.itemId)
                ? subBodyBlobs
                : hydratedAttachmentsMeta;
            const cand = evaluateHydratedEntry(
              row.itemId,
              row.sourceType,
              batchRecMap,
              batchSeaMap,
              batchDistMap,
              entryAttMap,
              () => {
                preRejected = true;
              },
            );
            if (preRejected || !cand) {
              recentRejectedSqlCount += 1;
              continue;
            }
            const hasVerifiedLexOrDate =
              cand.matchedBy.includes("fts") ||
              cand.matchedBy.includes("filter");
            if (!hasVerifiedLexOrDate) {
              recentRejectedSqlCount += 1;
              continue;
            }
            if (cand.coverageTier < 2) {
              recentFilteredWeakCount += 1;
              recentRejectedSqlCount += 1;
              continue;
            }
            candidates.push(cand);
          }
        }
        if (recentUnscannedSqlRemaining) {
          break;
        }
      }
    } else {
      const candEntryIds: string[] = [];
      for (const [itemId, sourceType] of candidateSourceMap.entries()) {
        if (sourceType !== "distillation") candEntryIds.push(itemId);
      }
      const potentialBodyIds = hydratedAttachmentsIncludeBodies
        ? []
        : collectPotentialBodyEntryIds(candEntryIds, hydratedAttachmentsMeta);
      const bodySizeMap =
        potentialBodyIds.length > 0
          ? this.db.listEntryBlobBodyTextSizesByEntryIds(potentialBodyIds)
          : new Map<string, number>();

      const withBodyIds: string[] = [];
      // 1) Evaluate all candidates without persisted attachment body_text using metadata-only map
      for (const [itemId, sourceType] of candidateSourceMap.entries()) {
        if (sourceType !== "distillation" && bodySizeMap.has(itemId)) {
          withBodyIds.push(itemId);
          continue;
        }
        const isSqlCountedCandidate =
          pass1Map.has(itemId) ||
          pass2Map.has(itemId) ||
          dateWindowMap.has(itemId);
        const cand = evaluateHydratedEntry(
          itemId,
          sourceType,
          hydratedRecords,
          hydratedSeabed,
          hydratedDists,
          hydratedAttachmentsMeta,
          () => {
            if (isSqlCountedCandidate) ftsRejectedByJsCount += 1;
          },
        );
        if (cand) candidates.push(cand);
      }

      // 2) Stream candidates WITH persisted attachment body_text in byte-bounded batches (<= 24 entries & <= 4 MiB)
      if (withBodyIds.length > 0) {
        const bodyBatches = buildByteBoundedEntryBatches(
          withBodyIds,
          bodySizeMap,
        );
        for (const batchIds of bodyBatches) {
          const batchBodyBlobs = this.db.listEntryBlobsByEntryIds(batchIds, {
            includeBodyText: true,
          });
          for (const itemId of batchIds) {
            const sourceType = candidateSourceMap.get(itemId)!;
            const isSqlCountedCandidate =
              pass1Map.has(itemId) ||
              pass2Map.has(itemId) ||
              dateWindowMap.has(itemId);
            const cand = evaluateHydratedEntry(
              itemId,
              sourceType,
              hydratedRecords,
              hydratedSeabed,
              hydratedDists,
              batchBodyBlobs,
              () => {
                if (isSqlCountedCandidate) ftsRejectedByJsCount += 1;
              },
            );
            if (cand) candidates.push(cand);
          }
        }
      }
    }

    // Pure-fact post-sanitization matchedTerms & absentTerms:
    // - single post-sanitization truth source across relevance & recent modes (zero raw FTS5 / stripped-ref oracle)
    // - non-CJK, identifier, alias, and CJK concepts all verified against full sanitized text (+ visible attachments)
    // - CJK runs emit ONLY maximal verbatim contiguous spans (>= 2 chars) occurring in >= 1 sanitized visible doc
    // - capped scans emit `atLeast: true` when verifiedCount > 0 and stay silent (never falsely absent) when 0
    const absentTerms: string[] = [];
    const seenAbsent = new Set<string>();
    const seenAbsentLower = new Set<string>();
    const pushAbsentTerm = (term: string): void => {
      const clean = term.trim();
      if (!clean || seenAbsent.has(clean)) return;
      seenAbsent.add(clean);
      seenAbsentLower.add(clean.toLowerCase());
      absentTerms.push(clean);
    };
    const matchedTermMap = new Map<string, SearchMatchedTerm>();
    const pushMatchedTerm = (
      term: string,
      docCount: number,
      atLeast = false,
    ): void => {
      const clean = term.trim();
      if (!clean || !Number.isFinite(docCount) || docCount <= 0) return;
      const key = clean.toLowerCase();
      const prev = matchedTermMap.get(key);
      if (
        !prev ||
        docCount > prev.docCount ||
        (docCount === prev.docCount && atLeast && !prev.atLeast)
      ) {
        matchedTermMap.set(key, {
          term: clean,
          docCount,
          ...(atLeast ? { atLeast: true } : {}),
        });
      }
    };
    const ABSENT_TRIM_PARTICLES = new Set(["的", "了", "吗", "呢", "啊"]);
    const PROBE_PER_BUCKET_LIMIT = SEARCH_CANDIDATE_POOL_CAP;

    const scanSanitizedFtsEntries = (
      ftsExpression: string,
      onSanitizedEntry: (
        entryId: string,
        combinedNorm: string,
        combinedLower: string,
      ) => void,
    ): { complete: boolean; total: number; scannedRows: number } => {
      if (ledgerRealmIds.length === 0 && seabedRealmIds.length === 0) {
        return { complete: true, total: 0, scannedRows: 0 };
      }
      const probeRes = this.db.searchFtsUnified({
        ftsExpression,
        ledgerRealmIds,
        seabedRealmIds,
        includeSuperseded,
        recordKinds: query.recordKinds,
        seabedKinds: query.seabedKinds,
        since: query.since,
        until: query.until,
        allowedEntryIds: query.allowedEntryIds,
        excludedItemIds: excludedDistillationIds,
        perBucketLimit: PROBE_PER_BUCKET_LIMIT,
      });
      const complete = probeRes.total <= probeRes.rows.length;
      if (probeRes.rows.length === 0) {
        return { complete, total: probeRes.total, scannedRows: 0 };
      }

      const probeRecIds: string[] = [];
      const probeSeaIds: string[] = [];
      const probeDistIds: string[] = [];
      for (const row of probeRes.rows) {
        if (row.sourceType === "record") probeRecIds.push(row.itemId);
        else if (row.sourceType === "seabed") probeSeaIds.push(row.itemId);
        else probeDistIds.push(row.itemId);
      }
      const probeRecs =
        probeRecIds.length > 0 ? this.db.getRecordsByIds(probeRecIds) : [];
      const probeSeas =
        probeSeaIds.length > 0
          ? this.db.getSeabedEntriesByIds(probeSeaIds)
          : [];
      const probeDists =
        probeDistIds.length > 0
          ? this.db.getDistillationsByIds(probeDistIds)
          : [];

      const visibleRecs = probeRecs.filter((r) => {
        if (r.sensitivity === "secret" || r.redactedAt !== null) return false;
        if (!vis.canSeeRecord(r)) return false;
        const sm = RECORD_STATUS_META[r.status];
        if (!sm.visibleInHistorySearch) return false;
        if (!includeSuperseded && !sm.visibleInDefaultSearch) return false;
        if (query.thingId && r.thingId !== query.thingId) return false;
        if (query.authorId && r.authorId !== query.authorId) return false;
        return matchesOccurredAtRange(r.occurredAt);
      });
      const probeRecRefs = collectRecordRefsForPreload(visibleRecs);
      if (probeRecRefs.length > 0) {
        vis.preloadRefVisibilityMeta(probeRecRefs);
      }
      const visibleSeas = probeSeas.filter((s) => {
        if (s.sensitivity === "secret" || s.redactedAt !== null) return false;
        if (!vis.canSeeSeabed(s)) return false;
        if (!includeSuperseded && s.archivedAt !== null) return false;
        if (query.thingId) return false;
        if (query.authorId && s.authorId !== query.authorId) return false;
        return matchesOccurredAtRange(s.occurredAt);
      });
      const visibleDists = probeDists.filter((d) => {
        if (d.status === "retracted" || d.layer === "card_object") return false;
        if (!canSeeScopedDistillation(d)) return false;
        if (!includeSuperseded && d.status !== "active") return false;
        if (query.thingId) return false;
        if (query.authorId && query.authorId !== "system") return false;
        return matchesOccurredAtRange(d.createdAt);
      });

      const entryTextById = new Map<
        string,
        { titleText: string; baseBodyText: string }
      >();
      for (const r of visibleRecs) {
        // Strictly sanitize record payload before evaluating so hidden/stripped ref keys
        // (proposalId, ruleId, sourceId, sourceRef) NEVER leak via matchedTerms!
        const cleanRec = vis.sanitizeRecord(r);
        entryTextById.set(r.id, {
          titleText: cleanRec.title,
          baseBodyText: buildRecordFtsBody(cleanRec.payload),
        });
      }
      for (const s of visibleSeas) {
        entryTextById.set(s.id, {
          titleText: `${s.kind}:${s.topicId ?? s.realmId}`,
          baseBodyText: s.text,
        });
      }
      for (const d of visibleDists) {
        const combined = `${normalizePreservingFullwidthDelimiters(`${d.layer}:${d.periodKey}`)}\n${normalizePreservingFullwidthDelimiters(d.narrativeMd)}`;
        onSanitizedEntry(d.id, combined, combined.toLowerCase());
      }

      const attCandidateIds = Array.from(entryTextById.keys());
      if (attCandidateIds.length > 0) {
        const metaMap = this.db.listEntryBlobsByEntryIds(attCandidateIds, {
          includeBodyText: false,
        });
        const potentialIds = collectPotentialBodyEntryIds(
          attCandidateIds,
          metaMap,
        );
        const sizeMap =
          potentialIds.length > 0
            ? this.db.listEntryBlobBodyTextSizesByEntryIds(potentialIds)
            : new Map<string, number>();

        const withBodyIds: string[] = [];
        for (const eid of attCandidateIds) {
          if (sizeMap.has(eid)) {
            withBodyIds.push(eid);
            continue;
          }
          const info = entryTextById.get(eid)!;
          const bodyWithMeta = appendAttachmentText(
            info.baseBodyText,
            metaMap.get(eid) ?? [],
          );
          const combined = `${normalizePreservingFullwidthDelimiters(info.titleText)}\n${normalizePreservingFullwidthDelimiters(bodyWithMeta)}`;
          onSanitizedEntry(eid, combined, combined.toLowerCase());
        }

        if (withBodyIds.length > 0) {
          for (const batchIds of buildByteBoundedEntryBatches(
            withBodyIds,
            sizeMap,
          )) {
            const fullBlobs = this.db.listEntryBlobsByEntryIds(batchIds, {
              includeBodyText: true,
            });
            for (const eid of batchIds) {
              const info = entryTextById.get(eid)!;
              const bodyWithFullAtts = appendAttachmentText(
                info.baseBodyText,
                fullBlobs.get(eid) ?? [],
              );
              const combined = `${normalizePreservingFullwidthDelimiters(info.titleText)}\n${normalizePreservingFullwidthDelimiters(bodyWithFullAtts)}`;
              onSanitizedEntry(eid, combined, combined.toLowerCase());
            }
          }
        }
      }

      return {
        complete,
        total: probeRes.total,
        scannedRows: probeRes.rows.length,
      };
    };

    const probeSanitizedVisibleConcept = (
      concept: SearchConcept,
    ): { matchedEntryIds: Set<string>; complete: boolean } => {
      const matchedEntryIds = new Set<string>();
      const scan = scanSanitizedFtsEntries(
        concept.ftsGroupExpr,
        (entryId, combinedNorm, combinedLower) => {
          if (concept.evaluateText(combinedNorm, combinedLower).covered) {
            matchedEntryIds.add(entryId);
          }
        },
      );
      return { matchedEntryIds, complete: scan.complete };
    };

    const probeSanitizedVisibleCjkRuns = (
      runsToProbe: readonly string[],
    ): {
      accumulator: CjkRunSpanBatchAccumulator;
      complete: boolean;
    } => {
      const accumulator = new CjkRunSpanBatchAccumulator(runsToProbe);
      if (runsToProbe.length === 0) {
        return { accumulator, complete: true };
      }
      const uniq = new Set<string>();
      const clauses: string[] = [];
      for (const run of runsToProbe) {
        const chars = Array.from(run);
        const effectiveLen = Math.min(chars.length, MAX_CJK_SPAN_SCANNED_CHARS);
        if (effectiveLen <= 2) {
          if ((visibleTermStats.termDf.get(run) ?? 0) === 0) continue;
          if (uniq.has(run)) continue;
          uniq.add(run);
          clauses.push(formatCjkFtsTerm(run));
        } else {
          for (let j = 0; j <= effectiveLen - 2; j += 1) {
            const bg = `${chars[j]!}${chars[j + 1]!}`;
            if ((visibleTermStats.termDf.get(bg) ?? 0) === 0) continue;
            if (uniq.has(bg)) continue;
            uniq.add(bg);
            clauses.push(formatCjkFtsTerm(bg));
          }
        }
      }
      if (clauses.length === 0) {
        return { accumulator, complete: true };
      }
      const ftsExpr =
        clauses.length === 1 ? clauses[0]! : `(${clauses.join(" OR ")})`;
      const scan = scanSanitizedFtsEntries(
        ftsExpr,
        (_entryId, _combinedNorm, combinedLower) => {
          accumulator.addDocument(combinedLower);
        },
      );
      return { accumulator, complete: scan.complete };
    };

    const collectVerifiedLinkedEntryIds = (conceptIdx: number): string[] => {
      const refs = aliasLinkedRefsByConceptIdx.get(conceptIdx);
      if (!refs || refs.length === 0) return [];
      const recIds: string[] = [];
      const seaIds: string[] = [];
      for (const ref of refs) {
        if (ref.sourceType === "record") recIds.push(ref.itemId);
        else seaIds.push(ref.itemId);
      }
      const verified: string[] = [];
      if (recIds.length > 0) {
        for (const r of this.db.getRecordsByIds(recIds)) {
          if (r.sensitivity === "secret" || r.redactedAt !== null) continue;
          if (!vis.canSeeRecord(r)) continue;
          const sm = RECORD_STATUS_META[r.status];
          if (!sm.visibleInHistorySearch) continue;
          if (!includeSuperseded && !sm.visibleInDefaultSearch) continue;
          if (query.thingId && r.thingId !== query.thingId) continue;
          if (query.authorId && r.authorId !== query.authorId) continue;
          if (!matchesOccurredAtRange(r.occurredAt)) continue;
          verified.push(r.id);
        }
      }
      if (seaIds.length > 0) {
        for (const s of this.db.getSeabedEntriesByIds(seaIds)) {
          if (s.sensitivity === "secret" || s.redactedAt !== null) continue;
          if (!vis.canSeeSeabed(s)) continue;
          if (!includeSuperseded && s.archivedAt !== null) continue;
          if (query.thingId) continue;
          if (query.authorId && s.authorId !== query.authorId) continue;
          if (!matchesOccurredAtRange(s.occurredAt)) continue;
          verified.push(s.id);
        }
      }
      return verified;
    };

    let cjkTermsTruncated = false;

    const emitCjkRunStats = (
      run: string,
      spanDocCounts: Map<string, number>,
      comboCounts: Map<string, CjkRunComboEntry>,
      scanCapped: boolean,
    ): void => {
      const fullChars = Array.from(run);
      if (fullChars.length === 0) return;

      const fullCount = spanDocCounts.get(run) ?? 0;
      if (fullCount > 0) {
        pushMatchedTerm(run, fullCount, scanCapped);
        return;
      }

      if (fullChars.length <= 2) {
        const rawDf = visibleTermStats.termDf.get(run) ?? 0;
        if (!scanCapped || rawDf === 0) {
          pushAbsentTerm(run);
        }
        return;
      }

      const effectiveL = Math.min(
        fullChars.length,
        MAX_CJK_SPAN_SCANNED_CHARS,
      );
      if (effectiveL < fullChars.length) {
        cjkTermsTruncated = true;
      }
      const chars =
        effectiveL < fullChars.length
          ? fullChars.slice(0, effectiveL)
          : fullChars;
      const boundedRun =
        effectiveL < fullChars.length ? chars.join("") : run;

      const utf16ToCp = new Int32Array(boundedRun.length + 1);
      let u16 = 0;
      for (let cp = 0; cp < effectiveL; cp += 1) {
        utf16ToCp[u16] = cp;
        u16 += chars[cp]!.length;
      }
      utf16ToCp[u16] = effectiveL;

      const findOccurrences = (span: string): Array<[number, number]> => {
        const occs: Array<[number, number]> = [];
        const spanCpLen = Array.from(span).length;
        let pos = boundedRun.indexOf(span);
        while (pos >= 0) {
          const cpStart = utf16ToCp[pos]!;
          occs.push([cpStart, cpStart + spanCpLen]);
          pos = boundedRun.indexOf(span, pos + 1);
        }
        return occs;
      };

      const comboList =
        comboCounts.size > 0 ? Array.from(comboCounts.values()) : [];
      const candidates: Array<{
        span: string;
        cnt: number;
        cpLen: number;
        occs: Array<[number, number]>;
      }> = [];
      for (const [span, rawCnt] of spanDocCounts.entries()) {
        const occs = findOccurrences(span);
        if (occs.length === 0) continue;
        let cnt = rawCnt;
        if (comboList.length > 0) {
          cnt = 0;
          for (let ci = 0; ci < comboList.length; ci += 1) {
            const combo = comboList[ci]!;
            let hit = false;
            for (let oi = 0; oi < occs.length; oi += 1) {
              const [os, oe] = occs[oi]!;
              if (intervalListContainsSpan(combo.intervals, os, oe)) {
                hit = true;
                break;
              }
            }
            if (hit) cnt += combo.count;
          }
        }
        if (cnt > 0) {
          const [os, oe] = occs[0]!;
          candidates.push({ span, cnt, cpLen: oe - os, occs });
        }
      }

      // O(S log S + S log L) interval sweep via Fenwick prefix-max tree:
      // Processing `cnt DESC, cpLen DESC` ensures every previously kept span satisfies
      // `otherCnt >= cnt` and is strictly longer on equal counts, so `span` is subsumed
      // iff any occurrence `[s, e)` has `max_{s_prev <= s} e_prev >= e`.
      candidates.sort(
        (a, b) =>
          b.cnt - a.cnt ||
          b.cpLen - a.cpLen ||
          a.span.localeCompare(b.span),
      );
      const bitSize = effectiveL + 2;
      const bit = new Int32Array(bitSize);
      const bitUpdateMax = (idx0: number, val: number): void => {
        for (let i = idx0 + 1; i < bitSize; i += i & -i) {
          if (val > bit[i]!) bit[i] = val;
        }
      };
      const bitQueryMax = (idx0: number): number => {
        let res = 0;
        for (let i = idx0 + 1; i > 0; i -= i & -i) {
          if (bit[i]! > res) res = bit[i]!;
        }
        return res;
      };

      const covered = new Uint8Array(effectiveL);
      let anyCovered = false;
      for (const cand of candidates) {
        let subsumed = false;
        for (let oi = 0; oi < cand.occs.length; oi += 1) {
          const [s, e] = cand.occs[oi]!;
          if (bitQueryMax(s) >= e) {
            subsumed = true;
            break;
          }
        }
        if (!subsumed) {
          pushMatchedTerm(cand.span, cand.cnt, scanCapped);
          for (let oi = 0; oi < cand.occs.length; oi += 1) {
            const [s, e] = cand.occs[oi]!;
            bitUpdateMax(s, e);
            for (let k = s; k < e; k += 1) covered[k] = 1;
            anyCovered = true;
          }
        }
      }

      let spanStart = -1;
      for (let j = 0; j <= effectiveL; j += 1) {
        const isUncovered = j < effectiveL && covered[j] === 0;
        if (isUncovered) {
          if (spanStart < 0) spanStart = j;
        } else if (spanStart >= 0) {
          let s = spanStart;
          let e = j;
          if (anyCovered) {
            while (s < e && ABSENT_TRIM_PARTICLES.has(chars[s]!)) s += 1;
            while (e > s && ABSENT_TRIM_PARTICLES.has(chars[e - 1]!)) e -= 1;
          }
          if (e - s >= 2) {
            let absenceProved = !scanCapped;
            if (!absenceProved) {
              absenceProved = true;
              for (let k = s; k <= e - 2; k += 1) {
                const bg = `${chars[k]!}${chars[k + 1]!}`;
                if ((visibleTermStats.termDf.get(bg) ?? 0) > 0) {
                  absenceProved = false;
                  break;
                }
              }
            }
            if (absenceProved) {
              pushAbsentTerm(chars.slice(s, e).join(""));
            }
          }
          spanStart = -1;
        }
      }
    };

    if (totalVisibleDocs > 0) {
      const seenCjkRuns = new Set<string>();
      const cjkRunsToProbe: string[] = [];
      let cjkProbeChars = 0;

      for (let i = 0; i < concepts.length; i += 1) {
        const c = concepts[i]!;
        if (c.aliasVariants && c.aliasVariants.length > 0) {
          const isLinkedCapped = aliasLinkedCappedByConceptIdx.has(i);
          if (fullPassVerified) {
            const verifiedUnionDf = conceptDf[i] ?? 0;
            if (isLinkedCapped) {
              pushMatchedTerm(
                c.raw,
                Math.max(verifiedUnionDf, ALIAS_OBJECT_LINK_RECALL_CAP),
                true,
              );
            } else if (verifiedUnionDf > 0) {
              pushMatchedTerm(c.raw, verifiedUnionDf, false);
            } else {
              pushAbsentTerm(c.raw);
            }
            continue;
          }

          const rawLexDf = visibleTermStats.termDf.get(aliasStatsKey(i)) ?? 0;
          const probe =
            rawLexDf > 0
              ? probeSanitizedVisibleConcept(c)
              : { matchedEntryIds: new Set<string>(), complete: true };
          for (const linkedId of collectVerifiedLinkedEntryIds(i)) {
            probe.matchedEntryIds.add(linkedId);
          }
          const verifiedCount = probe.matchedEntryIds.size;
          if (isLinkedCapped) {
            if (!query.authorId && !query.thingId) {
              pushMatchedTerm(
                c.raw,
                Math.max(verifiedCount, ALIAS_OBJECT_LINK_RECALL_CAP),
                true,
              );
            } else if (verifiedCount > 0) {
              pushMatchedTerm(c.raw, verifiedCount, true);
            }
          } else if (!probe.complete) {
            if (verifiedCount > 0) {
              pushMatchedTerm(c.raw, verifiedCount, true);
            }
          } else if (verifiedCount > 0) {
            pushMatchedTerm(c.raw, verifiedCount, false);
          } else {
            pushAbsentTerm(c.raw);
          }
          continue;
        }

        if (!c.isCjk) {
          const rawDf = visibleTermStats.termDf.get(c.raw) ?? 0;
          const verifiedMainDf = conceptDf[i] ?? 0;
          if (rawDf === 0) {
            pushAbsentTerm(c.raw);
          } else if (fullPassVerified) {
            if (verifiedMainDf > 0) {
              pushMatchedTerm(c.raw, verifiedMainDf, false);
            } else {
              pushAbsentTerm(c.raw);
            }
          } else if (verifiedMainDf >= rawDf && verifiedMainDf > 0) {
            pushMatchedTerm(c.raw, verifiedMainDf, false);
          } else if (verifiedMainDf >= PROBE_PER_BUCKET_LIMIT) {
            pushMatchedTerm(c.raw, verifiedMainDf, true);
          } else {
            const probe = probeSanitizedVisibleConcept(c);
            const verifiedCount = probe.matchedEntryIds.size;
            if (!probe.complete) {
              if (verifiedCount > 0) {
                pushMatchedTerm(c.raw, verifiedCount, true);
              }
            } else if (verifiedCount > 0) {
              pushMatchedTerm(c.raw, verifiedCount, false);
            } else {
              pushAbsentTerm(c.raw);
            }
          }
          continue;
        }

        const runs = c.cjkRuns && c.cjkRuns.length > 0 ? c.cjkRuns : [c.raw];
        for (const run of runs) {
          if (!run || seenCjkRuns.has(run)) continue;
          seenCjkRuns.add(run);
          const chars = Array.from(run);
          if (chars.length === 0) continue;

          // Fast-path raw absence check (sanitized df <= raw FTS df).
          if (isCjkRunRawAllZero(run, chars)) {
            pushAbsentTerm(run);
            continue;
          }

          if (fullPassVerified) {
            const data = cjkRunSpanAccumulator?.getRunData(run);
            if (!data) {
              cjkTermsTruncated = true;
              continue;
            }
            emitCjkRunStats(run, data.spanDocCounts, data.comboCounts, false);
          } else {
            const runCost = Math.min(chars.length, MAX_CJK_SPAN_SCANNED_CHARS);
            if (
              cjkRunsToProbe.length >= MAX_CJK_PROBE_RUNS ||
              (cjkRunsToProbe.length > 0 &&
                cjkProbeChars + runCost > MAX_CJK_PROBE_TOTAL_CHARS)
            ) {
              cjkTermsTruncated = true;
              continue;
            }
            cjkRunsToProbe.push(run);
            cjkProbeChars += runCost;
          }
        }
      }

      // Execute ONE single batched sanitized document scan for ALL probed CJK runs.
      if (cjkRunsToProbe.length > 0) {
        const batched = probeSanitizedVisibleCjkRuns(cjkRunsToProbe);
        for (const run of cjkRunsToProbe) {
          const data = batched.accumulator.getRunData(run);
          emitCjkRunStats(
            run,
            data?.spanDocCounts ?? new Map<string, number>(),
            data?.comboCounts ?? new Map<string, CjkRunComboEntry>(),
            !batched.complete,
          );
        }
      }
    }

    const allMatchedTerms: SearchMatchedTerm[] = Array.from(
      matchedTermMap.values(),
    )
      .filter((m) => m.docCount > 0 && !seenAbsentLower.has(m.term.toLowerCase()))
      .sort(
        (a, b) =>
          a.docCount - b.docCount ||
          a.term.toLowerCase().localeCompare(b.term.toLowerCase()),
      );
    const matchedTermsOmittedCount = Math.max(
      0,
      allMatchedTerms.length - MAX_MATCHED_TERMS,
    );
    const matchedTerms =
      matchedTermsOmittedCount > 0
        ? allMatchedTerms.slice(0, MAX_MATCHED_TERMS)
        : allMatchedTerms;

    // Step A: Compute comparable relevanceBand strictly within each (coverageTier, matchSource) group
    // (In `--sort recent`, keep relevanceBand corpus-independent so global FTS5 IDF changes never alter scores.)
    if (sort === "recent") {
      for (const c of candidates) {
        c.rawRelevance = 0;
        c.relevanceBand = 3;
      }
    } else {
      const groupBest = new Map<string, number>();
      for (const c of candidates) {
        const key = `${c.coverageTier}:${c.matchSource}`;
        const prev = groupBest.get(key);
        if (prev === undefined || c.rawRelevance > prev) {
          groupBest.set(key, c.rawRelevance);
        }
      }
      for (const c of candidates) {
        const best = groupBest.get(`${c.coverageTier}:${c.matchSource}`) ?? 0;
        if (c.matchSource === "vector") {
          const gap = best - c.rawRelevance;
          c.relevanceBand = gap <= 0.05 ? 3 : gap <= 0.12 ? 2 : 1;
        } else {
          if (best <= 0) {
            c.relevanceBand = 3;
          } else if (c.rawRelevance >= best * 0.85) {
            c.relevanceBand = 3;
          } else if (c.rawRelevance >= best * 0.6) {
            c.relevanceBand = 2;
          } else {
            c.relevanceBand = 1;
          }
        }
      }
    }

    // Step B: Batch fetch objectIds + visible MindObjects for sibling ranking & page objectRefs
    // Reuses any object-link rows already preloaded for alias-object scoring before evaluateCandidate().
    const entryCandidateIds = candidates
      .filter((c) => c.sourceType !== "distillation")
      .map((c) => c.id);
    const stepBObjMap = new Map<string, string[]>();
    const stepBVisibleObjById = new Map<string, MindObject>();
    if (entryCandidateIds.length > 0 && viewerRealm) {
      const missingStepBObjIds: string[] = [];
      for (const eid of entryCandidateIds) {
        if (preloadedEntryObjFetched.has(eid)) {
          const cached = preloadedEntryObjMap.get(eid);
          if (cached && cached.length > 0) {
            stepBObjMap.set(eid, cached);
          }
        } else {
          missingStepBObjIds.push(eid);
        }
      }
      if (missingStepBObjIds.length > 0) {
        const objMap = this.db.listObjectIdsByEntryIds(
          viewerRealm.orgId,
          missingStepBObjIds,
        );
        for (const [eid, oids] of objMap.entries()) {
          stepBObjMap.set(eid, oids);
        }
      }
      const allObjIds = Array.from(
        new Set(Array.from(stepBObjMap.values()).flat()),
      );
      if (allObjIds.length > 0) {
        for (const o of this.db.getObjectsByIds(allObjIds)) {
          if (
            o.orgId === viewerRealm.orgId &&
            allowedLedgerSet.has(o.realmId)
          ) {
            stepBVisibleObjById.set(o.id, o);
          }
        }
      }
      for (const c of candidates) {
        const rawObjs = stepBObjMap.get(c.id) ?? [];
        c.objectIds = rawObjs.filter((oid) => stepBVisibleObjById.has(oid));
      }
    }

    // Pre-compute unary isOlderSameObjectSibling within each exact sibling bucket
    // driven by SEARCH_RANKING_SPEC (all dimensions strictly preceding isOlderSameObjectSibling)
    const buckets = new Map<string, RankedCandidate[]>();
    for (const c of candidates) {
      const bKey = buildSiblingBucketKey(c);
      const list = buckets.get(bKey) ?? [];
      list.push(c);
      buckets.set(bKey, list);
    }

    for (const bucket of buckets.values()) {
      const newestByObj = new Map<
        string,
        { occurredAt: string; createdAt: string; id: string }
      >();
      for (const c of bucket) {
        if (c.occurredAt === null || c.objectIds.length === 0) continue;
        for (const oid of c.objectIds) {
          const cur = newestByObj.get(oid);
          if (
            !cur ||
            compareRecencyDesc(
              { occurredAt: c.occurredAt, createdAt: c.createdAt, id: c.id },
              cur,
            ) < 0
          ) {
            newestByObj.set(oid, {
              occurredAt: c.occurredAt,
              createdAt: c.createdAt,
              id: c.id,
            });
          }
        }
      }
      for (const c of bucket) {
        if (c.objectIds.length === 0) {
          c.isOlderSameObjectSibling = 0;
          continue;
        }
        let hasStrictlyNewerSibling = false;
        for (const oid of c.objectIds) {
          const newest = newestByObj.get(oid);
          if (!newest) continue;
          if (
            c.occurredAt === null ||
            compareRecencyDesc(newest, {
              occurredAt: c.occurredAt,
              createdAt: c.createdAt,
              id: c.id,
            }) < 0
          ) {
            hasStrictlyNewerSibling = true;
            break;
          }
        }
        c.isOlderSameObjectSibling = hasStrictlyNewerSibling ? 1 : 0;
      }
    }

    // Step C & D: Ordering
    if (sort === "recent") {
      // Exact recency total order matching SQLite searchFtsRecent:
      // validOccurredAtMs DESC NULLS LAST, validCreatedAtMs DESC NULLS LAST, id COLLATE BINARY DESC.
      candidates.sort((a, b) =>
        compareRecentOrderKeys(makeRecentOrderKey(a), makeRecentOrderKey(b)),
      );
    } else {
      // Step C: Optional opt-in intra-band focus tie-breaker (DEFAULT OFF)
      const focusBoostEnabled = query.focusBoost === true;
      if (focusBoostEnabled && viewerRealm) {
        const focusRealmSet = new Set(scope.focusRealmIds);
        const objRealmMap =
          scope.policy === "open" && entryCandidateIds.length > 0
            ? this.db.listObjectRealmIdsByEntryIds(
                viewerRealm.orgId,
                entryCandidateIds,
              )
            : new Map<string, string[]>();
        for (const c of candidates) {
          const derivedRealms =
            scope.policy === "open"
              ? [c.realmId, ...(objRealmMap.get(c.id) ?? [])]
              : [c.realmId];
          c.focusFlag = derivedRealms.some((rid) => focusRealmSet.has(rid))
            ? 1
            : 0;
        }
      }

      // Step D: Strict total-order lexicographic sort driven by SEARCH_RANKING_SPEC (id breaks final ties)
      candidates.sort((a, b) => {
        const nonRecency = compareRankedCandidatesNonRecency(a, b);
        if (nonRecency !== 0) return nonRecency;
        return compareRecencyDesc(a, b);
      });
    }

    // Optional internal minimum coverageTier filter (e.g. write-echo lexical fallback)
    if (query.minCoverageTier !== undefined && query.minCoverageTier > 0) {
      const minTier = query.minCoverageTier;
      for (let i = candidates.length - 1; i >= 0; i -= 1) {
        if (candidates[i]!.coverageTier < minTier) {
          candidates.splice(i, 1);
        }
      }
    }

    // Partition verified candidates internally by coverageTier (>= 2 vs < 2) for layered
    // front-page quotas and read-only historical/archived fallback sweep (never emitted as
    // opaque quality-tier labels on the public result).
    let filteredWeakCount = 0;
    let orderedCandidates: RankedCandidate[];
    let pageCandidates: RankedCandidate[];
    let fallbackHistoricalCount = 0;

    if (sort === "recent") {
      filteredWeakCount = recentFilteredWeakCount;
      orderedCandidates = candidates;
      pageCandidates = orderedCandidates.slice(offset, offset + limit);
    } else {
      const strongCandidates = candidates.filter((c) => c.coverageTier >= 2);
      const weakCandidates = candidates.filter((c) => c.coverageTier < 2);

      if (strongCandidates.length > 0) {
        const useLayeredQuota =
          !query.recordKinds &&
          !query.seabedKinds &&
          limit >= LAYERED_QUOTA_FRONT_SIZE;
        const front = useLayeredQuota
          ? applyLayeredFrontQuota(strongCandidates)
          : strongCandidates;
        orderedCandidates = applyLowCoverageDiversityCap([
          ...front,
          ...weakCandidates,
        ]);
        pageCandidates = orderedCandidates.slice(offset, offset + limit);
      } else {
        orderedCandidates = applyLowCoverageDiversityCap(weakCandidates);
        pageCandidates = orderedCandidates.slice(offset, offset + limit);

        // Auto Historical/Archived Fallback Sweep (strictly within caller-authorized scope!)
        const fallbackSlots = Math.min(
          MAX_FALLBACK_HISTORICAL_ITEMS,
          limit - pageCandidates.length,
        );
        const fallbackExpr =
          parsedQuery.ftsOrExpression ?? parsedQuery.ftsAndExpression;
        if (
          !includeSuperseded &&
          offset === 0 &&
          fallbackSlots > 0 &&
          !isPureDateQuery &&
          fallbackExpr &&
          (ledgerRealmIds.length > 0 || seabedRealmIds.length > 0)
        ) {
          const fbRes = this.db.searchFtsUnified({
            ftsExpression: fallbackExpr,
            ledgerRealmIds,
            seabedRealmIds,
            includeSuperseded: true,
            historicalOnly: true,
            recordKinds: query.recordKinds,
            seabedKinds: query.seabedKinds,
            since: query.since,
            until: query.until,
            allowedEntryIds: historicalAllowedEntryIds,
            excludedItemIds: excludedDistillationIds,
            perBucketLimit: Math.min(50, candidateLimit),
          });
          if (fbRes.rows.length > 0) {
            const fbRecIds: string[] = [];
            const fbSeaIds: string[] = [];
            const fbDistIds: string[] = [];
            const fbRowById = new Map<
              string,
              { sourceType: "record" | "seabed" | "distillation"; rank: number }
            >();
            for (const row of fbRes.rows) {
              if (fbRowById.has(row.itemId)) continue;
              fbRowById.set(row.itemId, {
                sourceType: row.sourceType,
                rank: row.rank,
              });
              if (row.sourceType === "record") fbRecIds.push(row.itemId);
              else if (row.sourceType === "seabed") fbSeaIds.push(row.itemId);
              else fbDistIds.push(row.itemId);
            }
            const fbRecMap =
              fbRecIds.length > 0
                ? new Map(
                    this.db.getRecordsByIds(fbRecIds).map((r) => [r.id, r]),
                  )
                : new Map<string, LedgerRecord>();
            const fbSeaMap =
              fbSeaIds.length > 0
                ? new Map(
                    this.db
                      .getSeabedEntriesByIds(fbSeaIds)
                      .map((s) => [s.id, s]),
                  )
                : new Map<string, SeabedEntry>();
            const fbDistMap =
              fbDistIds.length > 0
                ? new Map(
                    this.db
                      .getDistillationsByIds(fbDistIds)
                      .map((d) => [d.id, d]),
                  )
                : new Map<string, Distillation>();
            const fbAttIds = [...fbRecIds, ...fbSeaIds];
            if (fbAttIds.length > 0) {
              for (const [eid, atts] of this.db
                .listEntryBlobsByEntryIds(fbAttIds, { includeBodyText: false })
                .entries()) {
                hydratedAttachmentsMeta.set(eid, atts);
              }
            }
            const fbPotentialBodyIds = collectPotentialBodyEntryIds(
              fbAttIds,
              hydratedAttachmentsMeta,
            );
            const fbBodySizeMap =
              fbPotentialBodyIds.length > 0
                ? this.db.listEntryBlobBodyTextSizesByEntryIds(
                    fbPotentialBodyIds,
                  )
                : new Map<string, number>();

            const fbCandidates: RankedCandidate[] = [];
            const fbWithBodyIds: string[] = [];
            for (const [itemId, hit] of fbRowById.entries()) {
              if (
                hit.sourceType !== "distillation" &&
                fbBodySizeMap.has(itemId)
              ) {
                fbWithBodyIds.push(itemId);
                continue;
              }
              const cand = evaluateHydratedEntry(
                itemId,
                hit.sourceType,
                fbRecMap,
                fbSeaMap,
                fbDistMap,
                hydratedAttachmentsMeta,
                () => {},
                {
                  includeSuperseded: true,
                  isFallback: true,
                  overrideFtsHit: hit,
                },
              );
              if (cand) fbCandidates.push(cand);
            }
            if (fbWithBodyIds.length > 0) {
              for (const batchIds of buildByteBoundedEntryBatches(
                fbWithBodyIds,
                fbBodySizeMap,
              )) {
                const batchBodyBlobs = this.db.listEntryBlobsByEntryIds(
                  batchIds,
                  { includeBodyText: true },
                );
                for (const itemId of batchIds) {
                  const hit = fbRowById.get(itemId)!;
                  const cand = evaluateHydratedEntry(
                    itemId,
                    hit.sourceType,
                    fbRecMap,
                    fbSeaMap,
                    fbDistMap,
                    batchBodyBlobs,
                    () => {},
                    {
                      includeSuperseded: true,
                      isFallback: true,
                      overrideFtsHit: hit,
                    },
                  );
                  if (cand) fbCandidates.push(cand);
                }
              }
            }
            fbCandidates.sort((a, b) => {
              const nonRecency = compareRankedCandidatesNonRecency(a, b);
              if (nonRecency !== 0) return nonRecency;
              return compareRecencyDesc(a, b);
            });
            const pickedFallback = fbCandidates.slice(0, fallbackSlots);
            fallbackHistoricalCount = pickedFallback.length;
            for (const cand of pickedFallback) {
              pageCandidates.push(cand);
            }
          }
        }
      }
    }

    const recentResultsCapped =
      sort === "recent" &&
      (ftsCapped || recentUnscannedSqlRemaining || aliasLinkedCapped);
    // Count unique SQL-fetched candidates across FTS/date passes ONLY (never padded by
    // aliasLinkedCandidates or vector hits!) so unretrieved FTS matches cannot be masked.
    let sqlFetchedCount = 0;
    if (sort !== "recent" && ftsCapped) {
      const sqlFetchedIds = new Set<string>();
      for (const id of pass1Map.keys()) sqlFetchedIds.add(id);
      for (const id of pass2Map.keys()) sqlFetchedIds.add(id);
      for (const id of dateWindowMap.keys()) sqlFetchedIds.add(id);
      sqlFetchedCount = sqlFetchedIds.size;
    }
    const unretrievedSqlCount =
      sort !== "recent" && ftsCapped
        ? Math.max(0, sqlTotal - sqlFetchedCount)
        : 0;
    const ftsStillCapped = sort !== "recent" && ftsCapped && unretrievedSqlCount > 0;
    const candidateBound =
      sort === "recent"
        ? recentResultsCapped
          ? Math.max(candidates.length, sqlTotal - recentRejectedSqlCount)
          : candidates.length
        : ftsStillCapped
          ? candidates.length + unretrievedSqlCount
          : candidates.length;
    const totalMatched =
      fallbackHistoricalCount > 0
        ? orderedCandidates.length + fallbackHistoricalCount
        : orderedCandidates.length;

    // Preload refs ONLY for the returned page (O(1) SQL queries)
    const pageRefs: string[] = [];
    for (const c of pageCandidates) {
      if (c.record) {
        collectRecordRefsForPreload([c.record], pageRefs);
      } else if (c.seabed) {
        if (c.seabed.sourceRef) pageRefs.push(c.seabed.sourceRef);
      } else if (c.distillation) {
        collectDistillationRefsForPreload([c.distillation], pageRefs);
      }
    }
    vis.preloadRefs(pageRefs);

    const pageRecordsById = new Map<string, LedgerRecord>();
    const pageSeabedById = new Map<string, SeabedEntry>();
    for (const c of pageCandidates) {
      if (c.record) pageRecordsById.set(c.record.id, c.record);
      else if (c.seabed) pageSeabedById.set(c.seabed.id, c.seabed);
    }

    // Ensure fallback items also have their object links loaded cleanly
    if (fallbackHistoricalCount > 0 && viewerRealm) {
      const fbEntryIds = pageCandidates
        .slice(pageCandidates.length - fallbackHistoricalCount)
        .filter((cand) => cand.sourceType !== "distillation")
        .map((cand) => cand.id);
      if (fbEntryIds.length > 0) {
        const fbObjMap = this.db.listObjectIdsByEntryIds(
          viewerRealm.orgId,
          fbEntryIds,
        );
        const missingObjIds: string[] = [];
        for (const [eid, oids] of fbObjMap.entries()) {
          stepBObjMap.set(eid, oids);
          for (const oid of oids) {
            if (!stepBVisibleObjById.has(oid)) missingObjIds.push(oid);
          }
        }
        if (missingObjIds.length > 0) {
          for (const o of this.db.getObjectsByIds(
            Array.from(new Set(missingObjIds)),
          )) {
            if (
              o.orgId === viewerRealm.orgId &&
              allowedLedgerSet.has(o.realmId)
            ) {
              stepBVisibleObjById.set(o.id, o);
            }
          }
        }
      }
    }

    const page: RecallItem[] = annotateRecallPage(
      pageCandidates.map((c) => {
        const displayScore = computeRankedCandidateDisplayScore(c);
        const item = c.record
          ? toRecordItem(
              c.record,
              c.matchedBy,
              displayScore,
              concepts,
              c.bestPassage,
              conceptDf,
            )
          : c.seabed
            ? toSeabedItem(
                c.seabed,
                c.matchedBy,
                displayScore,
                concepts,
                c.bestPassage,
                conceptDf,
              )
            : toDistillationItem(
                c.distillation!,
                c.matchedBy,
                displayScore,
                concepts,
                c.bestPassage,
                conceptDf,
              );
        return item;
      }),
      {
        objIdsByEntry: stepBObjMap,
        visibleObjById: stepBVisibleObjById,
        recordsById: pageRecordsById,
        seabedById: pageSeabedById,
        attachmentsByEntry: hydratedAttachmentsMeta,
        lexicalQuery: query.query,
      },
    );

    const resultsCapped =
      sort === "recent"
        ? recentResultsCapped
        : ftsStillCapped ||
          vectorCapped ||
          aliasLinkedCapped ||
          candidates.length < candidateBound;

    const absentSuffix =
      absentTerms.length > 0
        ? `; absent in indexed text (use grep to check raw refs): ${absentTerms.join(", ")}`
        : "";
    const message =
      sort === "recent"
        ? page.length > 0
          ? `Found ${totalMatched} matching item(s) (FTS5, sorted by recent${recentFilteredWeakCount > 0 ? `; ${recentFilteredWeakCount} partial match(es) below coverage threshold excluded` : ""}).`
          : totalMatched > 0
            ? "No more results at this cursor."
            : resultsCapped
              ? `No verified lexical matches (coverageTier >= 2) within the ${recentScannedSqlCount} most recent scanned candidates (recent mode skips vector search${recentFilteredWeakCount > 0 ? `; ${recentFilteredWeakCount} partial lexical match(es) filtered` : ""}). Drop --sort recent or refine query terms / add --since, --until, or --about.`
              : recentFilteredWeakCount > 0
                ? `No recent matches met the lexical coverage threshold (recent mode ranks verified lexical matches with coverageTier >= 2 and skips vector search; ${recentFilteredWeakCount} partial match(es) were filtered). Drop --sort recent or refine query terms.`
                : `No verified lexical matches found in searched scope (recent mode ranks verified lexical matches with coverageTier >= 2 and skips vector search; drop --sort recent to include semantic matches${!includeSuperseded ? `, or check excluded flags: --history` : ""}).`
        : page.length > 0
          ? fallbackHistoricalCount > 0
            ? orderedCandidates.length > 0
              ? `Found ${orderedCandidates.length} active matching item(s) + ${fallbackHistoricalCount} historical/archived lead(s)${absentSuffix}.`
              : `No active matches found in searched scope; returning ${fallbackHistoricalCount} historical/archived lead(s)${absentSuffix}.`
            : `Found ${totalMatched} matching item(s)${vectorUsed ? " (FTS5 + vector hybrid)" : " (FTS5)"}${absentSuffix}.`
          : totalMatched > 0
            ? "No more results at this cursor."
            : resultsCapped
              ? formatEmptyRecallMessage({
                  includeSuperseded,
                  includeDescendantSeabed,
                  capped: true,
                })
              : emptyRecallMessage;

    const walkableCount = orderedCandidates.length;
    const hasMore =
      fallbackHistoricalCount > 0
        ? false
        : page.length > 0 && offset + page.length < orderedCandidates.length;

    return {
      result: {
        viewerRealmId: query.viewerRealmId,
        items: page,
        totalMatched,
        omittedCount: Math.max(0, totalMatched - offset - page.length),
        vectorUsed,
        ...(filteredWeakCount > 0 ? { filteredWeakCount } : {}),
        ...(matchedTerms.length > 0 ? { matchedTerms } : {}),
        ...(matchedTermsOmittedCount > 0 ? { matchedTermsOmittedCount } : {}),
        ...(absentTerms.length > 0 ? { absentTerms } : {}),
        ...(cjkTermsTruncated ? { termsTruncated: true } : {}),
        ...(aliasHints.length > 0 ? { aliasHints } : {}),
        ...(fallbackHistoricalCount > 0 ? { fallbackHistoricalCount } : {}),
        ...(hasDates
          ? { interpretedDates: dateConcepts.map((d) => d.label) }
          : {}),
        ...(resultsCapped
          ? {
              resultsCapped: true,
              walkableCount,
              ...(!vectorCapped && !aliasLinkedCapped
                ? { candidateBound: Math.max(walkableCount, candidateBound) }
                : {}),
            }
          : {}),
        message,
      },
      hasMore,
      ...(annotatedObjIdsByEntry
        ? { preloadedObjIdsByEntry: annotatedObjIdsByEntry }
        : {}),
      ...(annotatedVisibleObjects
        ? { preloadedSanitizedVisibleObjects: annotatedVisibleObjects }
        : {}),
    };
  }

  /**
   * Returns up to `limit` (default 3) active visible `finding`/`decision` sibling records
   * in the same `realmId` as `newRecord` sharing at least one visible object with `newRecord`
   * OR any visible record in `newRecord.supersedesIds`, created within 24h of `newRecord.createdAt`
   * or any visible superseded target's `createdAt`.
   */
  findObjectSiblingCandidatesForWrite(params: {
    actor: Actor;
    viewerRealmId: string;
    newRecord: LedgerRecord;
    retiredIds?: readonly string[];
    scopeCeiling?: AccessScope;
    limit?: number;
  }): {
    hasVisibleObjects: boolean;
    items: Array<{
      id: string;
      kind: RecordKind;
      realmPath: string;
      title: string;
      occurredAt: string | null;
    }>;
  } {
    const { newRecord } = params;
    const maxItems = Math.max(1, Math.min(params.limit ?? 3, 5));
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm || viewerRealm.orgId !== newRecord.orgId) {
      return { hasVisibleObjects: false, items: [] };
    }
    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy,
      includeDescendantSeabed: false,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;
    const readableLedgerSet = new Set(scope.readableLedgerIds);
    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      includeDescendantSeabed: false,
    });

    const visibleSuperseded =
      newRecord.supersedesIds.length > 0
        ? this.db
            .getRecordsByIds(newRecord.supersedesIds)
            .filter(
              (r) =>
                r.orgId === newRecord.orgId &&
                r.redactedAt === null &&
                r.sensitivity !== "secret" &&
                readableLedgerSet.has(r.realmId) &&
                vis.canSeeRecord(r),
            )
        : [];

    const sourceEntryIds = [
      newRecord.id,
      ...visibleSuperseded.map((r) => r.id),
    ];
    const objIdsByEntry = this.db.listObjectIdsByEntryIds(
      newRecord.orgId,
      sourceEntryIds,
    );
    const rawUnionObjIds = Array.from(
      new Set(Array.from(objIdsByEntry.values()).flat()),
    );
    if (rawUnionObjIds.length === 0) {
      return { hasVisibleObjects: false, items: [] };
    }

    const visibleUnionObjIds = this.db
      .getObjectsByIds(rawUnionObjIds)
      .filter(
        (o) =>
          o.orgId === newRecord.orgId && readableLedgerSet.has(o.realmId),
      )
      .map((o) => o.id);
    if (visibleUnionObjIds.length === 0) {
      return { hasVisibleObjects: false, items: [] };
    }

    const retiredIds =
      params.retiredIds !== undefined
        ? params.retiredIds
        : this.db.listRecordIdsRetiredBy(newRecord.orgId, newRecord.id);
    const excludedIds = new Set<string>([
      newRecord.id,
      ...newRecord.supersedesIds,
      ...retiredIds,
      ...newRecord.refs,
    ]);

    const WINDOW_MS = 24 * 60 * 60 * 1000;
    const anchorMsList: number[] = [];
    const newMs = Date.parse(newRecord.createdAt);
    if (Number.isFinite(newMs)) anchorMsList.push(newMs);
    for (const s of visibleSuperseded) {
      const sMs = Date.parse(s.createdAt);
      if (Number.isFinite(sMs)) anchorMsList.push(sMs);
    }
    if (anchorMsList.length === 0) {
      return { hasVisibleObjects: true, items: [] };
    }

    const linkedEntryIds = this.db
      .listEntryIdsForObjects(newRecord.orgId, visibleUnionObjIds)
      .filter((eid) => eid.startsWith("rec_") && !excludedIds.has(eid));
    if (linkedEntryIds.length === 0) {
      return { hasVisibleObjects: true, items: [] };
    }

    const matched = this.db
      .getRecordsByIds(linkedEntryIds)
      .filter((c) => {
        if (
          c.orgId !== newRecord.orgId ||
          c.realmId !== newRecord.realmId ||
          (c.kind !== "finding" && c.kind !== "decision") ||
          c.status !== "active" ||
          c.supersededById !== null ||
          c.retiredById != null ||
          c.redactedAt !== null ||
          c.sensitivity === "secret" ||
          excludedIds.has(c.id) ||
          !readableLedgerSet.has(c.realmId) ||
          !vis.canSeeRecord(c)
        ) {
          return false;
        }
        const candMs = Date.parse(c.createdAt);
        if (!Number.isFinite(candMs)) return false;
        return anchorMsList.some(
          (anchorMs) => Math.abs(candMs - anchorMs) <= WINDOW_MS,
        );
      });

    const newSessionHash =
      vis.projectEntryOriginSessionHash(newRecord) ??
      (!newRecord.originSessionHash && !newRecord.originSessionId
        ? (() => {
            const rawNew = this.db.getRecord(newRecord.id);
            return rawNew
              ? vis.projectEntryOriginSessionHash(rawNew)
              : undefined;
          })()
        : undefined);
    const candSessionHashById = new Map<string, string | undefined>();
    if (newSessionHash) {
      for (const c of matched) {
        candSessionHashById.set(c.id, vis.projectEntryOriginSessionHash(c));
      }
    }

    const affinityRank = (c: LedgerRecord): number => {
      if (newSessionHash) {
        const candSessionHash = candSessionHashById.get(c.id);
        if (candSessionHash && candSessionHash === newSessionHash) {
          return 2;
        }
      }
      if (c.authorId === newRecord.authorId) {
        return 1;
      }
      return 0;
    };

    matched.sort((a, b) => {
      const affDiff = affinityRank(b) - affinityRank(a);
      if (affDiff !== 0) return affDiff;
      const msDiff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      if (msDiff !== 0) return msDiff;
      return b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id);
    });

    return {
      hasVisibleObjects: true,
      items: matched.slice(0, maxItems).map((c) => ({
        id: c.id,
        kind: c.kind,
        realmPath: vis.getSanitizedRealmPath(c.realmId),
        title: c.title,
        occurredAt: c.occurredAt,
      })),
    };
  }

  // ---- Scoped Read Views (tree, ls, cat, replay, changes) — All Reusing visibility.ts & Batch SQL ----

  private buildObjectForest(objects: MindObject[]): ObjectTreeNode[] {
    const visibleIds = new Set(objects.map((o) => o.id));
    const nodeMap = new Map<string, ObjectTreeNode>();
    for (const obj of objects) {
      nodeMap.set(obj.id, { object: obj, children: [] });
    }
    const roots: ObjectTreeNode[] = [];
    for (const obj of objects) {
      const node = nodeMap.get(obj.id)!;
      if (obj.parentObjectId && visibleIds.has(obj.parentObjectId)) {
        nodeMap.get(obj.parentObjectId)!.children.push(node);
      } else {
        roots.push(node);
      }
    }
    return roots;
  }

  private resolveEntryObjectRefMap(params: {
    orgId: string;
    visibleObjects: MindObject[];
    readableLedgerIds: string[];
    vis: VisibilityHelpers;
  }): {
    refById: Map<string, EntryLinkedObjectRef>;
    preloadedInactiveObjects?: MindObject[];
    rawScopeObjects?: MindObject[];
  } {
    const refById = new Map<string, EntryLinkedObjectRef>();
    if (params.visibleObjects.length === 0) {
      return { refById };
    }
    const sanitizedVisible = params.vis.sanitizeObjects(params.visibleObjects);
    let dupKeys: Set<string>;
    let preloadedInactiveObjects: MindObject[] | undefined;
    let rawScopeObjects: MindObject[] | undefined;
    if (params.readableLedgerIds.length <= 1) {
      // Cross-realm name collisions require >= 2 visible realms; skip listObjects SQL.
      dupKeys = new Set<string>();
    } else {
      rawScopeObjects = this.db.listObjects({
        orgId: params.orgId,
        realmIds: params.readableLedgerIds,
      });
      preloadedInactiveObjects = rawScopeObjects.filter(isObjectInactive);
      dupKeys = computeDuplicateObjectKeys(rawScopeObjects);
    }
    for (const o of sanitizedVisible) {
      const rPath = params.vis.getSanitizedRealmPath(o.realmId);
      refById.set(o.id, {
        id: o.id,
        ref: formatCanonicalObjectRef(o, rPath, dupKeys),
        kind: o.kind,
        name: o.name,
        realmPath: rPath,
      });
    }
    return { refById, preloadedInactiveObjects, rawScopeObjects };
  }

  private buildLsEntryFromRecord(params: {
    rec: LedgerRecord;
    vis: VisibilityHelpers;
    objectIds: string[];
    objectRefs: EntryLinkedObjectRef[];
    resourceTags: string[];
    inactiveResolver: ReturnType<typeof createInactiveBadgeResolver>;
    attachmentCount?: number;
  }): LsEntry {
    const clean = params.vis.sanitizeRecord(params.rec);
    const originSessionHash = params.vis.projectEntryOriginSessionHash(clean);
    const guidanceKind = getRuleGuidanceKind(clean);
    const isMeth = isMethodologyRule(clean);
    const bodySnippet = isMeth
      ? ""
      : buildSnippet({
          payload: clean.payload,
          maxLen: 400,
        });
    const snippet = isMeth
      ? ""
      : buildSnippet({
          title: clean.title,
          text: bodySnippet ? `${clean.title} — ${bodySnippet}` : clean.title,
        });
    const inactive = params.inactiveResolver
      ? params.inactiveResolver.resolveForItem({
          itemId: clean.id,
          linkedObjectIds: params.objectIds,
          text: `${clean.title}\n${snippet}`,
        })
      : [];
    const attCount = params.attachmentCount;
    return {
      id: clean.id,
      behaviorClass: isRuleAsset(clean) ? "rule" : "conclusion",
      sourceType: "record",
      kind: clean.kind,
      extKind: clean.extKind,
      ...(guidanceKind ? { guidanceKind } : {}),
      realmId: clean.realmId,
      realmPath: params.vis.getSanitizedRealmPath(clean.realmId),
      status: clean.status,
      title: clean.title,
      snippet,
      authorId: clean.authorId,
      ...(originSessionHash ? { originSessionHash } : {}),
      confirmedByHuman: clean.confirmedByHuman,
      occurredAt: clean.occurredAt,
      createdAt: clean.createdAt,
      externalRef: clean.externalRef,
      sourceRef: clean.sourceRef,
      refs: clean.refs,
      supersedesId: clean.supersedesId,
      supersedesIds: clean.supersedesIds,
      supersededById: clean.supersededById,
      objectIds: params.objectIds,
      ...(params.objectRefs.length > 0 ? { objectRefs: params.objectRefs } : {}),
      resourceTags: params.resourceTags,
      ...(clean.aboutExplicitNone ? { aboutExplicitNone: true } : {}),
      ...(inactive.length > 0 ? { inactive } : {}),
      ...(attCount && attCount > 0 ? { attachmentCount: attCount } : {}),
    };
  }

  private buildLsEntryFromSeabed(params: {
    sea: SeabedEntry;
    vis: VisibilityHelpers;
    objectIds: string[];
    objectRefs: EntryLinkedObjectRef[];
    resourceTags: string[];
    inactiveResolver: ReturnType<typeof createInactiveBadgeResolver>;
    attachmentCount?: number;
  }): LsEntry {
    const clean = params.vis.sanitizeSeabed(params.sea);
    const originSessionHash = params.vis.projectEntryOriginSessionHash(clean);
    const canonicalSourceRef = formatStoredSourceRef(
      clean.sourceRef,
      params.vis.getSanitizedRealmPath,
    );
    const title = `${clean.kind}${clean.topicId ? ` (${clean.topicId})` : ""}`;
    const snippet = buildSnippet({ text: clean.text });
    const inactive = params.inactiveResolver
      ? params.inactiveResolver.resolveForItem({
          itemId: clean.id,
          linkedObjectIds: params.objectIds,
          text: `${title}\n${snippet}`,
        })
      : [];
    const attCount = params.attachmentCount;
    return {
      id: clean.id,
      behaviorClass: "raw",
      sourceType: "seabed",
      kind: clean.kind,
      extKind: null,
      realmId: clean.realmId,
      realmPath: params.vis.getSanitizedRealmPath(clean.realmId),
      status: clean.redactedAt ? "retracted" : "evidence",
      title,
      snippet,
      authorId: clean.authorId,
      ...(originSessionHash ? { originSessionHash } : {}),
      confirmedByHuman: clean.authorKind === "human",
      occurredAt: clean.occurredAt,
      createdAt: clean.createdAt,
      externalRef: null,
      sourceRef: canonicalSourceRef,
      refs: canonicalSourceRef ? [canonicalSourceRef] : [],
      supersedesId: null,
      supersedesIds: [],
      supersededById: null,
      objectIds: params.objectIds,
      ...(params.objectRefs.length > 0 ? { objectRefs: params.objectRefs } : {}),
      resourceTags: params.resourceTags,
      ...(inactive.length > 0 ? { inactive } : {}),
      ...(attCount && attCount > 0 ? { attachmentCount: attCount } : {}),
    };
  }

  private hydrateAuthorizedReplayAnchor(params: {
    orgId: string;
    anchorRec: LedgerRecord | null;
    anchorSea: SeabedEntry | null;
    vis: VisibilityHelpers;
    readableLedgerSet: Set<string>;
  }): LsEntry {
    const entryId = params.anchorRec ? params.anchorRec.id : params.anchorSea!.id;
    const objIdsByEntry = this.db.listObjectIdsByEntryIds(params.orgId, [entryId]);
    const tagsByEntry = this.db.listResourceTagsByEntryIds(params.orgId, [entryId]);
    const rawObjIds = objIdsByEntry.get(entryId) ?? [];
    const visibleObjs =
      rawObjIds.length > 0
        ? this.db
            .getObjectsByIds(rawObjIds)
            .filter(
              (o) =>
                o.orgId === params.orgId &&
                params.readableLedgerSet.has(o.realmId),
            )
        : [];
    const visibleObjSet = new Set(visibleObjs.map((o) => o.id));
    const readableLedgerIds = Array.from(params.readableLedgerSet);
    const {
      refById: visibleObjRefById,
      preloadedInactiveObjects,
    } = this.resolveEntryObjectRefMap({
      orgId: params.orgId,
      visibleObjects: visibleObjs,
      readableLedgerIds,
      vis: params.vis,
    });

    const refsToPreload: string[] = [];
    if (params.anchorRec) {
      collectRecordRefsForPreload([params.anchorRec], refsToPreload);
    } else if (params.anchorSea?.sourceRef) {
      refsToPreload.push(params.anchorSea.sourceRef);
    }
    params.vis.preloadRefs(refsToPreload);

    const inactiveResolver = createInactiveBadgeResolver(
      this.db,
      params.orgId,
      readableLedgerIds,
      preloadedInactiveObjects,
    );
    const objectIds = rawObjIds.filter((oid) => visibleObjSet.has(oid));
    const objectRefs = objectIds
      .map((oid) => visibleObjRefById.get(oid))
      .filter((x): x is EntryLinkedObjectRef => Boolean(x));
    const resourceTags = tagsByEntry.get(entryId) ?? [];

    if (params.anchorRec) {
      const attCount = isRecordEligibleForAttachments(
        params.anchorRec,
        params.orgId,
        params.vis.canSeeRecord,
      )
        ? this.db
            .countActiveAttachmentsByEntryIds(params.orgId, [params.anchorRec.id])
            .get(params.anchorRec.id)
        : undefined;
      return this.buildLsEntryFromRecord({
        rec: params.anchorRec,
        vis: params.vis,
        objectIds,
        objectRefs,
        resourceTags,
        inactiveResolver,
        attachmentCount: attCount,
      });
    }

    const sea = params.anchorSea!;
    const attCount = isSeabedEligibleForAttachments(
      sea,
      params.orgId,
      params.vis.canSeeSeabed,
    )
      ? this.db
          .countActiveAttachmentsByEntryIds(params.orgId, [sea.id])
          .get(sea.id)
      : undefined;
    return this.buildLsEntryFromSeabed({
      sea,
      vis: params.vis,
      objectIds,
      objectRefs,
      resourceTags,
      inactiveResolver,
      attachmentCount: attCount,
    });
  }

  private hydrateLsPage(params: {
    orgId: string;
    refs: UnifiedEntryRef[];
    vis: VisibilityHelpers;
    readableLedgerSet: Set<string>;
  }): LsEntry[] {
    if (params.refs.length === 0) return [];
    const recIds = params.refs
      .filter((r) => r.sourceType === "record")
      .map((r) => r.id);
    const seaIds = params.refs
      .filter((r) => r.sourceType === "seabed")
      .map((r) => r.id);

    const recsMap = new Map(
      this.db.getRecordsByIds(recIds).map((r) => [r.id, r]),
    );
    const seasMap = new Map(
      this.db.getSeabedEntriesByIds(seaIds).map((s) => [s.id, s]),
    );

    const allEntryIds = params.refs.map((r) => r.id);
    const objIdsByEntry = this.db.listObjectIdsByEntryIds(
      params.orgId,
      allEntryIds,
    );
    const tagsByEntry = this.db.listResourceTagsByEntryIds(
      params.orgId,
      allEntryIds,
    );

    const allLinkedObjIds = Array.from(
      new Set(Array.from(objIdsByEntry.values()).flat()),
    );
    const visibleObjs =
      allLinkedObjIds.length > 0
        ? this.db
            .getObjectsByIds(allLinkedObjIds)
            .filter(
              (o) =>
                o.orgId === params.orgId &&
                params.readableLedgerSet.has(o.realmId),
            )
        : [];
    const visibleObjSet = new Set(visibleObjs.map((o) => o.id));
    const readableLedgerIds = Array.from(params.readableLedgerSet);
    const {
      refById: visibleObjRefById,
      preloadedInactiveObjects,
    } = this.resolveEntryObjectRefMap({
      orgId: params.orgId,
      visibleObjects: visibleObjs,
      readableLedgerIds,
      vis: params.vis,
    });

    const refsToPreload = collectRecordRefsForPreload(recsMap.values());
    for (const s of seasMap.values()) {
      if (s.sourceRef) refsToPreload.push(s.sourceRef);
    }
    params.vis.preloadRefs(refsToPreload);

    const inactiveResolver = createInactiveBadgeResolver(
      this.db,
      params.orgId,
      readableLedgerIds,
      preloadedInactiveObjects,
    );

    const eligibleAttachmentIds: string[] = [];
    for (const ref of params.refs) {
      if (ref.sourceType === "record") {
        const rec = recsMap.get(ref.id);
        if (
          isRecordEligibleForAttachments(
            rec,
            params.orgId,
            params.vis.canSeeRecord,
          )
        ) {
          eligibleAttachmentIds.push(rec.id);
        }
      } else {
        const sea = seasMap.get(ref.id);
        if (
          isSeabedEligibleForAttachments(
            sea,
            params.orgId,
            params.vis.canSeeSeabed,
          )
        ) {
          eligibleAttachmentIds.push(sea.id);
        }
      }
    }
    const attachmentCountsByEntry =
      eligibleAttachmentIds.length > 0
        ? this.db.countActiveAttachmentsByEntryIds(
            params.orgId,
            eligibleAttachmentIds,
          )
        : new Map<string, number>();

    const out: LsEntry[] = [];
    for (const ref of params.refs) {
      const objectIds = (objIdsByEntry.get(ref.id) ?? []).filter((oid) =>
        visibleObjSet.has(oid),
      );
      const objectRefs = objectIds
        .map((oid) => visibleObjRefById.get(oid))
        .filter((x): x is EntryLinkedObjectRef => Boolean(x));
      const resourceTags = tagsByEntry.get(ref.id) ?? [];

      if (ref.sourceType === "record") {
        const rec = recsMap.get(ref.id);
        if (!rec || rec.sensitivity === "secret" || !params.vis.canSeeRecord(rec)) {
          continue;
        }
        out.push(
          this.buildLsEntryFromRecord({
            rec,
            vis: params.vis,
            objectIds,
            objectRefs,
            resourceTags,
            inactiveResolver,
            attachmentCount: attachmentCountsByEntry.get(rec.id),
          }),
        );
      } else {
        const sea = seasMap.get(ref.id);
        if (!sea || sea.sensitivity === "secret" || !params.vis.canSeeSeabed(sea)) {
          continue;
        }
        out.push(
          this.buildLsEntryFromSeabed({
            sea,
            vis: params.vis,
            objectIds,
            objectRefs,
            resourceTags,
            inactiveResolver,
            attachmentCount: attachmentCountsByEntry.get(sea.id),
          }),
        );
      }
    }
    return out;
  }

  tree(params: {
    actor: Actor;
    viewerRealmId: string;
    target?: string;
    depth?: number | "all";
    includeObjects?: boolean;
    includeArchived?: boolean;
    limit?: number;
    scopeCeiling?: AccessScope;
  }): TreeResult {
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    const org = this.db.getOrg(viewerRealm.orgId);
    if (!org) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }

    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy: org.policy,
      includeDescendantSeabed: false,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      includeDescendantSeabed: false,
    });

    const targetRealm = params.target
      ? resolveVisibleRealm({
          realms,
          orgId: org.id,
          ref: params.target,
          scope,
        })
      : vis.sanitizeRealm(viewerRealm);

    const depth = params.depth ?? 1;
    const includeObjects = params.includeObjects ?? true;
    const lineLimit = Math.max(1, Math.min(params.limit ?? 60, 500));

    const orgRealms = realms.filter((r) => r.orgId === org.id);
    const effectivelyArchivedIds = new Set<string>(
      orgRealms
        .filter((r) => isRealmEffectivelyArchived(orgRealms, r.id))
        .map((r) => r.id),
    );
    const allVisibleRealms = vis.sanitizeRealms(orgRealms);
    const visibleArchivedIds = new Set<string>(
      allVisibleRealms
        .filter((r) => effectivelyArchivedIds.has(r.id))
        .map((r) => r.id),
    );
    const effectiveIncludeArchived =
      Boolean(params.includeArchived) ||
      (Boolean(params.target) && visibleArchivedIds.has(targetRealm.id));
    const visibleRealms = effectiveIncludeArchived
      ? allVisibleRealms
      : allVisibleRealms.filter((r) => !visibleArchivedIds.has(r.id));
    const hiddenArchivedCount = effectiveIncludeArchived
      ? 0
      : visibleArchivedIds.size;
    const visibleRealmIds = new Set(visibleRealms.map((r) => r.id));

    const rawObjects = this.db.listObjects({
      orgId: org.id,
      realmIds: scope.readableLedgerIds,
    });
    const sanitizedObjects = vis.sanitizeObjects(rawObjects);
    const aliasesByObjectId = new Map<string, string[]>();
    if (includeObjects && sanitizedObjects.length > 0) {
      const aliasRows = this.db.listObjectAliases(
        sanitizedObjects.map((o) => o.id),
      );
      for (const row of aliasRows) {
        if (!(row.isExplicit || !row.isName)) continue;
        const arr = aliasesByObjectId.get(row.objectId);
        if (arr) {
          if (!arr.includes(row.alias)) arr.push(row.alias);
        } else {
          aliasesByObjectId.set(row.objectId, [row.alias]);
        }
      }
    }
    // Omit `objects.scope` from `tree` output so 500-object trees stay compact (scope surfaces in `show <object>`, `ls --only objects`, and `show /realm` objectIndex).
    // Attach explicit aliases ONLY when `includeObjects` is true and non-empty so Studio/picker alias lookup stays fresh and visibility-scoped after invalidation.
    const visibleObjects = sanitizedObjects.map((o) => {
      const aliases = includeObjects ? aliasesByObjectId.get(o.id) : undefined;
      if (o.scope === undefined && !aliases) return o;
      const { scope: _omitScope, ...rest } = o;
      return aliases ? { ...rest, aliases } : rest;
    });

    // Batch GROUP BY aggregate queries (3-4 SQL queries TOTAL regardless of DB size!)
    const readableLedgerSet = new Set(scope.readableLedgerIds);
    const readableSeabedSet = new Set(scope.readableSeabedIds);

    const recCounts = this.db.countActiveRecordsByRealm({
      realmIds: scope.readableLedgerIds,
      excludeSensitivities: ["secret"],
    });
    const seaCounts = this.db.countSeabedByRealm({
      realmIds: scope.readableSeabedIds,
      excludeSensitivities: ["secret"],
    });
    const objCounts = this.db.countObjectsByRealm({
      orgId: org.id,
      realmIds: scope.readableLedgerIds,
    });
    const linkedCounts =
      scope.policy === "open"
        ? this.db.countLinkedEntriesByObjectRealm({
            orgId: org.id,
            realmIds: scope.readableLedgerIds,
            excludeSensitivities: ["secret"],
          })
        : new Map<string, number>();

    // Build visible parent -> visible children adjacency using SANITIZED parentId
    const childrenByParent = new Map<string, Realm[]>();
    for (const r of visibleRealms) {
      if (r.parentId && visibleRealmIds.has(r.parentId)) {
        const list = childrenByParent.get(r.parentId) ?? [];
        list.push(r);
        childrenByParent.set(r.parentId, list);
      }
    }

    // Subtree rollups allowed ONLY on self + visible descendants in tree mode (and all realms in open mode).
    // Ancestors & @mounted realms expose direct-only counts (subtree* = null).
    const rollupEligibleSet =
      scope.policy === "open"
        ? visibleRealmIds
        : new Set<string>([viewerRealm.id, ...scope.descendantIds]);

    const subtreeMemo = new Map<
      string,
      {
        rules: number;
        conclusions: number;
        raw: number | null;
        objects: number;
      }
    >();

    const computeSubtree = (
      realmId: string,
      visited = new Set<string>(),
    ): {
      rules: number;
      conclusions: number;
      raw: number | null;
      objects: number;
    } => {
      if (subtreeMemo.has(realmId)) return subtreeMemo.get(realmId)!;
      if (visited.has(realmId)) {
        return { rules: 0, conclusions: 0, raw: null, objects: 0 };
      }
      visited.add(realmId);
      const rc = recCounts.get(realmId);
      let rules = readableLedgerSet.has(realmId) ? (rc?.rules ?? 0) : 0;
      let conclusions = readableLedgerSet.has(realmId)
        ? (rc?.conclusions ?? 0)
        : 0;
      let raw: number | null = readableSeabedSet.has(realmId)
        ? (seaCounts.get(realmId) ?? 0)
        : null;
      let objects = readableLedgerSet.has(realmId)
        ? (objCounts.get(realmId) ?? 0)
        : 0;

      for (const child of childrenByParent.get(realmId) ?? []) {
        const sub = computeSubtree(child.id, visited);
        rules += sub.rules;
        conclusions += sub.conclusions;
        objects += sub.objects;
        if (raw === null || sub.raw === null) {
          raw = null;
        } else {
          raw += sub.raw;
        }
      }
      const res = { rules, conclusions, raw, objects };
      subtreeMemo.set(realmId, res);
      return res;
    };

    const countsByRealm = new Map<string, RealmTreeCounts>();
    for (const r of visibleRealms) {
      const rc = recCounts.get(r.id);
      const directRules = readableLedgerSet.has(r.id) ? (rc?.rules ?? 0) : 0;
      const directConclusions = readableLedgerSet.has(r.id)
        ? (rc?.conclusions ?? 0)
        : 0;
      const directRaw = readableSeabedSet.has(r.id)
        ? (seaCounts.get(r.id) ?? 0)
        : null;
      const directObjects = readableLedgerSet.has(r.id)
        ? (objCounts.get(r.id) ?? 0)
        : 0;
      const childRealmsCount = (childrenByParent.get(r.id) ?? []).length;

      const allowRollup = rollupEligibleSet.has(r.id);
      const sub = allowRollup ? computeSubtree(r.id) : null;

      countsByRealm.set(r.id, {
        directRules,
        directConclusions,
        directRaw,
        directObjects,
        subtreeRules: sub ? sub.rules : null,
        subtreeConclusions: sub ? sub.conclusions : null,
        subtreeRaw: sub ? sub.raw : null,
        subtreeObjects: sub ? sub.objects : null,
        linkedViaObjects:
          scope.policy === "open" ? (linkedCounts.get(r.id) ?? 0) : null,
        childRealmsCount,
      });
    }

    const objsByRealm = new Map<string, MindObject[]>();
    if (includeObjects) {
      for (const obj of visibleObjects) {
        const arr = objsByRealm.get(obj.realmId) ?? [];
        arr.push(obj);
        objsByRealm.set(obj.realmId, arr);
      }
    }

    const buildNode = (realm: Realm, currentDepth: number): RealmTreeNode => {
      const canExpand = depth === "all" || currentDepth < depth;
      const childRealms = canExpand ? (childrenByParent.get(realm.id) ?? []) : [];
      return {
        realm,
        counts: countsByRealm.get(realm.id)!,
        objects: includeObjects
          ? this.buildObjectForest(objsByRealm.get(realm.id) ?? [])
          : [],
        children: childRealms.map((c) => buildNode(c, currentDepth + 1)),
        ...(effectivelyArchivedIds.has(realm.id)
          ? { effectivelyArchived: true }
          : {}),
      };
    };

    let realmTree: RealmTreeNode[];
    if (params.target) {
      const rootNode = visibleRealms.find((r) => r.id === targetRealm.id);
      realmTree = rootNode ? [buildNode(rootNode, 0)] : [];
    } else {
      const rootRealms = visibleRealms.filter(
        (r) => !r.parentId || !visibleRealmIds.has(r.parentId),
      );
      realmTree = rootRealms.map((r) => buildNode(r, 0));
    }

    return {
      org,
      viewerRealmId: viewerRealm.id,
      targetRealmId: targetRealm.id,
      depth,
      includeObjects,
      lineLimit,
      realms: visibleRealms,
      objects: includeObjects ? visibleObjects : [],
      realmTree,
      objectTree: includeObjects ? this.buildObjectForest(visibleObjects) : [],
      ...(hiddenArchivedCount > 0 ? { hiddenArchivedCount } : {}),
    };
  }

  async ls(params: {
    actor: Actor;
    viewerRealmId: string;
    ref?: string;
    target?: string;
    targetType?: LsTargetType;
    only?: LsOnlyFilter;
    mode?: LsMode;
    includeImported?: boolean;
    declaredNone?: boolean;
    kind?: string;
    kinds?: string[];
    tag?: string;
    about?: string;
    since?: string;
    until?: string;
    history?: boolean;
    includeSuperseded?: boolean;
    includeDescendantSeabed?: boolean;
    limit?: number;
    offset?: number;
    cursor?: string;
    scopeCeiling?: AccessScope;
  }): Promise<LsResult> {
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const realmsById = new Map(realms.map((r) => [r.id, r]));
    const viewerRealm = realmsById.get(params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
    const includeSuperseded = Boolean(
      params.includeSuperseded || params.history,
    );
    const includeDescendantSeabed = Boolean(params.includeDescendantSeabed);
    const limit = Math.max(1, Math.min(params.limit ?? 20, 200));
    const offset =
      params.cursor !== undefined
        ? parseNumericCursor(params.cursor)
        : Math.max(0, params.offset ?? 0);

    const onlyFilter = params.only;
    if (
      onlyFilter !== undefined &&
      onlyFilter !== "realms" &&
      onlyFilter !== "objects" &&
      onlyFilter !== "entries" &&
      onlyFilter !== "files"
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid --only filter "${String(onlyFilter)}". Allowed: realms, objects, entries, files`,
      );
    }

    const mode = params.mode;
    if (mode !== undefined && mode !== "unfiled" && mode !== "mentions") {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid ls mode "${String(mode)}". Allowed: unfiled, mentions`,
      );
    }
    const includeImported = Boolean(params.includeImported);
    const declaredNone = Boolean(params.declaredNone);
    if ((includeImported || declaredNone) && mode !== "unfiled") {
      throw new MindError(
        "INVALID_INPUT",
        `ls ${declaredNone ? "--declared-none" : "--include-imported"} requires --unfiled`,
        { try: "meru-mind ls / --unfiled" },
      );
    }
    if (includeImported && declaredNone) {
      throw new MindError(
        "INVALID_INPUT",
        "Cannot combine --include-imported and --declared-none",
        { try: "meru-mind ls / --unfiled --declared-none" },
      );
    }

    const kindList = Array.from(
      new Set(
        [
          ...(params.kinds ?? []),
          ...(params.kind
            ? params.kind
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : []),
        ].map((k) => k.toLowerCase()),
      ),
    );
    for (const k of kindList) {
      if (!VALID_RECORD_KINDS_SET.has(k) && !VALID_SEABED_KINDS_SET.has(k)) {
        throw new MindError(
          "INVALID_INPUT",
          `Invalid kind filter "${k}". Allowed record kinds: decision, finding, receipt, claim, proposal, verdict, thing, rule; raw kinds: message, artifact, evidence, signal`,
        );
      }
    }

    // Centralized mode mutual-exclusion gate (S15: enforced identically for CLI, stdio MCP, HTTP, HTTP MCP)
    if (mode !== undefined) {
      if (includeSuperseded) {
        throw new MindError(
          "INVALID_INPUT",
          `ls --${mode} cannot be combined with --history`,
        );
      }
      if (params.about?.trim()) {
        throw new MindError(
          "INVALID_INPUT",
          `ls --${mode} cannot be combined with --about`,
        );
      }
      if (includeDescendantSeabed) {
        throw new MindError(
          "INVALID_INPUT",
          `ls --${mode} cannot be combined with --include-descendant-seabed`,
        );
      }
      if (params.tag?.trim()) {
        throw new MindError(
          "INVALID_INPUT",
          `ls --${mode} cannot be combined with --tag`,
        );
      }
      if (onlyFilter !== undefined && onlyFilter !== "entries") {
        throw new MindError(
          "INVALID_INPUT",
          `ls --${mode} only allows --only entries (got "${onlyFilter}")`,
        );
      }
      for (const k of kindList) {
        if (!UNFILED_RECORD_KINDS_SET.has(k)) {
          throw new MindError(
            "INVALID_INPUT",
            `ls --${mode} only allows everyday record kinds (decision, finding, receipt, claim, proposal, verdict); "${k}" is not allowed`,
          );
        }
      }
      if (mode === "mentions" && (params.since?.trim() || params.until?.trim())) {
        throw new MindError(
          "INVALID_INPUT",
          "ls --mentions cannot be combined with --since or --until (window is fixed to created_at within the last 90 days)",
        );
      }
    }

    validateIsoRange(params.since, params.until);

    const tagFilter = params.tag?.trim()
      ? normalizeResourceTag(params.tag.trim())
      : undefined;

    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy,
      includeDescendantSeabed,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    const readableLedgerSet = new Set(scope.readableLedgerIds);
    const readableSeabedSet = new Set(scope.readableSeabedIds);

    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      includeDescendantSeabed,
    });

    const rawTarget = (params.ref ?? params.target)?.trim() || viewerRealm.id;

    // Support both legacy explicit SDK prefixes (realm:, obj:, thing:, tag:)
    // AND the canonical 4-shape V0.2a-Surface ref grammar (/realm, @mounted/alias, <kind>:<name>, /realm/<kind>:<name>, obj_..., rec_.../sea_..., file:...).
    let targetType: LsTargetType | "unified_object";
    let normalizedRef = rawTarget;
    let parsedUnifiedObj: Extract<
      ReturnType<typeof parseRefSyntax>,
      { kind: "object" }
    > | null = null;

    if (params.targetType) {
      targetType = params.targetType;
      if (targetType === "realm" && normalizedRef.startsWith("realm:")) {
        normalizedRef = normalizedRef.slice("realm:".length).trim();
      } else if (targetType === "object" && normalizedRef.startsWith("obj:")) {
        normalizedRef = normalizedRef.slice("obj:".length).trim();
      } else if (targetType === "thing" && normalizedRef.startsWith("thing:")) {
        normalizedRef = normalizedRef.slice("thing:".length).trim();
      } else if (targetType === "resource" && normalizedRef.startsWith("tag:")) {
        normalizedRef = normalizedRef.slice("tag:".length).trim();
      }
    } else if (rawTarget.startsWith("realm:")) {
      targetType = "realm";
      normalizedRef = rawTarget.slice("realm:".length).trim();
    } else if (rawTarget.startsWith("obj:")) {
      targetType = "object";
      normalizedRef = rawTarget.slice("obj:".length).trim();
    } else if (rawTarget.startsWith("tag:")) {
      targetType = "resource";
      normalizedRef = rawTarget.slice("tag:".length).trim();
    } else {
      const parsed = parseRefSyntax(rawTarget);
      if (
        parsed.kind === "entry" ||
        parsed.kind === "file" ||
        parsed.kind === "attachment"
      ) {
        throw new MindError(
          "NOT_LISTABLE",
          `Reference "${rawTarget}" is a ${parsed.kind} and cannot be listed with ls`,
          { try: `meru-mind show ${rawTarget}` },
        );
      }
      if (parsed.kind === "realm") {
        targetType = "realm";
        normalizedRef = parsed.realmRef;
      } else {
        targetType = "unified_object";
        parsedUnifiedObj = parsed;
      }
    }

    // Optional --about unified object filter when listing a realm
    let aboutEntryIdsFilter: string[] | undefined;
    let aboutGuidanceTarget: GuidanceObjectRefTarget | undefined;
    if (params.about?.trim()) {
      const aboutParsed = parseRefSyntax(params.about.trim());
      if (aboutParsed.kind !== "object") {
        throw new MindError(
          "INVALID_REF",
          `Invalid --about reference "${params.about}": expected <kind>:<name>, /<realm>/<kind>:<name>, or obj_...`,
          { try: `meru-mind ls ${rawTarget} --about service:api` },
        );
      }
      const aboutResolved = resolveUnifiedObjectRead({
        db: this.db,
        realms,
        orgId: viewerRealm.orgId,
        parsed: aboutParsed,
        scope,
        vis,
        verb: "ls",
        allowEmpty: true,
        includeSuperseded: Boolean(params.history),
      });
      aboutEntryIdsFilter = aboutResolved.entryIds;
      aboutGuidanceTarget = {
        object: aboutResolved.object,
        objectKind: aboutResolved.objectKind,
        objectName: aboutResolved.objectName,
        scopedRealmId: aboutResolved.scopedRealmId,
      };
    }

    let resolvedId = normalizedRef;
    let displayTarget = rawTarget;
    let targetRealmArchived = false;
    let driveFiles: LsDriveFileItem[] | undefined;
    let subRealms: LsResult["subRealms"] | undefined;
    let objectsList: LsObjectSummary[] | undefined;
    let skippedGenericAliases: string[] | undefined;
    let skippedAmbiguousAliases: string[] | undefined;
    let mentionsApproximate = false;
    let importedUnfiledCount = 0;
    let resolvedFrom: string | undefined;
    let resolvedAs: string | undefined;
    let lsPrimaryGuidanceScope: GuidanceTargetScope = {
      realmId: viewerRealm.id,
      realmPath: vis.getSanitizedRealmPath(viewerRealm.id),
      ...(aboutGuidanceTarget ? { primaryObject: aboutGuidanceTarget } : {}),
    };
    let unifiedRes: { rows: UnifiedEntryRef[]; total: number } = {
      rows: [],
      total: 0,
    };

    if (mode === "unfiled") {
      if (targetType !== "realm") {
        throw new MindError(
          "INVALID_INPUT",
          'ls --unfiled requires a realm reference (e.g. /ops or omitted for bound realm)',
          { try: "meru-mind ls / --unfiled" },
        );
      }
      const targetRealm = resolveVisibleRealm({
        realms,
        orgId: viewerRealm.orgId,
        ref: normalizedRef,
        scope,
      });
      resolvedId = targetRealm.id;
      displayTarget = targetRealm.path;
      targetRealmArchived = isRealmEffectivelyArchived(realms, targetRealm.id);
      lsPrimaryGuidanceScope = {
        realmId: targetRealm.id,
        realmPath: targetRealm.path,
        ...(aboutGuidanceTarget ? { primaryObject: aboutGuidanceTarget } : {}),
      };
      if (readableLedgerSet.has(targetRealm.id)) {
        const unfiledKinds =
          kindList.length > 0 ? (kindList as RecordKind[]) : undefined;
        unifiedRes = this.db.lsUnfiledRecords({
          orgId: viewerRealm.orgId,
          targetRealmId: targetRealm.id,
          visibleRealmIds: scope.readableLedgerIds,
          kinds: unfiledKinds,
          since: params.since,
          until: params.until,
          includeImported,
          declaredNone,
          limit,
          offset,
        });
        if (!declaredNone) {
          importedUnfiledCount = this.db.countImportedUnfiledRecords({
            orgId: viewerRealm.orgId,
            targetRealmId: targetRealm.id,
            visibleRealmIds: scope.readableLedgerIds,
            kinds: unfiledKinds,
            since: params.since,
            until: params.until,
          });
        }
      }
    } else if (mode === "mentions") {
      if (targetType !== "unified_object" && targetType !== "object") {
        throw new MindError(
          "INVALID_INPUT",
          'ls --mentions requires an object reference (<kind>:<name>, /<realm>/<kind>:<name>, or obj_...)',
          { try: "meru-mind ls service:api --mentions" },
        );
      }
      let targetObj: MindObject | null = null;
      if (targetType === "unified_object" && parsedUnifiedObj) {
        const resolved = resolveUnifiedObjectRead({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          parsed: parsedUnifiedObj,
          scope,
          vis,
          verb: "ls",
        });
        if (!resolved.object) {
          throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
        }
        targetObj = resolved.object;
        resolvedId = resolved.object.id;
        displayTarget = resolved.canonicalRef;
      } else {
        const visibleObjects = vis.sanitizeObjects(
          this.db.listObjects({
            orgId: viewerRealm.orgId,
            realmIds: scope.readableLedgerIds,
          }),
        );
        targetObj =
          visibleObjects.find((o) => o.id === normalizedRef) ??
          visibleObjects.find(
            (o) =>
              o.name.toLowerCase() === normalizedRef.toLowerCase() ||
              `${o.kind}:${o.name}`.toLowerCase() === normalizedRef.toLowerCase(),
          ) ??
          null;
        if (!targetObj) {
          throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
        }
        resolvedId = targetObj.id;
        const dupKeys = computeDuplicateObjectKeys(visibleObjects);
        displayTarget = formatCanonicalObjectRef(
          targetObj,
          vis.getSanitizedRealmPath(targetObj.realmId),
          dupKeys,
        );
      }

      const mentionsRes = findUnfiledMentionsForObject({
        db: this.db,
        orgId: viewerRealm.orgId,
        object: targetObj,
        visibleRealmIds: scope.readableLedgerIds,
        kinds: kindList.length > 0 ? (kindList as RecordKind[]) : undefined,
      });
      lsPrimaryGuidanceScope = {
        realmId: targetObj.realmId,
        realmPath: vis.getSanitizedRealmPath(targetObj.realmId),
        primaryObject: {
          object: targetObj,
          objectKind: targetObj.kind,
          objectName: targetObj.name,
          scopedRealmId: targetObj.realmId,
        },
      };
      if (mentionsRes.skippedGenericAliases.length > 0) {
        skippedGenericAliases = mentionsRes.skippedGenericAliases;
      }
      if (mentionsRes.skippedAmbiguousAliases.length > 0) {
        skippedAmbiguousAliases = mentionsRes.skippedAmbiguousAliases;
      }
      mentionsApproximate = mentionsRes.approximate;

      if (mentionsRes.matchedRecordIds.length > 0) {
        unifiedRes = this.db.lsEntriesByIdsUnified({
          orgId: viewerRealm.orgId,
          entryIds: mentionsRes.matchedRecordIds,
          ledgerRealmIds: scope.readableLedgerIds,
          seabedRealmIds: [],
          includeSuperseded: false,
          kinds: kindList.length > 0 ? kindList : undefined,
          excludeSensitivities: ["secret"],
          limit,
          offset,
        });
      }
    } else if (targetType === "realm") {
      let targetRealm: Realm | null = null;
      try {
        targetRealm = resolveVisibleRealm({
          realms,
          orgId: viewerRealm.orgId,
          ref: normalizedRef,
          scope,
        });
      } catch (err) {
        const rawPositional = (params.ref ?? params.target)?.trim() ?? "";
        if (!params.targetType && rawPositional.startsWith("/")) {
          const fallback = resolveReadOnlyPathAliasFallback({
            db: this.db,
            orgId: viewerRealm.orgId,
            rawRef: rawPositional,
            scope,
            vis,
            verb: "ls",
            originalError: err,
          });
          const nextParsed = parseRefSyntax(fallback.canonicalRef);
          if (nextParsed.kind !== "object") {
            throw err;
          }
          resolvedFrom = fallback.resolvedFrom;
          resolvedAs = fallback.canonicalRef;
          targetType = "unified_object";
          const resolved = resolveUnifiedObjectRead({
            db: this.db,
            realms,
            orgId: viewerRealm.orgId,
            parsed: nextParsed,
            scope,
            vis,
            verb: "ls",
            includeSuperseded: Boolean(params.history),
          });
          resolvedId = resolved.object?.id ?? resolved.canonicalRef;
          displayTarget = resolved.canonicalRef;
          const fallbackRealmId =
            resolved.object?.realmId ?? resolved.scopedRealmId ?? viewerRealm.id;
          lsPrimaryGuidanceScope = {
            realmId: fallbackRealmId,
            realmPath: resolved.realmPath ?? vis.getSanitizedRealmPath(fallbackRealmId),
            primaryObject: {
              object: resolved.object,
              objectKind: resolved.objectKind,
              objectName: resolved.objectName,
              scopedRealmId: resolved.scopedRealmId,
            },
          };
          let candidateIds = resolved.entryIds;
          if (aboutEntryIdsFilter !== undefined) {
            const allowSet = new Set(aboutEntryIdsFilter);
            candidateIds = candidateIds.filter((id) => allowSet.has(id));
          }
          unifiedRes = this.db.lsEntriesByIdsUnified({
            orgId: viewerRealm.orgId,
            entryIds: candidateIds,
            ledgerRealmIds: resolved.ledgerRealmIds,
            seabedRealmIds: resolved.seabedRealmIds,
            includeSuperseded,
            kinds: kindList.length > 0 ? kindList : undefined,
            tag: tagFilter,
            since: params.since,
            until: params.until,
            excludeSensitivities: ["secret"],
            limit,
            offset,
          });
        } else {
          throw err;
        }
      }

      if (targetRealm) {
        resolvedId = targetRealm.id;
        displayTarget = targetRealm.path;
        targetRealmArchived = isRealmEffectivelyArchived(realms, targetRealm.id);
        lsPrimaryGuidanceScope = {
          realmId: targetRealm.id,
          realmPath: targetRealm.path,
          ...(aboutGuidanceTarget ? { primaryObject: aboutGuidanceTarget } : {}),
        };

        const wantEntries = !onlyFilter || onlyFilter === "entries";
        const wantRealms = !onlyFilter || onlyFilter === "realms";
        const wantObjects = !onlyFilter || onlyFilter === "objects";
        const wantFiles = !onlyFilter || onlyFilter === "files";

        if (wantEntries) {
          unifiedRes = this.db.lsRealmEntriesUnified({
            orgId: viewerRealm.orgId,
            targetRealmId: targetRealm.id,
            includePhysicalLedger: readableLedgerSet.has(targetRealm.id),
            includePhysicalSeabed: readableSeabedSet.has(targetRealm.id),
            includeObjectLinkedOpenMode: scope.policy === "open",
            includeSuperseded,
            kinds: kindList.length > 0 ? kindList : undefined,
            tag: tagFilter,
            since: params.since,
            until: params.until,
            entryIdsFilter: aboutEntryIdsFilter,
            excludeSensitivities: ["secret"],
            limit,
            offset,
          });
        }

        if (wantRealms) {
          const orgRealms = realms.filter((r) => r.orgId === viewerRealm.orgId);
          const visibleSanitizedRealms = vis.sanitizeRealms(orgRealms);
          subRealms = visibleSanitizedRealms
            .filter((r) => r.parentId === targetRealm!.id)
            .map((r) => ({
              id: r.id,
              path: r.path,
              name: r.name,
              slug: r.slug,
            }));
        }

        if (wantObjects && readableLedgerSet.has(targetRealm.id)) {
          const allVisObjs = vis.sanitizeObjects(
            this.db.listObjects({
              orgId: viewerRealm.orgId,
              realmIds: scope.readableLedgerIds,
            }),
          );
          const dupKeys = computeDuplicateObjectKeys(allVisObjs);
          objectsList = allVisObjs
            .filter((o) => o.realmId === targetRealm!.id)
            .map((o) => ({
              id: o.id,
              ref: formatCanonicalObjectRef(o, targetRealm!.path, dupKeys),
              kind: o.kind,
              name: o.name,
              realmId: o.realmId,
              realmPath: targetRealm!.path,
              parentObjectId: o.parentObjectId,
              ...(o.scope ? { scope: o.scope } : {}),
              ...(isObjectInactive(o)
                ? {
                    state: o.state,
                    stateLabel: o.stateLabel ?? null,
                    stateSince: o.stateSince ?? null,
                  }
                : {}),
            }));
        }

        if (wantFiles && vis.canSeeDriveRealm(targetRealm.id)) {
          const rawFiles = await this.drive.listFiles(targetRealm.id);
          driveFiles = rawFiles.map((f) => ({
            ...f,
            ref: formatCanonicalFileRef(targetRealm!.path, f.relPath),
            realmPath: targetRealm!.path,
          }));
        }
      }
    } else if (targetType === "unified_object" && parsedUnifiedObj) {
      const resolved = resolveUnifiedObjectRead({
        db: this.db,
        realms,
        orgId: viewerRealm.orgId,
        parsed: parsedUnifiedObj,
        scope,
        vis,
        verb: "ls",
        includeSuperseded: Boolean(params.history),
      });
      resolvedId = resolved.object?.id ?? resolved.canonicalRef;
      displayTarget = resolved.canonicalRef;
      const unifiedRealmId =
        resolved.object?.realmId ?? resolved.scopedRealmId ?? viewerRealm.id;
      lsPrimaryGuidanceScope = {
        realmId: unifiedRealmId,
        realmPath: resolved.realmPath ?? vis.getSanitizedRealmPath(unifiedRealmId),
        primaryObject: {
          object: resolved.object,
          objectKind: resolved.objectKind,
          objectName: resolved.objectName,
          scopedRealmId: resolved.scopedRealmId,
        },
      };
      let candidateIds = resolved.entryIds;
      if (aboutEntryIdsFilter !== undefined) {
        const allowSet = new Set(aboutEntryIdsFilter);
        candidateIds = candidateIds.filter((id) => allowSet.has(id));
      }
      unifiedRes = this.db.lsEntriesByIdsUnified({
        orgId: viewerRealm.orgId,
        entryIds: candidateIds,
        ledgerRealmIds: resolved.ledgerRealmIds,
        seabedRealmIds: resolved.seabedRealmIds,
        includeSuperseded,
        kinds: kindList.length > 0 ? kindList : undefined,
        tag: tagFilter,
        since: params.since,
        until: params.until,
        excludeSensitivities: ["secret"],
        limit,
        offset,
      });
    } else if (targetType === "object") {
      const visibleObjects = vis.sanitizeObjects(
        this.db.listObjects({
          orgId: viewerRealm.orgId,
          realmIds: scope.readableLedgerIds,
        }),
      );
      const obj =
        visibleObjects.find((o) => o.id === normalizedRef) ??
        visibleObjects.find(
          (o) =>
            o.name.toLowerCase() === normalizedRef.toLowerCase() ||
            `${o.kind}:${o.name}`.toLowerCase() === normalizedRef.toLowerCase(),
        ) ??
        null;
      if (!obj) {
        throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
      }
      resolvedId = obj.id;
      lsPrimaryGuidanceScope = {
        realmId: obj.realmId,
        realmPath: vis.getSanitizedRealmPath(obj.realmId),
        primaryObject: {
          object: obj,
          objectKind: obj.kind,
          objectName: obj.name,
          scopedRealmId: obj.realmId,
        },
      };
      const objectIds = [
        obj.id,
        ...getDescendantObjectIds(visibleObjects, obj.id),
      ];
      const linkedIds = this.db.listEntryIdsForObjects(
        viewerRealm.orgId,
        objectIds,
      );
      unifiedRes = this.db.lsEntriesByIdsUnified({
        orgId: viewerRealm.orgId,
        entryIds: linkedIds,
        ledgerRealmIds: scope.readableLedgerIds,
        seabedRealmIds: scope.readableSeabedIds,
        includeSuperseded,
        kinds: kindList.length > 0 ? kindList : undefined,
        tag: tagFilter,
        since: params.since,
        until: params.until,
        excludeSensitivities: ["secret"],
        limit,
        offset,
      });
    } else if (targetType === "thing") {
      let thingRec = this.db.getRecord(normalizedRef);
      if (!thingRec || thingRec.kind !== "thing") {
        const byExt = this.db.findRecordsByExternalRef(
          viewerRealm.orgId,
          normalizedRef,
          scope.readableLedgerIds,
          ["secret"],
        );
        thingRec = byExt.find((r) => r.kind === "thing") ?? null;
      }
      if (
        !thingRec ||
        thingRec.orgId !== viewerRealm.orgId ||
        thingRec.sensitivity === "secret" ||
        !vis.canSeeRecord(thingRec)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      resolvedId = thingRec.thingId ?? thingRec.id;
      lsPrimaryGuidanceScope = {
        realmId: thingRec.realmId,
        realmPath: vis.getSanitizedRealmPath(thingRec.realmId),
        thingId: resolvedId,
      };
      const recs = this.db.listRecords({
        realmIds: scope.readableLedgerIds,
        thingId: resolvedId,
        includeSuperseded,
        excludeSensitivities: ["secret"],
        limit: 500,
        offset: 0,
      });
      const candidateIds = Array.from(
        new Set([thingRec.id, ...recs.items.map((r) => r.id)]),
      );
      unifiedRes = this.db.lsEntriesByIdsUnified({
        orgId: viewerRealm.orgId,
        entryIds: candidateIds,
        ledgerRealmIds: scope.readableLedgerIds,
        seabedRealmIds: [],
        includeSuperseded,
        kinds: kindList.length > 0 ? kindList : undefined,
        tag: tagFilter,
        since: params.since,
        until: params.until,
        excludeSensitivities: ["secret"],
        limit,
        offset,
      });
    } else {
      const tag = normalizeResourceTag(normalizedRef);
      resolvedId = tag;
      lsPrimaryGuidanceScope = {
        realmId: viewerRealm.id,
        realmPath: vis.getSanitizedRealmPath(viewerRealm.id),
        resourceTags: [tag],
      };
      const taggedIds = this.db.listEntryIdsByResourceTag(
        viewerRealm.orgId,
        tag,
      );
      unifiedRes = this.db.lsEntriesByIdsUnified({
        orgId: viewerRealm.orgId,
        entryIds: taggedIds,
        ledgerRealmIds: scope.readableLedgerIds,
        seabedRealmIds: scope.readableSeabedIds,
        includeSuperseded,
        kinds: kindList.length > 0 ? kindList : undefined,
        tag: tagFilter,
        since: params.since,
        until: params.until,
        excludeSensitivities: ["secret"],
        limit,
        offset,
      });
    }

    const page = this.hydrateLsPage({
      orgId: viewerRealm.orgId,
      refs: unifiedRes.rows,
      vis,
      readableLedgerSet,
    });
    const omittedCount = Math.max(0, unifiedRes.total - offset - page.length);

    const {
      scopes: lsAdditionalScopes,
      preloadedObjIdsByEntry: lsPreloadedObjIds,
      preloadedTagsByEntry: lsPreloadedTags,
    } = resolveRecordGovernanceScopes({
      db: this.db,
      orgId: viewerRealm.orgId,
      scope,
      vis,
      entries: page.map((item) => ({
        sourceType: item.sourceType,
        id: item.id,
        realmId: item.realmId,
        realmPath: item.realmPath,
        objectIds: item.objectIds,
        resourceTags: item.resourceTags,
      })),
    });
    const lsApplicableGuidance = collectApplicableGuidance({
      db: this.db,
      realms,
      orgId: viewerRealm.orgId,
      scope,
      vis,
      primaryScope: lsPrimaryGuidanceScope,
      additionalScopes: lsAdditionalScopes,
      scopeLabel: displayTarget,
      preloadedObjIdsByEntry: lsPreloadedObjIds,
      preloadedTagsByEntry: lsPreloadedTags,
    });

    return {
      targetType: targetType === "unified_object" ? "object" : targetType,
      target: displayTarget,
      resolvedId,
      viewerRealmId: viewerRealm.id,
      ...(targetRealmArchived ? { realmArchived: true } : {}),
      ...(onlyFilter ? { only: onlyFilter } : {}),
      ...(mode ? { mode } : {}),
      items: page,
      totalMatched: unifiedRes.total,
      omittedCount,
      nextCursor: omittedCount > 0 ? String(offset + page.length) : null,
      ...(subRealms !== undefined ? { subRealms } : {}),
      ...(objectsList !== undefined ? { objects: objectsList } : {}),
      ...(driveFiles !== undefined ? { driveFiles } : {}),
      ...(skippedGenericAliases && skippedGenericAliases.length > 0
        ? { skippedGenericAliases }
        : {}),
      ...(skippedAmbiguousAliases && skippedAmbiguousAliases.length > 0
        ? { skippedAmbiguousAliases }
        : {}),
      ...(mentionsApproximate ? { approximate: true } : {}),
      ...(importedUnfiledCount > 0 ? { importedUnfiledCount } : {}),
      ...(resolvedFrom ? { resolvedFrom, resolvedAs } : {}),
      ...(shouldAttachApplicableGuidance(lsApplicableGuidance)
        ? { applicableGuidance: lsApplicableGuidance }
        : {}),
    };
  }

  async cat(params: {
    actor: Actor;
    viewerRealmId: string;
    target: string;
    targetRealmRef?: string;
    history?: boolean;
    includeEnrichment?: boolean;
    includeDescendantSeabed?: boolean;
    scopeCeiling?: AccessScope;
    diveScopeCeiling?: AccessScope;
    sandboxAllowed?: boolean;
    markdownPreviewAllowed?: boolean;
    excludeSensitivities?: Sensitivity[];
  }): Promise<CatResult> {
    const target = params.target.trim();
    if (!target) {
      throw new MindError("INVALID_INPUT", "cat target cannot be empty");
    }
    if (target.startsWith("obj:")) {
      throw new MindError(
        "INVALID_INPUT",
        `Objects cannot be viewed with "cat"; run "meru-mind ls ${target}" instead.`,
      );
    }
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const realmsById = new Map(realms.map((r) => [r.id, r]));
    const viewerRealm = realmsById.get(params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);

    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy,
      includeDescendantSeabed: Boolean(params.includeDescendantSeabed),
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    const readableLedgerSet = new Set(scope.readableLedgerIds);
    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      includeDescendantSeabed: Boolean(params.includeDescendantSeabed),
      excludeSensitivities: params.excludeSensitivities,
    });

    const resolveVisibleLinkedObjects = (
      entryId: string,
      orgId: string,
    ): { objectIds: string[]; objectRefs: EntryLinkedObjectRef[] } => {
      const ids = this.db.listObjectIdsForEntry(entryId, orgId);
      if (ids.length === 0) return { objectIds: [], objectRefs: [] };
      const objs = vis.sanitizeObjects(
        this.db
          .getObjectsByIds(ids)
          .filter((o) => o.orgId === orgId && readableLedgerSet.has(o.realmId)),
      );
      if (objs.length === 0) return { objectIds: [], objectRefs: [] };
      const scopeObjects = vis.sanitizeObjects(
        this.db.listObjects({
          orgId,
          realmIds: Array.from(readableLedgerSet),
        }),
      );
      const dupKeys = computeDuplicateObjectKeys(scopeObjects);
      return {
        objectIds: objs.map((o) => o.id),
        objectRefs: objs.map((o) => {
          const rPath = vis.getSanitizedRealmPath(o.realmId);
          return {
            id: o.id,
            ref: formatCanonicalObjectRef(o, rPath, dupKeys),
            kind: o.kind,
            name: o.name,
            realmPath: rPath,
          };
        }),
      };
    };

    // 1. drive://<realmId>/<relPath> URI
    const parsedDrive = parseDriveSourceRef(target);
    if (parsedDrive) {
      if (!vis.canSeeDriveRealm(parsedDrive.realmId)) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const resolvedDrive = resolveDriveSourceRef(
        this.db,
        parsedDrive,
        viewerRealm.orgId,
      );
      if (!resolvedDrive) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const file = await this.drive.readFile(
        parsedDrive.realmId,
        resolvedDrive.relPath,
      );
      if (!file) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      if (resolvedDrive.version !== undefined) {
        const maxVersion = Math.min(resolvedDrive.meta.version, file.version);
        if (resolvedDrive.version < 1 || resolvedDrive.version > maxVersion) {
          throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
        }
      }
      return {
        kind: "drive",
        behaviorClass: "raw",
        file,
        realmPath: vis.getSanitizedRealmPath(parsedDrive.realmId),
      };
    }

    const computeReferencedBy = (
      targetEntryId: string,
      targetSensitivity: Sensitivity,
    ): {
      referencedBy?: ReferencingRecord[];
      referencedByTotal?: number;
    } => {
      if (params.includeEnrichment === false || targetSensitivity === "secret") {
        return {};
      }
      const refExcludeSensitivities: Sensitivity[] = Array.from(
        new Set<Sensitivity>([
          "secret",
          ...(params.excludeSensitivities ?? []),
        ]),
      );
      const refExcludeSet = new Set<Sensitivity>(refExcludeSensitivities);
      const rawReferencing = this.db.findRecordsReferencingEntry({
        orgId: viewerRealm.orgId,
        targetId: targetEntryId,
        ledgerRealmIds: scope.readableLedgerIds,
        includeSuperseded: Boolean(params.history),
        excludeSensitivities: refExcludeSensitivities,
      });
      const visibleRefs = rawReferencing.filter(
        (r) =>
          r.orgId === viewerRealm.orgId &&
          r.redactedAt === null &&
          !refExcludeSet.has(r.sensitivity) &&
          vis.canSeeRecord(r),
      );
      const total = visibleRefs.length;
      if (total === 0) return {};
      return {
        referencedBy: visibleRefs.slice(0, 20).map((r) => ({
          id: r.id,
          kind: r.kind,
          ...(r.extKind ? { extKind: r.extKind } : {}),
          title: r.title,
          status:
            r.status === "superseded"
              ? "superseded"
              : r.status === "retired"
                ? "retired"
                : "active",
          realmPath: vis.getSanitizedRealmPath(r.realmId),
          occurredAt: r.occurredAt,
        })),
        referencedByTotal: total,
      };
    };

    // 2. Exact entry lookup (records / seabed / distillations)
    const rec = this.db.getRecord(target);
    if (rec) {
      if (rec.orgId !== viewerRealm.orgId || !vis.canSeeRecord(rec)) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      vis.preloadRefs(collectRecordRefsForPreload([rec]));
      const clean = vis.sanitizeRecord(rec);
      const linked = resolveVisibleLinkedObjects(clean.id, clean.orgId);
      const recordAttachments = isRecordEligibleForAttachments(
        rec,
        viewerRealm.orgId,
        vis.canSeeRecord,
      )
        ? this.db
            .listEntryBlobsByEntryId(clean.id)
            .filter(
              (b) => b.orgId === viewerRealm.orgId && b.redactedAt === null,
            )
            .map((b) =>
              toAttachmentCard(
                b,
                Boolean(params.sandboxAllowed),
                Boolean(params.markdownPreviewAllowed),
              ),
            )
        : [];
      const guidanceKind = getRuleGuidanceKind(clean);
      const allowEnrichment =
        params.includeEnrichment !== false && rec.sensitivity !== "secret";
      const refStatuses = allowEnrichment
        ? vis.resolveRefStatuses(rec.refs)
        : [];
      const { referencedBy, referencedByTotal } = computeReferencedBy(
        rec.id,
        rec.sensitivity,
      );
      let seabedScopeHint: SeabedScopeHint | undefined;
      if (
        allowEnrichment &&
        !params.includeDescendantSeabed &&
        orgPolicy === "tree" &&
        readableLedgerSet.has(rec.realmId) &&
        !baseScope.readableSeabedIds.includes(rec.realmId) &&
        !scope.readableSeabedIds.includes(rec.realmId)
      ) {
        const diveBaseScope = resolveAccessScope({
          realms,
          mounts,
          viewerRealmId: viewerRealm.id,
          orgPolicy,
          includeDescendantSeabed: true,
        });
        const effectiveDiveScope = params.diveScopeCeiling
          ? intersectAccessScopes(diveBaseScope, params.diveScopeCeiling)
          : params.scopeCeiling
            ? intersectAccessScopes(diveBaseScope, params.scopeCeiling)
            : diveBaseScope;
        if (
          effectiveDiveScope.readableSeabedIds.includes(rec.realmId) &&
          resolveAccess({
            realms,
            mounts,
            actor: params.actor,
            viewerRealmId: viewerRealm.id,
            targetRealmId: rec.realmId,
            assetKind: "seabed",
            explicitDescendantDive: true,
            orgPolicy,
          }) !== "none"
        ) {
          seabedScopeHint = "descendant_dive_available";
        }
      }
      return {
        kind: "record",
        behaviorClass: isRuleAsset(clean) ? "rule" : "conclusion",
        ...(guidanceKind ? { guidanceKind } : {}),
        record: clean,
        realmPath: vis.getSanitizedRealmPath(clean.realmId),
        objectIds: linked.objectIds,
        ...(linked.objectRefs.length > 0 ? { objectRefs: linked.objectRefs } : {}),
        resourceTags: this.db.listResourceTagsForEntry(clean.id, clean.orgId),
        ...(recordAttachments.length > 0
          ? { attachments: recordAttachments }
          : {}),
        currentHeadId: vis.resolveCurrentHeadId(rec),
        orphanSuperseded: vis.isOrphanSuperseded(rec),
        ...(refStatuses.length > 0 ? { refStatuses } : {}),
        ...(referencedBy && referencedBy.length > 0
          ? { referencedBy, referencedByTotal }
          : {}),
        ...(seabedScopeHint ? { seabedScopeHint } : {}),
      };
    }

    const sea = this.db.getSeabedEntry(target);
    if (sea) {
      let effectiveSeaVis = vis;
      if (sea.orgId !== viewerRealm.orgId || !vis.canSeeSeabed(sea)) {
        // Tri-state exact-ID `sea_...` visibility:
        // - `includeDescendantSeabed === undefined`: evaluate with effective `includeDescendantSeabed = true`
        //   strictly obeying exact caller `scopeCeiling` (NEVER widening!), `orgId`, `tree`/`@mount`,
        //   `secret`, and `redactedAt`.
        // - `includeDescendantSeabed === false`: strictly enforced -> descendant seabed returns NOT_FOUND.
        if (
          params.includeDescendantSeabed === undefined &&
          sea.orgId === viewerRealm.orgId &&
          sea.sensitivity !== "secret" &&
          sea.redactedAt === null
        ) {
          const diveBaseScope = resolveAccessScope({
            realms,
            mounts,
            viewerRealmId: viewerRealm.id,
            orgPolicy,
            includeDescendantSeabed: true,
          });
          const effectiveDiveScope = params.scopeCeiling
            ? intersectAccessScopes(diveBaseScope, params.scopeCeiling)
            : diveBaseScope;
          const diveVis = this.buildVisibilityHelpers({
            realms,
            mounts,
            actor: params.actor,
            viewerRealmId: viewerRealm.id,
            scope: effectiveDiveScope,
            ledgerRealmIds: effectiveDiveScope.readableLedgerIds,
            seabedRealmIds: effectiveDiveScope.readableSeabedIds,
            includeDescendantSeabed: true,
            excludeSensitivities: params.excludeSensitivities,
          });
          if (!diveVis.canSeeSeabed(sea)) {
            throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
          }
          effectiveSeaVis = diveVis;
        } else {
          throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
        }
      }
      if (sea.sourceRef) effectiveSeaVis.preloadRefs([sea.sourceRef]);
      const clean = effectiveSeaVis.sanitizeSeabed(sea);
      const linked = resolveVisibleLinkedObjects(clean.id, clean.orgId);
      const seabedAttachments = isSeabedEligibleForAttachments(
        sea,
        viewerRealm.orgId,
        effectiveSeaVis.canSeeSeabed,
      )
        ? this.db
            .listEntryBlobsByEntryId(clean.id)
            .filter(
              (b) => b.orgId === viewerRealm.orgId && b.redactedAt === null,
            )
            .map((b) =>
              toAttachmentCard(
                b,
                Boolean(params.sandboxAllowed),
                Boolean(params.markdownPreviewAllowed),
              ),
            )
        : [];
      const { referencedBy, referencedByTotal } = computeReferencedBy(
        sea.id,
        sea.sensitivity,
      );
      return {
        kind: "seabed",
        behaviorClass: "raw",
        seabed: clean,
        realmPath: effectiveSeaVis.getSanitizedRealmPath(clean.realmId),
        objectIds: linked.objectIds,
        ...(linked.objectRefs.length > 0 ? { objectRefs: linked.objectRefs } : {}),
        resourceTags: this.db.listResourceTagsForEntry(clean.id, clean.orgId),
        ...(seabedAttachments.length > 0
          ? { attachments: seabedAttachments }
          : {}),
        ...(referencedBy && referencedBy.length > 0
          ? { referencedBy, referencedByTotal }
          : {}),
      };
    }

    const dist = this.db.getDistillation(target);
    if (dist) {
      const distRealm = realmsById.get(dist.realmId);
      if (
        !distRealm ||
        distRealm.orgId !== viewerRealm.orgId ||
        !vis.canSeeDistillation(dist)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      vis.preloadRefs(collectDistillationRefsForPreload([dist]));
      const clean = vis.sanitizeDistillation(dist);
      if (dist.layer === "card_object") {
        const targetObj = this.db.getObject(dist.periodKey);
        if (!targetObj || targetObj.orgId !== viewerRealm.orgId) {
          throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
        }
        const allVisibleObjects = vis.sanitizeObjects(
          this.db.listObjects({
            orgId: viewerRealm.orgId,
            realmIds: scope.readableLedgerIds,
          }),
        );
        const freshness = evaluateCardObjectFreshness({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          dist,
          object: targetObj,
          scope,
          vis,
          sanitizedVisibleObjects: allVisibleObjects,
        });
        if (freshness.status === "hard_stale") {
          clean.narrativeMd = freshness.summaryLine ?? "已过时（需重新 settle）";
        } else {
          const staleSuffix = freshness.summaryLine
            ? ` · ${freshness.summaryLine}`
            : "";
          clean.narrativeMd = `_Agent 叙事简介（非规矩，不可作为约束依据）_${staleSuffix}\n\n${sanitizeNarrativeForAgent(clean.narrativeMd)}`;
        }
        return {
          kind: "distillation",
          behaviorClass: "conclusion",
          distillation: clean,
          realmPath: vis.getSanitizedRealmPath(distRealm.id),
          freshness,
        };
      }
      return {
        kind: "distillation",
        behaviorClass: "conclusion",
        distillation: clean,
        realmPath: vis.getSanitizedRealmPath(distRealm.id),
      };
    }

    // 3. Drive relative path (with optional targetRealmRef or "<realmPath>:<relPath>")
    let driveRealm = vis.sanitizeRealm(viewerRealm);
    let relPath = target;
    if (params.targetRealmRef) {
      driveRealm = resolveVisibleRealm({
        realms,
        orgId: viewerRealm.orgId,
        ref: params.targetRealmRef,
        scope,
      });
    } else if (
      (target.startsWith("/") || target.toLowerCase().startsWith("@mounted/")) &&
      target.includes(":")
    ) {
      const colonIdx = target.indexOf(":");
      const realmPart = target.slice(0, colonIdx);
      const pathPart = target.slice(colonIdx + 1);
      driveRealm = resolveVisibleRealm({
        realms,
        orgId: viewerRealm.orgId,
        ref: realmPart,
        scope,
      });
      relPath = pathPart;
    }

    if (!vis.canSeeDriveRealm(driveRealm.id)) {
      throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
    }
    const file = await this.drive.readFile(driveRealm.id, relPath);
    if (!file) {
      throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
    }
    return {
      kind: "drive",
      behaviorClass: "raw",
      file,
      realmPath: vis.getSanitizedRealmPath(driveRealm.id),
    };
  }

  replay(params: {
    actor: Actor;
    viewerRealmId: string;
    entryId: string;
    window?: number;
    includeDescendantSeabed?: boolean;
    scopeCeiling?: AccessScope;
    excludeSensitivities?: Sensitivity[];
  }): ReplayResult {
    const entryId = params.entryId.trim();
    if (!entryId) {
      throw new MindError("INVALID_INPUT", "entryId is required for replay");
    }
    const windowSize = Math.max(1, Math.min(params.window ?? 10, 100));

    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const realmsById = new Map(realms.map((r) => [r.id, r]));
    const viewerRealm = realmsById.get(params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);

    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy,
      includeDescendantSeabed: Boolean(params.includeDescendantSeabed),
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    const readableLedgerSet = new Set(scope.readableLedgerIds);
    const readableSeabedSet = new Set(scope.readableSeabedIds);
    const neighborExcludeSensitivities: Sensitivity[] = Array.from(
      new Set<Sensitivity>(["secret", ...(params.excludeSensitivities ?? [])]),
    );

    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      includeDescendantSeabed: Boolean(params.includeDescendantSeabed),
      excludeSensitivities: params.excludeSensitivities,
    });

    const anchorRec = this.db.getRecord(entryId);
    const anchorSea = anchorRec ? null : this.db.getSeabedEntry(entryId);
    if (!anchorRec && !anchorSea) {
      throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
    }

    let anchorRealmId: string;
    let anchorOccurredAt: string | null;
    let anchorCreatedAt: string;
    let anchorBehaviorClass: BehaviorClass;
    let anchorRef: UnifiedEntryRef;
    let supersedeChain: LedgerRecord[] = [];

    if (anchorRec) {
      if (
        anchorRec.orgId !== viewerRealm.orgId ||
        !vis.canSeeRecord(anchorRec)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      anchorRealmId = anchorRec.realmId;
      anchorOccurredAt = anchorRec.occurredAt;
      anchorCreatedAt = anchorRec.createdAt;
      anchorBehaviorClass = isRuleAsset(anchorRec) ? "rule" : "conclusion";
      anchorRef = {
        id: anchorRec.id,
        sourceType: "record",
        occurredAt: anchorRec.occurredAt,
        createdAt: anchorRec.createdAt,
      };
      supersedeChain = vis.traverseSupersedeDag(anchorRec).nodes;
    } else {
      const s = anchorSea!;
      if (s.orgId !== viewerRealm.orgId || !vis.canSeeSeabed(s)) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      anchorRealmId = s.realmId;
      anchorOccurredAt = s.occurredAt;
      anchorCreatedAt = s.createdAt;
      anchorBehaviorClass = "raw";
      anchorRef = {
        id: s.id,
        sourceType: "seabed",
        occurredAt: s.occurredAt,
        createdAt: s.createdAt,
      };
    }

    const timeBasis: "occurred_at" | "created_at" =
      anchorOccurredAt !== null ? "occurred_at" : "created_at";
    const anchorTime = anchorOccurredAt ?? anchorCreatedAt;

    const windowLedgerRealmIds = readableLedgerSet.has(anchorRealmId)
      ? [anchorRealmId]
      : [];
    const windowSeabedRealmIds = readableSeabedSet.has(anchorRealmId)
      ? [anchorRealmId]
      : [];

    const collectWindowRefs = (direction: "before" | "after"): UnifiedEntryRef[] => {
      const recs =
        windowLedgerRealmIds.length > 0
          ? this.db
              .listRecordsWindow({
                realmIds: windowLedgerRealmIds,
                anchorTime,
                anchorId: entryId,
                direction,
                timeBasis,
                limit: windowSize,
                excludeSensitivities: neighborExcludeSensitivities,
              })
              .filter((r) => r.sensitivity !== "secret" && vis.canSeeRecord(r))
              .map<UnifiedEntryRef>((r) => ({
                id: r.id,
                sourceType: "record",
                occurredAt: r.occurredAt,
                createdAt: r.createdAt,
              }))
          : [];
      const seas =
        windowSeabedRealmIds.length > 0
          ? this.db
              .listSeabedWindow({
                realmIds: windowSeabedRealmIds,
                anchorTime,
                anchorId: entryId,
                direction,
                timeBasis,
                limit: windowSize,
                excludeSensitivities: neighborExcludeSensitivities,
              })
              .filter((s) => s.sensitivity !== "secret" && vis.canSeeSeabed(s))
              .map<UnifiedEntryRef>((s) => ({
                id: s.id,
                sourceType: "seabed",
                occurredAt: s.occurredAt,
                createdAt: s.createdAt,
              }))
          : [];

      const merged = [...recs, ...seas].sort((a, b) => {
        const tA = timeBasis === "occurred_at" ? (a.occurredAt ?? a.createdAt) : a.createdAt;
        const tB = timeBasis === "occurred_at" ? (b.occurredAt ?? b.createdAt) : b.createdAt;
        if (tA !== tB) return tA.localeCompare(tB);
        return a.id.localeCompare(b.id);
      });
      return direction === "before"
        ? merged.slice(-windowSize)
        : merged.slice(0, windowSize);
    };

    const beforeRefs = collectWindowRefs("before");
    const afterRefs = collectWindowRefs("after");
    const isSecretAnchor = anchorRec
      ? anchorRec.sensitivity === "secret"
      : anchorSea!.sensitivity === "secret";
    const hydratedAll = this.hydrateLsPage({
      orgId: viewerRealm.orgId,
      refs: isSecretAnchor
        ? [...beforeRefs, ...afterRefs]
        : [...beforeRefs, anchorRef, ...afterRefs],
      vis,
      readableLedgerSet,
    });
    const hydratedById = new Map(hydratedAll.map((e) => [e.id, e]));

    const anchorEntry =
      (!isSecretAnchor ? hydratedById.get(entryId) : undefined) ??
      this.hydrateAuthorizedReplayAnchor({
        orgId: viewerRealm.orgId,
        anchorRec,
        anchorSea,
        vis,
        readableLedgerSet,
      });
    const before = beforeRefs
      .map((r) => hydratedById.get(r.id))
      .filter((e): e is LsEntry => Boolean(e));
    const after = afterRefs
      .map((r) => hydratedById.get(r.id))
      .filter((e): e is LsEntry => Boolean(e));

    return {
      anchorId: entryId,
      anchorBehaviorClass,
      anchorRealmId,
      anchorOccurredAt,
      timeBasis,
      window: windowSize,
      supersedeChain,
      before,
      anchor: anchorEntry,
      after,
    };
  }

  changes(params: {
    actor: Actor;
    viewerRealmId: string;
    in?: string;
    target?: string;
    about?: string;
    sinceSeq?: number;
    generation?: number;
    limit?: number;
    includeDescendantSeabed?: boolean;
    scopeCeiling?: AccessScope;
  }): ChangesResult {
    return this.db.readTransaction(() => {
      const realms = this.db.listRealms();
      const mounts = this.db.listMounts();
      const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
      if (!viewerRealm) {
        throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
      }
      const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);

      const baseScope = resolveAccessScope({
        realms,
        mounts,
        viewerRealmId: viewerRealm.id,
        orgPolicy,
        includeDescendantSeabed: Boolean(params.includeDescendantSeabed),
      });
      const scope = params.scopeCeiling
        ? intersectAccessScopes(baseScope, params.scopeCeiling)
        : baseScope;

      const sinceSeq = parseNonNegativeSafeInt("sinceSeq", params.sinceSeq ?? 0);
      const expectedGen =
        params.generation !== undefined
          ? parseNonNegativeSafeInt("generation", params.generation)
          : undefined;
      const limit = Math.max(1, Math.min(params.limit ?? 50, 500));
      const currentGen = this.db.getChangeLogGeneration();
      const topoVer = this.db.getVisibleTopologyVersion({
        orgId: viewerRealm.orgId,
        ledgerRealmIds: scope.readableLedgerIds,
        seabedRealmIds: scope.readableSeabedIds,
        driveRealmIds: scope.readableDriveIds,
      });

      if (expectedGen !== undefined && expectedGen !== currentGen) {
        return {
          generation: currentGen,
          sinceSeq,
          latestSeq: this.db.getLatestVisibleChangeLogSeq({
            orgId: viewerRealm.orgId,
            ledgerRealmIds: scope.readableLedgerIds,
            seabedRealmIds: scope.readableSeabedIds,
            driveRealmIds: scope.readableDriveIds,
            includeSecret: false,
          }),
          topologyVersion: topoVer,
          resetRequired: true,
          entries: [],
        };
      }

      let ledgerRealmIds = scope.readableLedgerIds;
      let seabedRealmIds = scope.readableSeabedIds;
      let driveRealmIds = scope.readableDriveIds;
      let filterRealmIds: string[] | undefined;
      let includeOrgLevel = true;
      const realmFilterRef = (params.in ?? params.target)?.trim();
      if (realmFilterRef) {
        const targetRealm = resolveVisibleRealm({
          realms,
          orgId: viewerRealm.orgId,
          ref: realmFilterRef,
          scope,
        });
        const orgRealms = realms.filter((r) => r.orgId === viewerRealm.orgId);
        const subtreeIds = [
          targetRealm.id,
          ...getDescendantIds(orgRealms, targetRealm.id),
        ];
        const subtreeSet = new Set<string>(subtreeIds);
        filterRealmIds = subtreeIds;
        ledgerRealmIds = scope.readableLedgerIds.filter((id) =>
          subtreeSet.has(id),
        );
        seabedRealmIds = scope.readableSeabedIds.filter((id) =>
          subtreeSet.has(id),
        );
        driveRealmIds = scope.readableDriveIds.filter((id) =>
          subtreeSet.has(id),
        );
        includeOrgLevel = false;
      }

      const vis = this.buildVisibilityHelpers({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope,
        ledgerRealmIds,
        seabedRealmIds,
        includeDescendantSeabed: Boolean(params.includeDescendantSeabed),
      });

      let aboutFilter: ChangeLogAboutFilter | undefined;
      if (params.about?.trim()) {
        aboutFilter = resolveChangeAboutFilter({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          aboutRef: params.about.trim(),
          scope,
          vis,
        });
        includeOrgLevel = false;
      }

      const initialBatchSize = Math.min(500, Math.max(limit * 2, 100));
      const filtered: ChangeLogEntry[] = [];
      let scanSeq = sinceSeq;
      let generation = currentGen;
      let batchIndex = 0;

      while (filtered.length < limit) {
        const batchSize = batchIndex === 0 ? initialBatchSize : 500;
        batchIndex++;
        const raw = this.db.listChangeLogForPump({
          orgId: viewerRealm.orgId,
          ledgerRealmIds: scope.readableLedgerIds,
          seabedRealmIds: scope.readableSeabedIds,
          driveRealmIds: scope.readableDriveIds,
          sinceSeq: scanSeq,
          limit: batchSize,
          includeSecret: false,
          filterRealmIds,
          aboutFilter,
          topologyVersion: topoVer,
        });
        if (expectedGen !== undefined && raw.generation !== expectedGen) {
          return {
            generation: raw.generation,
            sinceSeq,
            latestSeq: this.db.getLatestVisibleChangeLogSeq({
              orgId: viewerRealm.orgId,
              ledgerRealmIds: scope.readableLedgerIds,
              seabedRealmIds: scope.readableSeabedIds,
              driveRealmIds: scope.readableDriveIds,
              includeSecret: false,
            }),
            topologyVersion: raw.topologyVersion,
            resetRequired: true,
            entries: [],
          };
        }
        generation = raw.generation;
        if (raw.frames.length === 0) break;

        const remaining = limit - filtered.length;
        const visibleBatch = filterVisibleChangeFrames({
          db: this.db,
          frames: raw.frames,
          vis,
          scope,
          ledgerRealmIds,
          seabedRealmIds,
          driveRealmIds,
          includeOrgLevel,
          includeSecret: false,
          limit: remaining,
        });
        for (const f of visibleBatch) {
          filtered.push({
            seq: f.seq,
            generation: f.generation,
            orgId: viewerRealm.orgId,
            realmId: f.realmId,
            entityType: f.entityType,
            entityId: f.entityId,
            op: f.op,
            assetClass: f.assetClass,
            actorId: f.actorId,
            createdAt: f.createdAt,
          });
        }

        const lastRawSeq = raw.frames[raw.frames.length - 1]!.seq;
        if (lastRawSeq <= scanSeq || raw.frames.length < batchSize) {
          break;
        }
        scanSeq = lastRawSeq;
      }

      // Cursor semantics: advance strictly to the last visible frame returned
      // (never advancing on hidden frames or jumping to org-wide maxSeq).
      const latestSeq =
        filtered.length > 0 ? filtered[filtered.length - 1]!.seq : sinceSeq;

      return {
        generation,
        sinceSeq,
        latestSeq,
        entries: filtered,
      };
    });
  }

  // ---- Everyday Surface Methods (whoami, show, search) ----

  whoami(params: {
    actor: Actor;
    viewerRealmId: string;
    boundSource: string;
    storePath: string;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
  }): WhoamiResult {
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    const org = this.db.getOrg(viewerRealm.orgId);
    if (!org) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }

    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy: org.policy,
      includeDescendantSeabed: false,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      includeDescendantSeabed: false,
    });

    const sanitizedBound = vis.sanitizeRealm(viewerRealm);
    const orgRealms = realms.filter((r) => r.orgId === org.id);
    const visibleRealms = vis.sanitizeRealms(orgRealms);

    const recCounts = this.db.countActiveRecordsByRealm({
      realmIds: scope.readableLedgerIds,
      excludeSensitivities: ["secret"],
    });
    let rulesCount = 0;
    let conclusionsCount = 0;
    for (const c of recCounts.values()) {
      rulesCount += c.rules;
      conclusionsCount += c.conclusions;
    }

    const seaCounts = this.db.countSeabedByRealm({
      realmIds: scope.readableSeabedIds,
      excludeSensitivities: ["secret"],
    });
    let rawCount = 0;
    for (const c of seaCounts.values()) {
      rawCount += c;
    }

    const objCounts = this.db.countObjectsByRealm({
      orgId: org.id,
      realmIds: scope.readableLedgerIds,
    });
    let objectsCount = 0;
    for (const c of objCounts.values()) {
      objectsCount += c;
    }

    const filesCount =
      this.drive.frozen === true
        ? 0
        : this.db.listDriveFilesMeta(scope.readableDriveIds).length;

    const latestSeq = this.db.getLatestVisibleChangeLogSeq({
      orgId: org.id,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      driveRealmIds: scope.readableDriveIds,
      includeSecret: false,
    });

    const migrations = this.db.listSchemaMigrations();
    const schemaVersion = migrations.reduce(
      (max, m) => (m.version > max ? m.version : max),
      0,
    );

    const inboxRealm = orgRealms.find((r) => r.path === "/inbox");
    const inboxInfo =
      inboxRealm && scope.readableLedgerIds.includes(inboxRealm.id)
        ? (() => {
            const rc = recCounts.get(inboxRealm.id);
            const activeEntries =
              (rc?.rules ?? 0) +
              (rc?.methodologies ?? 0) +
              (rc?.conclusions ?? 0) +
              (seaCounts.get(inboxRealm.id) ?? 0);
            return {
              realmId: inboxRealm.id,
              path: inboxRealm.path,
              activeEntries,
            };
          })()
        : undefined;

    const actorRec = this.db.getActor(org.id, params.actor.id);
    const enrichedActor: Actor = {
      ...params.actor,
      role: actorRec?.role ?? params.actor.role ?? "member",
      ...(actorRec?.displayName ? { displayName: actorRec.displayName } : {}),
    };

    const effectiveWriteScope: TokenWriteScope =
      org.policy === "tree" &&
      normalizeWriteScope(params.writeScope) === "subtree" &&
      viewerRealm.parentId !== null
        ? "subtree"
        : "self";

    const searchBaseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy: org.policy,
      includeDescendantSeabed: true,
    });
    const retrievalScope = params.scopeCeiling
      ? intersectAccessScopes(searchBaseScope, params.scopeCeiling)
      : searchBaseScope;
    const vecConfigured = this.db.vecEnabled && this.embedder.configured;
    const activeVecModel = vecConfigured
      ? this.embedder.modelId?.trim() || "default"
      : null;
    const activeVecDims = vecConfigured ? this.embedder.dimensions : 0;
    const storedVecProfileRaw = this.db.getMeta("vec_profile");
    let storedVecProfile: { model?: string; dimensions?: number } | null = null;
    if (storedVecProfileRaw) {
      try {
        storedVecProfile = JSON.parse(storedVecProfileRaw) as {
          model?: string;
          dimensions?: number;
        };
      } catch {
        storedVecProfile = null;
      }
    }
    const vecStats = this.db.countVisibleVectorStats({
      orgId: org.id,
      ledgerRealmIds: retrievalScope.readableLedgerIds,
      seabedRealmIds: retrievalScope.readableSeabedIds,
      ...(activeVecModel ? { model: activeVecModel } : {}),
      ...(activeVecDims > 0 ? { dimensions: activeVecDims } : {}),
    });
    const anyModelVecStats =
      vecConfigured && activeVecModel
        ? this.db.countVisibleVectorStats({
            orgId: org.id,
            ledgerRealmIds: retrievalScope.readableLedgerIds,
            seabedRealmIds: retrievalScope.readableSeabedIds,
          })
        : vecStats;
    let vectorState: VectorRetrievalState;
    if (!vecConfigured) {
      vectorState = "disabled";
    } else if (this.embedder.isAvailable?.() === false) {
      vectorState = "unavailable";
    } else if (
      anyModelVecStats.indexed > vecStats.indexed ||
      (storedVecProfile?.model &&
        storedVecProfile.model !== activeVecModel &&
        anyModelVecStats.indexed > 0) ||
      (storedVecProfile?.dimensions &&
        activeVecDims > 0 &&
        storedVecProfile.dimensions !== activeVecDims &&
        anyModelVecStats.indexed > 0)
    ) {
      vectorState = "model_mismatch";
    } else if (vecStats.pending > 0 || vecStats.indexed < vecStats.eligible) {
      vectorState = "partial";
    } else {
      vectorState = "ready";
    }
    const retrieval: WhoamiRetrievalInfo = {
      lexical: "fts5",
      vector: {
        state: vectorState,
        model: activeVecModel,
        dimensions: activeVecDims,
        eligible: vecStats.eligible,
        indexed: vecStats.indexed,
        pending: vecStats.pending,
      },
    };

    return {
      org: {
        id: org.id,
        name: org.name,
        policy: org.policy,
      },
      actor: enrichedActor,
      bound: {
        realmId: sanitizedBound.id,
        realmPath: sanitizedBound.path,
        realmName: sanitizedBound.name,
        source: params.boundSource,
      },
      read: {
        policy: org.policy,
        ledgerRealms: scope.readableLedgerIds.length,
        driveRealms: scope.readableDriveIds.length,
        seabedRealms: scope.readableSeabedIds.length,
      },
      write: {
        scope: effectiveWriteScope,
        allowed:
          org.policy === "open"
            ? "any realm in org (rules human-only)"
            : effectiveWriteScope === "subtree"
              ? `${sanitizedBound.path} (subtree; rules human-only)`
              : `${sanitizedBound.path} (self only; rules human-only)`,
        canWriteRules: params.actor.kind === "human",
        canRedact: params.actor.kind === "human",
      },
      store: {
        path: params.storePath,
        localOnly: true,
      },
      corpus: {
        realms: visibleRealms.length,
        objects: objectsCount,
        rules: rulesCount,
        conclusions: conclusionsCount,
        raw: rawCount,
        files: filesCount,
      },
      retrieval,
      latestSeq,
      version: MERU_MIND_VERSION,
      schemaVersion,
      ...(inboxInfo ? { inbox: inboxInfo } : {}),
      next:
        org.policy === "open"
          ? "meru-mind tree /"
          : `meru-mind tree ${sanitizedBound.path}`,
    };
  }

  /**
   * Resolves an attachment (`att_<id>`) strictly by inheriting its parent entry's
   * visibility and redaction/sensitivity rules (zero independent ACLs, zero `policy.ts` changes).
   * Shared single source of truth for `show att_...`, download tickets, and `/_meru/file/:id`.
   */
  resolveVisibleAttachment(params: {
    actor: Actor;
    viewerRealmId: string;
    attachmentId: string;
    includeDescendantSeabed?: boolean;
    scopeCeiling?: AccessScope;
    sandboxAllowed?: boolean;
    markdownPreviewAllowed?: boolean;
    excludeSensitivities?: Sensitivity[];
  }): ResolveVisibleAttachmentResult {
    const attId = params.attachmentId.trim();
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_ATTACHMENT_NOT_FOUND);
    }
    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
    // Tri-state exact-ID `att_...` lookup: default true when unspecified, strictly false when explicitly false.
    const includeDescendantSeabed = params.includeDescendantSeabed ?? true;

    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy,
      includeDescendantSeabed,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      includeDescendantSeabed,
      excludeSensitivities: params.excludeSensitivities,
    });

    const blob = this.db.getEntryBlobById(attId);
    if (
      !blob ||
      blob.redactedAt !== null ||
      blob.orgId !== viewerRealm.orgId
    ) {
      throw new MindError("NOT_FOUND", OPAQUE_ATTACHMENT_NOT_FOUND);
    }

    const parentRec = this.db.getRecord(blob.entryId);
    if (parentRec) {
      if (
        parentRec.orgId !== viewerRealm.orgId ||
        parentRec.redactedAt !== null ||
        parentRec.status === "retracted" ||
        parentRec.sensitivity === "secret" ||
        !vis.canSeeRecord(parentRec)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_ATTACHMENT_NOT_FOUND);
      }
      return {
        blob,
        parentRealmId: parentRec.realmId,
        parentRealmPath: vis.getSanitizedRealmPath(parentRec.realmId),
        previewMode: resolvePreviewMode(
          blob.mime,
          blob.channel,
          Boolean(params.sandboxAllowed),
          {
            bytes: blob.bytes,
            markdownPreviewAllowed: Boolean(params.markdownPreviewAllowed),
          },
        ),
      };
    }

    const parentSea = this.db.getSeabedEntry(blob.entryId);
    if (parentSea) {
      if (
        parentSea.orgId !== viewerRealm.orgId ||
        parentSea.redactedAt !== null ||
        parentSea.sensitivity === "secret" ||
        !vis.canSeeSeabed(parentSea)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_ATTACHMENT_NOT_FOUND);
      }
      return {
        blob,
        parentRealmId: parentSea.realmId,
        parentRealmPath: vis.getSanitizedRealmPath(parentSea.realmId),
        previewMode: resolvePreviewMode(
          blob.mime,
          blob.channel,
          Boolean(params.sandboxAllowed),
          {
            bytes: blob.bytes,
            markdownPreviewAllowed: Boolean(params.markdownPreviewAllowed),
          },
        ),
      };
    }

    throw new MindError("NOT_FOUND", OPAQUE_ATTACHMENT_NOT_FOUND);
  }

  async show(params: {
    actor: Actor;
    viewerRealmId: string;
    ref: string;
    with?: string[];
    history?: boolean;
    context?: number;
    around?: string;
    cursor?: string;
    chars?: number;
    full?: boolean;
    includeDescendantSeabed?: boolean;
    includeStaleNarrative?: boolean;
    scopeCeiling?: AccessScope;
    diveScopeCeiling?: AccessScope;
    sandboxAllowed?: boolean;
    markdownPreviewAllowed?: boolean;
    excludeSensitivities?: Sensitivity[];
  }): Promise<ShowResult> {
    const explicitExcludeSensitivities = params.excludeSensitivities;
    const excludeSensitivities: Sensitivity[] = Array.from(
      new Set<Sensitivity>(["secret", ...(params.excludeSensitivities ?? [])]),
    );
    const excludedSensitivities = new Set(excludeSensitivities);
    const rawWith = params.with ?? [];
    if (rawWith.length > 10) {
      throw new MindError(
        "INVALID_INPUT",
        `Too many --with references: received ${rawWith.length}, maximum is 10`,
      );
    }
    if (
      params.context !== undefined &&
      (!Number.isInteger(params.context) || params.context < 0)
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `--context must be a non-negative integer, got ${String(params.context)}`,
      );
    }
    if (
      params.chars !== undefined &&
      (!Number.isInteger(params.chars) ||
        params.chars < 1 ||
        params.chars > MAX_SHOW_LIMIT)
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `--chars must be an integer between 1 and ${MAX_SHOW_LIMIT}, got ${String(params.chars)}`,
      );
    }

    const aroundTrimmed = params.around?.trim() || undefined;
    const hasWindowFlags = Boolean(
      params.around !== undefined ||
        params.cursor !== undefined ||
        params.chars !== undefined ||
        params.full === true,
    );

    let parsed = parseRefSyntax(params.ref);
    if ((parsed.kind === "realm" || parsed.kind === "object") && hasWindowFlags) {
      throw new MindError(
        "INVALID_INPUT",
        "--around/--cursor/--chars/--full are only supported when showing an entry (rec_/sea_), attachment (att_), or file (file:...)",
      );
    }
    if (rawWith.length > 0 && parsed.kind !== "object") {
      throw new MindError(
        "INVALID_INPUT",
        "--with is only supported when showing an object ref (<kind>:<name>, /<realm>/<kind>:<name>, or obj_...)",
      );
    }
    const parsedWithRefs: Array<Extract<ReturnType<typeof parseRefSyntax>, { kind: "object" }>> = [];
    for (const rawW of rawWith) {
      if (typeof rawW !== "string" || !rawW.trim()) {
        throw new MindError(
          "INVALID_INPUT",
          'Invalid --with reference: expected a non-empty object ref (<kind>:<name>, /<realm>/<kind>:<name>, or obj_...)',
        );
      }
      const pw = parseRefSyntax(rawW.trim());
      if (pw.kind !== "object") {
        throw new MindError(
          "INVALID_INPUT",
          `Invalid --with reference "${rawW}": expected an object ref (<kind>:<name>, /<realm>/<kind>:<name>, or obj_...)`,
        );
      }
      parsedWithRefs.push(pw);
    }
    if (aroundTrimmed && params.cursor !== undefined) {
      throw new MindError(
        "INVALID_INPUT",
        "Use either --around or --cursor, not both",
      );
    }

    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
    // Preserve tri-state `rawIncludeDescendantSeabed` for exact-ID `sea_...` & `att_...` lookups
    // while keeping `show <realm>` (brief) and `show <object>` strictly default `false`.
    const rawIncludeDescendantSeabed = params.includeDescendantSeabed;
    const includeDescendantSeabed = Boolean(rawIncludeDescendantSeabed);

    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: viewerRealm.id,
      orgPolicy,
      includeDescendantSeabed,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    const vis = this.buildVisibilityHelpers({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      includeDescendantSeabed,
      excludeSensitivities: explicitExcludeSensitivities,
    });

    let resolvedFrom: string | undefined;
    let resolvedAs: string | undefined;

    // 1. Realm -> brief (with V8 read-only path-alias fallback strictly on NOT_FOUND for positional `/path`)
    if (parsed.kind === "realm") {
      try {
        const brief = this.brief({
          actor: params.actor,
          viewerRealmId: viewerRealm.id,
          target: parsed.realmRef,
          includeDescendantSeabed,
          scopeCeiling: scope,
          excludeSensitivities,
        });
        return {
          refType: "realm",
          ref: brief.realm.path,
          brief,
          ...(brief.applicableGuidance
            ? { applicableGuidance: brief.applicableGuidance }
            : {}),
        };
      } catch (err) {
        const fallback = resolveReadOnlyPathAliasFallback({
          db: this.db,
          orgId: viewerRealm.orgId,
          rawRef: params.ref,
          scope,
          vis,
          verb: "show",
          originalError: err,
        });
        const nextParsed = parseRefSyntax(fallback.canonicalRef);
        if (nextParsed.kind !== "object") {
          throw err;
        }
        parsed = nextParsed;
        resolvedFrom = fallback.resolvedFrom;
        resolvedAs = fallback.canonicalRef;
      }
    }

    // 2. Unified Object -> full on-the-fly Object Brief (Spec 3.3, V1/V2/V4/V5/V6/V7)
    if (parsed.kind === "object") {
      const resolved = resolveUnifiedObjectRead({
        db: this.db,
        realms,
        orgId: viewerRealm.orgId,
        parsed,
        scope,
        vis,
        verb: "show",
        includeSuperseded: Boolean(params.history),
        excludeSensitivities,
      });

      const readableLedgerSet = new Set(scope.readableLedgerIds);
      const allVisibleObjects = vis.sanitizeObjects(
        this.db.listObjects({
          orgId: viewerRealm.orgId,
          realmIds: scope.readableLedgerIds,
        }),
      );
      const visibleObjectsById = new Map(
        allVisibleObjects.map((o) => [o.id, o]),
      );
      const dupKeys = computeDuplicateObjectKeys(allVisibleObjects);

      // Resolve, normalize, and deduplicate --with object refs (never implies include_descendant_seabed)
      const primaryNormKey = resolved.object
        ? resolved.object.id
        : resolved.canonicalRef;
      const seenWithKeys = new Set<string>([primaryNormKey]);
      const resolvedWithList: Array<ReturnType<typeof resolveUnifiedObjectRead>> =
        [];
      for (const pw of parsedWithRefs) {
        const wRes = resolveUnifiedObjectRead({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          parsed: pw,
          scope,
          vis,
          verb: "show",
          excludeSensitivities,
        });
        const normKey = wRes.object ? wRes.object.id : wRes.canonicalRef;
        if (seenWithKeys.has(normKey)) continue;
        seenWithKeys.add(normKey);
        resolvedWithList.push(wRes);
      }

      // Untruncated deterministic rule union with precedence: realm (wall) > object > with
      const wallTargetRealmId =
        resolved.object?.realmId ?? resolved.scopedRealmId ?? viewerRealm.id;
      const wallRules = collectWallRules({
        db: this.db,
        realms,
        orgId: viewerRealm.orgId,
        targetRealmId: wallTargetRealmId,
        scope,
        vis,
        sanitizedVisibleObjects: allVisibleObjects,
        excludeSensitivities,
      });
      const primaryObjRules = collectObjectScopedRules({
        db: this.db,
        realms,
        orgId: viewerRealm.orgId,
        object: resolved.object,
        objectKind: resolved.objectKind,
        objectName: resolved.objectName,
        scopedRealmId: resolved.scopedRealmId,
        scope,
        vis,
        sanitizedVisibleObjects: allVisibleObjects,
        scopeSource: "object",
        excludeSensitivities,
      });
      const withObjRules = resolvedWithList.flatMap((wRes) =>
        collectObjectScopedRules({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          object: wRes.object,
          objectKind: wRes.objectKind,
          objectName: wRes.objectName,
          scopedRealmId: wRes.scopedRealmId,
          scope,
          vis,
          sanitizedVisibleObjects: allVisibleObjects,
          scopeSource: "with",
          excludeSensitivities,
        }),
      );

      const seenRuleIds = new Set<string>();
      const mergedRules: ObjectCard["rules"] = [];
      for (const r of [...wallRules, ...primaryObjRules, ...withObjRules]) {
        if (seenRuleIds.has(r.id)) continue;
        seenRuleIds.add(r.id);
        mergedRules.push(r);
      }

      // Hydrate visible records attached to primary object for Pending / Active Decisions / Recent Findings
      const primaryRecords =
        resolved.entryIds.length > 0
          ? this.db
              .getRecordsByIds(resolved.entryIds)
              .filter(
                (r) =>
                  r.orgId === viewerRealm.orgId &&
                  r.status === "active" &&
                  r.redactedAt === null &&
                  !excludedSensitivities.has(r.sensitivity) &&
                  readableLedgerSet.has(r.realmId) &&
                  vis.canSeeRecord(r),
              )
          : [];

      vis.preloadRefs(collectRecordRefsForPreload(primaryRecords));

      const toSummary = (
        r: LedgerRecord,
        attachmentCounts?: ReadonlyMap<string, number>,
      ): ObjectBriefEntrySummary => {
        const clean = vis.sanitizeRecord(r);
        const cnt = attachmentCounts?.get(clean.id);
        return {
          id: clean.id,
          kind: clean.kind,
          title: clean.title,
          snippet: buildSnippet({
            payload: clean.payload,
            title: clean.title,
            maxLen: 180,
          }),
          realmId: clean.realmId,
          realmPath: vis.getSanitizedRealmPath(clean.realmId),
          authorId: clean.authorId,
          occurredAt: clean.occurredAt,
          createdAt: clean.createdAt,
          status: clean.status,
          ...(cnt && cnt > 0 ? { attachmentCount: cnt } : {}),
        };
      };

      // Pending Decisions: active unresolved proposals (exclude proposals settled by supersededById
      // or by a legacy active same-realm human verdict with payload.proposalId)
      const activeProposals = primaryRecords
        .filter((r) => r.kind === "proposal" && r.supersededById === null)
        .sort(compareEntriesDesc);
      let unresolvedProposals = activeProposals;
      if (activeProposals.length > 0) {
        const legacySettled = findLegacyHumanSettlingVerdicts(
          this.db,
          activeProposals,
        );
        unresolvedProposals = activeProposals.filter(
          (p) => !legacySettled.has(p.id),
        );
      }

      // Partition unresolved active proposals by unified 30-day monotonic recency window:
      // min(occurredAt, createdAt), then sort descending by effective timestamp so Object Card
      // ordering matches Realm Brief SQL ordering (a future-dated proposal cannot pin itself to #1).
      const proposalNowMs = Date.now();
      const recentUnresolvedProposals: LedgerRecord[] = [];
      let olderProposalsCount = 0;
      for (const p of unresolvedProposals) {
        if (isProposalWithinRecentWindow(p, proposalNowMs)) {
          recentUnresolvedProposals.push(p);
        } else {
          olderProposalsCount += 1;
        }
      }
      recentUnresolvedProposals.sort((a, b) => {
        const tsA = resolveProposalTimestampMs(a) ?? Number.NEGATIVE_INFINITY;
        const tsB = resolveProposalTimestampMs(b) ?? Number.NEGATIVE_INFINITY;
        if (tsA !== tsB) return tsB - tsA;
        if (a.createdAt !== b.createdAt) {
          return b.createdAt.localeCompare(a.createdAt);
        }
        return b.id.localeCompare(a.id);
      });
      const recentProposalSlice = recentUnresolvedProposals.slice(0, 5);

      // Active Decisions: shared authoritative collector (cap 20 + totalCount)
      const allActiveDecisions = collectActiveDecisionHeads({
        db: this.db,
        orgId: viewerRealm.orgId,
        entryIds: resolved.entryIds,
        vis,
        allowedRealmIds: readableLedgerSet,
      });
      const activeDecisionSlice = allActiveDecisions.slice(0, 20);

      // Recent Findings: active findings sorted desc (cap 10 + totalCount)
      const allFindings = primaryRecords
        .filter((r) => r.kind === "finding" && r.supersededById === null)
        .sort(compareEntriesDesc);
      const recentFindingSlice = allFindings.slice(0, 10);

      const eligibleCardSummaryIds: string[] = [];
      for (const r of [
        ...recentProposalSlice,
        ...activeDecisionSlice,
        ...recentFindingSlice,
      ]) {
        if (
          isRecordEligibleForAttachments(r, viewerRealm.orgId, vis.canSeeRecord)
        ) {
          eligibleCardSummaryIds.push(r.id);
        }
      }
      const cardSummaryAttachmentCounts =
        eligibleCardSummaryIds.length > 0
          ? this.db.countActiveAttachmentsByEntryIds(
              viewerRealm.orgId,
              eligibleCardSummaryIds,
            )
          : new Map<string, number>();

      const recentProposalSummaries = recentProposalSlice.map((r) =>
        toSummary(r, cardSummaryAttachmentCounts),
      );
      const objectRecentProposals: ObjectBriefProposalsSection<ObjectBriefEntrySummary> =
        {
          items: recentProposalSummaries,
          totalCount: recentUnresolvedProposals.length,
          olderCount: olderProposalsCount,
          windowDays: RECENT_PROPOSAL_WINDOW_DAYS,
        };

      // Direct visible `within` children
      const children: ObjectCard["children"] = resolved.object
        ? allVisibleObjects
            .filter((o) => o.parentObjectId === resolved.object!.id)
            .sort(
              (a, b) =>
                a.kind.localeCompare(b.kind) ||
                a.name.localeCompare(b.name) ||
                a.id.localeCompare(b.id),
            )
            .map((o) => {
              const rPath = vis.getSanitizedRealmPath(o.realmId);
              return {
                id: o.id,
                ref: formatCanonicalObjectRef(o, rPath, dupKeys),
                kind: o.kind,
                name: o.name,
                realmId: o.realmId,
                realmPath: rPath,
                ...(isObjectInactive(o)
                  ? { state: o.state, stateLabel: o.stateLabel ?? null }
                  : {}),
              };
            })
        : [];

      // Live-computed visible co-occurring objects on the same visible entries (top 10; exclude self & within subtree)
      const selfSubtreeIds = new Set<string>(
        resolved.object
          ? [
              resolved.object.id,
              ...getDescendantObjectIds(allVisibleObjects, resolved.object.id),
            ]
          : [],
      );
      const coCounts = new Map<string, number>();
      if (resolved.entryIds.length > 0) {
        const objIdsByEntry = this.db.listObjectIdsByEntryIds(
          viewerRealm.orgId,
          resolved.entryIds,
        );
        for (const linkedObjIds of objIdsByEntry.values()) {
          const uniqueInEntry = new Set(linkedObjIds);
          for (const oid of uniqueInEntry) {
            if (selfSubtreeIds.has(oid)) continue;
            if (!visibleObjectsById.has(oid)) continue;
            coCounts.set(oid, (coCounts.get(oid) ?? 0) + 1);
          }
        }
      }
      const topCoEntries = Array.from(coCounts.entries())
        .map(([oid, sharedCount]) => {
          const obj = visibleObjectsById.get(oid)!;
          const rPath = vis.getSanitizedRealmPath(obj.realmId);
          const coRef = formatCanonicalObjectRef(obj, rPath, dupKeys);
          return { obj, rPath, coRef, sharedCount };
        })
        .sort(
          (a, b) =>
            b.sharedCount - a.sharedCount || a.coRef.localeCompare(b.coRef),
        )
        .slice(0, 10);

      const safeSelfRef = formatShellSafeObjectRef(
        resolved.canonicalRef,
        resolved.object?.id,
      );
      const coOccurring: ObjectCard["coOccurring"] = topCoEntries.map(
        ({ obj, rPath, coRef, sharedCount }) => {
          const coRules = collectObjectScopedRules({
            db: this.db,
            realms,
            orgId: viewerRealm.orgId,
            object: obj,
            objectKind: obj.kind,
            objectName: obj.name,
            scopedRealmId: obj.realmId,
            scope,
            vis,
            sanitizedVisibleObjects: allVisibleObjects,
            scopeSource: "with",
            excludeSensitivities,
          });
          return {
            id: obj.id,
            ref: coRef,
            kind: obj.kind,
            name: obj.name,
            realmPath: rPath,
            sharedCount,
            ruleCount: coRules.length,
            tryCommand: `meru-mind show ${safeSelfRef} --with ${formatShellSafeObjectRef(coRef, obj.id)}`,
          };
        },
      );

      const unifiedRes = this.db.lsEntriesByIdsUnified({
        orgId: viewerRealm.orgId,
        entryIds: resolved.cardEntryIds ?? resolved.entryIds,
        ledgerRealmIds: resolved.ledgerRealmIds,
        seabedRealmIds: resolved.seabedRealmIds,
        includeSuperseded: Boolean(params.history),
        excludeSensitivities,
        limit: 5,
        offset: 0,
      });
      const recentEntries = this.hydrateLsPage({
        orgId: viewerRealm.orgId,
        refs: unifiedRes.rows,
        vis,
        readableLedgerSet,
      });
      const latestSeq = this.db.getLatestVisibleChangeLogSeq({
        orgId: viewerRealm.orgId,
        ledgerRealmIds: scope.readableLedgerIds,
        seabedRealmIds: scope.readableSeabedIds,
        driveRealmIds: scope.readableDriveIds,
        includeSecret: false,
      });

      // L3 Narrative Card (`card_object`) with fail-closed L5 source closure + deterministic per-reader V3 freshness
      let narrativeCard: ObjectCardNarrative | undefined;
      let cardFreshness: ObjectCardFreshness | undefined;
      if (resolved.object) {
        const rawObjCard = this.db.getLatestDistillationByPeriodKey(
          resolved.object.realmId,
          "card_object",
          resolved.object.id,
        );
        if (rawObjCard && vis.canSeeDistillation(rawObjCard)) {
          const freshness = evaluateCardObjectFreshness({
            db: this.db,
            realms,
            orgId: viewerRealm.orgId,
            dist: rawObjCard,
            object: resolved.object,
            scope,
            vis,
            sanitizedVisibleObjects: allVisibleObjects,
          });
          const cleanDist = vis.sanitizeDistillation(rawObjCard);
          const isHardStale = freshness.status === "hard_stale";
          cardFreshness = freshness;
          narrativeCard = {
            id: cleanDist.id,
            realmId: cleanDist.realmId,
            periodKey: cleanDist.periodKey,
            createdAt: cleanDist.createdAt,
            settledBy:
              typeof cleanDist.hardFacts.settledBy === "string"
                ? cleanDist.hardFacts.settledBy
                : null,
            sourceIds: cleanDist.sourceIds,
            freshness,
            // Only expose raw unsanitized narrativeMd to human callers (e.g. Studio UI's <meru-markdown>);
            // non-human agents (CLI/MCP/HTTP) strictly receive heading-demoted `safeNarrativeMd` only.
            narrativeMd:
              isHardStale || params.actor.kind !== "human"
                ? null
                : rawObjCard.narrativeMd,
            safeNarrativeMd: isHardStale
              ? null
              : sanitizeNarrativeForAgent(rawObjCard.narrativeMd),
            ...(isHardStale &&
            params.includeStaleNarrative &&
            params.actor.kind === "human"
              ? { historicNarrativeMd: rawObjCard.narrativeMd }
              : {}),
          };
        } else if (!rawObjCard) {
          const retractedObjCard = this.db.getLatestDistillationByPeriodKey(
            resolved.object.realmId,
            "card_object",
            resolved.object.id,
            { includeRetracted: true },
          );
          if (retractedObjCard) {
            cardFreshness = evaluateRetractedCardObjectRuleFreshness({
              db: this.db,
              orgId: viewerRealm.orgId,
              dist: retractedObjCard,
              scope,
              vis,
            });
          }
        }
      }

      const parentObj = resolved.object?.parentObjectId
        ? visibleObjectsById.get(resolved.object.parentObjectId) ?? null
        : null;
      const parentRef = parentObj
        ? formatCanonicalObjectRef(
            parentObj,
            vis.getSanitizedRealmPath(parentObj.realmId),
            dupKeys,
          )
        : null;
      const objAliases = resolved.object
        ? Array.from(
            new Set(
              this.db
                .listObjectAliases([resolved.object.id])
                .filter(
                  (a) =>
                    a.isExplicit ||
                    !a.isName,
                )
                .map((a) => a.alias),
            ),
          )
        : [];
      const unfiledMentions = resolved.object
        ? findUnfiledMentionsForObject({
            db: this.db,
            orgId: viewerRealm.orgId,
            object: resolved.object,
            visibleRealmIds: scope.readableLedgerIds,
          })
        : null;

      // Read-time derived `relatedMentions` projection (P2-1):
      // Strictly read-time & isolated from `entry_objects`, object-scoped rules, `Active Decisions`,
      // guidance `digest`, and formal bound counts.
      const RELATED_MENTIONS_MAX_ITEMS = 5;
      const relatedMentionsRaw = resolved.object
        ? findRelatedMentionsForObject({
            db: this.db,
            orgId: viewerRealm.orgId,
            object: resolved.object,
            excludeObjectIds: Array.from(selfSubtreeIds),
            visibleRealmIds: scope.readableLedgerIds,
            excludeSensitivities,
          })
        : null;
      let relatedMentions: ObjectCard["relatedMentions"];
      if (relatedMentionsRaw && relatedMentionsRaw.matches.length > 0) {
        const boundEntryIdSet = new Set(resolved.entryIds);
        const matchMetaById = new Map(
          relatedMentionsRaw.matches.map((m) => [m.recordId, m]),
        );
        const candidateRecs = this.db
          .getRecordsByIds(relatedMentionsRaw.matches.map((m) => m.recordId))
          .filter(
            (r) =>
              r.orgId === viewerRealm.orgId &&
              r.status === "active" &&
              r.redactedAt === null &&
              !excludedSensitivities.has(r.sensitivity) &&
              readableLedgerSet.has(r.realmId) &&
              vis.canSeeRecord(r) &&
              !boundEntryIdSet.has(r.id),
          );
        const relatedKindScore = (kind: RecordKind): number => {
          switch (kind) {
            case "decision":
              return 40;
            case "finding":
              return 30;
            case "proposal":
            case "verdict":
              return 20;
            case "claim":
              return 10;
            default:
              return 0;
          }
        };
        const rankedMatches = candidateRecs
          .map((rec) => {
            const meta = matchMetaById.get(rec.id)!;
            return {
              rec,
              matchedForm: meta.matchedForm,
              matchedInTitle: meta.matchedInTitle,
              valueScore:
                relatedKindScore(rec.kind) + (meta.matchedInTitle ? 15 : 0),
            };
          })
          .sort(
            (a, b) =>
              b.valueScore - a.valueScore || compareEntriesDesc(a.rec, b.rec),
          );
        if (rankedMatches.length > 0) {
          const topMatches = rankedMatches.slice(0, RELATED_MENTIONS_MAX_ITEMS);
          const topIds = topMatches.map((m) => m.rec.id);
          const boundObjIdsByEntry = this.db.listObjectIdsByEntryIds(
            viewerRealm.orgId,
            topIds,
          );
          const items = topMatches.map(({ rec, matchedForm }) => {
            const clean = vis.sanitizeRecord(rec);
            const rawLinked = boundObjIdsByEntry.get(clean.id) ?? [];
            const boundRefsSet = new Set<string>();
            for (const oid of rawLinked) {
              const linkedObj = visibleObjectsById.get(oid);
              if (!linkedObj) continue;
              boundRefsSet.add(
                formatCanonicalObjectRef(
                  linkedObj,
                  vis.getSanitizedRealmPath(linkedObj.realmId),
                  dupKeys,
                ),
              );
            }
            return {
              id: clean.id,
              kind: clean.kind,
              title: clean.title,
              realmPath: vis.getSanitizedRealmPath(clean.realmId),
              matchedForm,
              boundObjectRefs: Array.from(boundRefsSet).sort((a, b) =>
                a.localeCompare(b),
              ),
              occurredAt: clean.occurredAt,
            };
          });
          relatedMentions = {
            items,
            totalCount: rankedMatches.length,
            truncated:
              rankedMatches.length > RELATED_MENTIONS_MAX_ITEMS ||
              relatedMentionsRaw.approximate,
            ...(relatedMentionsRaw.skippedAmbiguousAliases.length > 0
              ? {
                  skippedAmbiguousAliases:
                    relatedMentionsRaw.skippedAmbiguousAliases,
                }
              : {}),
            ...(relatedMentionsRaw.skippedGenericAliases.length > 0
              ? {
                  skippedGenericAliases:
                    relatedMentionsRaw.skippedGenericAliases,
                }
              : {}),
            ...(relatedMentionsRaw.approximate ? { approximate: true } : {}),
          };
        }
      }

      const mergedSkippedAmbiguousAliases = Array.from(
        new Set([
          ...(unfiledMentions?.skippedAmbiguousAliases ?? []),
          ...(relatedMentionsRaw?.skippedAmbiguousAliases ?? []),
        ]),
      );

      // Read-time cross-realm formal evidence (P2-2):
      // Groups active visible bound conclusions (`decision` / `finding`) from OTHER visible realms
      // (`entry.realmId !== object.realmId`), prioritizing items not already shown at the top.
      // Invisible realms are strictly absent (zero oracle).
      const CROSS_REALM_EVIDENCE_MAX_REALMS = 5;
      let crossRealmEvidence: ObjectCard["crossRealmEvidence"];
      if (resolved.object) {
        const ownerRealmId = resolved.object.realmId;
        const crossRealmRecords = primaryRecords.filter(
          (r) =>
            r.realmId !== ownerRealmId &&
            (r.kind === "decision" || r.kind === "finding") &&
            r.supersededById === null,
        );
        if (crossRealmRecords.length > 0) {
          const shownTopIds = new Set<string>([
            ...activeDecisionSlice.map((r) => r.id),
            ...recentFindingSlice.map((r) => r.id),
          ]);
          const byRealm = new Map<string, LedgerRecord[]>();
          for (const rec of crossRealmRecords) {
            const bucket = byRealm.get(rec.realmId);
            if (bucket) {
              bucket.push(rec);
            } else {
              byRealm.set(rec.realmId, [rec]);
            }
          }
          const grouped = Array.from(byRealm.entries()).map(
            ([realmId, recs]) => {
              const byRecency = [...recs].sort(compareEntriesDesc);
              const newestRec = byRecency[0]!;
              const preferred = [...recs].sort((a, b) => {
                const unshownDiff =
                  Number(!shownTopIds.has(b.id)) -
                  Number(!shownTopIds.has(a.id));
                if (unshownDiff !== 0) return unshownDiff;
                const kindDiff =
                  Number(b.kind === "decision") -
                  Number(a.kind === "decision");
                if (kindDiff !== 0) return kindDiff;
                return compareEntriesDesc(a, b);
              });
              const chosen = vis.sanitizeRecord(preferred[0]!);
              return {
                realmPath: vis.getSanitizedRealmPath(realmId),
                boundCount: recs.length,
                latest: {
                  id: chosen.id,
                  kind: chosen.kind,
                  title: chosen.title,
                  occurredAt: chosen.occurredAt,
                },
                newestRec,
              };
            },
          );
          grouped.sort(
            (a, b) =>
              b.boundCount - a.boundCount ||
              compareEntriesDesc(a.newestRec, b.newestRec) ||
              a.realmPath.localeCompare(b.realmPath),
          );
          crossRealmEvidence = grouped
            .slice(0, CROSS_REALM_EVIDENCE_MAX_REALMS)
            .map(({ realmPath, boundCount, latest }) => ({
              realmPath,
              boundCount,
              latest,
            }));
        }
      }

      const objApplicableGuidance = collectApplicableGuidance({
        db: this.db,
        realms,
        orgId: viewerRealm.orgId,
        scope,
        vis,
        sanitizedVisibleObjects: allVisibleObjects,
        primaryScope: {
          realmId: wallTargetRealmId,
          realmPath:
            resolved.realmPath ?? vis.getSanitizedRealmPath(wallTargetRealmId),
          primaryObject: {
            object: resolved.object,
            objectKind: resolved.objectKind,
            objectName: resolved.objectName,
            scopedRealmId: resolved.scopedRealmId,
          },
          withObjects: resolvedWithList.map((wRes) => ({
            object: wRes.object,
            objectKind: wRes.objectKind,
            objectName: wRes.objectName,
            scopedRealmId: wRes.scopedRealmId,
          })),
        },
        scopeLabel: resolved.canonicalRef,
        excludeSensitivities,
      });
      const objectMethodologies = objApplicableGuidance.methodologies;
      const objectGovernanceStats = computeGovernanceInventoryForObject({
        objectRef: resolved.canonicalRef,
        objectRealmId: wallTargetRealmId,
        mergedBindingRules: mergedRules,
        methodologies: objectMethodologies,
        recentProposalsCount: recentUnresolvedProposals.length,
        staleProposalsCount: olderProposalsCount,
        excludeSensitivities,
      });
      const attachedObjGuidance = shouldAttachApplicableGuidance(
        objApplicableGuidance,
      )
        ? objApplicableGuidance
        : undefined;

      const emittedPrimaryCardRecords: LedgerRecord[] = [
        ...activeDecisionSlice,
        ...recentProposalSlice,
        ...recentFindingSlice,
      ];
      const cardCitationRefs: string[] = [];
      for (const r of emittedPrimaryCardRecords) {
        for (const ref of r.refs) {
          cardCitationRefs.push(ref);
        }
      }
      if (cardCitationRefs.length > 0) {
        vis.preloadRefs(cardCitationRefs);
      }
      const citedStatusAlerts: Record<string, RefStatus[]> = {};
      const seenCitedRecordIds = new Set<string>();
      for (const r of emittedPrimaryCardRecords) {
        if (seenCitedRecordIds.has(r.id)) continue;
        seenCitedRecordIds.add(r.id);
        const statuses = vis.resolveRefStatuses(r.refs);
        if (statuses.length > 0) {
          citedStatusAlerts[r.id] = statuses;
        }
      }

      const card: ObjectCard = {
        ref: resolved.canonicalRef,
        kind: resolved.objectKind,
        name: resolved.objectName,
        object: resolved.object,
        ...(parentRef ? { parentRef } : {}),
        ...(objAliases.length > 0 ? { aliases: objAliases } : {}),
        realmPath: resolved.realmPath,
        ...(resolvedWithList.length > 0
          ? { withRefs: resolvedWithList.map((w) => w.canonicalRef) }
          : {}),
        counts: {
          total: unifiedRes.total,
          viaObject: resolved.countsBySource.viaObject,
          viaTag: resolved.countsBySource.viaTag,
          viaThing: resolved.countsBySource.viaThing,
          ...(resolved.countsBySource.raw > 0
            ? {
                records: resolved.countsBySource.records,
                raw: resolved.countsBySource.raw,
              }
            : {}),
        },
        rules: mergedRules,
        methodologies: objectMethodologies,
        ...(attachedObjGuidance ? { applicableGuidance: attachedObjGuidance } : {}),
        governanceStats: objectGovernanceStats,
        recentProposals: objectRecentProposals,
        pendingDecisions: {
          ...objectRecentProposals,
          items: [...recentProposalSummaries],
        },
        activeDecisions: {
          items: activeDecisionSlice.map((r) =>
            toSummary(r, cardSummaryAttachmentCounts),
          ),
          totalCount: allActiveDecisions.length,
        },
        recentFindings: {
          items: recentFindingSlice.map((r) =>
            toSummary(r, cardSummaryAttachmentCounts),
          ),
          totalCount: allFindings.length,
        },
        children,
        coOccurring,
        ...(narrativeCard ? { narrativeCard } : {}),
        ...(cardFreshness ? { cardFreshness } : {}),
        ...(unfiledMentions && unfiledMentions.matchedRecordIds.length > 0
          ? { unfiledMentionsCount: unfiledMentions.matchedRecordIds.length }
          : {}),
        ...(unfiledMentions && unfiledMentions.skippedGenericAliases.length > 0
          ? { skippedGenericAliases: unfiledMentions.skippedGenericAliases }
          : {}),
        ...(mergedSkippedAmbiguousAliases.length > 0
          ? { skippedAmbiguousAliases: mergedSkippedAmbiguousAliases }
          : {}),
        ...(unfiledMentions && unfiledMentions.approximate
          ? { unfiledMentionsApproximate: true }
          : {}),
        ...(relatedMentions ? { relatedMentions } : {}),
        ...(crossRealmEvidence && crossRealmEvidence.length > 0
          ? { crossRealmEvidence }
          : {}),
        latestSeq,
        recentEntries,
        ...(Object.keys(citedStatusAlerts).length > 0
          ? { citedStatusAlerts }
          : {}),
        try: `meru-mind ls ${safeSelfRef}`,
      };
      return {
        refType: "object",
        ref: resolved.canonicalRef,
        card,
        ...(resolvedFrom ? { resolvedFrom, resolvedAs } : {}),
        ...(attachedObjGuidance ? { applicableGuidance: attachedObjGuidance } : {}),
      };
    }

    const aroundConcepts = aroundTrimmed
      ? parseSearchQuery(aroundTrimmed).concepts
      : undefined;
    const effectiveLimit = params.chars ?? DEFAULT_SHOW_LIMIT;
    const isFull = Boolean(params.full);

    // 3. File -> canonical file: read with longest visible realm prefix + version-pinned windowing
    if (parsed.kind === "file") {
      let fileCursorVer: number | undefined;
      let cursorOffset: number | undefined;
      if (params.cursor !== undefined) {
        const match = /^v(\d+):(\d+)$/.exec(params.cursor.trim());
        if (!match) {
          throw new MindError(
            "INVALID_INPUT",
            `Invalid file cursor "${params.cursor}": expected v<version>:<offset>`,
          );
        }
        fileCursorVer = Number.parseInt(match[1]!, 10);
        cursorOffset = Number.parseInt(match[2]!, 10);
      }

      const resolvedFile = resolveFileRef({
        realms,
        orgId: viewerRealm.orgId,
        ref: params.ref,
        scope,
        db: this.db,
      });
      if (!vis.canSeeDriveRealm(resolvedFile.realm.id)) {
        throw new MindError("NOT_FOUND", OPAQUE_FILE_NOT_FOUND);
      }
      if (parsed.legacyDrive) {
        if (
          !isDriveSourceRefExisting(
            this.db,
            parsed.legacyDrive,
            viewerRealm.orgId,
          )
        ) {
          throw new MindError("NOT_FOUND", OPAQUE_FILE_NOT_FOUND);
        }
      }
      const file = await this.drive.readFile(
        resolvedFile.realm.id,
        resolvedFile.relPath,
      );
      if (!file) {
        throw new MindError("NOT_FOUND", OPAQUE_FILE_NOT_FOUND);
      }
      if (resolvedFile.version !== undefined) {
        const meta = this.db.getDriveFileMeta(
          resolvedFile.realm.id,
          resolvedFile.relPath,
        );
        const maxVersion = meta ? Math.min(meta.version, file.version) : file.version;
        if (resolvedFile.version < 1 || resolvedFile.version > maxVersion) {
          throw new MindError("NOT_FOUND", OPAQUE_FILE_NOT_FOUND);
        }
      }
      if (fileCursorVer !== undefined && fileCursorVer !== file.version) {
        throw new MindError(
          "CONFLICT",
          `File changed since cursor was issued (cursor v${fileCursorVer}, current v${file.version})`,
          { try: `meru-mind show ${formatShellSafeArg(resolvedFile.canonicalRef)}` },
        );
      }

      const win = windowText({
        text: buildCanonicalEntryContent({ kind: "file", content: file.content }),
        around: aroundTrimmed,
        aroundConcepts,
        cursorOffset,
        limit: effectiveLimit,
        full: isFull,
      });
      const showWindow: ShowWindow = {
        start: win.start,
        end: win.end,
        total: win.total,
        shownChars: win.shownChars,
        truncated: win.truncated,
        nextCursor:
          win.nextOffset !== null ? `v${file.version}:${win.nextOffset}` : null,
        ...(aroundTrimmed
          ? { around: aroundTrimmed, aroundMatched: win.aroundMatched }
          : {}),
      };
      return {
        refType: "file",
        ref: resolvedFile.canonicalRef,
        realmPath: resolvedFile.realm.path,
        file: { ...file, content: win.slice },
        window: showWindow,
      };
    }

    // 3b. Attachment -> metadata + windowed companionText (parent-inherited visibility, zero signed URLs)
    if (parsed.kind === "attachment") {
      let attCursorOffset: number | undefined;
      if (params.cursor !== undefined) {
        const trimmedCursor = params.cursor.trim();
        if (!/^\d+$/.test(trimmedCursor)) {
          throw new MindError(
            "INVALID_INPUT",
            `Invalid cursor "${params.cursor}": expected a non-negative integer offset`,
          );
        }
        attCursorOffset = Number.parseInt(trimmedCursor, 10);
        if (!Number.isSafeInteger(attCursorOffset) || attCursorOffset < 0) {
          throw new MindError(
            "INVALID_INPUT",
            `Invalid cursor "${params.cursor}": offset out of range`,
          );
        }
      }

      const resolvedAtt = this.resolveVisibleAttachment({
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        attachmentId: parsed.attachmentId,
        includeDescendantSeabed: rawIncludeDescendantSeabed,
        scopeCeiling: params.scopeCeiling,
        sandboxAllowed: params.sandboxAllowed,
        markdownPreviewAllowed: params.markdownPreviewAllowed,
        excludeSensitivities: explicitExcludeSensitivities,
      });
      const { blob, parentRealmId, parentRealmPath, previewMode } = resolvedAtt;

      const win = windowText({
        text: blob.companionText,
        around: aroundTrimmed,
        aroundConcepts,
        cursorOffset: attCursorOffset,
        limit: effectiveLimit,
        full: isFull,
      });
      const showWindow: ShowWindow = {
        start: win.start,
        end: win.end,
        total: win.total,
        shownChars: win.shownChars,
        truncated: win.truncated,
        nextCursor: win.nextOffset !== null ? String(win.nextOffset) : null,
        ...(aroundTrimmed
          ? { around: aroundTrimmed, aroundMatched: win.aroundMatched }
          : {}),
      };

      return {
        refType: "attachment",
        ref: blob.id,
        attachment: {
          id: blob.id,
          entryId: blob.entryId,
          realmId: parentRealmId,
          realmPath: parentRealmPath,
          ordinal: blob.ordinal,
          filename: blob.filename,
          mime: blob.mime,
          channel: blob.channel,
          bytes: blob.bytes,
          sha256: blob.sha256,
          previewMode,
          createdBy: blob.createdBy,
          createdAt: blob.createdAt,
        },
        content: win.slice,
        window: showWindow,
        downloadHint: `meru-mind show ${blob.id} --out <path>`,
      };
    }

    // 4. Entry -> bounded canonical window + optional bounded history DAG + optional bounded context replay window
    let entryCursorOffset: number | undefined;
    if (params.cursor !== undefined) {
      const trimmedCursor = params.cursor.trim();
      if (!/^\d+$/.test(trimmedCursor)) {
        throw new MindError(
          "INVALID_INPUT",
          `Invalid cursor "${params.cursor}": expected a non-negative integer offset`,
        );
      }
      entryCursorOffset = Number.parseInt(trimmedCursor, 10);
      if (!Number.isSafeInteger(entryCursorOffset) || entryCursorOffset < 0) {
        throw new MindError(
          "INVALID_INPUT",
          `Invalid cursor "${params.cursor}": offset out of range`,
        );
      }
    }

    const hasPositiveCursor =
      entryCursorOffset !== undefined && entryCursorOffset > 0;

    const catRes = await this.cat({
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      target: parsed.entryId,
      history: params.history,
      includeEnrichment: !hasPositiveCursor,
      includeDescendantSeabed: rawIncludeDescendantSeabed,
      scopeCeiling: params.scopeCeiling,
      diveScopeCeiling: params.diveScopeCeiling,
      sandboxAllowed: params.sandboxAllowed,
      markdownPreviewAllowed: params.markdownPreviewAllowed,
      excludeSensitivities: explicitExcludeSensitivities,
    });

    // Normalize drive:// sourceRef to canonical file:... for verbatim round-trip
    if (catRes.kind === "seabed" && catRes.seabed.sourceRef) {
      catRes.seabed = {
        ...catRes.seabed,
        sourceRef: formatStoredSourceRef(
          catRes.seabed.sourceRef,
          vis.getSanitizedRealmPath,
        ),
      };
    }

    const canonicalContent =
      catRes.kind === "record"
        ? buildCanonicalEntryContent({
            kind: "record",
            payload: catRes.record.payload,
          })
        : catRes.kind === "seabed"
          ? buildCanonicalEntryContent({
              kind: "seabed",
              text: catRes.seabed.text,
            })
          : catRes.kind === "distillation"
            ? buildCanonicalEntryContent({
                kind: "distillation",
                narrativeMd: catRes.distillation.narrativeMd,
              })
            : buildCanonicalEntryContent({
                kind: "file",
                content: catRes.file.content,
              });

    const win = windowText({
      text: canonicalContent,
      around: aroundTrimmed,
      aroundConcepts,
      cursorOffset: entryCursorOffset,
      limit: effectiveLimit,
      full: isFull,
    });
    const showWindow: ShowWindow = {
      start: win.start,
      end: win.end,
      total: win.total,
      shownChars: win.shownChars,
      truncated: win.truncated,
      nextCursor: win.nextOffset !== null ? String(win.nextOffset) : null,
      ...(aroundTrimmed
        ? { around: aroundTrimmed, aroundMatched: win.aroundMatched }
        : {}),
    };

    // Enforce strict JSON/MCP boundedness across ALL 4 content types
    let boundedEntry: CatResult = catRes;
    if (catRes.kind === "record") {
      if (
        !isFull &&
        (showWindow.truncated ||
          params.cursor !== undefined ||
          JSON.stringify(catRes.record.payload).length > effectiveLimit)
      ) {
        boundedEntry = {
          ...catRes,
          record: { ...catRes.record, payload: {} },
        };
      }
    } else if (catRes.kind === "seabed") {
      boundedEntry = {
        ...catRes,
        seabed: { ...catRes.seabed, text: win.slice },
      };
    } else if (catRes.kind === "distillation") {
      boundedEntry = {
        ...catRes,
        distillation: { ...catRes.distillation, narrativeMd: win.slice },
      };
    } else if (catRes.kind === "drive") {
      boundedEntry = {
        ...catRes,
        file: { ...catRes.file, content: win.slice },
      };
    }

    const isContinuation =
      hasPositiveCursor || (params.cursor !== undefined && showWindow.start > 0);
    if (isContinuation) {
      if (boundedEntry.kind === "record") {
        const {
          refStatuses: _omittedRefStatuses,
          referencedBy: _omittedReferencedBy,
          referencedByTotal: _omittedReferencedByTotal,
          seabedScopeHint: _omittedSeabedScopeHint,
          attachments: _omittedAttachments,
          ...rest
        } = boundedEntry;
        boundedEntry = rest;
      } else if (boundedEntry.kind === "seabed") {
        const {
          referencedBy: _omittedReferencedBy,
          referencedByTotal: _omittedReferencedByTotal,
          attachments: _omittedAttachments,
          ...rest
        } = boundedEntry;
        boundedEntry = rest;
      }
    }
    const toRecordSummary = (
      r: LedgerRecord,
      attachmentCounts?: ReadonlyMap<string, number>,
    ): LedgerRecordSummary => {
      const cnt = attachmentCounts?.get(r.id);
      const guidanceKind = getRuleGuidanceKind(r);
      const originSessionHash = vis.projectEntryOriginSessionHash(r);
      return {
        id: r.id,
        realmId: r.realmId,
        kind: r.kind,
        status: r.status,
        title: r.title,
        occurredAt: r.occurredAt,
        createdAt: r.createdAt,
        authorId: r.authorId,
        authorKind: r.authorKind,
        ...(originSessionHash ? { originSessionHash } : {}),
        sensitivity: r.sensitivity,
        supersedesId: r.supersedesId,
        supersedesIds: r.supersedesIds,
        supersededById: r.supersededById,
        ...(guidanceKind ? { guidanceKind } : {}),
        ...(cnt && cnt > 0 ? { attachmentCount: cnt } : {}),
      };
    };
    const capContextEntry = (e: LsEntry): LsEntry =>
      !isFull && e.snippet.length > 500
        ? {
            ...e,
            snippet: `${e.snippet.slice(0, 500)}... [+${e.snippet.length - 500} chars]`,
          }
        : e;

    let historyDag: SupersedeChainResult | undefined;
    if (!isContinuation && params.history && catRes.kind === "record") {
      const rawRec = this.db.getRecord(parsed.entryId);
      if (rawRec && vis.canSeeRecord(rawRec)) {
        historyDag = vis.traverseSupersedeDag(rawRec);
      }
    }

    let rawReplay: ReplayResult | undefined;
    if (
      !isContinuation &&
      params.context !== undefined &&
      params.context > 0 &&
      (catRes.kind === "record" || catRes.kind === "seabed")
    ) {
      rawReplay = this.replay({
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        entryId: parsed.entryId,
        window: params.context,
        includeDescendantSeabed:
          catRes.kind === "seabed"
            ? (rawIncludeDescendantSeabed ?? true)
            : includeDescendantSeabed,
        scopeCeiling: catRes.kind === "seabed" ? params.scopeCeiling : scope,
        excludeSensitivities: explicitExcludeSensitivities,
      });
    }

    const summaryEligibleIds: string[] = [];
    if (historyDag) {
      for (const r of historyDag.nodes) {
        if (
          isRecordEligibleForAttachments(r, viewerRealm.orgId, vis.canSeeRecord)
        ) {
          summaryEligibleIds.push(r.id);
        }
      }
    }
    if (rawReplay) {
      for (const r of rawReplay.supersedeChain) {
        if (
          isRecordEligibleForAttachments(r, viewerRealm.orgId, vis.canSeeRecord)
        ) {
          summaryEligibleIds.push(r.id);
        }
      }
    }
    const summaryAttachmentCounts =
      summaryEligibleIds.length > 0
        ? this.db.countActiveAttachmentsByEntryIds(
            viewerRealm.orgId,
            summaryEligibleIds,
          )
        : new Map<string, number>();

    const historyResult: ShowSupersedeChainResult | undefined = historyDag
      ? {
          nodes: historyDag.nodes.map((r) =>
            toRecordSummary(r, summaryAttachmentCounts),
          ),
          currentHeadId: historyDag.currentHeadId,
          orphanSuperseded: historyDag.orphanSuperseded,
        }
      : undefined;

    const contextResult: ShowContextResult | undefined = rawReplay
      ? {
          ...rawReplay,
          supersedeChain: rawReplay.supersedeChain.map((r) =>
            toRecordSummary(r, summaryAttachmentCounts),
          ),
          before: rawReplay.before.map(capContextEntry),
          anchor: capContextEntry(rawReplay.anchor),
          after: rawReplay.after.map(capContextEntry),
        }
      : undefined;

    const inactiveResolver = createInactiveBadgeResolver(
      this.db,
      viewerRealm.orgId,
      scope.readableLedgerIds,
    );
    let inactiveBadges: string[] = [];
    if (inactiveResolver) {
      const linkedObjectIds =
        catRes.kind === "record" || catRes.kind === "seabed"
          ? catRes.objectIds
          : [];
      const entryTitle =
        catRes.kind === "record"
          ? catRes.record.title
          : catRes.kind === "seabed"
            ? `${catRes.seabed.kind}${catRes.seabed.topicId ? ` (${catRes.seabed.topicId})` : ""}`
            : catRes.kind === "distillation"
              ? `${catRes.distillation.layer} (${catRes.distillation.periodKey})`
              : catRes.file.relPath;
      inactiveBadges = inactiveResolver.resolveForItem({
        itemId: parsed.entryId,
        linkedObjectIds,
        text: `${entryTitle}\n${win.slice}`,
      });
    }

    const entryAttachments =
      boundedEntry.kind === "record" || boundedEntry.kind === "seabed"
        ? boundedEntry.attachments
        : undefined;

    let entryGuidance: ApplicableGuidance;
    if (
      (catRes.kind === "record" &&
        (catRes.record.sensitivity === "secret" ||
          catRes.record.redactedAt !== null)) ||
      (catRes.kind === "seabed" &&
        (catRes.seabed.sensitivity === "secret" ||
          catRes.seabed.redactedAt !== null))
    ) {
      entryGuidance = {
        version: 1,
        status: "withheld",
        digest: null,
        scopeLabel: catRes.realmPath,
        binding: [],
        bindingCount: 0,
        methodologies: [],
        methodologyCount: 0,
      };
    } else {
      const scopeLabel =
        (catRes.kind === "record" || catRes.kind === "seabed") &&
        catRes.objectRefs &&
        catRes.objectRefs.length > 0
          ? `${catRes.realmPath} · ${catRes.objectRefs.map((o) => o.ref).join(", ")}`
          : catRes.realmPath;
      const entryScopeInput =
        catRes.kind === "record"
          ? {
              sourceType: "record" as const,
              id: catRes.record.id,
              record: catRes.record,
              realmId: catRes.record.realmId,
              realmPath: catRes.realmPath,
              objectIds: catRes.objectIds,
              resourceTags: catRes.resourceTags,
              thingId:
                catRes.record.thingId ??
                (catRes.record.kind === "thing" ? catRes.record.id : null),
            }
          : catRes.kind === "seabed"
            ? {
                sourceType: "seabed" as const,
                id: catRes.seabed.id,
                realmId: catRes.seabed.realmId,
                realmPath: catRes.realmPath,
                objectIds: catRes.objectIds,
                resourceTags: catRes.resourceTags,
              }
            : catRes.kind === "distillation"
              ? {
                  sourceType: "distillation" as const,
                  id: catRes.distillation.id,
                  distillation: catRes.distillation,
                  realmId: catRes.distillation.realmId,
                  realmPath: catRes.realmPath,
                }
              : {
                  sourceType: "drive" as const,
                  id: catRes.file.relPath,
                  realmId: catRes.file.realmId,
                  realmPath: catRes.realmPath,
                };
      const {
        scopes: resolvedEntryScopes,
        preloadedObjIdsByEntry: entryPreloadedObjs,
        preloadedTagsByEntry: entryPreloadedTags,
      } = resolveRecordGovernanceScopes({
        db: this.db,
        orgId: viewerRealm.orgId,
        scope,
        vis,
        entries: [entryScopeInput],
      });
      entryGuidance = collectApplicableGuidance({
        db: this.db,
        realms,
        orgId: viewerRealm.orgId,
        scope,
        vis,
        primaryScope: resolvedEntryScopes[0] ?? {
          realmId: entryScopeInput.realmId,
          realmPath: catRes.realmPath,
        },
        scopeLabel,
        preloadedObjIdsByEntry: entryPreloadedObjs,
        preloadedTagsByEntry: entryPreloadedTags,
        excludeSensitivities,
      });
    }

    return {
      refType: "entry",
      ref: parsed.entryId,
      entry: boundedEntry,
      content: win.slice,
      window: showWindow,
      ...(entryAttachments && entryAttachments.length > 0
        ? { attachments: entryAttachments }
        : {}),
      ...(historyResult ? { history: historyResult } : {}),
      ...(contextResult ? { context: contextResult } : {}),
      ...(inactiveBadges.length > 0 ? { inactive: inactiveBadges } : {}),
      ...(shouldAttachApplicableGuidance(entryGuidance)
        ? { applicableGuidance: entryGuidance }
        : {}),
    };
  }

  async search(params: {
    actor: Actor;
    viewerRealmId: string;
    query: string;
    in?: string;
    about?: string;
    kind?: string;
    kinds?: string[];
    since?: string;
    until?: string;
    sort?: SearchSort;
    history?: boolean;
    includeDescendantSeabed?: boolean;
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
    scopeCeiling?: AccessScope;
  }): Promise<SearchResult> {
    const assertNotAborted = (): void => {
      if (params.signal?.aborted) {
        throw new MindError("UNAVAILABLE", "Search cancelled", {
          reason: "aborted",
        });
      }
    };
    assertNotAborted();
    const queryText = params.query?.trim() ?? "";
    if (!queryText) {
      throw new MindError(
        "INVALID_INPUT",
        "search requires a non-empty <query> string",
        { try: 'meru-mind search "keyword"' },
      );
    }
    const sort = parseSearchSort(params.sort);
    const isoRange = validateIsoRange(params.since, params.until);
    const explicitIncludeDescendantSeabed =
      params.includeDescendantSeabed !== undefined
        ? Boolean(params.includeDescendantSeabed)
        : undefined;
    // v0.10.0: search discovers active (non-archived) authorized descendant seabed by default
    // (unless explicitly set to false), while keeping sibling walls, scopeCeiling, and @mount boundaries 100% intact.
    const effectiveIncludeDescendantSeabed =
      explicitIncludeDescendantSeabed ?? true;

    const rawIn = params.in?.trim() || undefined;
    const rawAbout = params.about?.trim() || undefined;
    const rawKinds = Array.from(
      new Set(
        [
          ...(params.kinds ?? []),
          ...(params.kind
            ? params.kind
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : []),
        ].map((k) => k.toLowerCase()),
      ),
    );
    const recordKinds: RecordKind[] = [];
    const seabedKinds: SeabedKind[] = [];
    for (const k of rawKinds) {
      if (VALID_RECORD_KINDS_SET.has(k)) {
        recordKinds.push(k as RecordKind);
      } else if (VALID_SEABED_KINDS_SET.has(k)) {
        seabedKinds.push(k as SeabedKind);
      } else {
        throw new MindError(
          "INVALID_INPUT",
          `Invalid kind filter "${k}". Allowed record kinds: decision, finding, receipt, claim, proposal, verdict, thing, rule; raw kinds: message, artifact, evidence, signal`,
        );
      }
    }

    const limit = Math.max(1, Math.min(params.limit ?? 10, 200));
    const kindDisplay = rawKinds.length > 0 ? rawKinds.join(",") : undefined;
    const sinceDisplay =
      params.since !== undefined ? params.since.trim() : undefined;
    const untilDisplay =
      params.until !== undefined ? params.until.trim() : undefined;

    const parsedForCursor = parseSearchQuery(queryText, { extractDates: true });
    const isPureDateForCursor =
      (parsedForCursor.dateConcepts?.length ?? 0) > 0 &&
      parsedForCursor.concepts.length === 0;
    const layeredQuotaEnabled =
      sort !== "recent" &&
      recordKinds.length === 0 &&
      seabedKinds.length === 0 &&
      limit >= LAYERED_QUOTA_FRONT_SIZE;
    const embedderModel = this.embedder.modelId?.trim() || "default";
    const parsedRelevanceCursor =
      sort === "relevance" ? parseRelevanceCursorSyntax(params.cursor) : null;

    const resolveSearchSnapshotContext = (
      embeddingProfile: RelevanceCursorEmbeddingProfile,
      canUseHybrid: boolean,
    ) => {
      const realms = this.db.listRealms();
      const mounts = this.db.listMounts();
      const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
      if (!viewerRealm) {
        throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
      }
      const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);

      const baseScope = resolveAccessScope({
        realms,
        mounts,
        viewerRealmId: viewerRealm.id,
        orgPolicy,
        includeDescendantSeabed: effectiveIncludeDescendantSeabed,
      });
      const boundScope = params.scopeCeiling
        ? intersectAccessScopes(baseScope, params.scopeCeiling)
        : baseScope;

      let effectiveScope = boundScope;
      let realmIdsFilter: string[] | undefined;
      let inDisplay: string | undefined;
      let inSelector: string | undefined;
      let searchTargetRealm: Realm | undefined;

      if (rawIn) {
        const targetRealm = resolveVisibleRealm({
          realms,
          orgId: viewerRealm.orgId,
          ref: rawIn,
          scope: boundScope,
        });
        searchTargetRealm = targetRealm;
        inDisplay = targetRealm.path;
        if (rawIn !== inDisplay) {
          inSelector = rawIn;
        }
        const orgRealms = realms.filter((r) => r.orgId === viewerRealm.orgId);
        const subtreeIds = [
          targetRealm.id,
          ...getDescendantIds(orgRealms, targetRealm.id),
        ];
        if (orgPolicy === "tree") {
          const inScope = resolveAccessScope({
            realms,
            mounts,
            viewerRealmId: targetRealm.id,
            orgPolicy: "tree",
            includeDescendantSeabed: effectiveIncludeDescendantSeabed,
          });
          effectiveScope = intersectAccessScopes(inScope, boundScope);
        }
        realmIdsFilter = subtreeIds;
      }

      const vis = this.buildVisibilityHelpers({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope: effectiveScope,
        ledgerRealmIds: effectiveScope.readableLedgerIds,
        seabedRealmIds: effectiveScope.readableSeabedIds,
        includeDescendantSeabed: effectiveIncludeDescendantSeabed,
      });

      let allowedEntryIds: string[] | undefined;
      let historicalAllowedEntryIds: string[] | undefined;
      let aboutDisplay: string | undefined;
      let aboutSelector: string | undefined;
      let searchAboutPrimaryObj: GuidanceObjectRefTarget | undefined;
      let searchAboutRealmId: string | undefined;
      if (rawAbout) {
        const parsedAbout = parseRefSyntax(rawAbout);
        if (parsedAbout.kind !== "object") {
          throw new MindError(
            "INVALID_REF",
            `Invalid --about reference "${params.about}": expected <kind>:<name>, /<realm>/<kind>:<name>, or obj_...`,
            { try: `meru-mind search "${queryText}" --about service:api` },
          );
        }
        const resolved = resolveUnifiedObjectRead({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          parsed: parsedAbout,
          scope: effectiveScope,
          vis,
          verb: "search",
          allowEmpty: true,
          includeSuperseded: Boolean(params.history),
        });
        allowedEntryIds = resolved.eligibleEntryIds;
        if (!params.history) {
          const resolvedHistorical = resolveUnifiedObjectRead({
            db: this.db,
            realms,
            orgId: viewerRealm.orgId,
            parsed: parsedAbout,
            scope: effectiveScope,
            vis,
            verb: "search",
            allowEmpty: true,
            includeSuperseded: true,
          });
          historicalAllowedEntryIds = resolvedHistorical.eligibleEntryIds;
        }
        aboutDisplay = resolved.canonicalRef;
        if (rawAbout !== aboutDisplay) {
          aboutSelector = rawAbout;
        }
        searchAboutPrimaryObj = {
          object: resolved.object,
          objectKind: resolved.objectKind,
          objectName: resolved.objectName,
          scopedRealmId: resolved.scopedRealmId,
        };
        searchAboutRealmId =
          resolved.object?.realmId ?? resolved.scopedRealmId ?? undefined;
      }

      const candidateFilterSet = realmIdsFilter
        ? new Set(realmIdsFilter)
        : null;
      // Filter candidate realm IDs through live `vis.canSeeRecord` / `vis.canSeeSeabed`
      // BEFORE SQL `ORDER BY ... LIMIT` so realms excluded by policy precedence (e.g. a
      // descendant realm mounted with `all` when descendant seabed dive is disabled) can
      // never consume scan-limit slots ahead of visible realms.
      const candidateLedgerIds = (
        candidateFilterSet
          ? effectiveScope.readableLedgerIds.filter((id) =>
              candidateFilterSet.has(id),
            )
          : effectiveScope.readableLedgerIds
      )
        .filter(
          (id) =>
            vis.canSeeRecord({
              realmId: id,
              sensitivity: "internal",
              kind: "finding",
            }) ||
            vis.canSeeRecord({
              realmId: id,
              sensitivity: "internal",
              kind: "rule",
            }),
        )
        .slice()
        .sort(compareByteOrder);
      const candidateSeabedIds = (
        candidateFilterSet
          ? effectiveScope.readableSeabedIds.filter((id) =>
              candidateFilterSet.has(id),
            )
          : effectiveScope.readableSeabedIds
      )
        .filter((id) => vis.canSeeSeabed({ realmId: id, sensitivity: "internal" }))
        .slice()
        .sort(compareByteOrder);

      const orgRealmsForTopo = realms.filter(
        (r) => r.orgId === viewerRealm.orgId,
      );
      const visibleTopologyHash = computeVisibleTopologyHash({
        policy: boundScope.policy,
        orgRealms: orgRealmsForTopo,
        mounts,
        scope: boundScope,
      });
      const allowedEntryIdsHash = hashSortedEntryIds(allowedEntryIds);
      const historicalAllowedEntryIdsHash = hashSortedEntryIds(
        historicalAllowedEntryIds,
      );
      const searchIncludesDistillations =
        recordKinds.length === 0 && seabedKinds.length === 0;
      const distVis = this.buildVisibilityHelpers({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope: boundScope,
        ledgerRealmIds: boundScope.readableLedgerIds,
        seabedRealmIds: boundScope.readableSeabedIds,
        includeDescendantSeabed: effectiveIncludeDescendantSeabed,
      });
      let excludedDistillationIds: string[] | undefined;
      if (searchIncludesDistillations && candidateLedgerIds.length > 0) {
        const searchableDists =
          this.db.listSearchableDistillationsByRealms(candidateLedgerIds);
        if (searchableDists.length > 0) {
          distVis.preloadRefVisibilityMeta(
            collectDistillationRefsForPreload(searchableDists),
          );
          const hiddenDistIds = searchableDists
            .filter((d) => !distVis.canSeeDistillation(d))
            .map((d) => d.id);
          if (hiddenDistIds.length > 0) {
            excludedDistillationIds = hiddenDistIds;
          }
        }
      }
      const scopedRevLex = this.db.getScopedRetrievalFingerprint({
        orgId: viewerRealm.orgId,
        ledgerRealmIds: candidateLedgerIds,
        seabedRealmIds: candidateSeabedIds,
        includeVectors: false,
        includeDistillations: searchIncludesDistillations,
        excludedDistillationIds,
      });
      const scopedRevVec = this.db.getScopedRetrievalFingerprint({
        orgId: viewerRealm.orgId,
        ledgerRealmIds: candidateLedgerIds,
        seabedRealmIds: candidateSeabedIds,
        includeVectors: true,
        includeDistillations: searchIncludesDistillations,
        excludedDistillationIds,
      });

      const aliasMatchResult = matchVisibleObjectAliasesInText({
        db: this.db,
        orgId: viewerRealm.orgId,
        readableLedgerIds: effectiveScope.readableLedgerIds,
        vis,
        rawText: queryText,
      });
      const aliasExpansionSig = aliasMatchResult.resolved
        .map(
          (r) =>
            `${r.objectId}:${r.alias.toLowerCase()}:${r.canonicalNameUnique ? r.canonicalName.toLowerCase() : ""}:${r.expandableOtherAliases.map((a) => a.toLowerCase()).join(",")}`,
        )
        .sort()
        .join("|");

      const recentCursorBinding =
        sort === "recent"
          ? computeRecentCursorBinding({
              viewerRealmId: viewerRealm.id,
              policy: effectiveScope.policy,
              candidateLedgerIds,
              candidateSeabedIds,
              query: queryText,
              in: rawIn ?? null,
              about: rawAbout ?? null,
              kind: rawKinds.length > 0 ? [...rawKinds].sort().join(",") : null,
              since: isoRange.sinceIso ?? null,
              until: isoRange.untilIso ?? null,
              history: Boolean(params.history),
              includeDescendantSeabed: effectiveIncludeDescendantSeabed,
              aliasExpansionSig,
            })
          : null;
      const relevanceCursorScopeInput: RelevanceCursorScopeInput | null =
        sort === "relevance"
          ? {
              viewerRealmId: viewerRealm.id,
              policy: effectiveScope.policy,
              candidateLedgerIds,
              candidateSeabedIds,
              query: queryText,
              in: rawIn ?? null,
              about: rawAbout ?? null,
              kind: rawKinds.length > 0 ? [...rawKinds].sort().join(",") : null,
              since: isoRange.sinceIso ?? null,
              until: isoRange.untilIso ?? null,
              history: Boolean(params.history),
              layeredQuota: layeredQuotaEnabled,
            }
          : null;

      let offset: number;
      let pinnedRetrievalMode: RecallRetrievalMode | undefined;
      if (sort === "recent") {
        offset = parseRecentCursor(params.cursor, recentCursorBinding!);
      } else if (parsedRelevanceCursor) {
        const cursorScopedRev =
          parsedRelevanceCursor.mode === "hybrid" ? scopedRevVec : scopedRevLex;
        assertRelevanceCursorBinding(
          params.cursor!,
          parsedRelevanceCursor,
          relevanceCursorScopeInput!,
          {
            scopedRev: cursorScopedRev,
            visibleTopologyHash,
            allowedEntryIdsHash,
            historicalAllowedEntryIdsHash,
            aliasExpansionSig,
            embeddingProfile:
              parsedRelevanceCursor.mode === "hybrid" ? embeddingProfile : null,
          },
        );
        offset = parsedRelevanceCursor.offset;
        if (parsedRelevanceCursor.mode === "lexical") {
          // Pin cursor pagination to lexical mode even if an embedder came online later
          pinnedRetrievalMode = "lexical";
        } else if (!canUseHybrid) {
          throw new MindError(
            "CONFLICT",
            `Cursor "${params.cursor}" retrieval mode (hybrid) does not match current retrieval mode (lexical)`,
            {
              reason: "cursor_mode_mismatch",
              cursorMode: "hybrid",
              currentMode: "lexical",
              try: "Restart from page 1 without --cursor",
            },
          );
        }
      } else {
        offset = 0;
      }

      return {
        realms,
        viewerRealm,
        boundScope,
        effectiveScope,
        realmIdsFilter,
        inDisplay,
        inSelector,
        searchTargetRealm,
        vis,
        allowedEntryIds,
        historicalAllowedEntryIds,
        aboutDisplay,
        aboutSelector,
        searchAboutPrimaryObj,
        searchAboutRealmId,
        candidateLedgerIds,
        candidateSeabedIds,
        searchIncludesDistillations,
        excludedDistillationIds,
        visibleTopologyHash,
        allowedEntryIdsHash,
        historicalAllowedEntryIdsHash,
        scopedRevLex,
        scopedRevVec,
        aliasMatchResult,
        aliasExpansionSig,
        recentCursorBinding,
        relevanceCursorScopeInput,
        offset,
        pinnedRetrievalMode,
      };
    };

    const canUseHybridPre =
      sort !== "recent" &&
      !isPureDateForCursor &&
      this.db.vecEnabled &&
      this.embedder.configured &&
      this.embedder.isAvailable?.() !== false;

    const preEmbeddingProfile: RelevanceCursorEmbeddingProfile = {
      model: embedderModel,
      dimensions: this.embedder.dimensions,
    };

    // Fast synchronous pre-check before any async embedder network call so invalid
    // scopes/cursors fail immediately and lexical-pinned cursors make zero embedder calls.
    assertNotAborted();
    const preCheck = this.db.readTransaction(() =>
      resolveSearchSnapshotContext(preEmbeddingProfile, canUseHybridPre),
    );
    assertNotAborted();

    const wantQueryEmbedding =
      canUseHybridPre &&
      preCheck.pinnedRetrievalMode !== "lexical" &&
      !(preCheck.allowedEntryIds && preCheck.allowedEntryIds.length === 0);

    // Run async query embedding strictly BEFORE the synchronous SQLite snapshot read block
    // so page 1 and cursor pages never observe a torn snapshot across `await embedder.embed(...)`.
    // Race against `params.signal` so cancellation aborts promptly with zero listener leaks.
    const embedQueryWithAbort = async (): Promise<Float32Array | null> => {
      assertNotAborted();
      const embedPromise = this.embedder
        .embed(queryText, { purpose: "query" })
        .catch(() => null);
      const signal = params.signal;
      if (!signal) return embedPromise;
      return new Promise<Float32Array | null>((resolve, reject) => {
        const onAbort = () => {
          reject(
            new MindError("UNAVAILABLE", "Search cancelled", {
              reason: "aborted",
            }),
          );
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        embedPromise.then(
          (vec) => {
            signal.removeEventListener("abort", onAbort);
            resolve(vec);
          },
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve(null);
          },
        );
      });
    };

    const precomputedQueryEmbedding = wantQueryEmbedding
      ? await embedQueryWithAbort()
      : null;
    assertNotAborted();

    const finalEmbeddingProfile: RelevanceCursorEmbeddingProfile = {
      model: embedderModel,
      dimensions:
        precomputedQueryEmbedding?.length ?? this.embedder.dimensions,
    };
    const canUseHybridFinal =
      sort !== "recent" &&
      !isPureDateForCursor &&
      this.db.vecEnabled &&
      this.embedder.configured &&
      precomputedQueryEmbedding !== null;

    const runAtomicSearchSnapshot = (): {
      needsRetry: boolean;
      output?: SearchResult;
    } => {
      assertNotAborted();
      return this.db.readTransaction(() => {
        const ctx = resolveSearchSnapshotContext(
          finalEmbeddingProfile,
          canUseHybridFinal,
        );
        assertNotAborted();

        const {
          result: recallRes,
          hasMore,
          preloadedObjIdsByEntry,
          preloadedSanitizedVisibleObjects,
        } = this.recallInternalSync(
          {
            actor: params.actor,
            viewerRealmId: ctx.viewerRealm.id,
            scopeCeiling: ctx.effectiveScope,
            distillationScope: ctx.boundScope,
            realmIdsFilter: ctx.realmIdsFilter,
            allowedEntryIds: ctx.allowedEntryIds,
            ...(ctx.historicalAllowedEntryIds !== undefined
              ? { historicalAllowedEntryIds: ctx.historicalAllowedEntryIds }
              : {}),
            query: queryText,
            sort,
            ...(ctx.pinnedRetrievalMode
              ? { retrievalMode: ctx.pinnedRetrievalMode }
              : {}),
            recordKinds: recordKinds.length > 0 ? recordKinds : undefined,
            seabedKinds: seabedKinds.length > 0 ? seabedKinds : undefined,
            since: sinceDisplay,
            until: untilDisplay,
            includeHistory: Boolean(params.history),
            includeDescendantSeabed: effectiveIncludeDescendantSeabed,
            focusBoost: false,
            limit,
            offset: ctx.offset,
          },
          ctx.pinnedRetrievalMode === "lexical"
            ? null
            : precomputedQueryEmbedding,
          ctx.aliasMatchResult,
        );
        assertNotAborted();

        const actualRetrievalMode: RecallRetrievalMode = recallRes.vectorUsed
          ? "hybrid"
          : "lexical";
        const scopedRevBefore =
          actualRetrievalMode === "hybrid"
            ? ctx.scopedRevVec
            : ctx.scopedRevLex;
        const scopedRevAfter = this.db.getScopedRetrievalFingerprint({
          orgId: ctx.viewerRealm.orgId,
          ledgerRealmIds: ctx.candidateLedgerIds,
          seabedRealmIds: ctx.candidateSeabedIds,
          includeVectors: actualRetrievalMode === "hybrid",
          includeDistillations: ctx.searchIncludesDistillations,
          excludedDistillationIds: ctx.excludedDistillationIds,
        });

        if (sort === "relevance" && parsedRelevanceCursor !== null) {
          if (parsedRelevanceCursor.mode !== actualRetrievalMode) {
            throw new MindError(
              "CONFLICT",
              `Cursor "${params.cursor}" retrieval mode (${parsedRelevanceCursor.mode}) does not match current retrieval mode (${actualRetrievalMode})`,
              {
                reason: "cursor_mode_mismatch",
                cursorMode: parsedRelevanceCursor.mode,
                currentMode: actualRetrievalMode,
                try: "Restart from page 1 without --cursor",
              },
            );
          }
          if (scopedRevAfter !== scopedRevBefore) {
            throw new MindError(
              "CONFLICT",
              `Cursor "${params.cursor}" is stale because the underlying index or visibility changed`,
              {
                reason: "cursor_stale",
                try: "Restart from page 1 without --cursor",
              },
            );
          }
        } else if (scopedRevAfter !== scopedRevBefore) {
          return { needsRetry: true };
        }

        let scopeSummary: SearchScopeSummary | undefined;
        if (!params.about?.trim() && recallRes.items.length >= 2) {
          const objCounts = new Map<string, number>();
          let unfiledCount = 0;
          for (const item of recallRes.items) {
            const refs = item.objectRefs;
            if (refs && refs.length > 0) {
              const seenItemRefs = new Set<string>();
              for (const o of refs) {
                if (seenItemRefs.has(o.ref)) continue;
                seenItemRefs.add(o.ref);
                objCounts.set(o.ref, (objCounts.get(o.ref) ?? 0) + 1);
              }
            } else if (isUnfiledSearchHit(item)) {
              unfiledCount += 1;
            }
          }
          const distinctObjects = Array.from(objCounts.entries())
            .map(([ref, count]) => ({ ref, count }))
            .sort((a, b) => b.count - a.count || a.ref.localeCompare(b.ref));
          if (
            distinctObjects.length >= 2 ||
            (distinctObjects.length >= 1 && unfiledCount >= 1)
          ) {
            scopeSummary = {
              objects: distinctObjects.slice(0, 5),
              unfiledCount,
            };
          }
        }

        const primarySearchRealmId =
          ctx.searchAboutRealmId ??
          ctx.searchTargetRealm?.id ??
          ctx.viewerRealm.id;
        const primarySearchRealmPath =
          ctx.vis.getSanitizedRealmPath(primarySearchRealmId);
        const searchPrimaryScope: GuidanceTargetScope = {
          realmId: primarySearchRealmId,
          realmPath: primarySearchRealmPath,
          ...(ctx.searchAboutPrimaryObj
            ? { primaryObject: ctx.searchAboutPrimaryObj }
            : {}),
        };
        const {
          scopes: searchAdditionalScopes,
          preloadedObjIdsByEntry: searchPreloadedObjIds,
          preloadedTagsByEntry: searchPreloadedTags,
        } = resolveRecordGovernanceScopes({
          db: this.db,
          orgId: ctx.viewerRealm.orgId,
          scope: ctx.effectiveScope,
          vis: ctx.vis,
          entries: recallRes.items.map((it) => ({
            sourceType: it.sourceType,
            id: it.id,
            realmId: it.realmId,
            realmPath:
              it.realmPath ?? ctx.vis.getSanitizedRealmPath(it.realmId),
          })),
          preloadedObjIdsByEntry,
        });
        const searchScopeLabel =
          ctx.aboutDisplay && ctx.inDisplay
            ? `${ctx.inDisplay} · ${ctx.aboutDisplay}`
            : ctx.aboutDisplay ?? ctx.inDisplay ?? primarySearchRealmPath;
        const searchApplicableGuidance = collectApplicableGuidance({
          db: this.db,
          realms: ctx.realms,
          orgId: ctx.viewerRealm.orgId,
          scope: ctx.effectiveScope,
          vis: ctx.vis,
          sanitizedVisibleObjects: preloadedSanitizedVisibleObjects,
          primaryScope: searchPrimaryScope,
          additionalScopes: searchAdditionalScopes,
          scopeLabel: searchScopeLabel,
          maxBindingRules: MAX_GUIDANCE_BINDING_RULES,
          preloadedObjIdsByEntry: searchPreloadedObjIds,
          preloadedTagsByEntry: searchPreloadedTags,
        });

        return {
          needsRetry: false,
          output: {
            ...recallRes,
            query: queryText,
            ...(ctx.inDisplay ? { in: ctx.inDisplay } : {}),
            ...(ctx.inSelector ? { inSelector: ctx.inSelector } : {}),
            ...(ctx.aboutDisplay ? { about: ctx.aboutDisplay } : {}),
            ...(ctx.aboutSelector ? { aboutSelector: ctx.aboutSelector } : {}),
            ...(kindDisplay ? { kind: kindDisplay } : {}),
            ...(params.history ? { history: true } : {}),
            ...(explicitIncludeDescendantSeabed !== undefined
              ? { includeDescendantSeabed: explicitIncludeDescendantSeabed }
              : {}),
            ...(sinceDisplay ? { since: sinceDisplay } : {}),
            ...(untilDisplay ? { until: untilDisplay } : {}),
            ...(sort === "recent" ? { sort: "recent" as const } : {}),
            ...(params.limit !== undefined ? { limit } : {}),
            ...(scopeSummary ? { scopeSummary } : {}),
            nextCursor: hasMore
              ? sort === "recent"
                ? encodeRecentCursor(
                    ctx.offset + recallRes.items.length,
                    ctx.recentCursorBinding!,
                  )
                : encodeRelevanceCursor(
                    ctx.offset + recallRes.items.length,
                    actualRetrievalMode,
                    computeRelevanceCursorTags({
                      ...ctx.relevanceCursorScopeInput!,
                      offset: ctx.offset + recallRes.items.length,
                      mode: actualRetrievalMode,
                      scopedRev: scopedRevBefore,
                      visibleTopologyHash: ctx.visibleTopologyHash,
                      allowedEntryIdsHash: ctx.allowedEntryIdsHash,
                      historicalAllowedEntryIdsHash:
                        ctx.historicalAllowedEntryIdsHash,
                      aliasExpansionSig: ctx.aliasExpansionSig,
                      embeddingProfile:
                        actualRetrievalMode === "hybrid"
                          ? finalEmbeddingProfile
                          : null,
                    }).binding,
                  )
              : null,
            ...(shouldAttachApplicableGuidance(searchApplicableGuidance)
              ? { applicableGuidance: searchApplicableGuidance }
              : {}),
          },
        };
      });
    };

    let attempt = runAtomicSearchSnapshot();
    if (attempt.needsRetry) {
      assertNotAborted();
      attempt = runAtomicSearchSnapshot();
    }
    assertNotAborted();
    if (!attempt.output) {
      throw new MindError(
        "CONFLICT",
        "Search snapshot changed concurrently during read; please retry",
        { reason: "cursor_stale" },
      );
    }
    return attempt.output;
  }

  /**
   * Agent-native literal / OR-alternation grep over the caller's authorized scope.
   * Scans strictly visible, sanitized records & seabed in priority order
   * (non-receipt conclusions/rules -> receipts -> seabed), yielding to the event loop
   * on an 8ms time budget (with a 50-entry fallback) so concurrent HTTP requests never starve.
   */
  async grep(params: {
    actor: Actor;
    viewerRealmId: string;
    pattern: string;
    in?: string;
    about?: string;
    kind?: string;
    kinds?: string[];
    since?: string;
    until?: string;
    sort?: GrepSort;
    history?: boolean;
    includeDescendantSeabed?: boolean;
    caseSensitive?: boolean;
    caseSensitiveExplicit?: boolean;
    literal?: boolean;
    context?: number;
    limit?: number;
    cursor?: string;
    signal?: AbortSignal;
    scopeCeiling?: AccessScope;
    /** Optional internal/test cap tightening (clamped <= GREP_MAX_SCANNED_ENTRIES). */
    maxScannedEntries?: number;
    /** Optional internal/test cap tightening (clamped <= GREP_MAX_SCANNED_BYTES). */
    maxScannedBytes?: number;
    /** Optional internal shared Page-1 retry budget across LocalMindSurface + SeaEngine. */
    driftRetryState?: { retriesUsed: number; maxRetries?: number };
    /** Optional internal hook invoked before executing a Page-1 retry so principal & scopeCeiling refresh atomically. */
    refreshScopeForRetry?: () => AccessScope;
  }): Promise<GrepResult> {
    const assertNotAborted = (): void => {
      if (params.signal?.aborted) {
        throw new MindError("UNAVAILABLE", "Grep cancelled", {
          reason: "aborted",
        });
      }
    };
    assertNotAborted();

    let currentScopeCeiling = params.scopeCeiling;
    const parsed = parseGrepPatterns(params.pattern, {
      literal: params.literal,
      caseSensitive: params.caseSensitive,
      caseSensitiveExplicit:
        params.caseSensitiveExplicit ?? params.caseSensitive === true,
    });
    const plan = parsed.plan;
    const isFixedDialect = plan.dialect === "fixed-v1";
    const useWorkerRegex =
      plan.dialect === "re2-v1" && !plan.canUseExactLiteralFastPath;
    const workerRequestId = useWorkerRegex
      ? `grep:${crypto.randomUUID()}`
      : "";
    const sort = parseGrepSort(params.sort);
    const context = parseGrepContext(params.context);
    const isoRange = validateIsoRange(params.since, params.until);
    const explicitIncludeDescendantSeabed =
      params.includeDescendantSeabed !== undefined
        ? Boolean(params.includeDescendantSeabed)
        : undefined;
    const effectiveIncludeDescendantSeabed =
      explicitIncludeDescendantSeabed ?? true;

    const rawIn = params.in?.trim() || undefined;
    const rawAbout = params.about?.trim() || undefined;
    const rawKinds = Array.from(
      new Set(
        [
          ...(params.kinds ?? []),
          ...(params.kind
            ? params.kind
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : []),
        ].map((k) => k.toLowerCase()),
      ),
    );
    const recordKinds: RecordKind[] = [];
    const seabedKinds: SeabedKind[] = [];
    for (const k of rawKinds) {
      if (VALID_RECORD_KINDS_SET.has(k)) {
        recordKinds.push(k as RecordKind);
      } else if (VALID_SEABED_KINDS_SET.has(k)) {
        seabedKinds.push(k as SeabedKind);
      } else {
        throw new MindError(
          "INVALID_INPUT",
          `Invalid kind filter "${k}". Allowed record kinds: decision, finding, receipt, claim, proposal, verdict, thing, rule; raw kinds: message, artifact, evidence, signal`,
        );
      }
    }

    if (
      params.limit !== undefined &&
      (!Number.isInteger(params.limit) || params.limit < 1)
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid limit "${String(params.limit)}": expected positive integer 1..${GREP_MAX_LIMIT}`,
      );
    }
    const limit = Math.max(
      1,
      Math.min(params.limit ?? GREP_DEFAULT_LIMIT, GREP_MAX_LIMIT),
    );
    const maxScannedEntries =
      params.maxScannedEntries !== undefined &&
      Number.isFinite(params.maxScannedEntries)
        ? Math.max(
            1,
            Math.min(
              Math.trunc(params.maxScannedEntries),
              GREP_MAX_SCANNED_ENTRIES,
            ),
          )
        : GREP_MAX_SCANNED_ENTRIES;
    const maxScannedBytes =
      params.maxScannedBytes !== undefined &&
      Number.isFinite(params.maxScannedBytes)
        ? Math.max(
            1,
            Math.min(
              Math.trunc(params.maxScannedBytes),
              GREP_MAX_SCANNED_BYTES,
            ),
          )
        : GREP_MAX_SCANNED_BYTES;

    const kindDisplay = rawKinds.length > 0 ? rawKinds.join(",") : undefined;
    const sinceDisplay =
      params.since !== undefined ? params.since.trim() : undefined;
    const untilDisplay =
      params.until !== undefined ? params.until.trim() : undefined;
    const includeHistory = Boolean(params.history);
    const parsedCursor = parseGrepCursorSyntax(params.cursor);

    const matchesOccurredAtRange = (rawOccurredAt: string | null): boolean => {
      if (isoRange.sinceMs === undefined && isoRange.untilMs === undefined) {
        return true;
      }
      const occMs = parseStrictSqlCompatibleIsoMs(rawOccurredAt);
      if (occMs === null) return false;
      if (isoRange.sinceMs !== undefined && occMs < isoRange.sinceMs) {
        return false;
      }
      if (isoRange.untilMs !== undefined && occMs > isoRange.untilMs) {
        return false;
      }
      return true;
    };

    const resolveGrepSnapshotContext = (skipCursorCheck = false) => {
      const realms = this.db.listRealms();
      const mounts = this.db.listMounts();
      const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
      if (!viewerRealm) {
        throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
      }
      const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
      const baseScope = resolveAccessScope({
        realms,
        mounts,
        viewerRealmId: viewerRealm.id,
        orgPolicy,
        includeDescendantSeabed: effectiveIncludeDescendantSeabed,
      });
      const boundScope = currentScopeCeiling
        ? intersectAccessScopes(baseScope, currentScopeCeiling)
        : baseScope;

      let effectiveScope = boundScope;
      let realmIdsFilter: string[] | undefined;
      let inDisplay: string | undefined;
      let inSelector: string | undefined;
      let targetRealm: Realm | undefined;

      if (rawIn) {
        const resolvedRealm = resolveVisibleRealm({
          realms,
          orgId: viewerRealm.orgId,
          ref: rawIn,
          scope: boundScope,
        });
        targetRealm = resolvedRealm;
        inDisplay = resolvedRealm.path;
        if (rawIn !== inDisplay) {
          inSelector = rawIn;
        }
        const orgRealms = realms.filter((r) => r.orgId === viewerRealm.orgId);
        const subtreeIds = [
          resolvedRealm.id,
          ...getDescendantIds(orgRealms, resolvedRealm.id),
        ];
        if (orgPolicy === "tree") {
          const inScope = resolveAccessScope({
            realms,
            mounts,
            viewerRealmId: resolvedRealm.id,
            orgPolicy: "tree",
            includeDescendantSeabed: effectiveIncludeDescendantSeabed,
          });
          effectiveScope = intersectAccessScopes(inScope, boundScope);
        }
        realmIdsFilter = subtreeIds;
      }

      const vis = this.buildVisibilityHelpers({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope: effectiveScope,
        ledgerRealmIds: effectiveScope.readableLedgerIds,
        seabedRealmIds: effectiveScope.readableSeabedIds,
        includeDescendantSeabed: effectiveIncludeDescendantSeabed,
      });

      let allowedEntryIds: string[] | undefined;
      let aboutDisplay: string | undefined;
      let aboutSelector: string | undefined;
      let aboutPrimaryObj: GuidanceObjectRefTarget | undefined;
      let aboutRealmId: string | undefined;

      if (rawAbout) {
        const parsedAbout = parseRefSyntax(rawAbout);
        if (parsedAbout.kind !== "object") {
          throw new MindError(
            "INVALID_REF",
            `Invalid --about reference "${params.about}": expected <kind>:<name>, /<realm>/<kind>:<name>, or obj_...`,
            { try: `meru-mind grep "${parsed.raw}" --about service:api` },
          );
        }
        const resolved = resolveUnifiedObjectRead({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          parsed: parsedAbout,
          scope: effectiveScope,
          vis,
          verb: "search",
          allowEmpty: true,
          includeSuperseded: includeHistory,
        });
        allowedEntryIds = resolved.eligibleEntryIds;
        aboutDisplay = resolved.canonicalRef;
        if (rawAbout !== aboutDisplay) {
          aboutSelector = rawAbout;
        }
        aboutPrimaryObj = {
          object: resolved.object,
          objectKind: resolved.objectKind,
          objectName: resolved.objectName,
          scopedRealmId: resolved.scopedRealmId,
        };
        aboutRealmId =
          resolved.object?.realmId ?? resolved.scopedRealmId ?? undefined;
      }

      const candidateFilterSet = realmIdsFilter
        ? new Set(realmIdsFilter)
        : null;
      // Filter candidate realm IDs through live `vis.canSeeRecord` / `vis.canSeeSeabed`
      // BEFORE SQL `ORDER BY ... LIMIT` so realms excluded by policy precedence (e.g. a
      // descendant realm mounted with `all` when descendant seabed dive is disabled) can
      // never consume scan-limit slots ahead of visible realms.
      const candidateLedgerIds = (
        candidateFilterSet
          ? effectiveScope.readableLedgerIds.filter((id) =>
              candidateFilterSet.has(id),
            )
          : effectiveScope.readableLedgerIds
      )
        .filter(
          (id) =>
            vis.canSeeRecord({
              realmId: id,
              sensitivity: "internal",
              kind: "finding",
            }) ||
            vis.canSeeRecord({
              realmId: id,
              sensitivity: "internal",
              kind: "rule",
            }),
        )
        .slice()
        .sort(compareByteOrder);
      const candidateSeabedIds = (
        candidateFilterSet
          ? effectiveScope.readableSeabedIds.filter((id) =>
              candidateFilterSet.has(id),
            )
          : effectiveScope.readableSeabedIds
      )
        .filter((id) => vis.canSeeSeabed({ realmId: id, sensitivity: "internal" }))
        .slice()
        .sort(compareByteOrder);

      const orgRealms = realms.filter((r) => r.orgId === viewerRealm.orgId);
      const archivedRealmIds = new Set<string>(
        orgRealms
          .filter((r) => isRealmEffectivelyArchived(orgRealms, r.id))
          .map((r) => r.id),
      );
      // Carry live orgPolicy explicitly into topology hash & cursor binding even when
      // `params.scopeCeiling` carried an older policy snapshot (ceiling only bounds grants).
      const visibleTopologyHash = computeVisibleTopologyHash({
        policy: orgPolicy,
        orgRealms,
        mounts,
        scope: boundScope,
      });
      const allowedEntryIdsHash = hashSortedEntryIds(allowedEntryIds);
      // Cover the full caller-visible ledger & seabed realms used by `vis.sanitizeRecord` /
      // `vis.preloadRefs` (not just `--in` narrowed candidate realms) so moving/redacting a
      // cited record outside `--in` during an async yield invalidates the snapshot cleanly,
      // while applying live visibility predicates so excluded realms (e.g. a descendant realm
      // mounted with `all` when descendant seabed dive is disabled) never invalidate visible cursors.
      const boundVis = this.buildVisibilityHelpers({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: viewerRealm.id,
        scope: boundScope,
        ledgerRealmIds: boundScope.readableLedgerIds,
        seabedRealmIds: boundScope.readableSeabedIds,
        includeDescendantSeabed: effectiveIncludeDescendantSeabed,
      });
      const fingerprintLedgerIds = Array.from(
        new Set([
          ...effectiveScope.readableLedgerIds,
          ...boundScope.readableLedgerIds,
        ]),
      ).filter(
        (id) =>
          boundVis.canSeeRecord({
            realmId: id,
            sensitivity: "internal",
            kind: "finding",
          }) ||
          boundVis.canSeeRecord({
            realmId: id,
            sensitivity: "internal",
            kind: "rule",
          }),
      );
      const fingerprintSeabedIds = Array.from(
        new Set([
          ...effectiveScope.readableSeabedIds,
          ...boundScope.readableSeabedIds,
        ]),
      ).filter((id) =>
        boundVis.canSeeSeabed({ realmId: id, sensitivity: "internal" }),
      );
      const scopedRevLex = this.db.getScopedRetrievalFingerprint({
        orgId: viewerRealm.orgId,
        ledgerRealmIds: fingerprintLedgerIds,
        seabedRealmIds: fingerprintSeabedIds,
        includeVectors: false,
        includeDistillations: false,
      });

      const cursorScopeInput: GrepCursorScopeInput = {
        viewerRealmId: viewerRealm.id,
        policy: orgPolicy,
        candidateLedgerIds,
        candidateSeabedIds,
        dialect: parsed.dialect,
        pattern: parsed.raw,
        literal: parsed.literal,
        caseSensitive: parsed.caseSensitive,
        sort,
        in: rawIn ?? null,
        about: rawAbout ?? null,
        kind: rawKinds.length > 0 ? [...rawKinds].sort().join(",") : null,
        since: isoRange.sinceIso ?? null,
        until: isoRange.untilIso ?? null,
        history: includeHistory,
        includeDescendantSeabed: effectiveIncludeDescendantSeabed,
        maxScannedEntries,
        maxScannedBytes,
      };

      let offset = 0;
      if (parsedCursor && !skipCursorCheck) {
        assertGrepCursorBinding(params.cursor!, parsedCursor, cursorScopeInput, {
          scopedRev: scopedRevLex,
          visibleTopologyHash,
          allowedEntryIdsHash,
        });
        offset = parsedCursor.offset;
      }

      return {
        orgPolicy,
        realms,
        mounts,
        viewerRealm,
        effectiveScope,
        boundScope,
        inDisplay,
        inSelector,
        targetRealm,
        vis,
        allowedEntryIds,
        aboutDisplay,
        aboutSelector,
        aboutPrimaryObj,
        aboutRealmId,
        candidateLedgerIds,
        candidateSeabedIds,
        archivedRealmIds,
        visibleTopologyHash,
        allowedEntryIdsHash,
        scopedRevLex,
        cursorScopeInput,
        offset,
      };
    };

    const ALL_NON_RECEIPT_KINDS: RecordKind[] = [
      "rule",
      "decision",
      "finding",
      "proposal",
      "claim",
      "verdict",
      "thing",
    ];
    const hasKindFilter = rawKinds.length > 0;
    const phase1Kinds: RecordKind[] = !hasKindFilter
      ? ALL_NON_RECEIPT_KINDS
      : recordKinds.filter((k) => k !== "receipt");
    const wantReceipts = !hasKindFilter || recordKinds.includes("receipt");
    const wantSeabed = !hasKindFilter || seabedKinds.length > 0;
    const phase1KindSet = new Set<RecordKind>(phase1Kinds);
    const phase3KindSet =
      seabedKinds.length > 0 ? new Set<SeabedKind>(seabedKinds) : null;

    const runGrepAttempt = async (): Promise<{
      needsRetry: boolean;
      output?: GrepResult;
    }> => {
      assertNotAborted();
      const ctx = this.db.readTransaction(() => resolveGrepSnapshotContext());
      const ledgerSet = new Set(ctx.candidateLedgerIds);
      const seabedSet = new Set(ctx.candidateSeabedIds);
      const allowedEntrySet =
        ctx.allowedEntryIds !== undefined ? new Set(ctx.allowedEntryIds) : null;

      const DB_SCAN_BATCH = 100;
      const GREP_ATTACHMENT_HYDRATE_MAX_ENTRIES = 20;
      const GREP_ATTACHMENT_HYDRATE_MAX_BYTES = 1024 * 1024;
      const GREP_YIELD_BUDGET_MS = 8;
      const GREP_YIELD_COUNT_FALLBACK = 50;

      let scannedEntries = 0;
      let scannedBytes = 0;
      let scanComplete = true;
      let scanCapReached = false;
      let malformedPayloadCount = 0;
      let sinceLastYield = 0;
      let lastYieldAt = performance.now();
      const matchedCandidates: LightweightGrepCandidate[] = [];

      const yieldIfNeeded = async (): Promise<void> => {
        assertNotAborted();
        if (
          sinceLastYield >= GREP_YIELD_COUNT_FALLBACK ||
          performance.now() - lastYieldAt >= GREP_YIELD_BUDGET_MS
        ) {
          sinceLastYield = 0;
          await new Promise<void>((resolve) => setImmediate(resolve));
          lastYieldAt = performance.now();
          assertNotAborted();
        }
      };

      const buildRecordBlocks = (
        clean: LedgerRecord,
        isMeth: boolean,
        appliesWhenStr: string | null,
        payloadStrings: readonly string[],
        visibleAtts: readonly EntryAttachmentRecord[],
      ): GrepTextBlock[] => {
        const blocks: GrepTextBlock[] = [];
        if (clean.title.length > 0) {
          blocks.push({
            source: "title",
            lines: isFixedDialect
              ? [sanitizeSingleLineControlChars(clean.title)]
              : clean.title.split(/\r?\n/),
          });
        }
        if (!isMeth) {
          if (appliesWhenStr !== null) {
            blocks.push({
              source: "applies_when",
              lines: appliesWhenStr.split(/\r?\n/),
            });
          }
          if (payloadStrings.length > 0) {
            const payloadLines: string[] = [];
            for (let pIdx = 0; pIdx < payloadStrings.length; pIdx += 1) {
              const parts = payloadStrings[pIdx]!.split(/\r?\n/);
              for (let j = 0; j < parts.length; j += 1) {
                payloadLines.push(parts[j]!);
              }
            }
            if (payloadLines.length > 0) {
              blocks.push({ source: "body", lines: payloadLines });
            }
          }
          for (const att of visibleAtts) {
            const safeFilename = sanitizeSingleLineControlChars(att.filename);
            if (att.filename.length > 0) {
              blocks.push({
                source: "attachment",
                attachmentId: att.id,
                filename: safeFilename,
                attachmentPart: "filename",
                lines: isFixedDialect
                  ? [safeFilename]
                  : att.filename.split(/\r?\n/),
              });
            }
            if (att.companionText.length > 0) {
              blocks.push({
                source: "attachment",
                attachmentId: att.id,
                filename: safeFilename,
                attachmentPart: "caption",
                lines: att.companionText.split(/\r?\n/),
              });
            }
            if (typeof att.bodyText === "string" && att.bodyText.length > 0) {
              blocks.push({
                source: "attachment",
                attachmentId: att.id,
                filename: safeFilename,
                attachmentPart: "body",
                lines: att.bodyText.split(/\r?\n/),
              });
            }
          }
        }
        return blocks;
      };

      const buildSeabedBlocks = (
        clean: SeabedEntry,
        visibleAtts: readonly EntryAttachmentRecord[],
      ): GrepTextBlock[] => {
        const blocks: GrepTextBlock[] = [];
        if (clean.text.length > 0) {
          blocks.push({
            source: "body",
            lines: clean.text.split(/\r?\n/),
          });
        }
        for (const att of visibleAtts) {
          const safeFilename = sanitizeSingleLineControlChars(att.filename);
          if (att.filename.length > 0) {
            blocks.push({
              source: "attachment",
              attachmentId: att.id,
              filename: safeFilename,
              attachmentPart: "filename",
              lines: isFixedDialect
                ? [safeFilename]
                : att.filename.split(/\r?\n/),
            });
          }
          if (att.companionText.length > 0) {
            blocks.push({
              source: "attachment",
              attachmentId: att.id,
              filename: safeFilename,
              attachmentPart: "caption",
              lines: att.companionText.split(/\r?\n/),
            });
          }
          if (typeof att.bodyText === "string" && att.bodyText.length > 0) {
            blocks.push({
              source: "attachment",
              attachmentId: att.id,
              filename: safeFilename,
              attachmentPart: "body",
              lines: att.bodyText.split(/\r?\n/),
            });
          }
        }
        return blocks;
      };

      interface PendingWorkerBlock {
        source: GrepMatchLine["source"];
        attachmentId?: string;
        filename?: string;
        attachmentPart?: GrepMatchLine["attachmentPart"];
        sanitizedLines: string[];
        firstNonEmpty: number;
        lastNonEmpty: number;
      }
      interface PendingWorkerEntryMeta {
        id: string;
        sourceType: "record" | "seabed";
        kind: string;
        isSeabed: boolean;
        bucket: number;
        kindPriority: number;
        occMs: number | null;
        createdMs: number | null;
        createdAt: string;
        thingId: string | null;
        blocks: PendingWorkerBlock[];
      }

      const WORKER_PLAN_OVERHEAD_BYTES = measureGrepWorkerMessageBytes(
        buildGrepWorkerBatchMessage({
          batchId: Number.MAX_SAFE_INTEGER,
          plan: plan.workerPlan,
          items: [],
          allHits: false,
          linesAlreadyNfkc: false,
        }),
      );
      const WORKER_BATCH_MAX_BYTES = Math.max(
        64 * 1024,
        Math.min(
          GREP_WORKER_BATCH_SOFT_BYTES,
          GREP_WORKER_BATCH_MAX_BYTES - WORKER_PLAN_OVERHEAD_BYTES - 16 * 1024,
        ),
      );
      const WORKER_BATCH_MAX_LINES = GREP_WORKER_BATCH_MAX_LINES;
      const WORKER_OVERSIZED_LINE_CHARS = 65_536;
      const HAS_GREP_LINE_CTRL_OR_TAB_RE =
        /[\r\n\t\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
      const estimateWorkerLineBytes = (s: string): number =>
        measureWorkerLineIpcBytes(s) + GREP_WORKER_LINE_FRAMING_BYTES;

      /**
       * Single source of truth for bounded Worker IPC dispatch from `SeaEngine.grep()`:
       * verifies the EXACT `v8.serialize` wire byte length against `GREP_WORKER_BATCH_MAX_BYTES`
       * and deterministically splits any multi-item or multi-line batch that would exceed the cap.
       */
      const sendBoundedWorkerBatch = async (
        batchItems: readonly GrepWorkerBatchItem[],
      ): Promise<GrepWorkerBlockResult[]> => {
        if (batchItems.length === 0) return [];
        assertNotAborted();

        // Single-item 1-line batch: executor handles direct vs <=256 KiB chunked streaming
        if (batchItems.length === 1 && batchItems[0]!.lines.length === 1) {
          const res = await runGrepRegexBatch(plan.workerPlan, batchItems, {
            requestId: workerRequestId,
            signal: params.signal,
          });
          lastYieldAt = performance.now();
          sinceLastYield = 0;
          assertNotAborted();
          return res;
        }

        let totalLines = 0;
        for (let i = 0; i < batchItems.length; i += 1) {
          totalLines += batchItems[i]!.lines.length;
        }
        const serializedBytes = measureGrepWorkerMessageBytes(
          buildGrepWorkerBatchMessage({
            batchId: Number.MAX_SAFE_INTEGER,
            plan: plan.workerPlan,
            items: batchItems,
            allHits: false,
            linesAlreadyNfkc: false,
          }),
        );
        if (
          totalLines <= GREP_WORKER_BATCH_MAX_LINES &&
          serializedBytes <= GREP_WORKER_BATCH_MAX_BYTES
        ) {
          const res = await runGrepRegexBatch(plan.workerPlan, batchItems, {
            requestId: workerRequestId,
            signal: params.signal,
          });
          lastYieldAt = performance.now();
          sinceLastYield = 0;
          assertNotAborted();
          return res;
        }

        // Split oversized multi-item or multi-line batch cleanly before calling runGrepRegexBatch
        if (batchItems.length > 1) {
          const mid = Math.floor(batchItems.length / 2);
          const left = await sendBoundedWorkerBatch(batchItems.slice(0, mid));
          const right = await sendBoundedWorkerBatch(batchItems.slice(mid));
          return [...left, ...right];
        }

        const only = batchItems[0]!;
        const midLine = Math.floor(only.lines.length / 2);
        const baseOffset = only.lineOffset ?? 0;
        const leftItem: GrepWorkerBatchItem = {
          entryIdx: only.entryIdx,
          blockIdx: only.blockIdx,
          ...(only.candidateBranchMask !== undefined
            ? { candidateBranchMask: only.candidateBranchMask }
            : {}),
          ...(baseOffset > 0 ? { lineOffset: baseOffset } : {}),
          lines: only.lines.slice(0, midLine),
        };
        const rightOffset = baseOffset + midLine;
        const rightItem: GrepWorkerBatchItem = {
          entryIdx: only.entryIdx,
          blockIdx: only.blockIdx,
          ...(only.candidateBranchMask !== undefined
            ? { candidateBranchMask: only.candidateBranchMask }
            : {}),
          ...(rightOffset > 0 ? { lineOffset: rightOffset } : {}),
          lines: only.lines.slice(midLine),
        };
        const left = await sendBoundedWorkerBatch([leftItem]);
        const right = await sendBoundedWorkerBatch([rightItem]);
        return [...left, ...right];
      };

      let pendingWorkerEntries: PendingWorkerEntryMeta[] = [];
      let pendingWorkerItems: GrepWorkerBatchItem[] = [];
      let pendingWorkerBytes = 0;
      let pendingWorkerLines = 0;

      const finalizeWorkerEntryHits = (
        meta: Omit<PendingWorkerEntryMeta, "blocks">,
        blocks: readonly PendingWorkerBlock[],
        results: GrepWorkerBlockResult[],
      ): void => {
        if (results.length === 0) return;
        results.sort(
          (a, b) =>
            a.blockIdx - b.blockIdx ||
            (a.hits[0]?.lineIdx ?? 0) - (b.hits[0]?.lineIdx ?? 0),
        );

        let matchedBranchMask = 0;
        let totalMatchLines = 0;
        let slot1: { blockIdx: number; hit: GrepWorkerLineHit } | null = null;
        let slot1Mask = 0;
        let slot2: { blockIdx: number; hit: GrepWorkerLineHit } | null = null;
        let slot2AddsNewBranch = false;

        for (const br of results) {
          matchedBranchMask |= br.matchedBranchMask;
          totalMatchLines += br.totalMatchLines;
          for (const hit of br.hits) {
            if (slot1 === null) {
              slot1 = { blockIdx: br.blockIdx, hit };
              slot1Mask = hit.branchMask;
            } else if (slot2 === null) {
              slot2 = { blockIdx: br.blockIdx, hit };
              slot2AddsNewBranch = (hit.branchMask & ~slot1Mask) !== 0;
            } else if (
              !slot2AddsNewBranch &&
              plan.branches.length > 1 &&
              (hit.branchMask & ~slot1Mask) !== 0
            ) {
              slot2 = { blockIdx: br.blockIdx, hit };
              slot2AddsNewBranch = true;
            }
          }
        }

        if (totalMatchLines === 0 || matchedBranchMask === 0) return;

        const chosenSlots: Array<{
          blockIdx: number;
          hit: GrepWorkerLineHit;
        }> = [];
        if (slot1) chosenSlots.push(slot1);
        if (slot2) chosenSlots.push(slot2);
        chosenSlots.sort(
          (a, b) => a.blockIdx - b.blockIdx || a.hit.lineIdx - b.hit.lineIdx,
        );

        const top2LineDescriptors: GrepLineDescriptor[] = [];
        for (const slot of chosenSlots) {
          const blk = blocks[slot.blockIdx];
          if (!blk) continue;
          const cleanLine = blk.sanitizedLines[slot.hit.lineIdx] ?? "";
          // Store Worker NFKC span directly; mapNfkcSpanToOrig runs ONLY on final-page hydration.
          top2LineDescriptors.push({
            source: blk.source,
            ...(blk.attachmentId ? { attachmentId: blk.attachmentId } : {}),
            ...(blk.filename ? { filename: blk.filename } : {}),
            ...(blk.attachmentPart
              ? { attachmentPart: blk.attachmentPart }
              : {}),
            lineIndex: slot.hit.lineIdx,
            branchMask: slot.hit.branchMask,
            origStart: slot.hit.start,
            origEnd: slot.hit.end,
            spanSpace: "nfkc",
            lineHash: computeGrepLineHash(cleanLine),
          });
        }

        matchedCandidates.push({
          id: meta.id,
          sourceType: meta.sourceType,
          kind: meta.kind,
          isSeabed: meta.isSeabed,
          bucket: meta.bucket,
          kindPriority: meta.kindPriority,
          matchedBranchMask,
          matchedBranchCount: popcount32(matchedBranchMask),
          totalMatchLines,
          occMs: meta.occMs,
          createdMs: meta.createdMs,
          createdAt: meta.createdAt,
          thingId: meta.thingId,
          top2LineDescriptors,
        });
      };

      const flushWorkerBatch = async (): Promise<void> => {
        if (pendingWorkerItems.length === 0) {
          pendingWorkerEntries = [];
          pendingWorkerBytes = 0;
          pendingWorkerLines = 0;
          return;
        }
        assertNotAborted();
        const entries = pendingWorkerEntries;
        const batchItems = pendingWorkerItems;
        pendingWorkerEntries = [];
        pendingWorkerItems = [];
        pendingWorkerBytes = 0;
        pendingWorkerLines = 0;

        const blockResults = await sendBoundedWorkerBatch(batchItems);

        if (blockResults.length === 0) return;

        const byEntry = new Map<number, GrepWorkerBlockResult[]>();
        for (const br of blockResults) {
          let arr = byEntry.get(br.entryIdx);
          if (!arr) {
            arr = [];
            byEntry.set(br.entryIdx, arr);
          }
          arr.push(br);
        }

        for (const [entryIdx, results] of byEntry) {
          const meta = entries[entryIdx];
          if (!meta) continue;
          finalizeWorkerEntryHits(meta, meta.blocks, results);
        }
      };

      const enqueueEntryForWorker = async (
        meta: Omit<PendingWorkerEntryMeta, "blocks">,
        rawBlocks: readonly GrepTextBlock[],
        entryCandidateMask: number,
      ): Promise<void> => {
        assertNotAborted();
        const preparedBlocks: PendingWorkerBlock[] = [];
        const blockMasks: number[] = [];
        let entryBytes = 0;
        let entryLines = 0;
        let hasOversizedLine = false;

        for (let bIdx = 0; bIdx < rawBlocks.length; bIdx += 1) {
          const blk = rawBlocks[bIdx]!;
          if (blk.lines.length === 0) continue;
          const blkNeedsAsync =
            blk.lines.length >= WORKER_BATCH_MAX_LINES ||
            blk.lines.some(
              (l) => l.length >= 16_384 || hasLongCombiningRun(l),
            );
          const blockMask =
            (blkNeedsAsync
              ? await candidateBranchMaskForTextsAsync(
                  plan,
                  blk.lines,
                  yieldIfNeeded,
                )
              : candidateBranchMaskForTexts(plan, blk.lines)) &
            entryCandidateMask;
          if (blockMask === 0) continue;

          const sanitizedLines = new Array<string>(blk.lines.length);
          let firstNonEmpty = -1;
          let lastNonEmpty = -1;
          for (let lIdx = 0; lIdx < blk.lines.length; lIdx += 1) {
            if (lIdx > 0 && (lIdx & 4095) === 0) {
              sinceLastYield += 64;
              await yieldIfNeeded();
            }
            const rawLine = blk.lines[lIdx]!;
            const clean = HAS_GREP_LINE_CTRL_OR_TAB_RE.test(rawLine)
              ? sanitizeSingleLineControlChars(rawLine)
              : rawLine;
            sanitizedLines[lIdx] = clean;
            if (clean.length > 0) {
              if (firstNonEmpty === -1) firstNonEmpty = lIdx;
              lastNonEmpty = lIdx;
              if (
                clean.length >= WORKER_OVERSIZED_LINE_CHARS ||
                measureWorkerLineIpcBytes(clean) >
                  GREP_WORKER_DIRECT_LINE_MAX_BYTES
              ) {
                hasOversizedLine = true;
              }
            }
          }
          if (firstNonEmpty === -1) continue;

          entryBytes += GREP_WORKER_ITEM_FRAMING_BYTES;
          for (let lIdx = firstNonEmpty; lIdx <= lastNonEmpty; lIdx += 1) {
            entryBytes += estimateWorkerLineBytes(sanitizedLines[lIdx]!);
            entryLines += 1;
          }

          preparedBlocks.push({
            source: blk.source,
            ...(blk.attachmentId ? { attachmentId: blk.attachmentId } : {}),
            ...(blk.filename ? { filename: blk.filename } : {}),
            ...(blk.attachmentPart
              ? { attachmentPart: blk.attachmentPart }
              : {}),
            sanitizedLines,
            firstNonEmpty,
            lastNonEmpty,
          });
          blockMasks.push(blockMask);
        }

        if (preparedBlocks.length === 0) return;

        // Normal entry fits cleanly within BOTH byte (<= 512 KiB) and line (<= 4,096) batch budgets.
        if (
          !hasOversizedLine &&
          entryBytes <= WORKER_BATCH_MAX_BYTES &&
          entryLines <= WORKER_BATCH_MAX_LINES
        ) {
          if (
            pendingWorkerItems.length > 0 &&
            (pendingWorkerBytes + entryBytes > WORKER_BATCH_MAX_BYTES ||
              pendingWorkerLines + entryLines > WORKER_BATCH_MAX_LINES)
          ) {
            await flushWorkerBatch();
          }

          const entryIdx = pendingWorkerEntries.length;
          pendingWorkerEntries.push({ ...meta, blocks: preparedBlocks });
          for (let bIdx = 0; bIdx < preparedBlocks.length; bIdx += 1) {
            const pb = preparedBlocks[bIdx]!;
            const slice =
              pb.firstNonEmpty === 0 &&
              pb.lastNonEmpty === pb.sanitizedLines.length - 1
                ? pb.sanitizedLines
                : pb.sanitizedLines.slice(
                    pb.firstNonEmpty,
                    pb.lastNonEmpty + 1,
                  );
            pendingWorkerItems.push({
              entryIdx,
              blockIdx: bIdx,
              candidateBranchMask: blockMasks[bIdx]!,
              ...(pb.firstNonEmpty > 0 ? { lineOffset: pb.firstNonEmpty } : {}),
              lines: slice,
            });
          }
          pendingWorkerBytes += entryBytes;
          pendingWorkerLines += entryLines;

          if (
            pendingWorkerBytes >= WORKER_BATCH_MAX_BYTES ||
            pendingWorkerLines >= WORKER_BATCH_MAX_LINES
          ) {
            await flushWorkerBatch();
          }
          return;
        }

        // Large or oversized-line entry: flush prior normal entries, then stream this entry's
        // blocks in strictly bounded Worker batches (<= 512 KiB AND <= 4,096 lines; oversized
        // single lines isolated in 1-line batches) and merge hits into ONE candidate.
        await flushWorkerBatch();

        const entryResults: GrepWorkerBlockResult[] = [];
        let subBatchItems: GrepWorkerBatchItem[] = [];
        let subBatchBytes = 0;
        let subBatchLines = 0;

        const flushEntrySubBatch = async (): Promise<void> => {
          if (subBatchItems.length === 0) {
            subBatchBytes = 0;
            subBatchLines = 0;
            return;
          }
          assertNotAborted();
          const itemsToSend = subBatchItems;
          subBatchItems = [];
          subBatchBytes = 0;
          subBatchLines = 0;
          const res = await sendBoundedWorkerBatch(itemsToSend);
          for (const r of res) entryResults.push(r);
        };

        for (let bIdx = 0; bIdx < preparedBlocks.length; bIdx += 1) {
          const pb = preparedBlocks[bIdx]!;
          const bMask = blockMasks[bIdx]!;
          let pos = pb.firstNonEmpty;
          while (pos <= pb.lastNonEmpty) {
            // Skip runs of empty lines while keeping exact lineOffset
            while (
              pos <= pb.lastNonEmpty &&
              pb.sanitizedLines[pos]!.length === 0
            ) {
              pos += 1;
            }
            if (pos > pb.lastNonEmpty) break;

            const curLine = pb.sanitizedLines[pos]!;
            const curLineIpcBytes = measureWorkerLineIpcBytes(curLine);
            const curLineBytes =
              curLineIpcBytes +
              GREP_WORKER_LINE_FRAMING_BYTES +
              GREP_WORKER_ITEM_FRAMING_BYTES;

            // Isolate any oversized line (>= 64 KiB chars or > direct IPC byte cap) in its own
            // 1-line call so lines > GREP_WORKER_DIRECT_LINE_MAX_BYTES stream in <= 256 KiB chunks.
            if (
              curLine.length >= WORKER_OVERSIZED_LINE_CHARS ||
              curLineIpcBytes > GREP_WORKER_DIRECT_LINE_MAX_BYTES ||
              curLineBytes >= WORKER_BATCH_MAX_BYTES
            ) {
              await flushEntrySubBatch();
              subBatchItems.push({
                entryIdx: 0,
                blockIdx: bIdx,
                candidateBranchMask: bMask,
                ...(pos > 0 ? { lineOffset: pos } : {}),
                lines: [curLine],
              });
              await flushEntrySubBatch();
              pos += 1;
              continue;
            }

            if (
              subBatchItems.length > 0 &&
              (subBatchBytes + curLineBytes > WORKER_BATCH_MAX_BYTES ||
                subBatchLines + 1 > WORKER_BATCH_MAX_LINES)
            ) {
              await flushEntrySubBatch();
            }

            const chunkStart = pos;
            const chunkLines: string[] = [];
            let chunkBytes = GREP_WORKER_ITEM_FRAMING_BYTES;
            let lastNonEmptyInChunk = -1;
            while (pos <= pb.lastNonEmpty) {
              const ln = pb.sanitizedLines[pos]!;
              if (ln.length >= WORKER_OVERSIZED_LINE_CHARS) break;
              const lnIpcBytes = measureWorkerLineIpcBytes(ln);
              if (lnIpcBytes > GREP_WORKER_DIRECT_LINE_MAX_BYTES) break;
              const lnBytes = lnIpcBytes + GREP_WORKER_LINE_FRAMING_BYTES;
              if (
                chunkLines.length > 0 &&
                (subBatchBytes + chunkBytes + lnBytes >
                  WORKER_BATCH_MAX_BYTES ||
                  subBatchLines + chunkLines.length + 1 >
                    WORKER_BATCH_MAX_LINES)
              ) {
                break;
              }
              if (ln.length > 0) {
                lastNonEmptyInChunk = chunkLines.length;
              }
              chunkLines.push(ln);
              chunkBytes += lnBytes;
              pos += 1;
              if (
                subBatchBytes + chunkBytes >= WORKER_BATCH_MAX_BYTES ||
                subBatchLines + chunkLines.length >= WORKER_BATCH_MAX_LINES
              ) {
                break;
              }
            }

            if (lastNonEmptyInChunk >= 0) {
              const trimmed =
                lastNonEmptyInChunk === chunkLines.length - 1
                  ? chunkLines
                  : chunkLines.slice(0, lastNonEmptyInChunk + 1);
              subBatchItems.push({
                entryIdx: 0,
                blockIdx: bIdx,
                candidateBranchMask: bMask,
                ...(chunkStart > 0 ? { lineOffset: chunkStart } : {}),
                lines: trimmed,
              });
              subBatchBytes += chunkBytes;
              subBatchLines += trimmed.length;
            }

            if (
              subBatchBytes >= WORKER_BATCH_MAX_BYTES ||
              subBatchLines >= WORKER_BATCH_MAX_LINES
            ) {
              await flushEntrySubBatch();
            }
          }
        }

        await flushEntrySubBatch();
        finalizeWorkerEntryHits(meta, preparedBlocks, entryResults);
      };

      const isVisibleGrepRecord = (
        rec: LedgerRecord,
        allowedKinds: ReadonlySet<RecordKind>,
      ): boolean => {
        if (rec.orgId !== ctx.viewerRealm.orgId) return false;
        if (rec.redactedAt !== null) return false;
        if (rec.sensitivity === "secret") return false;
        if (!ledgerSet.has(rec.realmId)) return false;
        if (!ctx.vis.canSeeRecord(rec)) return false;
        const statusMeta = RECORD_STATUS_META[rec.status];
        if (!statusMeta.visibleInHistorySearch) return false;
        if (!includeHistory && !statusMeta.visibleInDefaultSearch) return false;
        if (!allowedKinds.has(rec.kind)) return false;
        if (allowedEntrySet && !allowedEntrySet.has(rec.id)) return false;
        if (!matchesOccurredAtRange(rec.occurredAt)) return false;
        return true;
      };

      const isVisibleGrepSeabed = (sea: SeabedEntry): boolean => {
        if (sea.orgId !== ctx.viewerRealm.orgId) return false;
        if (sea.redactedAt !== null) return false;
        if (sea.sensitivity === "secret") return false;
        if (!seabedSet.has(sea.realmId)) return false;
        if (!ctx.vis.canSeeSeabed(sea)) return false;
        if (!includeHistory && sea.archivedAt !== null) return false;
        if (phase3KindSet && !phase3KindSet.has(sea.kind)) return false;
        if (allowedEntrySet && !allowedEntrySet.has(sea.id)) return false;
        if (!matchesOccurredAtRange(sea.occurredAt)) return false;
        return true;
      };

      const processVisibleRecords = async (
        visibleRecs: LedgerRecord[],
      ): Promise<boolean> => {
        if (visibleRecs.length === 0) return true;
        if (scannedEntries >= maxScannedEntries) {
          scanCapReached = true;
          scanComplete = false;
          return false;
        }
        const maxPrepare = maxScannedEntries - scannedEntries + 1;
        const boundedRecs =
          visibleRecs.length > maxPrepare
            ? visibleRecs.slice(0, maxPrepare)
            : visibleRecs;

        interface PreparedGrepRec {
          rec: LedgerRecord;
          clean: LedgerRecord;
          isMeth: boolean;
          appliesWhenStr: string | null;
          payloadStrings: string[];
          metaVisibleAtts: EntryAttachmentRecord[];
          baseCandidateStrings: string[];
          nonAttBodyBytes: number;
          attBodyBytes: number;
        }

        let cursorIdx = 0;
        while (cursorIdx < boundedRecs.length) {
          if (scannedEntries >= maxScannedEntries) {
            scanCapReached = true;
            scanComplete = false;
            return false;
          }
          // Yield cleanly BETWEEN atomic batch read transactions.
          await yieldIfNeeded();

          const remainingSlots = maxScannedEntries - scannedEntries;
          const batchSlice = boundedRecs.slice(
            cursorIdx,
            cursorIdx + Math.min(DB_SCAN_BATCH, remainingSlots),
          );

          // Atomically measure attachment sizes, admit entries within the remaining byte
          // budget, and hydrate admitted attachment bodies inside ONE read transaction so
          // concurrent attachment backfill can never exceed `maxScannedBytes`.
          const { subChunk, subBodyBlobs, advanced } = this.db.readTransaction(
            () => {
              const refs = collectRecordRefsForPreload(batchSlice);
              if (refs.length > 0) ctx.vis.preloadRefVisibilityMeta(refs);

              const eligibleIds: string[] = [];
              for (const rec of batchSlice) {
                if (
                  !isMethodologyRule(rec) &&
                  isRecordEligibleForAttachments(
                    rec,
                    ctx.viewerRealm.orgId,
                    ctx.vis.canSeeRecord,
                  )
                ) {
                  eligibleIds.push(rec.id);
                }
              }
              const metaAttMap =
                eligibleIds.length > 0
                  ? this.db.listEntryBlobsByEntryIds(eligibleIds, {
                      includeBodyText: false,
                    })
                  : new Map<string, EntryAttachmentRecord[]>();
              const potentialBodyIds: string[] = [];
              for (const eid of eligibleIds) {
                const atts = metaAttMap.get(eid);
                if (!atts || atts.length === 0) continue;
                if (
                  atts.some(
                    (b) =>
                      b.orgId === ctx.viewerRealm.orgId &&
                      b.redactedAt === null &&
                      isIndexableAttachmentCandidate(b.filename, b.mime),
                  )
                ) {
                  potentialBodyIds.push(eid);
                }
              }
              const bodySizeMap =
                potentialBodyIds.length > 0
                  ? this.db.listEntryBlobBodyTextSizesByEntryIds(potentialBodyIds)
                  : new Map<string, number>();

              const chunk: PreparedGrepRec[] = [];
              const bodyIds: string[] = [];
              let subBodyBytes = 0;
              let plannedScannedBytes = scannedBytes;
              let taken = 0;

              for (const rec of batchSlice) {
                const clean = ctx.vis.sanitizeRecord(rec);
                const isMeth = isMethodologyRule(clean);
                const baseCandidateStrings: string[] = [];
                let nonAttBodyBytes = 0;

                if (clean.title.length > 0) {
                  baseCandidateStrings.push(
                    isFixedDialect
                      ? sanitizeSingleLineControlChars(clean.title)
                      : clean.title,
                  );
                  nonAttBodyBytes += Buffer.byteLength(clean.title, "utf8");
                }

                let appliesWhenStr: string | null = null;
                let payloadStrings: string[] = [];
                let metaVisibleAtts: EntryAttachmentRecord[] = [];
                let attBodyBytes = 0;

                if (!isMeth) {
                  if (
                    clean.kind === "decision" &&
                    typeof clean.appliesWhen === "string" &&
                    clean.appliesWhen.length > 0
                  ) {
                    appliesWhenStr = clean.appliesWhen;
                    baseCandidateStrings.push(appliesWhenStr);
                    nonAttBodyBytes += Buffer.byteLength(appliesWhenStr, "utf8");
                  }

                  payloadStrings = collectSanitizedPayloadStrings(clean.payload);
                  for (let pIdx = 0; pIdx < payloadStrings.length; pIdx += 1) {
                    const ps = payloadStrings[pIdx]!;
                    baseCandidateStrings.push(ps);
                    nonAttBodyBytes += Buffer.byteLength(ps, "utf8");
                  }

                  metaVisibleAtts = (metaAttMap.get(rec.id) ?? []).filter(
                    (b) =>
                      b.orgId === ctx.viewerRealm.orgId && b.redactedAt === null,
                  );
                  for (const att of metaVisibleAtts) {
                    if (att.filename.length > 0) {
                      baseCandidateStrings.push(
                        isFixedDialect
                          ? sanitizeSingleLineControlChars(att.filename)
                          : att.filename,
                      );
                      nonAttBodyBytes += Buffer.byteLength(att.filename, "utf8");
                    }
                    if (att.companionText.length > 0) {
                      baseCandidateStrings.push(att.companionText);
                      nonAttBodyBytes += Buffer.byteLength(
                        att.companionText,
                        "utf8",
                      );
                    }
                  }
                  attBodyBytes = bodySizeMap.get(rec.id) ?? 0;
                }

                const prep: PreparedGrepRec = {
                  rec,
                  clean,
                  isMeth,
                  appliesWhenStr,
                  payloadStrings,
                  metaVisibleAtts,
                  baseCandidateStrings,
                  nonAttBodyBytes,
                  attBodyBytes,
                };
                const projectedEntryBytes = nonAttBodyBytes + attBodyBytes;
                if (plannedScannedBytes + projectedEntryBytes > maxScannedBytes) {
                  if (chunk.length === 0) {
                    chunk.push(prep);
                    taken += 1;
                  }
                  break;
                }
                if (
                  attBodyBytes > 0 &&
                  bodyIds.length > 0 &&
                  (bodyIds.length >= GREP_ATTACHMENT_HYDRATE_MAX_ENTRIES ||
                    subBodyBytes + attBodyBytes >
                      GREP_ATTACHMENT_HYDRATE_MAX_BYTES)
                ) {
                  break;
                }
                chunk.push(prep);
                taken += 1;
                plannedScannedBytes += projectedEntryBytes;
                if (attBodyBytes > 0) {
                  bodyIds.push(rec.id);
                  subBodyBytes += attBodyBytes;
                }
                if (
                  bodyIds.length >= GREP_ATTACHMENT_HYDRATE_MAX_ENTRIES ||
                  subBodyBytes >= GREP_ATTACHMENT_HYDRATE_MAX_BYTES
                ) {
                  break;
                }
              }

              const hydrated =
                bodyIds.length > 0
                  ? this.db.listEntryBlobsByEntryIds(bodyIds, {
                      includeBodyText: true,
                    })
                  : null;
              return { subChunk: chunk, subBodyBlobs: hydrated, advanced: taken };
            },
          );
          cursorIdx += advanced;

          for (const prep of subChunk) {
            if (scannedEntries >= maxScannedEntries) {
              if (useWorkerRegex) await flushWorkerBatch();
              scanCapReached = true;
              scanComplete = false;
              return false;
            }
            const {
              rec,
              clean,
              isMeth,
              appliesWhenStr,
              payloadStrings,
              metaVisibleAtts,
              baseCandidateStrings,
              nonAttBodyBytes,
              attBodyBytes,
            } = prep;
            const candidateStrings = baseCandidateStrings;
            let entryBytes = nonAttBodyBytes;
            let visibleAtts = metaVisibleAtts;

            if (!isMeth) {
              const hydratedAtts = subBodyBlobs?.get(rec.id);
              if (hydratedAtts) {
                visibleAtts = hydratedAtts.filter(
                  (b) =>
                    b.orgId === ctx.viewerRealm.orgId && b.redactedAt === null,
                );
                for (const att of visibleAtts) {
                  if (
                    typeof att.bodyText === "string" &&
                    att.bodyText.length > 0
                  ) {
                    candidateStrings.push(att.bodyText);
                    entryBytes += Buffer.byteLength(att.bodyText, "utf8");
                  }
                }
              } else {
                entryBytes += attBodyBytes;
              }
            }

            // Prospective byte-cap check BEFORE admitting or matching this entry.
            if (scannedBytes + entryBytes > maxScannedBytes) {
              if (useWorkerRegex) await flushWorkerBatch();
              scanCapReached = true;
              scanComplete = false;
              return false;
            }

            if (hasMalformedRecordPayload(rec)) {
              malformedPayloadCount += 1;
              scanComplete = false;
            }

            scannedEntries += 1;
            scannedBytes += entryBytes;
            sinceLastYield += 1;

            const needsAsyncMatch = candidateStrings.some(
              (s) => s.length >= 16_384 || hasLongCombiningRun(s),
            );

            if (useWorkerRegex) {
              assertNotAborted();
              const entryCandidateMask = needsAsyncMatch
                ? await candidateBranchMaskForTextsAsync(
                    plan,
                    candidateStrings,
                    yieldIfNeeded,
                  )
                : candidateBranchMaskForTexts(plan, candidateStrings);
              if (entryCandidateMask !== 0) {
                const blocks = buildRecordBlocks(
                  clean,
                  isMeth,
                  appliesWhenStr,
                  payloadStrings,
                  visibleAtts,
                );
                const { bucket, kindPriority } = grepKindBucketAndPriority(
                  "record",
                  clean.kind,
                );
                const { occMs, createdMs } = toTimeSortMeta(clean);
                await enqueueEntryForWorker(
                  {
                    id: clean.id,
                    sourceType: "record",
                    kind: clean.kind,
                    isSeabed: false,
                    bucket,
                    kindPriority,
                    occMs,
                    createdMs,
                    createdAt: clean.createdAt,
                    thingId: clean.thingId ?? null,
                  },
                  blocks,
                  entryCandidateMask,
                );
              }
            } else {
              const preMatched = needsAsyncMatch
                ? await anyTextMatchesGrepAsync(
                    candidateStrings,
                    parsed,
                    yieldIfNeeded,
                  )
                : anyTextMatchesGrep(candidateStrings, parsed);
              if (preMatched) {
                const blocks = buildRecordBlocks(
                  clean,
                  isMeth,
                  appliesWhenStr,
                  payloadStrings,
                  visibleAtts,
                );
                const match = needsAsyncMatch
                  ? await matchBlocksToDescriptorAsync({
                      blocks,
                      parsed,
                      yieldIfNeeded,
                    })
                  : matchBlocksToDescriptor({ blocks, parsed });
                if (match) {
                  const { bucket, kindPriority } = grepKindBucketAndPriority(
                    "record",
                    clean.kind,
                  );
                  const { occMs, createdMs } = toTimeSortMeta(clean);
                  matchedCandidates.push({
                    id: clean.id,
                    sourceType: "record",
                    kind: clean.kind,
                    isSeabed: false,
                    bucket,
                    kindPriority,
                    matchedBranchMask: match.matchedBranchMask,
                    matchedBranchCount: match.matchedBranchCount,
                    totalMatchLines: match.totalMatchLines,
                    occMs,
                    createdMs,
                    createdAt: clean.createdAt,
                    thingId: clean.thingId ?? null,
                    top2LineDescriptors: match.top2LineDescriptors,
                  });
                }
              }
            }

            await yieldIfNeeded();
          }
          if (useWorkerRegex) {
            await flushWorkerBatch();
          }
        }
        return true;
      };

      const processVisibleSeabed = async (
        visibleSeas: SeabedEntry[],
      ): Promise<boolean> => {
        if (visibleSeas.length === 0) return true;
        if (scannedEntries >= maxScannedEntries) {
          scanCapReached = true;
          scanComplete = false;
          return false;
        }
        const maxPrepare = maxScannedEntries - scannedEntries + 1;
        const boundedSeas =
          visibleSeas.length > maxPrepare
            ? visibleSeas.slice(0, maxPrepare)
            : visibleSeas;

        interface PreparedGrepSea {
          sea: SeabedEntry;
          clean: SeabedEntry;
          metaVisibleAtts: EntryAttachmentRecord[];
          baseCandidateStrings: string[];
          nonAttBodyBytes: number;
          attBodyBytes: number;
        }

        let cursorIdx = 0;
        while (cursorIdx < boundedSeas.length) {
          if (scannedEntries >= maxScannedEntries) {
            scanCapReached = true;
            scanComplete = false;
            return false;
          }
          // Yield cleanly BETWEEN atomic batch read transactions.
          await yieldIfNeeded();

          const remainingSlots = maxScannedEntries - scannedEntries;
          const batchSlice = boundedSeas.slice(
            cursorIdx,
            cursorIdx + Math.min(DB_SCAN_BATCH, remainingSlots),
          );

          // Atomically measure attachment sizes, admit entries within the remaining byte
          // budget, and hydrate admitted attachment bodies inside ONE read transaction so
          // concurrent attachment backfill can never exceed `maxScannedBytes`.
          const { subChunk, subBodyBlobs, advanced } = this.db.readTransaction(
            () => {
              const refs: string[] = [];
              const eligibleIds: string[] = [];
              for (const sea of batchSlice) {
                if (sea.sourceRef) refs.push(sea.sourceRef);
                if (
                  isSeabedEligibleForAttachments(
                    sea,
                    ctx.viewerRealm.orgId,
                    ctx.vis.canSeeSeabed,
                  )
                ) {
                  eligibleIds.push(sea.id);
                }
              }
              if (refs.length > 0) ctx.vis.preloadRefVisibilityMeta(refs);
              const metaAttMap =
                eligibleIds.length > 0
                  ? this.db.listEntryBlobsByEntryIds(eligibleIds, {
                      includeBodyText: false,
                    })
                  : new Map<string, EntryAttachmentRecord[]>();
              const potentialBodyIds: string[] = [];
              for (const eid of eligibleIds) {
                const atts = metaAttMap.get(eid);
                if (!atts || atts.length === 0) continue;
                if (
                  atts.some(
                    (b) =>
                      b.orgId === ctx.viewerRealm.orgId &&
                      b.redactedAt === null &&
                      isIndexableAttachmentCandidate(b.filename, b.mime),
                  )
                ) {
                  potentialBodyIds.push(eid);
                }
              }
              const bodySizeMap =
                potentialBodyIds.length > 0
                  ? this.db.listEntryBlobBodyTextSizesByEntryIds(potentialBodyIds)
                  : new Map<string, number>();

              const chunk: PreparedGrepSea[] = [];
              const bodyIds: string[] = [];
              let subBodyBytes = 0;
              let plannedScannedBytes = scannedBytes;
              let taken = 0;

              for (const sea of batchSlice) {
                const clean = ctx.vis.sanitizeSeabed(sea);
                const baseCandidateStrings: string[] = [];
                let nonAttBodyBytes = 0;

                if (clean.text.length > 0) {
                  baseCandidateStrings.push(clean.text);
                  nonAttBodyBytes += Buffer.byteLength(clean.text, "utf8");
                }

                const metaVisibleAtts = (metaAttMap.get(sea.id) ?? []).filter(
                  (b) =>
                    b.orgId === ctx.viewerRealm.orgId && b.redactedAt === null,
                );
                for (const att of metaVisibleAtts) {
                  if (att.filename.length > 0) {
                    baseCandidateStrings.push(
                      isFixedDialect
                        ? sanitizeSingleLineControlChars(att.filename)
                        : att.filename,
                    );
                    nonAttBodyBytes += Buffer.byteLength(att.filename, "utf8");
                  }
                  if (att.companionText.length > 0) {
                    baseCandidateStrings.push(att.companionText);
                    nonAttBodyBytes += Buffer.byteLength(
                      att.companionText,
                      "utf8",
                    );
                  }
                }
                const attBodyBytes = bodySizeMap.get(sea.id) ?? 0;

                const prep: PreparedGrepSea = {
                  sea,
                  clean,
                  metaVisibleAtts,
                  baseCandidateStrings,
                  nonAttBodyBytes,
                  attBodyBytes,
                };
                const projectedEntryBytes = nonAttBodyBytes + attBodyBytes;
                if (plannedScannedBytes + projectedEntryBytes > maxScannedBytes) {
                  if (chunk.length === 0) {
                    chunk.push(prep);
                    taken += 1;
                  }
                  break;
                }
                if (
                  attBodyBytes > 0 &&
                  bodyIds.length > 0 &&
                  (bodyIds.length >= GREP_ATTACHMENT_HYDRATE_MAX_ENTRIES ||
                    subBodyBytes + attBodyBytes >
                      GREP_ATTACHMENT_HYDRATE_MAX_BYTES)
                ) {
                  break;
                }
                chunk.push(prep);
                taken += 1;
                plannedScannedBytes += projectedEntryBytes;
                if (attBodyBytes > 0) {
                  bodyIds.push(sea.id);
                  subBodyBytes += attBodyBytes;
                }
                if (
                  bodyIds.length >= GREP_ATTACHMENT_HYDRATE_MAX_ENTRIES ||
                  subBodyBytes >= GREP_ATTACHMENT_HYDRATE_MAX_BYTES
                ) {
                  break;
                }
              }

              const hydrated =
                bodyIds.length > 0
                  ? this.db.listEntryBlobsByEntryIds(bodyIds, {
                      includeBodyText: true,
                    })
                  : null;
              return { subChunk: chunk, subBodyBlobs: hydrated, advanced: taken };
            },
          );
          cursorIdx += advanced;

          for (const prep of subChunk) {
            if (scannedEntries >= maxScannedEntries) {
              scanCapReached = true;
              scanComplete = false;
              return false;
            }

            const {
              sea,
              clean,
              metaVisibleAtts,
              baseCandidateStrings,
              nonAttBodyBytes,
              attBodyBytes,
            } = prep;
            const candidateStrings = baseCandidateStrings;
            let entryBytes = nonAttBodyBytes;
            let visibleAtts = metaVisibleAtts;

            const hydratedAtts = subBodyBlobs?.get(sea.id);
            if (hydratedAtts) {
              visibleAtts = hydratedAtts.filter(
                (b) =>
                  b.orgId === ctx.viewerRealm.orgId && b.redactedAt === null,
              );
              for (const att of visibleAtts) {
                if (typeof att.bodyText === "string" && att.bodyText.length > 0) {
                  candidateStrings.push(att.bodyText);
                  entryBytes += Buffer.byteLength(att.bodyText, "utf8");
                }
              }
            } else {
              entryBytes += attBodyBytes;
            }

            // Prospective byte-cap check BEFORE admitting or matching this entry.
            if (scannedBytes + entryBytes > maxScannedBytes) {
              if (useWorkerRegex) await flushWorkerBatch();
              scanCapReached = true;
              scanComplete = false;
              return false;
            }

            scannedEntries += 1;
            scannedBytes += entryBytes;
            sinceLastYield += 1;

            const needsAsyncMatch = candidateStrings.some(
              (s) => s.length >= 16_384 || hasLongCombiningRun(s),
            );

            if (useWorkerRegex) {
              assertNotAborted();
              const entryCandidateMask = needsAsyncMatch
                ? await candidateBranchMaskForTextsAsync(
                    plan,
                    candidateStrings,
                    yieldIfNeeded,
                  )
                : candidateBranchMaskForTexts(plan, candidateStrings);
              if (entryCandidateMask !== 0) {
                const blocks = buildSeabedBlocks(clean, visibleAtts);
                const { bucket, kindPriority } = grepKindBucketAndPriority(
                  "seabed",
                  clean.kind,
                );
                const { occMs, createdMs } = toTimeSortMeta(clean);
                await enqueueEntryForWorker(
                  {
                    id: clean.id,
                    sourceType: "seabed",
                    kind: clean.kind,
                    isSeabed: true,
                    bucket,
                    kindPriority,
                    occMs,
                    createdMs,
                    createdAt: clean.createdAt,
                    thingId: null,
                  },
                  blocks,
                  entryCandidateMask,
                );
              }
            } else {
              const preMatched = needsAsyncMatch
                ? await anyTextMatchesGrepAsync(
                    candidateStrings,
                    parsed,
                    yieldIfNeeded,
                  )
                : anyTextMatchesGrep(candidateStrings, parsed);
              if (preMatched) {
                const blocks = buildSeabedBlocks(clean, visibleAtts);
                const match = needsAsyncMatch
                  ? await matchBlocksToDescriptorAsync({
                      blocks,
                      parsed,
                      yieldIfNeeded,
                    })
                  : matchBlocksToDescriptor({ blocks, parsed });
                if (match) {
                  const { bucket, kindPriority } = grepKindBucketAndPriority(
                    "seabed",
                    clean.kind,
                  );
                  const { occMs, createdMs } = toTimeSortMeta(clean);
                  matchedCandidates.push({
                    id: clean.id,
                    sourceType: "seabed",
                    kind: clean.kind,
                    isSeabed: true,
                    bucket,
                    kindPriority,
                    matchedBranchMask: match.matchedBranchMask,
                    matchedBranchCount: match.matchedBranchCount,
                    totalMatchLines: match.totalMatchLines,
                    occMs,
                    createdMs,
                    createdAt: clean.createdAt,
                    thingId: null,
                    top2LineDescriptors: match.top2LineDescriptors,
                  });
                }
              }
            }

            await yieldIfNeeded();
          }
          if (useWorkerRegex) {
            await flushWorkerBatch();
          }
        }
        return true;
      };

      const receiptKindSet = new Set<RecordKind>(["receipt"]);
      const hasEmptyAllowedFilter =
        allowedEntrySet !== null && allowedEntrySet.size === 0;

      // Unified ordered ID scan & bounded chunked hydration for BOTH ordinary and `--about` scans
      // (guarantees identical tie-break ordering and bounded hydration under scan caps).
      if (!hasEmptyAllowedFilter) {
        let keepGoing = true;

        // Phase 1: Visible non-receipt conclusions & rules
        if (keepGoing && phase1Kinds.length > 0 && ctx.candidateLedgerIds.length > 0) {
          const phaseLimit = Math.max(1, maxScannedEntries - scannedEntries + 1);
          const ids = this.db.readTransaction(() =>
            this.db.listRecordIdsForScan({
              realmIds: ctx.candidateLedgerIds,
              kinds: phase1Kinds,
              includeSuperseded: includeHistory,
              since: sinceDisplay,
              until: untilDisplay,
              excludeSensitivities: ["secret"],
              ...(ctx.allowedEntryIds !== undefined
                ? { entryIds: ctx.allowedEntryIds }
                : {}),
              limit: phaseLimit,
            }),
          );
          for (let i = 0; keepGoing && i < ids.length; ) {
            await yieldIfNeeded();
            const step = Math.min(
              DB_SCAN_BATCH,
              Math.max(1, maxScannedEntries - scannedEntries + 1),
            );
            const chunk = ids.slice(i, i + step);
            i += chunk.length;
            const batch = this.db.readTransaction(() => {
              const fetched = this.db.getRecordsByIds(chunk);
              const byId = new Map<string, LedgerRecord>();
              for (const r of fetched) byId.set(r.id, r);
              const ordered: LedgerRecord[] = [];
              for (const id of chunk) {
                const r = byId.get(id);
                if (r) ordered.push(r);
              }
              return ordered;
            });
            const visible = batch.filter((r) =>
              isVisibleGrepRecord(r, phase1KindSet),
            );
            keepGoing = await processVisibleRecords(visible);
          }
        }

        // Phase 2: Visible receipt records
        if (keepGoing && wantReceipts && ctx.candidateLedgerIds.length > 0) {
          const phaseLimit = Math.max(1, maxScannedEntries - scannedEntries + 1);
          const ids = this.db.readTransaction(() =>
            this.db.listRecordIdsForScan({
              realmIds: ctx.candidateLedgerIds,
              kinds: ["receipt"],
              includeSuperseded: includeHistory,
              since: sinceDisplay,
              until: untilDisplay,
              excludeSensitivities: ["secret"],
              ...(ctx.allowedEntryIds !== undefined
                ? { entryIds: ctx.allowedEntryIds }
                : {}),
              limit: phaseLimit,
            }),
          );
          for (let i = 0; keepGoing && i < ids.length; ) {
            await yieldIfNeeded();
            const step = Math.min(
              DB_SCAN_BATCH,
              Math.max(1, maxScannedEntries - scannedEntries + 1),
            );
            const chunk = ids.slice(i, i + step);
            i += chunk.length;
            const batch = this.db.readTransaction(() => {
              const fetched = this.db.getRecordsByIds(chunk);
              const byId = new Map<string, LedgerRecord>();
              for (const r of fetched) byId.set(r.id, r);
              const ordered: LedgerRecord[] = [];
              for (const id of chunk) {
                const r = byId.get(id);
                if (r) ordered.push(r);
              }
              return ordered;
            });
            const visible = batch.filter((r) =>
              isVisibleGrepRecord(r, receiptKindSet),
            );
            keepGoing = await processVisibleRecords(visible);
          }
        }

        // Phase 3: Visible seabed entries
        if (keepGoing && wantSeabed && ctx.candidateSeabedIds.length > 0) {
          const phaseLimit = Math.max(1, maxScannedEntries - scannedEntries + 1);
          const ids = this.db.readTransaction(() =>
            this.db.listSeabedIdsForScan({
              realmIds: ctx.candidateSeabedIds,
              kinds: seabedKinds.length > 0 ? seabedKinds : undefined,
              includeArchived: includeHistory,
              since: sinceDisplay,
              until: untilDisplay,
              excludeSensitivities: ["secret"],
              ...(ctx.allowedEntryIds !== undefined
                ? { entryIds: ctx.allowedEntryIds }
                : {}),
              limit: phaseLimit,
            }),
          );
          for (let i = 0; keepGoing && i < ids.length; ) {
            await yieldIfNeeded();
            const step = Math.min(
              DB_SCAN_BATCH,
              Math.max(1, maxScannedEntries - scannedEntries + 1),
            );
            const chunk = ids.slice(i, i + step);
            i += chunk.length;
            const batch = this.db.readTransaction(() => {
              const fetched = this.db.getSeabedEntriesByIds(chunk);
              const byId = new Map<string, SeabedEntry>();
              for (const s of fetched) byId.set(s.id, s);
              const ordered: SeabedEntry[] = [];
              for (const id of chunk) {
                const s = byId.get(id);
                if (s) ordered.push(s);
              }
              return ordered;
            });
            const visible = batch.filter((s) => isVisibleGrepSeabed(s));
            keepGoing = await processVisibleSeabed(visible);
          }
        }
      }

      if (useWorkerRegex) {
        await flushWorkerBatch();
      }

      assertNotAborted();

      // Full-scan sort & aggregates (countsByKind, totalMatched, hasSeabedMatch cover ALL hits, even off-page)
      matchedCandidates.sort((a, b) =>
        compareLightweightGrepCandidates(a, b, sort),
      );
      const totalMatched = matchedCandidates.length;
      const hasSeabedMatch = matchedCandidates.some((c) => c.isSeabed);

      let countsByKind: Record<string, number> | undefined;
      if (totalMatched > 0) {
        const rawCounts = new Map<string, number>();
        for (const c of matchedCandidates) {
          rawCounts.set(c.kind, (rawCounts.get(c.kind) ?? 0) + 1);
        }
        countsByKind = {};
        for (const k of Array.from(rawCounts.keys()).sort(compareByteOrder)) {
          countsByKind[k] = rawCounts.get(k)!;
        }
      }

      // Final-page secondary hydration (Option B): re-read ONLY final-page entries batch-by-batch
      // (<= 20 per batch, dynamically shrunk near the 48 KiB serialized-lines cap). Whenever a
      // batch contains descriptors needing slow NFKC offset mapping, exit the read transaction
      // cleanly, resolve them asynchronously outside SQLite with a per-attempt cache, and continue
      // without restarting from candidate 0. Re-verify S0 == S1 in every batch tx AND in the final
      // assembly transaction after all async slow mappings complete.
      const pageCandidates = matchedCandidates.slice(
        ctx.offset,
        ctx.offset + limit,
      );
      const allowedRecordKindSet = hasKindFilter
        ? new Set<RecordKind>(recordKinds)
        : null;

      const handleHydrationDrift = (): { needsRetry: true } => {
        if (parsedCursor !== null) {
          throw new MindError(
            "CONFLICT",
            `Cursor "${params.cursor}" is stale because the underlying index or visibility changed`,
            {
              reason: "cursor_stale",
              try: "Restart from page 1 without --cursor",
            },
          );
        }
        return { needsRetry: true };
      };

      const verifySnapshotInTx = ():
        | { needsRetry: true }
        | {
            needsRetry: false;
            after: ReturnType<typeof resolveGrepSnapshotContext>;
          } => {
        let after: ReturnType<typeof resolveGrepSnapshotContext>;
        try {
          after = resolveGrepSnapshotContext(true);
        } catch (err) {
          if (parsedCursor !== null) {
            throw new MindError(
              "CONFLICT",
              `Cursor "${params.cursor}" is stale because the underlying index or visibility changed`,
              {
                reason: "cursor_stale",
                try: "Restart from page 1 without --cursor",
              },
            );
          }
          throw err;
        }
        const scopeOrContentChanged =
          after.orgPolicy !== ctx.orgPolicy ||
          after.boundScope.policy !== ctx.boundScope.policy ||
          after.effectiveScope.policy !== ctx.effectiveScope.policy ||
          after.visibleTopologyHash !== ctx.visibleTopologyHash ||
          after.scopedRevLex !== ctx.scopedRevLex ||
          after.allowedEntryIdsHash !== ctx.allowedEntryIdsHash ||
          after.candidateLedgerIds.length !== ctx.candidateLedgerIds.length ||
          after.candidateSeabedIds.length !== ctx.candidateSeabedIds.length ||
          after.candidateLedgerIds.some(
            (id, idx) => id !== ctx.candidateLedgerIds[idx],
          ) ||
          after.candidateSeabedIds.some(
            (id, idx) => id !== ctx.candidateSeabedIds[idx],
          );
        if (scopeOrContentChanged) {
          return handleHydrationDrift();
        }
        return { needsRetry: false, after };
      };

      interface SlowDescriptorTask {
        cacheKey: string;
        desc: GrepLineDescriptor;
        cleanLine: string;
      }
      interface PreparedBatchCandidate {
        cand: LightweightGrepCandidate;
        itemShell: Omit<GrepItem, "lines">;
        blocks: GrepTextBlock[];
        readyLines?: GrepMatchLine[];
        slowTasks: SlowDescriptorTask[];
      }

      const slowSpanCache = new Map<
        string,
        { origStart: number; origEnd: number }
      >();

      const hydrateBatchInTx = (
        batchCands: readonly LightweightGrepCandidate[],
      ):
        | { needsRetry: true }
        | { needsRetry: false; prepared: PreparedBatchCandidate[] } =>
        this.db.readTransaction(() => {
          const snap = verifySnapshotInTx();
          if (snap.needsRetry) return { needsRetry: true };
          const after = snap.after;

          const afterLedgerSet = new Set(after.candidateLedgerIds);
          const afterSeabedSet = new Set(after.candidateSeabedIds);
          const afterAllowedSet =
            after.allowedEntryIds !== undefined
              ? new Set(after.allowedEntryIds)
              : null;

          const isStillVisibleRecord = (rec: LedgerRecord): boolean => {
            if (rec.orgId !== after.viewerRealm.orgId) return false;
            if (rec.redactedAt !== null) return false;
            if (rec.sensitivity === "secret") return false;
            if (!afterLedgerSet.has(rec.realmId)) return false;
            if (!after.vis.canSeeRecord(rec)) return false;
            const statusMeta = RECORD_STATUS_META[rec.status];
            if (!statusMeta.visibleInHistorySearch) return false;
            if (!includeHistory && !statusMeta.visibleInDefaultSearch) {
              return false;
            }
            if (allowedRecordKindSet && !allowedRecordKindSet.has(rec.kind)) {
              return false;
            }
            if (afterAllowedSet && !afterAllowedSet.has(rec.id)) return false;
            if (!matchesOccurredAtRange(rec.occurredAt)) return false;
            return true;
          };

          const isStillVisibleSeabed = (sea: SeabedEntry): boolean => {
            if (sea.orgId !== after.viewerRealm.orgId) return false;
            if (sea.redactedAt !== null) return false;
            if (sea.sensitivity === "secret") return false;
            if (!afterSeabedSet.has(sea.realmId)) return false;
            if (!after.vis.canSeeSeabed(sea)) return false;
            if (!includeHistory && sea.archivedAt !== null) return false;
            if (phase3KindSet && !phase3KindSet.has(sea.kind)) return false;
            if (afterAllowedSet && !afterAllowedSet.has(sea.id)) return false;
            if (!matchesOccurredAtRange(sea.occurredAt)) return false;
            return true;
          };

          const recIds: string[] = [];
          const seaIds: string[] = [];
          for (const c of batchCands) {
            if (c.sourceType === "record") recIds.push(c.id);
            else seaIds.push(c.id);
          }

          const recsById = new Map<string, LedgerRecord>();
          if (recIds.length > 0) {
            const fetchedRecs = this.db.getRecordsByIds(recIds);
            const refs = collectRecordRefsForPreload(fetchedRecs);
            if (refs.length > 0) after.vis.preloadRefVisibilityMeta(refs);
            for (const r of fetchedRecs) recsById.set(r.id, r);
          }

          const seasById = new Map<string, SeabedEntry>();
          if (seaIds.length > 0) {
            const fetchedSeas = this.db.getSeabedEntriesByIds(seaIds);
            const refs: string[] = [];
            for (const s of fetchedSeas) {
              if (s.sourceRef) refs.push(s.sourceRef);
              seasById.set(s.id, s);
            }
            if (refs.length > 0) after.vis.preloadRefVisibilityMeta(refs);
          }

          // Hydrate ONLY the exact attachment IDs referenced by `top2LineDescriptors`!
          const attMetaEntryIds = new Set<string>();
          const attMetaIds = new Set<string>();
          const attBodyEntryIds = new Set<string>();
          const attBodyIds = new Set<string>();

          for (const c of batchCands) {
            let hasAnyAtt = false;
            for (const d of c.top2LineDescriptors) {
              if (d.source === "attachment") {
                hasAnyAtt = true;
                break;
              }
            }
            if (!hasAnyAtt) continue;
            if (c.sourceType === "record") {
              const rec = recsById.get(c.id);
              if (
                !rec ||
                isMethodologyRule(rec) ||
                !isRecordEligibleForAttachments(
                  rec,
                  after.viewerRealm.orgId,
                  after.vis.canSeeRecord,
                )
              ) {
                return handleHydrationDrift();
              }
            } else {
              const sea = seasById.get(c.id);
              if (
                !sea ||
                !isSeabedEligibleForAttachments(
                  sea,
                  after.viewerRealm.orgId,
                  after.vis.canSeeSeabed,
                )
              ) {
                return handleHydrationDrift();
              }
            }
            for (const d of c.top2LineDescriptors) {
              if (d.source !== "attachment" || !d.attachmentId) continue;
              if (d.attachmentPart === "body") {
                attBodyEntryIds.add(c.id);
                attBodyIds.add(d.attachmentId);
              } else {
                attMetaEntryIds.add(c.id);
                attMetaIds.add(d.attachmentId);
              }
            }
          }

          // Avoid redundant meta fetch for attachments already scheduled for body fetch
          for (const bodyAttId of attBodyIds) {
            attMetaIds.delete(bodyAttId);
          }

          const attByEntryId = new Map<
            string,
            Map<string, EntryAttachmentRecord>
          >();
          const mergeFetchedAtts = (
            fetched: Map<string, EntryAttachmentRecord[]>,
          ): void => {
            for (const [eid, atts] of fetched) {
              let byAttId = attByEntryId.get(eid);
              if (!byAttId) {
                byAttId = new Map<string, EntryAttachmentRecord>();
                attByEntryId.set(eid, byAttId);
              }
              for (const b of atts) {
                if (
                  b.orgId === after.viewerRealm.orgId &&
                  b.redactedAt === null
                ) {
                  byAttId.set(b.id, b);
                }
              }
            }
          };

          if (attMetaEntryIds.size > 0 && attMetaIds.size > 0) {
            mergeFetchedAtts(
              this.db.listEntryBlobsByEntryIds(Array.from(attMetaEntryIds), {
                includeBodyText: false,
                attachmentIds: Array.from(attMetaIds),
              }),
            );
          }
          if (attBodyEntryIds.size > 0 && attBodyIds.size > 0) {
            mergeFetchedAtts(
              this.db.listEntryBlobsByEntryIds(Array.from(attBodyEntryIds), {
                includeBodyText: true,
                attachmentIds: Array.from(attBodyIds),
              }),
            );
          }

          const prepared: PreparedBatchCandidate[] = [];

          for (const cand of batchCands) {
            let blocks: GrepTextBlock[];
            let itemShell: Omit<GrepItem, "lines">;

            if (cand.sourceType === "record") {
              const rec = recsById.get(cand.id);
              if (!rec || !isStillVisibleRecord(rec)) {
                return handleHydrationDrift();
              }
              const clean = after.vis.sanitizeRecord(rec);
              const isMeth = isMethodologyRule(clean);
              const visibleAtts = !isMeth
                ? Array.from(attByEntryId.get(rec.id)?.values() ?? [])
                : [];
              blocks = buildRecordBlocks(
                clean,
                isMeth,
                !isMeth &&
                  clean.kind === "decision" &&
                  typeof clean.appliesWhen === "string" &&
                  clean.appliesWhen.length > 0
                  ? clean.appliesWhen
                  : null,
                !isMeth ? collectSanitizedPayloadStrings(clean.payload) : [],
                visibleAtts,
              );
              const guidanceKind = getRuleGuidanceKind(clean);
              itemShell = {
                id: clean.id,
                behaviorClass: isRuleAsset(clean) ? "rule" : "conclusion",
                sourceType: "record",
                kind: clean.kind,
                ...(clean.extKind ? { extKind: clean.extKind } : {}),
                ...(guidanceKind ? { guidanceKind } : {}),
                realmId: clean.realmId,
                realmPath: after.vis.getSanitizedRealmPath(clean.realmId),
                ...(after.archivedRealmIds.has(clean.realmId)
                  ? { realmArchived: true }
                  : {}),
                status: clean.status,
                title: sanitizeSingleLineControlChars(clean.title).trim(),
                authorId: clean.authorId,
                createdAt: clean.createdAt,
                occurredAt: clean.occurredAt,
                matchedPatterns: branchMaskToPatterns(
                  plan,
                  cand.matchedBranchMask,
                ),
                totalMatchLines: cand.totalMatchLines,
              };
            } else {
              const sea = seasById.get(cand.id);
              if (!sea || !isStillVisibleSeabed(sea)) {
                return handleHydrationDrift();
              }
              const clean = after.vis.sanitizeSeabed(sea);
              const visibleAtts = Array.from(
                attByEntryId.get(sea.id)?.values() ?? [],
              );
              blocks = buildSeabedBlocks(clean, visibleAtts);
              const fallbackTitle = `${clean.kind}${clean.topicId ? ` (${clean.topicId})` : ""}`;
              const title =
                sanitizeCompactTitle(clean.text, 64) ||
                sanitizeCompactTitle(fallbackTitle, 64) ||
                clean.kind;
              itemShell = {
                id: clean.id,
                behaviorClass: "raw",
                sourceType: "seabed",
                kind: clean.kind,
                realmId: clean.realmId,
                realmPath: after.vis.getSanitizedRealmPath(clean.realmId),
                ...(after.archivedRealmIds.has(clean.realmId)
                  ? { realmArchived: true }
                  : {}),
                status: clean.redactedAt
                  ? "retracted"
                  : clean.archivedAt
                    ? "archived"
                    : "evidence",
                title,
                authorId: clean.authorId,
                createdAt: clean.createdAt,
                occurredAt: clean.occurredAt,
                matchedPatterns: branchMaskToPatterns(
                  plan,
                  cand.matchedBranchMask,
                ),
                totalMatchLines: cand.totalMatchLines,
              };
            }

            if (cand.top2LineDescriptors.length === 0) {
              return handleHydrationDrift();
            }

            const slowTasks: SlowDescriptorTask[] = [];
            for (const desc of cand.top2LineDescriptors) {
              const blk = blocks.find(
                (b) =>
                  b.source === desc.source &&
                  b.attachmentId === desc.attachmentId &&
                  b.attachmentPart === desc.attachmentPart,
              );
              if (!blk) return handleHydrationDrift();
              const rawLine = blk.lines[desc.lineIndex];
              if (rawLine === undefined) return handleHydrationDrift();
              const cleanLine = HAS_GREP_LINE_CTRL_OR_TAB_RE.test(rawLine)
                ? sanitizeSingleLineControlChars(rawLine)
                : rawLine;
              if (
                desc.lineHash !== undefined &&
                computeGrepLineHash(cleanLine) !== desc.lineHash
              ) {
                return handleHydrationDrift();
              }
              if (
                desc.spanSpace === "nfkc" &&
                needsSlowNfkcSpanMap(cleanLine, desc.origEnd)
              ) {
                const cacheKey = `${desc.lineHash ?? computeGrepLineHash(cleanLine)}:${desc.origStart}:${desc.origEnd}`;
                const cached = slowSpanCache.get(cacheKey);
                if (cached) {
                  desc.origStart = cached.origStart;
                  desc.origEnd = cached.origEnd;
                  desc.spanSpace = "orig";
                } else {
                  slowTasks.push({ cacheKey, desc, cleanLine });
                }
              }
            }

            if (slowTasks.length === 0) {
              const readyLines: GrepMatchLine[] = [];
              for (const desc of cand.top2LineDescriptors) {
                const blk = blocks.find(
                  (b) =>
                    b.source === desc.source &&
                    b.attachmentId === desc.attachmentId &&
                    b.attachmentPart === desc.attachmentPart,
                );
                if (!blk) return handleHydrationDrift();
                const built = buildGrepMatchLineFromDescriptor({
                  block: blk,
                  desc,
                  plan,
                  context,
                });
                if (!built) return handleHydrationDrift();
                readyLines.push(built);
              }
              if (readyLines.length === 0) return handleHydrationDrift();
              prepared.push({
                cand,
                itemShell,
                blocks: [],
                readyLines,
                slowTasks: [],
              });
            } else {
              prepared.push({
                cand,
                itemShell,
                blocks,
                slowTasks,
              });
            }
          }

          return { needsRetry: false, prepared };
        });

      const HYDRATE_PAGE_BATCH_MAX = 20;
      const pageItems: GrepItem[] = [];
      const pageSelectedCandidates: Array<{
        id: string;
        sourceType: "record" | "seabed";
        realmId: string;
        realmPath: string;
        thingId: string | null;
      }> = [];
      let serializedLinesBytes = 0;
      let pageBudgetReached = false;
      let startIdx = 0;

      while (startIdx < pageCandidates.length && !pageBudgetReached) {
        assertNotAborted();
        let batchSize = HYDRATE_PAGE_BATCH_MAX;
        if (pageItems.length > 0) {
          const remainingBytes = Math.max(
            0,
            GREP_MAX_PAGE_BYTES - serializedLinesBytes,
          );
          const avgBytesPerItem = Math.max(
            64,
            Math.ceil(serializedLinesBytes / pageItems.length),
          );
          const estimatedFit = Math.max(
            1,
            Math.floor(remainingBytes / avgBytesPerItem) + 1,
          );
          batchSize = Math.min(HYDRATE_PAGE_BATCH_MAX, estimatedFit);
        }
        const batchCands = pageCandidates.slice(startIdx, startIdx + batchSize);
        startIdx += batchCands.length;

        const batchRes = hydrateBatchInTx(batchCands);
        if (batchRes.needsRetry) {
          return { needsRetry: true };
        }

        for (const prep of batchRes.prepared) {
          assertNotAborted();
          let lines: GrepMatchLine[];
          if (prep.readyLines) {
            lines = prep.readyLines;
          } else {
            for (const task of prep.slowTasks) {
              assertNotAborted();
              let resolved = slowSpanCache.get(task.cacheKey);
              if (!resolved) {
                resolved = await mapNfkcSpanToOrigAsync(
                  task.cleanLine,
                  task.desc.origStart,
                  task.desc.origEnd,
                  yieldIfNeeded,
                );
                slowSpanCache.set(task.cacheKey, resolved);
              }
              task.desc.origStart = resolved.origStart;
              task.desc.origEnd = resolved.origEnd;
              task.desc.spanSpace = "orig";
            }
            lines = [];
            for (const desc of prep.cand.top2LineDescriptors) {
              const blk = prep.blocks.find(
                (b) =>
                  b.source === desc.source &&
                  b.attachmentId === desc.attachmentId &&
                  b.attachmentPart === desc.attachmentPart,
              );
              if (!blk) {
                return handleHydrationDrift();
              }
              const built = buildGrepMatchLineFromDescriptor({
                block: blk,
                desc,
                plan,
                context,
              });
              if (!built) {
                return handleHydrationDrift();
              }
              lines.push(built);
            }
            if (lines.length === 0) {
              return handleHydrationDrift();
            }
          }

          const item: GrepItem = {
            ...prep.itemShell,
            lines,
          };
          const itemLinesBytes = Buffer.byteLength(
            JSON.stringify(item.lines),
            "utf8",
          );
          if (
            pageItems.length > 0 &&
            serializedLinesBytes + itemLinesBytes > GREP_MAX_PAGE_BYTES
          ) {
            pageBudgetReached = true;
            break;
          }
          pageItems.push(item);
          pageSelectedCandidates.push({
            id: item.id,
            sourceType: item.sourceType,
            realmId: item.realmId,
            realmPath: item.realmPath,
            thingId: prep.cand.thingId,
          });
          serializedLinesBytes += itemLinesBytes;
        }
      }

      assertNotAborted();

      // Final atomic S1 verification + cursor/guidance/aliasHints assembly after all async work
      return this.db.readTransaction((): {
        needsRetry: boolean;
        output?: GrepResult;
      } => {
        const snap = verifySnapshotInTx();
        if (snap.needsRetry) return { needsRetry: true };
        const after = snap.after;

        const omittedCount = Math.max(
          0,
          totalMatched - ctx.offset - pageItems.length,
        );
        const hasMore =
          pageItems.length > 0 && ctx.offset + pageItems.length < totalMatched;
        const nextCursor = hasMore
          ? encodeGrepCursor(
              ctx.offset + pageItems.length,
              computeGrepCursorTags({
                ...after.cursorScopeInput,
                offset: ctx.offset + pageItems.length,
                scopedRev: after.scopedRevLex,
                visibleTopologyHash: after.visibleTopologyHash,
                allowedEntryIdsHash: after.allowedEntryIdsHash,
              }).binding,
            )
          : null;

        const primaryGrepRealmId =
          after.aboutRealmId ?? after.targetRealm?.id ?? after.viewerRealm.id;
        const primaryGrepRealmPath =
          after.vis.getSanitizedRealmPath(primaryGrepRealmId);
        const grepPrimaryScope: GuidanceTargetScope = {
          realmId: primaryGrepRealmId,
          realmPath: primaryGrepRealmPath,
          ...(after.aboutPrimaryObj
            ? { primaryObject: after.aboutPrimaryObj }
            : {}),
        };
        const {
          scopes: grepAdditionalScopes,
          preloadedObjIdsByEntry: grepPreloadedObjIds,
          preloadedTagsByEntry: grepPreloadedTags,
        } = resolveRecordGovernanceScopes({
          db: this.db,
          orgId: after.viewerRealm.orgId,
          scope: after.effectiveScope,
          vis: after.vis,
          entries: pageSelectedCandidates,
        });
        const grepScopeLabel =
          after.aboutDisplay && after.inDisplay
            ? `${after.inDisplay} · ${after.aboutDisplay}`
            : after.aboutDisplay ?? after.inDisplay ?? primaryGrepRealmPath;
        const grepApplicableGuidance = collectApplicableGuidance({
          db: this.db,
          realms: after.realms,
          orgId: after.viewerRealm.orgId,
          scope: after.effectiveScope,
          vis: after.vis,
          primaryScope: grepPrimaryScope,
          additionalScopes: grepAdditionalScopes,
          scopeLabel: grepScopeLabel,
          maxBindingRules: MAX_GUIDANCE_BINDING_RULES,
          preloadedObjIdsByEntry: grepPreloadedObjIds,
          preloadedTagsByEntry: grepPreloadedTags,
        });

        const scanIncompleteReason: GrepResult["scanIncompleteReason"] =
          scanComplete
            ? undefined
            : scanCapReached && malformedPayloadCount > 0
              ? "cap_and_malformed_payload"
              : malformedPayloadCount > 0
                ? "malformed_payload"
                : "cap";

        // Non-expanding visible alias tip matcher strictly over AST-provable literal terms.
        const provableAliasLiterals = extractProvableLiteralsForAliasTip(plan);
        const grepAliasHints =
          provableAliasLiterals.length > 0
            ? matchVisibleObjectAliasesInPatterns({
                db: this.db,
                orgId: after.viewerRealm.orgId,
                readableLedgerIds: after.effectiveScope.readableLedgerIds,
                vis: after.vis,
                patterns: provableAliasLiterals,
              })
            : [];

        const output: GrepResult = {
          mode: "grep",
          dialect: parsed.dialect,
          pattern: parsed.raw,
          patterns: parsed.patterns,
          literal: parsed.literal,
          caseSensitive: parsed.caseSensitive,
          sort,
          ...(after.inDisplay ? { in: after.inDisplay } : {}),
          ...(after.inSelector ? { inSelector: after.inSelector } : {}),
          ...(after.aboutDisplay ? { about: after.aboutDisplay } : {}),
          ...(after.aboutSelector ? { aboutSelector: after.aboutSelector } : {}),
          ...(kindDisplay ? { kind: kindDisplay } : {}),
          ...(includeHistory ? { history: true } : {}),
          ...(explicitIncludeDescendantSeabed !== undefined
            ? { includeDescendantSeabed: explicitIncludeDescendantSeabed }
            : {}),
          ...(sinceDisplay ? { since: sinceDisplay } : {}),
          ...(untilDisplay ? { until: untilDisplay } : {}),
          context,
          limit,
          items: pageItems,
          totalMatched,
          omittedCount,
          ...(countsByKind ? { countsByKind } : {}),
          scannedEntries,
          scanComplete,
          ...(scanIncompleteReason ? { scanIncompleteReason } : {}),
          attachmentCoverage: "extracted-text-only",
          ...(grepAliasHints.length > 0 ? { aliasHints: grepAliasHints } : {}),
          nextCursor,
          ...(shouldAttachApplicableGuidance(grepApplicableGuidance)
            ? { applicableGuidance: grepApplicableGuidance }
            : {}),
          message: formatGrepMessage({
            totalMatched,
            scannedEntries,
            scanComplete,
            dialect: parsed.dialect,
            includeHistory,
            scanCapReached,
            malformedPayloadCount,
          }),
        };

        if (hasSeabedMatch) {
          markGrepResultHasSeabedMatch(output);
        }

        return { needsRetry: false, output };
      });
    };

    const retryBudget = params.driftRetryState ?? {
      retriesUsed: 0,
      maxRetries: 1,
    };
    const maxRetries = retryBudget.maxRetries ?? 1;
    let attempt = await runGrepAttempt();
    while (attempt.needsRetry && retryBudget.retriesUsed < maxRetries) {
      retryBudget.retriesUsed += 1;
      assertNotAborted();
      if (params.refreshScopeForRetry) {
        currentScopeCeiling = params.refreshScopeForRetry();
      }
      attempt = await runGrepAttempt();
    }
    if (!attempt.output) {
      throw new MindError(
        "CONFLICT",
        "Grep snapshot changed concurrently during read; please retry",
        { reason: "cursor_stale" },
      );
    }
    return attempt.output;
  }

  // ---- Settle / Compact (Deterministic Hard Facts + Cited Narrative) ----

  async settle(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    about?: string;
    layer: DistillationLayer;
    periodKey?: string;
    narrativeMd?: string;
    sourceIds?: string[];
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
  }): Promise<Distillation> {
    if (!VALID_DISTILLATION_LAYERS.has(params.layer)) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid distillation layer: "${String(params.layer)}"`,
      );
    }
    if (
      params.narrativeMd !== undefined &&
      params.narrativeMd.length > MAX_SETTLE_NARRATIVE_CHARS
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `narrativeMd exceeds maximum length of ${MAX_SETTLE_NARRATIVE_CHARS} characters (got ${params.narrativeMd.length})`,
      );
    }
    if (params.narrativeMd && params.narrativeMd.trim()) {
      assertNoAccidentalSecret({
        texts: [params.narrativeMd],
        sensitivity: "internal",
        surfaceHint:
          "Remove plaintext credentials before settling a distillation card.",
      });
    }

    if (params.layer === "card_object") {
      if (params.periodKey !== undefined && params.periodKey.trim() !== "") {
        throw new MindError(
          "INVALID_INPUT",
          "card_object does not accept --period / periodKey; the server sets periodKey to the target object's ID.",
        );
      }
      if (params.sourceIds !== undefined && params.sourceIds.length > 0) {
        throw new MindError(
          "INVALID_INPUT",
          "card_object does not accept caller-supplied --sources / sourceIds; the server computes sourceIds deterministically.",
        );
      }
      const aboutRaw = params.about?.trim() ?? "";
      if (!aboutRaw) {
        throw new MindError(
          "INVALID_INPUT",
          "card_object requires --about <objRef> pointing to a visible object.",
          { try: "meru-mind settle --layer card_object --about service:api --narrative \"...\"" },
        );
      }
      const parsedAbout = parseRefSyntax(aboutRaw);
      if (parsedAbout.kind !== "object") {
        throw new MindError(
          "INVALID_REF",
          `Invalid --about reference "${aboutRaw}": expected <kind>:<name>, /<realm>/<kind>:<name>, or obj_...`,
        );
      }

      return this.db.transaction(() => {
        const realms = this.db.listRealms();
        const mounts = this.db.listMounts();
        const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
        if (!viewerRealm) {
          throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
        }
        const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);

        const baseScope = resolveAccessScope({
          realms,
          mounts,
          viewerRealmId: viewerRealm.id,
          orgPolicy,
          includeDescendantSeabed: false,
        });
        const scope = params.scopeCeiling
          ? intersectAccessScopes(baseScope, params.scopeCeiling)
          : baseScope;

        const vis = this.buildVisibilityHelpers({
          realms,
          mounts,
          actor: params.actor,
          viewerRealmId: viewerRealm.id,
          scope,
          ledgerRealmIds: scope.readableLedgerIds,
          seabedRealmIds: scope.readableSeabedIds,
          includeDescendantSeabed: false,
        });

        const resolved = resolveUnifiedObjectRead({
          db: this.db,
          realms,
          orgId: viewerRealm.orgId,
          parsed: parsedAbout,
          scope,
          vis,
          verb: "show",
          allowEmpty: true,
        });
        if (!resolved.object) {
          throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
        }

        const targetRealmId = resolved.object.realmId;
        if (params.targetRealmId && params.targetRealmId !== targetRealmId) {
          throw new MindError(
            "INVALID_INPUT",
            `card_object must be settled in the target object's realm (${resolved.realmPath ?? targetRealmId}); omit --in or match the object's realm.`,
          );
        }

        assertWriteAccess({
          realms,
          mounts,
          actor: params.actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId,
          assetKind: "ledger",
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          category: "content",
        });

        const targetRealm = realms.find((r) => r.id === targetRealmId)!;
        const basisRealmIds = Array.from(new Set(scope.readableLedgerIds)).sort();
        const basisSet = new Set(basisRealmIds);

        const allVisibleObjects = vis.sanitizeObjects(
          this.db.listObjects({
            orgId: targetRealm.orgId,
            realmIds: scope.readableLedgerIds,
          }),
        );
        const cardEntryIds = collectObjectCardEntryIds({
          db: this.db,
          orgId: targetRealm.orgId,
          object: resolved.object,
          sanitizedVisibleObjects: allVisibleObjects,
          allowedRealmIds: basisSet,
        });

        const activeDecisions = collectActiveDecisionHeads({
          db: this.db,
          orgId: targetRealm.orgId,
          entryIds: cardEntryIds,
          vis,
          allowedRealmIds: basisSet,
        });
        const activeRules = collectObjectScopedRules({
          db: this.db,
          realms,
          orgId: targetRealm.orgId,
          object: resolved.object,
          objectKind: resolved.object.kind,
          objectName: resolved.object.name,
          scopedRealmId: targetRealmId,
          scope,
          vis,
          sanitizedVisibleObjects: allVisibleObjects,
          scopeSource: "object",
          allowedRealmIds: basisSet,
        });
        const allActiveFindings =
          cardEntryIds.length > 0
            ? this.db
                .getRecordsByIds(cardEntryIds)
                .filter(
                  (r) =>
                    r.orgId === targetRealm.orgId &&
                    r.kind === "finding" &&
                    r.status === "active" &&
                    r.supersededById === null &&
                    r.redactedAt === null &&
                    r.sensitivity !== "secret" &&
                    basisSet.has(r.realmId) &&
                    vis.canSeeRecord(r),
                )
                .sort(compareEntriesDesc)
            : [];
        const recentFindings = allActiveFindings.slice(0, 50);
        const activeFindingCountByRealm: Record<string, number> = {};
        for (const f of allActiveFindings) {
          activeFindingCountByRealm[f.realmId] =
            (activeFindingCountByRealm[f.realmId] ?? 0) + 1;
        }
        const activeFindingDigestByRealm =
          computeActiveFindingDigestByRealm(allActiveFindings);

        const activeDecisionIds = activeDecisions.map((r) => r.id);
        const activeRuleIds = activeRules.map((r) => r.id);
        const recentFindingIds = recentFindings.map((r) => r.id);

        // L6: enforce activeDecisionIds ∪ activeRuleIds ⊆ sourceIds; reject if > cap (NEVER silently truncate)
        const sourceIds = Array.from(
          new Set([...activeDecisionIds, ...activeRuleIds, ...recentFindingIds]),
        );
        if (sourceIds.length > MAX_CARD_OBJECT_SOURCES) {
          throw new MindError(
            "INVALID_INPUT",
            `card_object source count (${sourceIds.length}) exceeds maximum cap of ${MAX_CARD_OBJECT_SOURCES}; cannot truncate sourceIds without breaking L5/L6 invariants.`,
          );
        }

        const now = new Date().toISOString();
        const periodKey = resolved.object.id;
        // Persist strictly IDs (NEVER writer-view realm paths / canonicalRef) so mounted readers
        // can never discover hidden ancestor slugs or sibling same-name object existence.
        const hardFacts: Record<string, unknown> = {
          realmId: targetRealmId,
          layer: "card_object",
          periodKey,
          objectId: resolved.object.id,
          activeDecisionIds,
          activeRuleIds,
          recentFindingIds,
          activeFindingCountByRealm,
          activeFindingDigestByRealm,
          basisRealmIds,
          settledBy: params.actor.id,
          computedAt: now,
        };

        const bareObjectLabel = `${resolved.object.kind}:${resolved.object.name}`;
        const defaultNarrative = [
          `Object summary (${bareObjectLabel}):`,
          `- Active decisions: ${activeDecisionIds.length}`,
          `- Scoped rules: ${activeRuleIds.length}`,
          `- Recent findings: ${recentFindingIds.length}`,
        ].join("\n");

        const distillation: Distillation = {
          id: makeId("dist"),
          realmId: targetRealmId,
          layer: "card_object",
          periodKey,
          status: "active",
          hardFacts,
          narrativeMd: params.narrativeMd?.trim() || defaultNarrative,
          sourceIds,
          createdAt: now,
        };

        this.db.insertDistillation(distillation);
        this.db.supersedeActiveDistillations(
          targetRealmId,
          "card_object",
          periodKey,
          distillation.id,
        );

        // Fable R2 #6: Do NOT index card_object into fts_items or vec_pending!
        this.db.appendChangeLog({
          orgId: targetRealm.orgId,
          realmId: distillation.realmId,
          entityType: "distillation",
          entityId: distillation.id,
          op: "settle",
          actorId: params.actor.id,
          createdAt: now,
        });

        return vis.sanitizeDistillation(distillation);
      });
    }

    const periodKey = (params.periodKey ?? "").trim();
    if (!periodKey) {
      throw new MindError("INVALID_INPUT", "periodKey cannot be empty");
    }
    const targetRealmId = params.targetRealmId ?? params.viewerRealmId;

    return this.db.transaction(() => {
      const realms = this.db.listRealms();
      const mounts = this.db.listMounts();
      const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
      const orgPolicy = this.getOrgPolicy(viewerRealm?.orgId);

      assertWriteAccess({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: params.viewerRealmId,
        targetRealmId,
        assetKind: "ledger",
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        category: "content",
      });

      const targetRealm = realms.find((r) => r.id === targetRealmId)!;

      // Compute deterministic hard facts purely from non-secret, non-confidential canonical truth
      // so confidential record authors/counts never leak implicitly into exportSlice or Pulse when
      // a card cites only internal/public sources.
      const hardFactsExcludedSensitivities: Sensitivity[] = [
        "secret",
        "confidential",
      ];
      const countsByKind = this.db.countRecordsByKind({
        realmIds: [targetRealmId],
        includeSuperseded: false,
        excludeSensitivities: hardFactsExcludedSensitivities,
      });
      const activeRecords = this.db.listRecords({
        realmIds: [targetRealmId],
        includeSuperseded: false,
        excludeSensitivities: hardFactsExcludedSensitivities,
        limit: 1000,
      });
      const recentSeabed = this.db.listSeabedEntries({
        realmIds: [targetRealmId],
        excludeSensitivities: hardFactsExcludedSensitivities,
        limit: 500,
      });

      const authors = new Set<string>();
      for (const rec of activeRecords.items) {
        authors.add(rec.authorId);
      }
      for (const sea of recentSeabed.items) {
        authors.add(sea.authorId);
      }

      const activeDecisionIds = activeRecords.items
        .filter((r) => r.kind === "decision")
        .map((r) => r.id);
      const activeRuleIds = activeRecords.items
        .filter((r) => isBindingRule(r))
        .map((r) => r.id);
      const activeThingIds = activeRecords.items
        .filter((r) => r.kind === "thing")
        .map((r) => r.id);

      // Validate caller-supplied sourceIds or collect canonical defaults
      const baseSettleScope = resolveAccessScope({
        realms,
        mounts,
        viewerRealmId: params.viewerRealmId,
        orgPolicy,
        includeDescendantSeabed: true,
      });
      const settleScope: AccessScope = params.scopeCeiling
        ? (() => {
            const ceilLedger = new Set(params.scopeCeiling.readableLedgerIds);
            const ceilDrive = new Set(params.scopeCeiling.readableDriveIds);
            const ceilSeabed = new Set(params.scopeCeiling.readableSeabedIds);
            const descendantSet = new Set(baseSettleScope.descendantIds);
            const intersected = intersectAccessScopes(
              baseSettleScope,
              params.scopeCeiling,
            );
            return {
              ...intersected,
              readableLedgerIds: baseSettleScope.readableLedgerIds.filter(
                (id) => ceilLedger.has(id),
              ),
              readableDriveIds: baseSettleScope.readableDriveIds.filter((id) =>
                ceilDrive.has(id),
              ),
              readableSeabedIds: baseSettleScope.readableSeabedIds.filter(
                (id) =>
                  ceilSeabed.has(id) ||
                  (descendantSet.has(id) && ceilLedger.has(id)),
              ),
            };
          })()
        : baseSettleScope;
      const settleVis = this.buildVisibilityHelpers({
        realms,
        mounts,
        actor: params.actor,
        viewerRealmId: params.viewerRealmId,
        scope: settleScope,
        ledgerRealmIds: settleScope.readableLedgerIds,
        seabedRealmIds: settleScope.readableSeabedIds,
        includeDescendantSeabed: true,
      });

      let sourceIds: string[];
      if (params.sourceIds && params.sourceIds.length > 0) {
        const normalizedSources: string[] = [];
        for (const rawSid of params.sourceIds) {
          if (typeof rawSid !== "string") {
            throw new MindError(
              "INVALID_INPUT",
              "sourceIds entries must be non-empty strings",
            );
          }
          const normSid = normalizeRefValue(rawSid);
          if (!normSid) {
            throw new MindError(
              "NOT_FOUND",
              `Entry not found in visible scope: ${rawSid}`,
            );
          }
          normalizedSources.push(normSid);
        }
        sourceIds = Array.from(new Set(normalizedSources));
        for (const sid of sourceIds) {
          const driveRef = parseDriveSourceRef(sid);
          if (driveRef) {
            const driveRealm = realms.find((r) => r.id === driveRef.realmId);
            if (
              !driveRealm ||
              driveRealm.orgId !== targetRealm.orgId ||
              !settleVis.canSeeDriveRealm(driveRef.realmId) ||
              !isDriveSourceRefExisting(this.db, driveRef, targetRealm.orgId)
            ) {
              throw new MindError(
                "NOT_FOUND",
                `Entry not found in visible scope: ${sid}`,
              );
            }
            continue;
          }
          const rec = this.db.getRecord(sid);
          if (rec) {
            if (
              rec.orgId !== targetRealm.orgId ||
              !settleVis.canSeeRecord(rec)
            ) {
              throw new MindError(
                "NOT_FOUND",
                `Entry not found in visible scope: ${sid}`,
              );
            }
            if (rec.sensitivity === "secret") {
              throw new MindError(
                "INVALID_INPUT",
                `Secret entry "${sid}" cannot be included in a searchable distillation`,
              );
            }
            if (rec.redactedAt !== null || rec.status === "retracted") {
              throw new MindError(
                "NOT_FOUND",
                `Entry not found in visible scope: ${sid}`,
              );
            }
            continue;
          }
          const sea = this.db.getSeabedEntry(sid);
          if (sea) {
            if (
              sea.orgId !== targetRealm.orgId ||
              !settleVis.canSeeSeabed(sea)
            ) {
              throw new MindError(
                "NOT_FOUND",
                `Entry not found in visible scope: ${sid}`,
              );
            }
            if (sea.sensitivity === "secret") {
              throw new MindError(
                "INVALID_INPUT",
                `Secret entry "${sid}" cannot be included in a searchable distillation`,
              );
            }
            if (sea.redactedAt !== null) {
              throw new MindError(
                "NOT_FOUND",
                `Entry not found in visible scope: ${sid}`,
              );
            }
            continue;
          }
          const nestedDist = this.db.getDistillation(sid);
          if (!nestedDist || !settleVis.canSeeDistillation(nestedDist)) {
            throw new MindError(
              "NOT_FOUND",
              `Entry not found in visible scope: ${sid}`,
            );
          }
        }
      } else {
        const defaultIds: string[] = [
          ...activeRecords.items.slice(0, 50).map((r) => r.id),
          ...recentSeabed.items.slice(0, 50).map((s) => s.id),
        ];
        // When caller settles a whole-realm summary without explicit sourceIds, track any
        // confidential active entries in sourceIds so sensitivity-restricted exports (exportSlice/Pulse)
        // still fail closed even though `hardFacts` itself never leaks confidential authors/counts.
        const allNonSecretRecs = this.db.listRecords({
          realmIds: [targetRealmId],
          includeSuperseded: false,
          excludeSensitivities: ["secret"],
          limit: 1000,
        }).items;
        const confRecs = allNonSecretRecs.filter(
          (r) => r.sensitivity === "confidential",
        );
        const allNonSecretSeas = this.db.listSeabedEntries({
          realmIds: [targetRealmId],
          excludeSensitivities: ["secret"],
          limit: 500,
        }).items;
        const confSeas = allNonSecretSeas.filter(
          (s) => s.sensitivity === "confidential",
        );
        for (const r of confRecs.slice(0, 50)) {
          defaultIds.push(r.id);
        }
        for (const s of confSeas.slice(0, 50)) {
          defaultIds.push(s.id);
        }
        sourceIds = Array.from(new Set(defaultIds));
      }

      const now = new Date().toISOString();
      const hardFacts: Record<string, unknown> = {
        realmId: targetRealmId,
        layer: params.layer,
        periodKey,
        activeRecordCount: activeRecords.total,
        seabedEntryCount: recentSeabed.total,
        countsByKind,
        activeDecisionIds,
        activeRuleIds,
        activeThingIds,
        participants: Array.from(authors).sort(),
        hardFactsExcludedSensitivities,
        settledBy: params.actor.id,
        computedAt: now,
      };

      const defaultNarrative = [
        `Realm snapshot (${params.layer} / ${periodKey}):`,
        `- Active things: ${activeThingIds.length}`,
        `- Active decisions: ${activeDecisionIds.length}${activeDecisionIds.length > 0 ? ` [${activeDecisionIds.slice(0, 5).join(", ")}]` : ""}`,
        `- Active rules: ${activeRuleIds.length}`,
        `- Seabed entries: ${recentSeabed.total}`,
      ].join("\n");

      const distillation: Distillation = {
        id: makeId("dist"),
        realmId: targetRealmId,
        layer: params.layer,
        periodKey,
        status: "active",
        hardFacts,
        narrativeMd: params.narrativeMd?.trim() || defaultNarrative,
        sourceIds,
        createdAt: now,
      };

      this.db.insertDistillation(distillation);
      this.db.supersedeActiveDistillations(
        targetRealmId,
        params.layer,
        periodKey,
        distillation.id,
      );

      const title = `${distillation.layer}:${distillation.periodKey}`;
      this.db.upsertFtsItem({
        itemId: distillation.id,
        orgId: targetRealm.orgId,
        sourceType: "distillation",
        realmId: distillation.realmId,
        status: distillation.status,
        kind: distillation.layer,
        occurredAt: distillation.createdAt,
        title,
        body: distillation.narrativeMd,
      });

      const indexText = `${title}\n${distillation.narrativeMd}`.trim();
      if (indexText) {
        // v0.5.5: pointer-only vec_pending row (syncEmbeddings hydrates text from canonical distillation)
        this.db.markVectorPending({
          itemId: distillation.id,
          sourceType: "distillation",
          orgId: targetRealm.orgId,
          realmId: distillation.realmId,
          status: distillation.status,
          text: "",
          queuedAt: now,
        });
      }

      this.db.appendChangeLog({
        orgId: targetRealm.orgId,
        realmId: distillation.realmId,
        entityType: "distillation",
        entityId: distillation.id,
        op: "settle",
        actorId: params.actor.id,
        createdAt: now,
      });

      return settleVis.sanitizeDistillation(distillation);
    });
  }

  // ---- Batch Embedding Sync (Off-Write-Path, Race-Safe 3-Point Recheck) ----

  async syncEmbeddings(options?: {
    batchSize?: number;
    maxItems?: number;
    retryFailed?: boolean;
  }): Promise<SyncEmbeddingsResult> {
    if (!this.db.vecEnabled || !this.embedder.configured) {
      const qSummary = this.db.getPendingVectorQueueSummary({
        maxAttempts: EMBED_MAX_RETRY_ATTEMPTS,
      });
      return {
        processed: 0,
        indexed: 0,
        skipped: 0,
        failed: 0,
        remaining: qSummary.remaining,
        retryableRemaining: qSummary.retryableRemaining,
        terminalFailed: qSummary.terminalFailed,
        nextRetryAt: qSummary.nextRetryAt,
      };
    }

    const batchSize = Math.max(1, Math.min(options?.batchSize ?? 64, 512));
    const maxItems = options?.maxItems ?? Number.POSITIVE_INFINITY;
    const model = this.embedder.modelId?.trim() || "default";
    let effectiveDims = this.embedder.dimensions;
    const syncStartedAtIso = new Date().toISOString();

    if (options?.retryFailed === true) {
      this.db.resetTerminalVecPending(EMBED_MAX_RETRY_ATTEMPTS);
    }

    // Automatically enqueue active eligible items missing vectors for (model, effectiveDims)
    // so switching embedding models or dimensions heals Doctor's coverage gap directly.
    this.db.enqueueMissingVectorsForModel(
      model,
      effectiveDims,
      syncStartedAtIso,
    );

    let processed = 0;
    let indexed = 0;
    let skipped = 0;
    let failed = 0;
    const seenItemIds = new Set<string>();

    const hydrateCanonicalEmbedText = (pending: {
      itemId: string;
      sourceType: "record" | "seabed" | "distillation";
      text: string;
    }): string | null => {
      if (pending.text && pending.text.trim()) {
        return pending.text;
      }
      if (pending.sourceType === "record") {
        const rec = this.db.getRecord(pending.itemId);
        if (
          !rec ||
          rec.redactedAt !== null ||
          rec.sensitivity === "secret" ||
          rec.status === "retracted"
        ) {
          return null;
        }
        const whenPrefix = rec.appliesWhen?.trim()
          ? `Applies when: ${rec.appliesWhen.trim()}\n`
          : "";
        const body = buildRecordFtsBody(rec.payload);
        const bodyWithAttachments = appendAttachmentText(
          body,
          this.db.listEntryBlobsByEntryId(rec.id),
        );
        return (
          `${rec.title}\n${whenPrefix}${bodyWithAttachments}`.trim() || null
        );
      }
      if (pending.sourceType === "seabed") {
        const sea = this.db.getSeabedEntry(pending.itemId);
        if (!sea || sea.redactedAt !== null || sea.sensitivity === "secret") {
          return null;
        }
        const textWithAttachments = appendAttachmentText(
          sea.text,
          this.db.listEntryBlobsByEntryId(sea.id),
        );
        return (
          `${sea.kind}:${sea.topicId ?? sea.realmId}\n${textWithAttachments}`.trim() ||
          null
        );
      }
      const dist = this.db.getDistillation(pending.itemId);
      if (
        !dist ||
        (dist.status as string) === "retracted" ||
        dist.layer === "card_object"
      ) {
        return null;
      }
      return (
        `${dist.layer}:${dist.periodKey}\n${dist.narrativeMd}`.trim() || null
      );
    };

    type ChunkEmbedOutcome =
      | { ok: true; vectors: Array<Float32Array | null> }
      | { ok: false; transient: true; message: string };

    const embedChunkSlice = async (
      slice: string[],
    ): Promise<ChunkEmbedOutcome> => {
      if (slice.length === 0) return { ok: true, vectors: [] };
      if (typeof this.embedder.embedBatch === "function") {
        try {
          const out = await this.embedder.embedBatch(slice, {
            purpose: "document",
          });
          if (!Array.isArray(out) || out.length !== slice.length) {
            return {
              ok: false,
              transient: true,
              message: `Embedding provider returned ${Array.isArray(out) ? out.length : "non-array"} vector(s) for ${slice.length} input(s)`,
            };
          }
          const vectors: Array<Float32Array | null> = [];
          for (let idx = 0; idx < slice.length; idx += 1) {
            const v = out[idx] ?? null;
            if (v !== null && effectiveDims > 0 && v.length !== effectiveDims) {
              return {
                ok: false,
                transient: true,
                message: `Embedding dimension mismatch: expected ${effectiveDims}, got ${v.length}`,
              };
            }
            vectors.push(v);
          }
          return { ok: true, vectors };
        } catch (err) {
          if (isEmbeddingTransientError(err)) {
            return {
              ok: false,
              transient: true,
              message: err instanceof Error ? err.message : String(err),
            };
          }
          if (slice.length > 1) {
            const mid = Math.ceil(slice.length / 2);
            const left = await embedChunkSlice(slice.slice(0, mid));
            if (!left.ok) return left;
            const right = await embedChunkSlice(slice.slice(mid));
            if (!right.ok) return right;
            return { ok: true, vectors: [...left.vectors, ...right.vectors] };
          }
          return { ok: true, vectors: [null] };
        }
      }
      if (this.embedder.isAvailable?.() === false) {
        return {
          ok: false,
          transient: true,
          message: "Embedding circuit breaker is open",
        };
      }
      const out: Array<Float32Array | null> = [];
      for (const text of slice) {
        try {
          const vec = await this.embedder.embed(text, { purpose: "document" });
          if (vec !== null && effectiveDims > 0 && vec.length !== effectiveDims) {
            return {
              ok: false,
              transient: true,
              message: `Embedding dimension mismatch: expected ${effectiveDims}, got ${vec.length}`,
            };
          }
          if (vec === null && this.embedder.isAvailable?.() === false) {
            return {
              ok: false,
              transient: true,
              message: "Embedding provider became unavailable",
            };
          }
          out.push(vec);
        } catch (err) {
          if (isEmbeddingTransientError(err)) {
            return {
              ok: false,
              transient: true,
              message: err instanceof Error ? err.message : String(err),
            };
          }
          out.push(null);
        }
      }
      return { ok: true, vectors: out };
    };

    let hitTransientOutage = false;

    while (processed < maxItems && !hitTransientOutage) {
      const limit = Math.min(batchSize, maxItems - processed);
      const rawBatch = this.db.listPendingVectors(limit, 0, {
        readyBeforeIso: syncStartedAtIso,
        maxAttempts: EMBED_MAX_RETRY_ATTEMPTS,
      });
      const batch = rawBatch.filter((item) => !seenItemIds.has(item.itemId));
      if (batch.length === 0) break;
      for (const item of batch) {
        seenItemIds.add(item.itemId);
      }

      const toEmbed: Array<{
        pending: (typeof batch)[number];
        chunks: string[];
        contentSha256: string;
        chunkOffset: number;
      }> = [];
      const dropItems: Array<{ itemId: string; pendingRowid?: number }> = [];
      const unchangedPending: Array<(typeof batch)[number]> = [];
      const flatChunkTexts: string[] = [];

      for (const item of batch) {
        const text = hydrateCanonicalEmbedText(item);
        if (!text) {
          dropItems.push({
            itemId: item.itemId,
            pendingRowid: item.pendingRowid,
          });
          continue;
        }
        const chunks = chunkTextForEmbedding(text);
        if (chunks.length === 0) {
          dropItems.push({
            itemId: item.itemId,
            pendingRowid: item.pendingRowid,
          });
          continue;
        }
        const contentSha256 = crypto
          .createHash("sha256")
          .update(chunks.join("\n\0\n"))
          .digest("hex");
        if (
          this.db.hasMatchingVectorChunks({
            itemId: item.itemId,
            model,
            dims: effectiveDims,
            contentSha256,
            chunkCount: chunks.length,
          })
        ) {
          unchangedPending.push(item);
          continue;
        }
        const chunkOffset = flatChunkTexts.length;
        for (const ch of chunks) {
          flatChunkTexts.push(ch);
        }
        toEmbed.push({ pending: item, chunks, contentSha256, chunkOffset });
      }

      if (dropItems.length > 0 || unchangedPending.length > 0) {
        this.db.transaction(() => {
          for (const drop of dropItems) {
            this.db.deletePendingVector(drop.itemId, drop.pendingRowid);
            processed += 1;
            skipped += 1;
          }
          for (const pending of unchangedPending) {
            const stillPending = this.db.getPendingVector(pending.itemId);
            if (
              stillPending &&
              (pending.pendingRowid === undefined ||
                stillPending.pendingRowid === pending.pendingRowid) &&
              stillPending.queuedAt === pending.queuedAt &&
              stillPending.text === pending.text
            ) {
              this.db.deletePendingVector(pending.itemId, pending.pendingRowid);
            }
            processed += 1;
            skipped += 1;
          }
        });
      }
      if (toEmbed.length === 0) {
        continue;
      }

      const allChunkVecs: Array<Float32Array | null> = [];
      let transientErrorAtChunkIdx: number | null = null;
      let transientErrorMessage = "";

      for (let s = 0; s < flatChunkTexts.length; s += batchSize) {
        const slice = flatChunkTexts.slice(s, s + batchSize);
        const outcome = await embedChunkSlice(slice);
        if (!outcome.ok) {
          transientErrorAtChunkIdx = s;
          transientErrorMessage = outcome.message;
          hitTransientOutage = true;
          break;
        }
        for (const v of outcome.vectors) {
          allChunkVecs.push(v);
        }
      }

      // Write back inside BEGIN IMMEDIATE with strict 3-point per-item recheck:
      // 1) vec_pending row still exists and was not re-queued
      // 2) canonical row still exists, not redacted, not secret, not retracted
      // 3) use live status from canonical row when writing vec_embeddings chunks, or record transient/input backoff
      let observedActualDims: number | null = null;
      this.db.transaction(() => {
        const writeNowIso = new Date().toISOString();
        let anyIndexedInTx = false;
        let indexedDims = effectiveDims;

        for (const entry of toEmbed) {
          const pending = entry.pending;
          processed += 1;

          const stillPending = this.db.getPendingVector(pending.itemId);
          if (
            !stillPending ||
            (pending.pendingRowid !== undefined &&
              stillPending.pendingRowid !== pending.pendingRowid) ||
            stillPending.queuedAt !== pending.queuedAt ||
            stillPending.text !== pending.text
          ) {
            skipped += 1;
            continue;
          }

          let liveStatus: string | null = null;
          let liveRealmId: string | null = null;

          if (pending.sourceType === "record") {
            const rec = this.db.getRecord(pending.itemId);
            if (
              !rec ||
              rec.redactedAt !== null ||
              rec.sensitivity === "secret" ||
              rec.status === "retracted"
            ) {
              this.db.deletePendingVector(pending.itemId, pending.pendingRowid);
              skipped += 1;
              continue;
            }
            liveStatus = rec.status;
            liveRealmId = rec.realmId;
          } else if (pending.sourceType === "seabed") {
            const sea = this.db.getSeabedEntry(pending.itemId);
            if (
              !sea ||
              sea.redactedAt !== null ||
              sea.sensitivity === "secret"
            ) {
              this.db.deletePendingVector(pending.itemId, pending.pendingRowid);
              skipped += 1;
              continue;
            }
            liveStatus = sea.archivedAt !== null ? "archived" : "evidence";
            liveRealmId = sea.realmId;
          } else {
            const dist = this.db.getDistillation(pending.itemId);
            if (
              !dist ||
              (dist.status as string) === "retracted" ||
              dist.layer === "card_object"
            ) {
              this.db.deletePendingVector(pending.itemId, pending.pendingRowid);
              skipped += 1;
              continue;
            }
            liveStatus = dist.status;
            liveRealmId = dist.realmId;
          }

          const entryEndChunk = entry.chunkOffset + entry.chunks.length;
          if (
            transientErrorAtChunkIdx !== null &&
            entryEndChunk > transientErrorAtChunkIdx
          ) {
            // Transient outage: schedule exponential retry_after WITHOUT incrementing terminal `attempts`!
            const prevTransient = parseTransientBackoffCount(
              stillPending.lastError,
            );
            const nextTransient = prevTransient + 1;
            const backoffMs =
              EMBED_TRANSIENT_BACKOFF_MS[
                Math.min(
                  nextTransient - 1,
                  EMBED_TRANSIENT_BACKOFF_MS.length - 1,
                )
              ]!;
            const retryAfter = new Date(Date.now() + backoffMs).toISOString();
            this.db.recordPendingVectorFailure({
              itemId: pending.itemId,
              lastError: `transient:${nextTransient}:${transientErrorMessage || "embedding_transient_error"}`,
              retryAfter,
              incrementAttempts: false,
            });
            failed += 1;
            continue;
          }

          const itemVecs: Float32Array[] = [];
          let chunkFailed = false;
          for (let ci = 0; ci < entry.chunks.length; ci += 1) {
            const v = allChunkVecs[entry.chunkOffset + ci] ?? null;
            if (!v || v.length <= 0) {
              chunkFailed = true;
              break;
            }
            itemVecs.push(v);
          }

          if (chunkFailed) {
            const nextAttempt = (stillPending.attempts ?? 0) + 1;
            const backoffMs =
              EMBED_RETRY_BACKOFF_MS[
                Math.min(nextAttempt - 1, EMBED_RETRY_BACKOFF_MS.length - 1)
              ]!;
            const retryAfter =
              nextAttempt < EMBED_MAX_RETRY_ATTEMPTS
                ? new Date(Date.now() + backoffMs).toISOString()
                : null;
            this.db.recordPendingVectorFailure({
              itemId: pending.itemId,
              lastError: "input_error:embedding_failed",
              retryAfter,
              incrementAttempts: true,
            });
            failed += 1;
            continue;
          }

          if (pending.pendingRowid !== undefined) {
            const committed = this.db.completePendingVector({
              itemId: pending.itemId,
              sourceType: pending.sourceType,
              realmId: liveRealmId,
              status: liveStatus,
              embeddings: itemVecs,
              model,
              contentSha256: entry.contentSha256,
              indexedAt: writeNowIso,
              expectedPendingRowid: pending.pendingRowid,
            });
            if (!committed) {
              skipped += 1;
              continue;
            }
          } else {
            for (let ci = 0; ci < itemVecs.length; ci += 1) {
              this.db.upsertVectorItem({
                itemId: pending.itemId,
                sourceType: pending.sourceType,
                realmId: liveRealmId,
                status: liveStatus,
                embedding: itemVecs[ci]!,
                chunkNo: ci,
                model,
                contentSha256: entry.contentSha256,
                replaceExistingChunks: ci === 0,
                indexedAt: writeNowIso,
              });
            }
          }
          indexedDims = itemVecs[0]!.length;
          observedActualDims = indexedDims;
          anyIndexedInTx = true;
          indexed += 1;
        }

        if (anyIndexedInTx) {
          this.db.setMeta(
            "vec_profile",
            JSON.stringify({
              model,
              dimensions: indexedDims,
              updatedAt: writeNowIso,
            }),
          );
        }
      });

      // If the embedder produced a different output dimension than initially expected,
      // re-enqueue any remaining items whose stored dimensions do not match `observedActualDims`.
      if (
        observedActualDims !== null &&
        observedActualDims > 0 &&
        observedActualDims !== effectiveDims
      ) {
        effectiveDims = observedActualDims;
        this.db.enqueueMissingVectorsForModel(
          model,
          effectiveDims,
          syncStartedAtIso,
        );
      }
    }

    const qSummary = this.db.getPendingVectorQueueSummary({
      maxAttempts: EMBED_MAX_RETRY_ATTEMPTS,
    });
    return {
      processed,
      indexed,
      skipped,
      failed,
      remaining: qSummary.remaining,
      retryableRemaining: qSummary.retryableRemaining,
      terminalFailed: qSummary.terminalFailed,
      nextRetryAt: qSummary.nextRetryAt,
    };
  }

  // ---- Change Log Helpers ----

  listChangeLog(params?: {
    orgId?: string;
    realmIds?: string[];
    sinceSeq?: number;
    limit?: number;
    includeSecret?: boolean;
  }): { generation: number; entries: ChangeLogEntry[] } {
    return this.db.listChangeLog(params);
  }

  resetChangeLog(): { generation: number; clearedCount: number } {
    return this.db.resetChangeLog();
  }

  // ---- Rebuild (Destroy & Reconstruct Derived Indexes + Drive; Preserves change_log & generation) ----

  async rebuild(options?: { restoreDrive?: boolean }): Promise<RebuildResult> {
    // Stream verified missing local attachment body_text extractions one entry at a time
    // into a private 0600 temp JSONL file on disk (O(1) RAM regardless of attachment count),
    // then replay synchronously in 64 KiB chunks INSIDE the single rebuild SQLite transaction.
    const stagedDisk =
      this.attachmentStorage?.kind === "local"
        ? await this.scanAndStageMissingAttachmentBodyTextsToDisk()
        : null;

    let ftsIndexed = 0;
    let distillationsVerified = 0;
    const distillationMismatches: string[] = [];

    try {
      this.db.transaction(() => {
        if (stagedDisk !== null) {
          const decoder = new StringDecoder("utf8");
          const chunkBuf = Buffer.allocUnsafe(65536);
          let fileOffset = 0;
          let carry = "";

          const applyStagedLine = (rawLine: string): void => {
            if (!rawLine) return;
            const parsed = JSON.parse(rawLine) as {
              entryId: string;
              blobId: string;
              bytes: number;
              sha256: string;
              bodyText: string;
            };
            const didUpdate = this.db.updateEntryBlobBodyTextVerified({
              blobId: parsed.blobId,
              entryId: parsed.entryId,
              expectedBytes: parsed.bytes,
              expectedSha256: parsed.sha256,
              bodyText: parsed.bodyText,
              requireBodyTextNull: true,
            });
            if (didUpdate) {
              this.db.deleteVectorItem(parsed.entryId);
            }
          };

          while (true) {
            const bytesRead = fs.readSync(
              stagedDisk.fd,
              chunkBuf,
              0,
              chunkBuf.length,
              fileOffset,
            );
            if (bytesRead <= 0) break;
            fileOffset += bytesRead;
            carry += decoder.write(chunkBuf.subarray(0, bytesRead));
            let nlIdx = carry.indexOf("\n");
            while (nlIdx !== -1) {
              const line = carry.slice(0, nlIdx);
              carry = carry.slice(nlIdx + 1);
              applyStagedLine(line);
              nlIdx = carry.indexOf("\n");
            }
          }
          carry += decoder.end();
          if (carry.length > 0) {
            applyStagedLine(carry);
          }
        }

        // Rebuild NEVER clears change_log or bumps change_log_generation.
        this.db.clearFtsIndex();
        this.db.clearVectorIndex();

      const now = new Date().toISOString();
      const BATCH = 500;
      const realmsById = new Map(
        this.db.listRealms().map((r) => [r.id, r]),
      );

      const indexOneSync = (item: {
        itemId: string;
        sourceType: "record" | "seabed" | "distillation";
        orgId: string;
        realmId: string;
        status: string;
        kind: string;
        occurredAt: string | null;
        title: string;
        body: string;
      }) => {
        this.db.upsertFtsItem({
          itemId: item.itemId,
          orgId: item.orgId,
          sourceType: item.sourceType,
          realmId: item.realmId,
          status: item.status,
          kind: item.kind,
          occurredAt: item.occurredAt,
          title: item.title,
          body: item.body,
        });
        ftsIndexed += 1;
        const text = `${item.title}\n${item.body}`.trim();
        if (!text) return;
        // v0.5.5: pointer-only vec_pending row (zero duplicate body storage)
        this.db.markVectorPending({
          itemId: item.itemId,
          sourceType: item.sourceType,
          orgId: item.orgId,
          realmId: item.realmId,
          status: item.status,
          text: "",
          queuedAt: now,
        });
      };

      // 1) Stream seabed entries in keyset batches (zero full-table RAM spike)
      let lastSeaId = "";
      while (true) {
        const batch = this.db.listSeabedEntriesBatch(lastSeaId, BATCH);
        if (batch.length === 0) break;
        const liveSeaIds = batch
          .filter((s) => s.redactedAt === null && s.sensitivity !== "secret")
          .map((s) => s.id);
        const seaAttMap =
          liveSeaIds.length > 0
            ? this.db.listEntryBlobsByEntryIds(liveSeaIds)
            : new Map<string, EntryAttachmentRecord[]>();
        for (const s of batch) {
          if (s.redactedAt !== null || s.sensitivity === "secret") continue;
          const orgId = s.orgId || realmsById.get(s.realmId)?.orgId || "";
          indexOneSync({
            itemId: s.id,
            sourceType: "seabed",
            orgId,
            realmId: s.realmId,
            status: s.archivedAt !== null ? "archived" : "evidence",
            kind: s.kind,
            occurredAt: s.occurredAt,
            title: `${s.kind}:${s.topicId ?? s.realmId}`,
            body: appendAttachmentText(s.text, seaAttMap.get(s.id) ?? []),
          });
        }
        lastSeaId = batch[batch.length - 1]!.id;
        if (batch.length < BATCH) break;
      }

      // 2) Stream records in keyset batches using shared buildRecordFtsBody
      let lastRecId = "";
      while (true) {
        const batch = this.db.listRecordsBatch(lastRecId, BATCH);
        if (batch.length === 0) break;
        const liveRecIds = batch
          .filter(
            (r) =>
              r.redactedAt === null &&
              r.sensitivity !== "secret" &&
              r.status !== "retracted",
          )
          .map((r) => r.id);
        const recAttMap =
          liveRecIds.length > 0
            ? this.db.listEntryBlobsByEntryIds(liveRecIds)
            : new Map<string, EntryAttachmentRecord[]>();
        for (const r of batch) {
          if (
            r.redactedAt !== null ||
            r.sensitivity === "secret" ||
            r.status === "retracted"
          ) {
            continue;
          }
          const orgId = r.orgId || realmsById.get(r.realmId)?.orgId || "";
          const payloadText = appendAttachmentText(
            buildRecordFtsBody(r.payload),
            recAttMap.get(r.id) ?? [],
          );
          indexOneSync({
            itemId: r.id,
            sourceType: "record",
            orgId,
            realmId: r.realmId,
            status: r.status,
            kind: r.kind,
            occurredAt: r.occurredAt,
            title: r.title,
            body: payloadText,
          });
        }
        lastRecId = batch[batch.length - 1]!.id;
        if (batch.length < BATCH) break;
      }

      // 3) Verify distillations against lightweight ID-only canonical set (zero payload materialization)
      const existingIds = this.db.listAllCanonicalIds();
      let lastDistId = "";
      while (true) {
        const batch = this.db.listDistillationsBatch(lastDistId, BATCH);
        if (batch.length === 0) break;
        distillationsVerified += batch.length;
        for (const d of batch) {
          const missing = d.sourceIds.filter((id) => {
            const normId = normalizeRefValue(id);
            if (!normId) return true;
            if (existingIds.has(normId)) return false;
            const driveRef = parseDriveSourceRef(normId);
            if (driveRef) {
              return !isDriveSourceRefExisting(this.db, driveRef);
            }
            return true;
          });
          if (missing.length > 0) {
            distillationMismatches.push(
              `${d.id}: missing sourceIds [${missing.join(", ")}]`,
            );
          }
          if ((d.status as string) === "retracted" || d.layer === "card_object") {
            continue;
          }
          const orgId = realmsById.get(d.realmId)?.orgId ?? "";
          indexOneSync({
            itemId: d.id,
            sourceType: "distillation",
            orgId,
            realmId: d.realmId,
            status: d.status,
            kind: d.layer,
            occurredAt: d.createdAt,
            title: `${d.layer}:${d.periodKey}`,
            body: d.narrativeMd,
          });
        }
        lastDistId = batch[batch.length - 1]!.id;
        if (batch.length < BATCH) break;
      }
      this.db.setMeta(META_KEY_FTS_BODY_VERSION, CURRENT_FTS_BODY_VERSION);
      });
    } finally {
      if (stagedDisk !== null) {
        try {
          fs.closeSync(stagedDisk.fd);
        } catch {
          // ignore close failure
        }
        if (stagedDisk.stagePath !== null) {
          try {
            fs.rmSync(stagedDisk.stagePath, { force: true });
          } catch {
            // ignore temp staging file cleanup failure
          }
        }
      }
    }

    const syncRes = await this.syncEmbeddings();

    // Restore DrivePort from canonical SQLite drive_files + BlobPort snapshots
    let driveFilesRestored = 0;
    if (options?.restoreDrive !== false) {
      const allRealms = this.db.listRealms().map((r) => r.id);
      const metas = this.db.listDriveFilesMeta(allRealms);
      const snapshots: Array<{ meta: (typeof metas)[number]; content: string }> =
        [];
      for (const meta of metas) {
        const content = this.blobs.getText(meta.sha256);
        if (content !== null) {
          snapshots.push({ meta, content });
        }
      }
      driveFilesRestored = await this.drive.restoreFromSnapshots(snapshots);
    }

    return {
      ftsIndexed,
      vectorsIndexed: syncRes.indexed,
      vectorsPending: syncRes.remaining,
      driveFilesRestored,
      distillationsVerified,
      distillationMismatches,
    };
  }
}
