import crypto from "node:crypto";
import {
  parseSearchQuery,
  type DateConcept,
  type SearchConcept,
} from "../adapters/sqlite-db.js";
import {
  buildDiacriticFoldMap,
  normalizePreservingFullwidthDelimiters,
  PASSAGE_SEAM_WORD_RE,
  type DiacriticFoldMap,
} from "../query/fts-query.js";
import {
  compareByteOrder,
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
  getRuleGuidanceKind,
  isBindingRule,
  isMethodologyRule,
  isObjectInactive,
  isRuleAsset,
  MindError,
  type AccessScope,
  type Actor,
  type ApplicableGuidance,
  type AttachmentPreviewMode,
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
  type RecallQuery,
  type RecallResult,
  type RebuildResult,
  type RecentProposalsBriefSection,
  type RecordKind,
  type ReferencingRecord,
  type RefStatus,
  type ReplayResult,
  type SeabedEntry,
  type SeabedKind,
  type SeabedScopeHint,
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
  type WhoamiResult,
} from "../types.js";
import {
  appendAttachmentText,
  findLexicalMatchedAttachments,
  OPAQUE_ATTACHMENT_NOT_FOUND,
  resolvePreviewMode,
  toAttachmentCard,
} from "./attachments.js";
import {
  getDescendantObjectIds,
  normalizeResourceTag,
  OPAQUE_ENTRY_NOT_FOUND,
  OPAQUE_OBJECT_NOT_FOUND,
  OPAQUE_REALM_NOT_FOUND,
  resolveVisibleRealm,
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
import { assertNoAccidentalSecret } from "./secret-guard.js";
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
  parseDriveSourceRef,
  type VisibilityHelpers,
} from "./visibility.js";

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

export function normalizeExactTitle(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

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

const NON_RULE_RECORD_KINDS: RecordKind[] = [
  "thing",
  "claim",
  "proposal",
  "verdict",
  "finding",
  "decision",
];

const VALID_RECORD_KINDS_SET = new Set<string>([
  "thing",
  "claim",
  "proposal",
  "verdict",
  "finding",
  "decision",
  "rule",
]);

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
  ) {}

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

  private filterDistillationsBySensitivity(
    dists: Distillation[],
    excludeSensitivities: Sensitivity[],
  ): Set<string> {
    const blocked = new Set<string>();
    if (dists.length === 0 || excludeSensitivities.length === 0) return blocked;
    const excluded = new Set(excludeSensitivities);
    const allSourceIds = collectDistillationRefsForPreload(dists);
    const uniqueIds = Array.from(new Set(allSourceIds));
    if (uniqueIds.length === 0) return blocked;

    const secretIds = new Set<string>();
    const recs = this.db.getRecordsByIds(uniqueIds);
    const foundRecIds = new Set<string>();
    for (const r of recs) {
      foundRecIds.add(r.id);
      if (excluded.has(r.sensitivity)) secretIds.add(r.id);
    }
    const remaining = uniqueIds.filter((id) => !foundRecIds.has(id));
    if (remaining.length > 0) {
      const seas = this.db.getSeabedEntriesByIds(remaining);
      for (const s of seas) {
        if (excluded.has(s.sensitivity)) secretIds.add(s.id);
      }
    }
    for (const d of dists) {
      if (collectDistillationRefsForPreload([d]).some((sid) => secretIds.has(sid))) {
        blocked.add(d.id);
      }
    }
    return blocked;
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
          kinds: NON_RULE_RECORD_KINDS,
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
    const blockedDistIds = this.filterDistillationsBySensitivity(
      Array.from(latestCardsMap.values()),
      excludeSensitivities,
    );
    const getSafeCard = (rid: string): Distillation | null => {
      const card = latestCardsMap.get(rid) ?? null;
      if (!card || blockedDistIds.has(card.id)) return null;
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
        const card = getSafeCard(aid);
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
        "Use show <id> for exact inspection, ls/tree for browsing, changes --since <seq> for updates, or search <query> for FTS5+vector search.",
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
    const includeDescendantSeabed = Boolean(query.includeDescendantSeabed);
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
      const contentChars =
        canonical.length > 0 ? canonical.length : clean.title.length;
      const guidanceKind = getRuleGuidanceKind(clean);
      const isMeth = isMethodologyRule(clean);
      // Anti-leak: NEVER expose methodology body text via search snippets — caller sees trigger title + `show <id>`.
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
        status: clean.redactedAt ? "retracted" : "evidence",
        title: `${clean.kind}${clean.topicId ? ` (${clean.topicId})` : ""}`,
        snippet,
        contentChars: clean.text.length,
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
      const clean = vis.sanitizeDistillation(dist);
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
        realmPath: vis.getSanitizedRealmPath(clean.realmId),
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
            const matched = findLexicalMatchedAttachments(
              preloaded.lexicalQuery,
              visibleBlobs,
              undefined,
              this.db.matchFtsTextsBatch || this.db.matchFtsTexts
                ? {
                    ...(this.db.matchFtsTextsBatch
                      ? {
                          matchFtsTextsBatch: (exprs, texts) =>
                            this.db.matchFtsTextsBatch!(exprs, texts),
                        }
                      : {}),
                    ...(this.db.matchFtsTexts
                      ? {
                          matchFtsTexts: (expr, texts) =>
                            this.db.matchFtsTexts!(expr, texts),
                        }
                      : {}),
                  }
                : undefined,
            );
            if (matched.length > 0) {
              it.matchedAttachments = matched;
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
      if (dist && vis.canSeeDistillation(dist)) {
        vis.preloadRefs(dist.sourceIds);
        let safeDist = dist;
        if (dist.layer === "card_object" && viewerRealm) {
          const targetObj = this.db.getObject(dist.periodKey);
          if (targetObj && targetObj.orgId === viewerRealm.orgId) {
            const allVisObjs = vis.sanitizeObjects(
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
    if (allowedEntrySet && allowedEntrySet.size === 0) {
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

    const parsedQuery = parseSearchQuery(query.query, { extractDates: true });
    const dateConcepts = parsedQuery.dateConcepts ?? [];
    const hasDates = dateConcepts.length > 0;
    const isPureDateQuery = hasDates && parsedQuery.concepts.length === 0;
    // Fixed offset-independent candidate window so cursor pagination traverses one deterministic
    // ranked snapshot with zero duplicates or skips between pages and single-shot queries.
    const candidateLimit = Math.max(SEARCH_CANDIDATE_POOL_CAP, limit);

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
    const hydratedAttachments = new Map<string, EntryAttachmentRecord[]>();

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
      ftsCapped =
        pass2Res.total > pass2Res.rows.length ||
        pass1Res.total > pass1Res.rows.length;

      // Authoritative supplement pool: when FTS was capped and caller did not pass an explicit
      // kind filter, run one bounded rule/decision pass with the same FTS expression so low-TF
      // normative rules/decisions are not truncated out before JS ranking (zero extra queries when uncapped).
      if (
        ftsCapped &&
        !query.recordKinds &&
        !query.seabedKinds &&
        ledgerRealmIds.length > 0
      ) {
        const pass1Capped = pass1Res.total > pass1Res.rows.length;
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
    }

    if (this.db.vecEnabled && this.embedder.configured) {
      const qVec = await this.embedder.embed(query.query);
      if (qVec) {
        vectorUsed = true;
        const ledgerVecRaw =
          ledgerRealmIds.length > 0
            ? this.db.searchVectors({
                embedding: qVec,
                realmIds: ledgerRealmIds,
                sourceTypes: ["record", "distillation"],
                includeSuperseded,
                limit: candidateLimit + 1,
              })
            : [];
        const seabedVecRaw =
          seabedRealmIds.length > 0
            ? this.db.searchVectors({
                embedding: qVec,
                realmIds: seabedRealmIds,
                sourceTypes: ["seabed"],
                includeSuperseded,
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
            ledgerVecRaw[candidateLimit]!.distance <= 1.25) ||
          (seabedVecRaw.length > candidateLimit &&
            seabedVecRaw[candidateLimit]!.distance <= 1.25)
        ) {
          vectorCapped = true;
        }
        for (const m of [...ledgerVec, ...seabedVec]) {
          // Filter out orthogonal/unrelated vectors (unit L2 distance >= 1.25 => cosine <= ~0.22)
          if (m.distance > 1.25) continue;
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
      if (attachmentCandIds.length > 0) {
        for (const [eid, atts] of this.db
          .listEntryBlobsByEntryIds(attachmentCandIds)
          .entries()) {
          hydratedAttachments.set(eid, atts);
        }
      }
    }

    type MatchSource = "pass1" | "pass2" | "vector" | "filter";
    interface RankedCandidate extends SearchRankingKeys {
      id: string;
      sourceType: "record" | "seabed" | "distillation";
      record?: LedgerRecord;
      seabed?: SeabedEntry;
      distillation?: Distillation;
      realmId: string;
      occurredAt: string | null;
      createdAt: string;
      matchedBy: Array<"filter" | "fts" | "vector">;
      matchSource: MatchSource;
      rawRelevance: number;
      objectIds: string[];
      bestPassage?: { text: string; start: number; end: number; totalLen: number };
    }

    const PASSAGE_WINDOW_CHARS = 2000;
    const PASSAGE_STRIDE_CHARS = 1000;
    const PASSAGE_DATE_LEFT_PAD = 8;

    const concepts = parsedQuery.concepts;
    const totalConceptCount = concepts.length + dateConcepts.length;
    const normalizedRawQuery = normalizeExactTitle(query.query);
    const conceptDf = new Int32Array(concepts.length);
    let ftsRejectedByJsCount = 0;
    let vectorOnlyHydratedCount = 0;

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
    }): RankedCandidate | null => {
      const p1 = pass1Map.get(params.id);
      const p2 = pass2Map.get(params.id);
      const vec = vecMap.get(params.id);
      const inDateWindow = dateWindowMap.has(params.id);
      const hasFts = Boolean(p1 || p2);
      const hasVector = Boolean(vec);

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
      let textTitleAllCovered = concepts.length > 0;
      for (const c of concepts) {
        const ev = c.evaluateText(titleForScore, titleLower);
        titleScores.push(ev.ratio);
        titleCovered.push(ev.covered);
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
      let dateSatisfiedCount = 0;
      let dateAllSatisfied = hasDates;
      let dateLiteralSatisfied = dateTitleLiteralHits.some(Boolean);
      let bestPassage:
        | { text: string; start: number; end: number; totalLen: number }
        | undefined;
      const matchedConceptFlags = new Uint8Array(concepts.length);

      const bodyLen = bodyForScore.length;
      if (bodyLen <= PASSAGE_WINDOW_CHARS) {
        const fullText = `${titleForScore}\n${bodyForScore}`;
        const fullLower = `${titleLower}\n${bodyLower}`;
        for (let i = 0; i < concepts.length; i += 1) {
          const c = concepts[i]!;
          const ev = c.evaluateText(fullText, fullLower);
          if (!ev.covered) {
            textFullAllCovered = false;
          } else {
            matchedConceptFlags[i] = 1;
          }
          scoreSum += ev.ratio;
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
        // For identifier concepts (`c.isIdentifier && c.matchRegex`), compute full-body verified match
        // spans ONCE on `bodyForScore` (zero seam-padding fabrication) and reuse those spans both to
        // seed candidate windows and to test window coverage.
        let baseTitleScoreSum = 0;
        let baseTitleCoveredCount = 0;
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
          titleScore: number;
          titleCovered: boolean;
          needsTitleUnion: boolean;
          identifierSpans?: TextSpan[];
        }> = [];
        for (let i = 0; i < concepts.length; i += 1) {
          const c = concepts[i]!;
          const ts = titleScores[i]!;
          const tc = titleCovered[i]!;
          if (ts >= 1.0) {
            // Only ratio === 1.0 guarantees no later body window can improve ratio or coverage.
            baseTitleScoreSum += ts;
            baseTitleCoveredCount += 1;
            matchedConceptFlags[i] = 1;
            continue;
          }
          let identifierSpans: TextSpan[] | undefined;
          if (c.isIdentifier && c.matchRegex) {
            identifierSpans = collectFullBodyIdentifierSpans(
              bodyForScore,
              c.matchRegex,
              getBodyFoldMap(),
            );
            if (identifierSpans.length === 0) {
              baseTitleScoreSum += ts;
              if (tc) {
                baseTitleCoveredCount += 1;
                matchedConceptFlags[i] = 1;
              } else {
                baseTitleLexAll = false;
              }
              continue;
            }
          } else if (hasDates && c.scoreText(bodyForScore, bodyLower) === 0) {
            // When activeBodyDates is empty, the branch-and-bound indexOf pass below
            // already discovers absent concepts in a single pass without scanning bodyLower twice.
            baseTitleScoreSum += ts;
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
            titleScore: ts,
            titleCovered: tc,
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
              // P2-1 + R2-4: pad 1 word-character on left/right ONLY when both sides of the
              // cut are word characters (e.g. "config|uration") so we never fabricate either a
              // false word boundary OR a standalone 1-char token (e.g. "magix| ").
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
            for (let k = 0; k < activeBodyConcepts.length; k += 1) {
              const ac = activeBodyConcepts[k]!;
              let s: number;
              let covered: boolean;
              if (ac.identifierSpans) {
                const hit = hasIdentifierSpanInWindow(
                  ac.identifierSpans,
                  start,
                  end,
                );
                s = hit ? 1.0 : ac.titleScore;
                covered = ac.titleCovered || hit;
              } else if (ac.needsTitleUnion) {
                const ev = ac.concept.evaluateText(winText, winLower);
                s = ev.ratio;
                covered = ev.covered;
              } else {
                const sliceEv = ac.concept.isCjk
                  ? ac.concept.evaluateText(slice, sliceLower)
                  : ac.concept.evaluateText(getBoundarySlice());
                s = Math.max(ac.titleScore, sliceEv.ratio);
                covered = ac.titleCovered || sliceEv.covered;
              }
              if (covered) {
                winLexCoveredCount += 1;
                winHitScratch[k] = 1;
              } else {
                winLexAll = false;
                winHitScratch[k] = 0;
              }
              winScoreSum += s;
            }

            let winDateCount = baseDateCount;
            let winDateAll = baseDateAll;
            if (activeBodyDates.length > 0) {
              // P2-2 + R2-2 + R4-1: preserve ANY year-prefix token ("YYYY年", "YYYY-", "YYYY/", "YYYY／", "YYYY.")
              // that ends at or straddles `start` (all 5 CJK cut points: 2025年|, 2025|年, 202|5年,
              // 20|25年, 2|025年, plus ASCII/fullwidth ISO cuts), without dragging a separate earlier date into `slice`.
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
            const winTotalScore = winScoreSum + winDateCount;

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
            // Exact branch-and-bound pre-filter: mark windows containing >=1 term per active concept
            // (using precomputed full-body spans for identifiers, or SIMD indexOf for other concepts),
            // then evaluate highest-hit buckets first.
            const winHits = new Uint16Array(numWindows);
            const winSeen = new Int32Array(numWindows).fill(-1);
            let maxHits = 0;
            for (let k = 0; k < activeBodyConcepts.length; k += 1) {
              const ac = activeBodyConcepts[k]!;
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
                    if (winSeen[w] !== k) {
                      winSeen[w] = k;
                      const nh = winHits[w]! + 1;
                      winHits[w] = nh;
                      if (nh > maxHits) maxHits = nh;
                    }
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
                    if (winSeen[w] !== k) {
                      winSeen[w] = k;
                      const nh = winHits[w]! + 1;
                      winHits[w] = nh;
                      if (nh > maxHits) maxHits = nh;
                    }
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

            if (maxHits === 0) {
              evaluateWindow(0);
            } else {
              for (let h = maxHits; h >= 1; h -= 1) {
                const upperScore = baseTitleScoreSum + h;
                if (
                  bestAllCovered === 1 &&
                  baseTitleCoveredCount + h < concepts.length
                ) {
                  break;
                }
                if (bestTotalScore > upperScore) break;
                if (
                  bestTotalScore === upperScore &&
                  (bestAllCovered === 1 ||
                    (baseTitleCoveredCount + h < concepts.length &&
                      bestLexCoveredCount > baseTitleCoveredCount + h))
                ) {
                  break;
                }
                let bucketSaturated = false;
                for (let w = 0; w < numWindows; w += 1) {
                  if (winHits[w] === h) {
                    evaluateWindow(w);
                    if (
                      bestTotalScore >= upperScore &&
                      bestLexCoveredCount >= baseTitleCoveredCount + h &&
                      (bestTotalScore > upperScore ||
                        bestLexCoveredCount > baseTitleCoveredCount + h ||
                        w * PASSAGE_STRIDE_CHARS >= bestStart)
                    ) {
                      bucketSaturated = true;
                      break;
                    }
                  }
                }
                if (bucketSaturated) break;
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
              text: passageSource.slice(bestStart, bestEnd),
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

      const dateSatisfied = dateSatisfiedCount > 0;
      const hasFilterDate = inDateWindow && dateSatisfied;
      const hasVerifiedFts = hasFts && (scoreSum > 0 || dateLiteralSatisfied);
      const hasLexicalOrDate = hasVerifiedFts || hasFilterDate;

      const matchedBy: Array<"filter" | "fts" | "vector"> = [];
      if (hasFilterDate) matchedBy.push("filter");
      if (hasVerifiedFts) matchedBy.push("fts");
      if (hasVector) matchedBy.push("vector");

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
        totalConceptCount > 0
          ? (scoreSum + dateSatisfiedCount) / totalConceptCount
          : 0;

      // Reject FTS false positives where JS lexical, identifier, or literal-date verification failed
      // (vector similarity or occurredAt-only overlap on mixed queries must never rescue an FTS-rejected mismatch).
      if (
        hasFts &&
        !hasVerifiedFts &&
        !hasFilterDate &&
        totalConceptCount > 0
      ) {
        ftsRejectedByJsCount += 1;
        return null;
      }

      // Also reject vector-only hits (e.g. beyond the FTS scan cap) when the text contains a
      // boundary-colliding super-identifier for any queried identifier (`agent-worker-bridge` for `agent-worker`).
      if (
        !hasFts &&
        hasVector &&
        !hasFilterDate &&
        totalConceptCount > 0 &&
        scoreSum === 0 &&
        !dateLiteralSatisfied &&
        parsedQuery.hasIdentifiers &&
        concepts.some(
          (c) =>
            c.isIdentifier &&
            Boolean(
              c.matchesUnbounded?.(titleForScore) ||
                c.matchesUnbounded?.(bodyForScore),
            ),
        )
      ) {
        return null;
      }

      // Compute coverageTier, coverageRatioBand, lexicalMatchFlag, titleAllCoveredFlag, and comparable matchSource/rawRelevance.
      // SQLite bm25() returns NEGATIVE numbers (more negative = more relevant), so positive magnitude = -rank.
      // Tier 4 is strictly reserved for active exact record title matches (normalized raw query === normalized record title);
      // superseded records and synthetic seabed/distillation titles stay in Tier 3 so superseded history never outranks active entries or raw evidence.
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
      let rawRelevance = vec ? vec.cosine : 0;

      const p1Magnitude = hasVerifiedFts && p1 ? Math.max(0, -p1.rank) : null;
      const p2Magnitude = hasVerifiedFts && p2 ? Math.max(0, -p2.rank) : null;

      if (hasLexicalOrDate && exactTitleMatch) {
        coverageTier = 4;
        coverageRatioBand = 10;
        lexicalMatchFlag = hasVerifiedFts ? 1 : 0;
        titleAllCoveredFlag = 0;
        if (p1Magnitude !== null) {
          matchSource = "pass1";
          rawRelevance = p1Magnitude;
        } else if (p2Magnitude !== null) {
          matchSource = "pass2";
          rawRelevance = p2Magnitude;
        } else {
          matchSource = "filter";
          rawRelevance = 0;
        }
      } else if (hasLexicalOrDate && (titleAllCovered || fullAllCovered)) {
        coverageTier = 3;
        coverageRatioBand = 10;
        lexicalMatchFlag = hasVerifiedFts ? 1 : 0;
        titleAllCoveredFlag = titleAllCovered ? 1 : 0;
        if (p1Magnitude !== null) {
          matchSource = "pass1";
          rawRelevance = p1Magnitude;
        } else if (p2Magnitude !== null) {
          matchSource = "pass2";
          rawRelevance = p2Magnitude;
        } else {
          matchSource = "filter";
          rawRelevance = 0;
        }
      } else if (hasLexicalOrDate && coverageRatio >= 0.5) {
        coverageTier = 2;
        coverageRatioBand = Math.round(coverageRatio * 10);
        lexicalMatchFlag = hasVerifiedFts ? 1 : 0;
        if (p2Magnitude !== null) {
          matchSource = "pass2";
          rawRelevance = p2Magnitude;
        } else if (p1Magnitude !== null) {
          matchSource = "pass1";
          rawRelevance = p1Magnitude;
        } else {
          matchSource = "filter";
          rawRelevance = 0;
        }
      } else if (hasVector && vec!.cosine >= 0.75) {
        // High-confidence semantic hit (pure vector-only or weak-lexical hybrid) placed in Tier 2
        coverageTier = 2;
        coverageRatioBand = vec!.cosine >= 0.85 ? 10 : 8;
        lexicalMatchFlag = hasVerifiedFts && coverageRatio > 0 ? 1 : 0;
        matchSource = "vector";
        rawRelevance = vec!.cosine;
      } else if (hasLexicalOrDate && coverageRatio > 0) {
        coverageTier = 1;
        coverageRatioBand = Math.round(coverageRatio * 10);
        lexicalMatchFlag = hasVerifiedFts ? 1 : 0;
        if (p2Magnitude !== null) {
          matchSource = "pass2";
          rawRelevance = p2Magnitude;
        } else if (p1Magnitude !== null) {
          matchSource = "pass1";
          rawRelevance = p1Magnitude;
        } else {
          matchSource = "filter";
          rawRelevance = 0;
        }
      } else if (hasVector) {
        coverageTier = 0;
        coverageRatioBand = 0;
        lexicalMatchFlag = 0;
        matchSource = "vector";
        rawRelevance = vec!.cosine;
      } else {
        return null;
      }

      let statusPriority = 2;
      if (params.status === "superseded") {
        statusPriority = 1;
      } else if (params.status === "retracted") {
        statusPriority = 0;
      } else if (params.sourceType === "seabed") {
        statusPriority = 2;
      } else {
        statusPriority = 3;
      }

      if (!hasFts && !hasFilterDate && hasVector) {
        vectorOnlyHydratedCount += 1;
      }

      // Accumulate pre-limit candidate-pool document frequencies for snippet tie-breaking
      for (let i = 0; i < concepts.length; i += 1) {
        if (matchedConceptFlags[i] === 1) {
          conceptDf[i] = conceptDf[i]! + 1;
        }
      }

      const dated = params.occurredAt !== null;
      const recKind = params.record?.kind;
      const recIsBindingRule = isBindingRule(params.record);
      const authorityBand =
        coverageTier === 4
          ? 0
          : recIsBindingRule
            ? 3
            : recKind === "decision" && dated
              ? 2
              : dated || params.sourceType !== "record"
                ? 1
                : 0;
      const authorityTier =
        coverageTier === 4
          ? 0
          : recIsBindingRule
            ? 5
            : recKind === "decision"
              ? 4
              : params.sourceType === "distillation"
                ? 3
                : recKind === "proposal" || recKind === "claim"
                  ? 1
                  : params.sourceType === "seabed"
                    ? 0
                    : 2;

      return {
        id: params.id,
        sourceType: params.sourceType,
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
    ): RankedCandidate | null => {
      if (allowedEntrySet && !allowedEntrySet.has(itemId)) {
        onReject();
        return null;
      }
      if (sourceType === "record") {
        const rec = recMap.get(itemId);
        if (!rec || rec.sensitivity === "secret" || !vis.canSeeRecord(rec)) {
          onReject();
          return null;
        }
        if (rec.status === "retracted" || rec.redactedAt !== null) {
          onReject();
          return null;
        }
        if (!includeSuperseded && rec.status !== "active") {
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

        const bodyText = appendAttachmentText(
          buildRecordFtsBody(rec.payload),
          attMap.get(rec.id) ?? [],
        );
        return evaluateCandidate({
          id: rec.id,
          sourceType: "record",
          record: rec,
          realmId: rec.realmId,
          status: rec.status,
          occurredAt: rec.occurredAt,
          createdAt: rec.createdAt,
          titleText: rec.title,
          bodyText,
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
          status: "evidence",
          occurredAt: sea.occurredAt,
          createdAt: sea.createdAt,
          titleText,
          bodyText: seabedBodyText,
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
      if (!dist || !vis.canSeeDistillation(dist)) {
        onReject();
        return null;
      }
      if (dist.status === "retracted" || dist.layer === "card_object") {
        onReject();
        return null;
      }
      if (!includeSuperseded && dist.status !== "active") {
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
      });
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
        if (batchAttIds.length > 0) {
          for (const [eid, atts] of this.db
            .listEntryBlobsByEntryIds(batchAttIds)
            .entries()) {
            hydratedAttachments.set(eid, atts);
          }
        }

        for (const row of chunk) {
          if (candidates.length >= recentVerifiedCap) {
            recentUnscannedSqlRemaining = true;
            break;
          }
          recentScannedSqlCount += 1;
          let preRejected = false;
          const cand = evaluateHydratedEntry(
            row.itemId,
            row.sourceType,
            batchRecMap,
            batchSeaMap,
            batchDistMap,
            hydratedAttachments,
            () => {
              preRejected = true;
            },
          );
          if (preRejected || !cand) {
            recentRejectedSqlCount += 1;
            continue;
          }
          const hasVerifiedLexOrDate =
            cand.matchedBy.includes("fts") || cand.matchedBy.includes("filter");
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
        if (recentUnscannedSqlRemaining) {
          break;
        }
      }
    } else {
      for (const [itemId, sourceType] of candidateSourceMap.entries()) {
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
          hydratedAttachments,
          () => {
            if (isSqlCountedCandidate) ftsRejectedByJsCount += 1;
          },
        );
        if (cand) candidates.push(cand);
      }
    }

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

    // Step B: Batch fetch objectIds + visible MindObjects for sibling ranking & page objectRefs (1-2 SQL queries)
    const entryCandidateIds = candidates
      .filter((c) => c.sourceType !== "distillation")
      .map((c) => c.id);
    const stepBObjMap = new Map<string, string[]>();
    const stepBVisibleObjById = new Map<string, MindObject>();
    if (entryCandidateIds.length > 0 && viewerRealm) {
      const objMap = this.db.listObjectIdsByEntryIds(
        viewerRealm.orgId,
        entryCandidateIds,
      );
      for (const [eid, oids] of objMap.entries()) {
        stepBObjMap.set(eid, oids);
      }
      const allObjIds = Array.from(
        new Set(Array.from(objMap.values()).flat()),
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
        const rawObjs = objMap.get(c.id) ?? [];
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

    // Always derive confirmed match & pagination counts strictly from JS-verified `candidates`
    // (never treating unscanned SQL prefilter rows beyond the scan cap as verified matches);
    // surface the unverified upper bound explicitly via `candidateBound` when capped.
    const recentResultsCapped =
      sort === "recent" && (ftsCapped || recentUnscannedSqlRemaining);
    const candidateBound =
      sort === "recent"
        ? recentResultsCapped
          ? Math.max(candidates.length, sqlTotal - recentRejectedSqlCount)
          : candidates.length
        : ftsCapped
          ? Math.max(
              candidates.length,
              sqlTotal + vectorOnlyHydratedCount - ftsRejectedByJsCount,
            )
          : candidates.length;
    const totalMatched = candidates.length;

    const pageCandidates = candidates.slice(offset, offset + limit);

    // Preload refs ONLY for the returned page (O(1) SQL queries)
    const pageRefs: string[] = [];
    for (const c of pageCandidates) {
      if (c.record) {
        collectRecordRefsForPreload([c.record], pageRefs);
      } else if (c.seabed) {
        if (c.seabed.sourceRef) pageRefs.push(c.seabed.sourceRef);
      } else if (c.distillation) {
        pageRefs.push(...c.distillation.sourceIds);
      }
    }
    vis.preloadRefs(pageRefs);

    const pageRecordsById = new Map<string, LedgerRecord>();
    const pageSeabedById = new Map<string, SeabedEntry>();
    for (const c of pageCandidates) {
      if (c.record) pageRecordsById.set(c.record.id, c.record);
      else if (c.seabed) pageSeabedById.set(c.seabed.id, c.seabed);
    }

    const page: RecallItem[] = annotateRecallPage(
      pageCandidates.map((c) => {
        const displayScore = computeRankedCandidateDisplayScore(c);
        if (c.record) {
          return toRecordItem(
            c.record,
            c.matchedBy,
            displayScore,
            concepts,
            c.bestPassage,
            conceptDf,
          );
        }
        if (c.seabed) {
          return toSeabedItem(
            c.seabed,
            c.matchedBy,
            displayScore,
            concepts,
            c.bestPassage,
            conceptDf,
          );
        }
        return toDistillationItem(
          c.distillation!,
          c.matchedBy,
          displayScore,
          concepts,
          c.bestPassage,
          conceptDf,
        );
      }),
      {
        objIdsByEntry: stepBObjMap,
        visibleObjById: stepBVisibleObjById,
        recordsById: pageRecordsById,
        seabedById: pageSeabedById,
        attachmentsByEntry: hydratedAttachments,
        lexicalQuery: query.query,
      },
    );

    const resultsCapped =
      sort === "recent"
        ? recentResultsCapped
        : vectorCapped ||
          candidates.length < totalMatched ||
          candidates.length < candidateBound;

    const message =
      sort === "recent"
        ? page.length > 0
          ? `Found ${totalMatched} matching item(s) (FTS5, sorted by recent${recentFilteredWeakCount > 0 ? `; ${recentFilteredWeakCount} weaker match(es) below coverage threshold excluded` : ""}).`
          : totalMatched > 0
            ? "No more results at this cursor."
            : resultsCapped
              ? `No verified lexical matches (coverageTier >= 2) within the ${recentScannedSqlCount} most recent scanned candidates (recent mode skips vector search${recentFilteredWeakCount > 0 ? `; ${recentFilteredWeakCount} weaker lexical match(es) filtered` : ""}). Drop --sort recent or refine query terms / add --since, --until, or --about.`
              : recentFilteredWeakCount > 0
                ? `No recent matches met the lexical coverage threshold (recent mode ranks verified lexical matches with coverageTier >= 2 and skips vector search; ${recentFilteredWeakCount} weaker match(es) were filtered). Drop --sort recent or refine query terms.`
                : `No verified lexical matches found in searched scope (recent mode ranks verified lexical matches with coverageTier >= 2 and skips vector search; drop --sort recent to include semantic matches${!includeSuperseded || !includeDescendantSeabed ? `, or check excluded flags: ${[!includeSuperseded ? "--history" : "", !includeDescendantSeabed ? "--include-descendant-seabed" : ""].filter(Boolean).join(", ")}` : ""}).`
        : page.length > 0
          ? `Found ${totalMatched} matching item(s)${vectorUsed ? " (FTS5 + vector hybrid)" : " (FTS5)"}.`
          : totalMatched > 0
            ? "No more results at this cursor."
            : resultsCapped
              ? formatEmptyRecallMessage({
                  includeSuperseded,
                  includeDescendantSeabed,
                  capped: true,
                })
              : emptyRecallMessage;

    return {
      result: {
        viewerRealmId: query.viewerRealmId,
        items: page,
        totalMatched,
        omittedCount: Math.max(0, totalMatched - offset - page.length),
        vectorUsed,
        ...(hasDates
          ? { interpretedDates: dateConcepts.map((d) => d.label) }
          : {}),
        ...(resultsCapped
          ? {
              resultsCapped: true,
              walkableCount: candidates.length,
              ...(!vectorCapped
                ? { candidateBound: Math.max(candidates.length, candidateBound) }
                : {}),
            }
          : {}),
        message,
      },
      hasMore: page.length > 0 && offset + page.length < candidates.length,
      ...(annotatedObjIdsByEntry
        ? { preloadedObjIdsByEntry: annotatedObjIdsByEntry }
        : {}),
      ...(annotatedVisibleObjects
        ? { preloadedSanitizedVisibleObjects: annotatedVisibleObjects }
        : {}),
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
          `Invalid kind filter "${k}". Allowed record kinds: decision, finding, claim, proposal, verdict, thing, rule; raw kinds: message, artifact, evidence, signal`,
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
            `ls --${mode} only allows everyday record kinds (decision, finding, claim, proposal, verdict); "${k}" is not allowed`,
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
      const file = await this.drive.readFile(
        parsedDrive.realmId,
        parsedDrive.relPath,
      );
      if (!file) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      return {
        kind: "drive",
        behaviorClass: "raw",
        file,
        realmPath: vis.getSanitizedRealmPath(parsedDrive.realmId),
      };
    }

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
        ...(seabedScopeHint ? { seabedScopeHint } : {}),
      };
    }

    const sea = this.db.getSeabedEntry(target);
    if (sea) {
      if (sea.orgId !== viewerRealm.orgId || !vis.canSeeSeabed(sea)) {
        // Dogfood (b): Only emit a descendant-seabed dive hint when:
        // 1. Caller did NOT already pass --include-descendant-seabed,
        // 2. Entry is in the same org, non-secret, and non-redacted,
        // 3. Entry's realm is ALREADY in the caller's readableLedgerIds (no new realm/sibling info!),
        // 4. Entry becomes readable under the principal's dive-enabled scope ceiling (never ledger-only mounts/ancestors).
        if (
          !params.includeDescendantSeabed &&
          sea.orgId === viewerRealm.orgId &&
          sea.sensitivity !== "secret" &&
          !(params.excludeSensitivities?.includes(sea.sensitivity) ?? false) &&
          sea.redactedAt === null &&
          readableLedgerSet.has(sea.realmId)
        ) {
          const diveBaseScope = resolveAccessScope({
            realms,
            mounts,
            viewerRealmId: viewerRealm.id,
            orgPolicy,
            includeDescendantSeabed: true,
          });
          const diveCeilingScope = params.scopeCeiling
            ? resolveAccessScope({
                realms,
                mounts,
                viewerRealmId: params.scopeCeiling.viewerRealmId,
                orgPolicy,
                includeDescendantSeabed: true,
              })
            : null;
          const effectiveDiveScope = diveCeilingScope
            ? intersectAccessScopes(diveBaseScope, diveCeilingScope)
            : diveBaseScope;
          const diveAccess = resolveAccess({
            realms,
            mounts,
            actor: params.actor,
            viewerRealmId: viewerRealm.id,
            targetRealmId: sea.realmId,
            assetKind: "seabed",
            explicitDescendantDive: true,
            orgPolicy,
          });
          if (
            effectiveDiveScope.readableSeabedIds.includes(sea.realmId) &&
            diveAccess !== "none"
          ) {
            throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND, {
              try: `meru-mind show ${sea.id} --include-descendant-seabed`,
            });
          }
        }
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      if (sea.sourceRef) vis.preloadRefs([sea.sourceRef]);
      const clean = vis.sanitizeSeabed(sea);
      const linked = resolveVisibleLinkedObjects(clean.id, clean.orgId);
      const seabedAttachments = isSeabedEligibleForAttachments(
        sea,
        viewerRealm.orgId,
        vis.canSeeSeabed,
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
      let referencedBy: ReferencingRecord[] | undefined;
      let referencedByTotal: number | undefined;
      if (params.includeEnrichment !== false && sea.sensitivity !== "secret") {
        const refExcludeSensitivities: Sensitivity[] = Array.from(
          new Set<Sensitivity>([
            "secret",
            ...(params.excludeSensitivities ?? []),
          ]),
        );
        const refExcludeSet = new Set<Sensitivity>(refExcludeSensitivities);
        const rawReferencing = this.db.findRecordsReferencingEntry({
          orgId: viewerRealm.orgId,
          targetId: sea.id,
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
        if (total > 0) {
          referencedBy = visibleRefs.slice(0, 20).map((r) => ({
            id: r.id,
            kind: r.kind,
            ...(r.extKind ? { extKind: r.extKind } : {}),
            title: r.title,
            status: r.status === "superseded" ? "superseded" : "active",
            realmPath: vis.getSanitizedRealmPath(r.realmId),
            occurredAt: r.occurredAt,
          }));
          referencedByTotal = total;
        }
      }
      return {
        kind: "seabed",
        behaviorClass: "raw",
        seabed: clean,
        realmPath: vis.getSanitizedRealmPath(clean.realmId),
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
        ...(unfiledMentions && unfiledMentions.approximate
          ? { unfiledMentionsApproximate: true }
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
      });
      if (!vis.canSeeDriveRealm(resolvedFile.realm.id)) {
        throw new MindError("NOT_FOUND", OPAQUE_FILE_NOT_FOUND);
      }
      const file = await this.drive.readFile(
        resolvedFile.realm.id,
        resolvedFile.relPath,
      );
      if (!file) {
        throw new MindError("NOT_FOUND", OPAQUE_FILE_NOT_FOUND);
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
        includeDescendantSeabed,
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
      includeDescendantSeabed,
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
        includeDescendantSeabed,
        scopeCeiling: scope,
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
    scopeCeiling?: AccessScope;
  }): Promise<SearchResult> {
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

    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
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
    const boundScope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    let effectiveScope = boundScope;
    let realmIdsFilter: string[] | undefined;
    let inDisplay: string | undefined;
    let inSelector: string | undefined;
    let searchTargetRealm: Realm | undefined;

    const rawIn = params.in?.trim() || undefined;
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
          includeDescendantSeabed,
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
      includeDescendantSeabed,
    });

    let allowedEntryIds: string[] | undefined;
    let aboutDisplay: string | undefined;
    let aboutSelector: string | undefined;
    let searchAboutPrimaryObj: GuidanceObjectRefTarget | undefined;
    let searchAboutRealmId: string | undefined;
    const rawAbout = params.about?.trim() || undefined;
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
          `Invalid kind filter "${k}". Allowed record kinds: decision, finding, claim, proposal, verdict, thing, rule; raw kinds: message, artifact, evidence, signal`,
        );
      }
    }

    const limit = Math.max(1, Math.min(params.limit ?? 10, 200));
    const kindDisplay = rawKinds.length > 0 ? rawKinds.join(",") : undefined;
    const sinceDisplay =
      params.since !== undefined ? params.since.trim() : undefined;
    const untilDisplay =
      params.until !== undefined ? params.until.trim() : undefined;
    const candidateFilterSet = realmIdsFilter ? new Set(realmIdsFilter) : null;
    const candidateLedgerIds = (
      candidateFilterSet
        ? effectiveScope.readableLedgerIds.filter((id) =>
            candidateFilterSet.has(id),
          )
        : effectiveScope.readableLedgerIds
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
      .slice()
      .sort(compareByteOrder);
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
            includeDescendantSeabed,
          })
        : null;
    const offset =
      sort === "recent"
        ? parseRecentCursor(params.cursor, recentCursorBinding!)
        : parseNumericCursor(params.cursor);

    const {
      result: recallRes,
      hasMore,
      preloadedObjIdsByEntry,
      preloadedSanitizedVisibleObjects,
    } = await this.recallInternal({
      actor: params.actor,
      viewerRealmId: viewerRealm.id,
      scopeCeiling: effectiveScope,
      realmIdsFilter,
      allowedEntryIds,
      query: queryText,
      sort,
      recordKinds: recordKinds.length > 0 ? recordKinds : undefined,
      seabedKinds: seabedKinds.length > 0 ? seabedKinds : undefined,
      since: sinceDisplay,
      until: untilDisplay,
      includeHistory: Boolean(params.history),
      includeDescendantSeabed,
      focusBoost: false,
      limit,
      offset,
    });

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
      searchAboutRealmId ?? searchTargetRealm?.id ?? viewerRealm.id;
    const primarySearchRealmPath = vis.getSanitizedRealmPath(primarySearchRealmId);
    const searchPrimaryScope: GuidanceTargetScope = {
      realmId: primarySearchRealmId,
      realmPath: primarySearchRealmPath,
      ...(searchAboutPrimaryObj ? { primaryObject: searchAboutPrimaryObj } : {}),
    };
    const {
      scopes: searchAdditionalScopes,
      preloadedObjIdsByEntry: searchPreloadedObjIds,
      preloadedTagsByEntry: searchPreloadedTags,
    } = resolveRecordGovernanceScopes({
      db: this.db,
      orgId: viewerRealm.orgId,
      scope: effectiveScope,
      vis,
      entries: recallRes.items.map((it) => ({
        sourceType: it.sourceType,
        id: it.id,
        realmId: it.realmId,
        realmPath: it.realmPath ?? vis.getSanitizedRealmPath(it.realmId),
      })),
      preloadedObjIdsByEntry,
    });
    const searchScopeLabel =
      aboutDisplay && inDisplay
        ? `${inDisplay} · ${aboutDisplay}`
        : aboutDisplay ?? inDisplay ?? primarySearchRealmPath;
    const searchApplicableGuidance = collectApplicableGuidance({
      db: this.db,
      realms,
      orgId: viewerRealm.orgId,
      scope: effectiveScope,
      vis,
      sanitizedVisibleObjects: preloadedSanitizedVisibleObjects,
      primaryScope: searchPrimaryScope,
      additionalScopes: searchAdditionalScopes,
      scopeLabel: searchScopeLabel,
      maxBindingRules: MAX_GUIDANCE_BINDING_RULES,
      preloadedObjIdsByEntry: searchPreloadedObjIds,
      preloadedTagsByEntry: searchPreloadedTags,
    });

    return {
      ...recallRes,
      query: queryText,
      ...(inDisplay ? { in: inDisplay } : {}),
      ...(inSelector ? { inSelector } : {}),
      ...(aboutDisplay ? { about: aboutDisplay } : {}),
      ...(aboutSelector ? { aboutSelector } : {}),
      ...(kindDisplay ? { kind: kindDisplay } : {}),
      ...(params.history ? { history: true } : {}),
      ...(includeDescendantSeabed ? { includeDescendantSeabed: true } : {}),
      ...(sinceDisplay ? { since: sinceDisplay } : {}),
      ...(untilDisplay ? { until: untilDisplay } : {}),
      ...(sort === "recent" ? { sort: "recent" as const } : {}),
      ...(params.limit !== undefined ? { limit } : {}),
      ...(scopeSummary ? { scopeSummary } : {}),
      nextCursor: hasMore
        ? sort === "recent"
          ? encodeRecentCursor(
              offset + recallRes.items.length,
              recentCursorBinding!,
            )
          : String(offset + recallRes.items.length)
        : null,
      ...(shouldAttachApplicableGuidance(searchApplicableGuidance)
        ? { applicableGuidance: searchApplicableGuidance }
        : {}),
    };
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
        const recentFindings =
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
                .slice(0, 50)
            : [];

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

      // Compute deterministic hard facts purely from canonical truth (excluding secret)
      const countsByKind = this.db.countRecordsByKind({
        realmIds: [targetRealmId],
        includeSuperseded: false,
        excludeSensitivities: ["secret"],
      });
      const activeRecords = this.db.listRecords({
        realmIds: [targetRealmId],
        includeSuperseded: false,
        excludeSensitivities: ["secret"],
        limit: 1000,
      });
      const recentSeabed = this.db.listSeabedEntries({
        realmIds: [targetRealmId],
        excludeSensitivities: ["secret"],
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
      let sourceIds: string[];
      if (params.sourceIds && params.sourceIds.length > 0) {
        sourceIds = Array.from(new Set(params.sourceIds));
        for (const sid of sourceIds) {
          const rec = this.db.getRecord(sid);
          const sea = rec ? null : this.db.getSeabedEntry(sid);
          const dist = rec || sea ? null : this.db.getDistillation(sid);
          const target = rec ?? sea ?? dist;
          const access = target
            ? resolveAccess({
                realms,
                mounts,
                actor: params.actor,
                viewerRealmId: params.viewerRealmId,
                targetRealmId: target.realmId,
                assetKind: sea ? "seabed" : "ledger",
                explicitDescendantDive: true,
                orgPolicy,
              })
            : "none";
          if (!target || access === "none") {
            throw new MindError(
              "NOT_FOUND",
              `Entry not found in visible scope: ${sid}`,
            );
          }
          if (
            (rec && rec.sensitivity === "secret") ||
            (sea && sea.sensitivity === "secret")
          ) {
            throw new MindError(
              "INVALID_INPUT",
              `Secret entry "${sid}" cannot be included in a searchable distillation`,
            );
          }
        }
      } else {
        sourceIds = [
          ...activeRecords.items.slice(0, 50).map((r) => r.id),
          ...recentSeabed.items.slice(0, 50).map((s) => s.id),
        ];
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

      return distillation;
    });
  }

  // ---- Batch Embedding Sync (Off-Write-Path, Race-Safe 3-Point Recheck) ----

  async syncEmbeddings(options?: {
    batchSize?: number;
    maxItems?: number;
  }): Promise<SyncEmbeddingsResult> {
    if (!this.db.vecEnabled || !this.embedder.configured) {
      return {
        processed: 0,
        indexed: 0,
        skipped: 0,
        failed: 0,
        remaining: this.db.countPendingVectors(),
      };
    }

    const batchSize = Math.max(1, Math.min(options?.batchSize ?? 64, 512));
    const maxItems = options?.maxItems ?? Number.POSITIVE_INFINITY;

    let processed = 0;
    let indexed = 0;
    let skipped = 0;
    let failed = 0;
    let failedOffset = 0;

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
        const body =
          typeof rec.payload.body === "string"
            ? rec.payload.body
            : typeof rec.payload.summary === "string"
              ? rec.payload.summary
              : JSON.stringify(rec.payload);
        const bodyWithAttachments = appendAttachmentText(
          body,
          this.db.listEntryBlobsByEntryId(rec.id),
        );
        return `${rec.title}\n${bodyWithAttachments}`.trim() || null;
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
      return `${dist.layer}:${dist.periodKey}\n${dist.narrativeMd}`.trim() || null;
    };

    while (processed < maxItems) {
      const limit = Math.min(batchSize, maxItems - processed);
      const batch = this.db.listPendingVectors(limit, failedOffset);
      if (batch.length === 0) break;

      const hydrated: Array<{ pending: (typeof batch)[number]; text: string }> = [];
      const dropIds: string[] = [];
      for (const item of batch) {
        const text = hydrateCanonicalEmbedText(item);
        if (!text) {
          dropIds.push(item.itemId);
        } else {
          hydrated.push({ pending: item, text });
        }
      }
      if (dropIds.length > 0) {
        this.db.transaction(() => {
          for (const id of dropIds) {
            this.db.deletePendingVector(id);
            processed += 1;
            skipped += 1;
          }
        });
      }
      if (hydrated.length === 0) {
        continue;
      }

      const texts = hydrated.map((h) => h.text);
      let vectors: Array<Float32Array | null>;
      if (typeof this.embedder.embedBatch === "function") {
        try {
          const out = await this.embedder.embedBatch(texts);
          vectors = hydrated.map((_, idx) => out[idx] ?? null);
        } catch {
          vectors = hydrated.map(() => null);
        }
      } else {
        vectors = await Promise.all(
          texts.map((t) => this.embedder.embed(t).catch(() => null)),
        );
      }

      // Write back inside BEGIN IMMEDIATE with strict 3-point per-item recheck:
      // 1) vec_pending row still exists
      // 2) canonical row still exists, not redacted, not secret, not retracted
      // 3) use live status from canonical row when writing vec_items, then delete vec_pending
      this.db.transaction(() => {
        for (let i = 0; i < hydrated.length; i += 1) {
          const pending = hydrated[i]!.pending;
          const vec = vectors[i] ?? null;
          processed += 1;

          const stillPending = this.db.getPendingVector(pending.itemId);
          if (
            !stillPending ||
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
              this.db.deletePendingVector(pending.itemId);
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
              this.db.deletePendingVector(pending.itemId);
              skipped += 1;
              continue;
            }
            liveStatus = "evidence";
            liveRealmId = sea.realmId;
          } else {
            const dist = this.db.getDistillation(pending.itemId);
            if (
              !dist ||
              (dist.status as string) === "retracted" ||
              dist.layer === "card_object"
            ) {
              this.db.deletePendingVector(pending.itemId);
              skipped += 1;
              continue;
            }
            liveStatus = dist.status;
            liveRealmId = dist.realmId;
          }

          if (!vec) {
            failed += 1;
            failedOffset += 1;
            continue;
          }

          this.db.upsertVectorItem({
            itemId: pending.itemId,
            sourceType: pending.sourceType,
            realmId: liveRealmId,
            status: liveStatus,
            embedding: vec,
          });
          indexed += 1;
        }
      });
    }

    return {
      processed,
      indexed,
      skipped,
      failed,
      remaining: this.db.countPendingVectors(),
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
    let ftsIndexed = 0;
    let distillationsVerified = 0;
    const distillationMismatches: string[] = [];

    this.db.transaction(() => {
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
            status: "evidence",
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
          const missing = d.sourceIds.filter((id) => !existingIds.has(id));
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
    });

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
