export type MindErrorCode =
  | "ACCESS_DENIED"
  | "RULE_REQUIRES_HUMAN"
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "CONFLICT"
  | "IDEMPOTENCY_MISMATCH"
  | "VERDICT_INVARIANT"
  | "FORBIDDEN_HOME_PATH"
  | "SLICE_VIOLATION"
  | "DRIVE_ERROR"
  | "UNKNOWN_COMMAND"
  | "UNKNOWN_FLAG"
  | "INVALID_REF"
  | "AMBIGUOUS_REF"
  | "NOT_LISTABLE"
  | "NOT_BOUND"
  | "UNAVAILABLE";

export type WireErrorCode =
  | "unknown_command"
  | "unknown_flag"
  | "invalid_ref"
  | "not_found"
  | "ambiguous_ref"
  | "not_listable"
  | "not_bound"
  | "forbidden"
  | "conflict"
  | "idempotency_mismatch"
  | "invalid_input";

export type SurfaceErrorCode = WireErrorCode | "unavailable";

export interface SurfaceErrorPayload {
  error: SurfaceErrorCode;
  message: string;
  candidates?: string[];
  try?: string;
  details?: Record<string, unknown>;
}

export class MindError extends Error {
  readonly code: MindErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: MindErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "MindError";
    this.code = code;
    this.details = details;
  }
}

export type ActorKind = "human" | "agent" | "system";

export type ActorRole = "admin" | "member";

export interface Actor {
  id: string;
  kind: ActorKind;
  /** Model family for agents (e.g., "claude", "gemini", "deepseek", "openai") */
  family?: string;
  /** Organization role ("admin" | "member") */
  role?: ActorRole;
  /** Optional user-editable display name (does not change actorId) */
  displayName?: string | null;
}

export interface ActorRecord {
  orgId: string;
  actorId: string;
  role: ActorRole;
  displayName: string | null;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export type OrgPolicy = "open" | "tree";

export type Sensitivity = "public" | "internal" | "confidential" | "secret";

export interface Organization {
  id: string;
  name: string;
  isPersonalRoot: boolean;
  policy: OrgPolicy;
  createdAt: string;
}

export interface Realm {
  id: string;
  orgId: string;
  parentId: string | null;
  slug: string;
  /** Hierarchical slash path, e.g. "/" or "/engineering/backend" */
  path: string;
  name: string;
  /** Optional single-line ownership boundary (what belongs here and what does not) */
  scope?: string | null;
  archivedAt: string | null;
  createdAt: string;
}

export interface RealmArchiveResult {
  realm: Realm;
  alreadyArchived: boolean;
  effectivelyArchived: boolean;
}

export interface RealmUnarchiveResult {
  realm: Realm;
  alreadyActive: boolean;
  effectivelyArchived: boolean;
  archivedAncestorPath?: string | null;
}

export interface MovedEntryItem {
  id: string;
  entityType: "record" | "seabed";
  fromRealmId: string;
  fromRealmPath: string;
  toRealmId: string;
  toRealmPath: string;
  chainExpanded?: boolean;
}

export interface MoveEntriesResult {
  targetRealmId: string;
  targetRealmPath: string;
  dryRun: boolean;
  moved: MovedEntryItem[];
  skippedAlreadyInTargetIds: string[];
}

export type MountScope = "all" | "ledger" | "drive";

export interface RealmMount {
  id: string;
  viewerRealmId: string;
  targetRealmId: string;
  scope: MountScope;
  mountedBy: string;
  createdAt: string;
}

export type AssetKind = "rule" | "ledger" | "drive" | "seabed";
export type AccessLevel = "none" | "read" | "write";
export type TokenWriteScope = "self" | "subtree";
export type WriteCategory = "content" | "admin";

export interface VisibleScope {
  orgId: string;
  viewerRealmId: string;
  ancestorIds: string[];
  descendantIds: string[];
  mountedLedgerIds: string[];
  mountedDriveIds: string[];
  mountedSeabedIds: string[];
  /** All realms whose ledger/rules/cards are readable from viewer */
  readableLedgerIds: string[];
  /** All realms whose drive files are readable from viewer */
  readableDriveIds: string[];
  /** Realms whose seabed entries are readable (descendants included only when explicit) */
  readableSeabedIds: string[];
}

export interface AccessScope extends VisibleScope {
  policy: OrgPolicy;
  /** Tree-scoped focus realms (viewer + ancestors + descendants + mounts) used for open-mode focus boost */
  focusRealmIds: string[];
}

export type SeabedKind = "message" | "artifact" | "evidence" | "signal";

export interface SeabedEntry {
  id: string;
  orgId: string;
  realmId: string;
  topicId: string | null;
  kind: SeabedKind;
  authorId: string;
  authorKind: ActorKind;
  authorFamily: string | null;
  text: string;
  blobSha256: string | null;
  sourceRef: string | null;
  metadata: Record<string, unknown>;
  occurredAt: string | null;
  originSessionId: string | null;
  /** Opaque org-scoped comparable session pseudonym (`sh_<32hex>`); omitted when absent. */
  originSessionHash?: string;
  sensitivity: Sensitivity;
  redactedAt: string | null;
  redactedBy: string | null;
  redactedReason: string | null;
  archivedAt: string | null;
  createdAt: string;
}

export type RecordKind =
  | "thing"
  | "claim"
  | "proposal"
  | "verdict"
  | "finding"
  | "receipt"
  | "decision"
  | "rule";

export type RecordStatus = "active" | "superseded" | "retired" | "retracted";

export type BehaviorClass = "rule" | "conclusion" | "raw";

export {
  RECORD_STATUS_META,
  RECORD_KIND_META,
  ALL_RECORD_KINDS,
  ALL_RECORD_KINDS_SET,
  NON_RULE_RECORD_KINDS,
  NON_RULE_RECORD_KINDS_SET,
  EVERYDAY_WRITABLE_RECORD_KINDS,
  EVERYDAY_WRITABLE_RECORD_KINDS_SET,
  BRIEF_RECENT_CONCLUSION_KINDS,
  ALL_RECORD_STATUSES,
  ALL_RECORD_STATUSES_SET,
  HISTORY_VISIBLE_RECORD_STATUSES,
  REVERSE_REF_ACTIVE_RECORD_STATUSES,
  REVERSE_REF_HISTORY_RECORD_STATUSES,
  isValidRecordKind,
  isValidRecordStatus,
  getRecordStatusMeta,
  getRecordKindMeta,
  type RecordStatusMeta,
  type RecordKindMeta,
} from "./record-semantics.js";

import type {
  HiddenRuleContentCode,
  HiddenRuleContentWarning,
  MethodologySectionId,
  MethodologyStructureAnalysis,
  RuleGuidanceKind,
  RuleLimits,
  RuleSubtype,
} from "./rule-semantics.js";
export {
  RULE_SUBTYPE_METHODOLOGY,
  BINDING_RULE_TITLE_ADVISORY_CHARS,
  BINDING_RULE_TITLE_MAX_CHARS,
  BINDING_RULE_BODY_ADVISORY_CHARS,
  BINDING_RULE_BODY_MAX_CHARS,
  METHODOLOGY_TITLE_ADVISORY_CHARS,
  METHODOLOGY_TITLE_MAX_CHARS,
  METHODOLOGY_BODY_ADVISORY_CHARS,
  METHODOLOGY_BODY_MAX_CHARS,
  ROOT_UNBOUND_RULE_ADVISORY_LIMIT,
  RULE_REALM_OWN_LIMIT,
  RULE_EFFECTIVE_BUDGET_LIMIT,
  RULE_TITLE_CODE_POINTS_LIMIT,
  MAX_GUIDANCE_BINDING_RULES,
  isRuleAsset,
  isBindingRule,
  isMethodologyRule,
  isRuleGuidanceKindMethodology,
  isMethodologyTitleTriggerable,
  getRuleGuidanceKind,
  getRuleLimits,
  analyzeMethodologyStructure,
  detectHiddenRuleContent,
  type RuleSubtype,
  type RuleGuidanceKind,
  type RuleKindCarrier,
  type RuleSubtypeCarrier,
  type MethodologySectionId,
  type MethodologyStructureAnalysis,
  type HiddenRuleContentCode,
  type HiddenRuleContentWarning,
  type RuleLimits,
} from "./rule-semantics.js";

export type ObjectState = "active" | "inactive";

/**
 * Single source of truth for object inactive semantics.
 * Active objects omit `state` (`undefined`) in persisted/serialized form.
 */
export function isObjectInactive(
  obj: Pick<MindObject, "state"> | null | undefined,
): boolean {
  return Boolean(obj?.state && obj.state !== "active");
}

export interface MindObject {
  id: string;
  orgId: string;
  parentObjectId: string | null;
  realmId: string;
  kind: string;
  name: string;
  /** Optional single-line human-authored scope (<= 280 chars). Omitted when null for v0.7.0 JSON parity. */
  scope?: string;
  /** Optional explicit aliases populated by tree({ includeObjects: true }) when non-empty. */
  aliases?: string[];
  createdAt: string;
  /** Omitted when active (byte-identical JSON when 0 inactive objects exist) */
  state?: ObjectState;
  stateLabel?: string | null;
  stateSince?: string | null;
  stateEvidenceId?: string | null;
}

export interface ObjectScopeSetResult {
  object: MindObject;
  previousScope: string | null;
}

export interface ObjectAlias {
  orgId: string;
  objectId: string;
  alias: string;
  aliasNorm: string;
  /** True when seeded from objects.name (cannot be deleted via --remove) */
  isName: boolean;
  /** True when explicitly added via object alias --add (also true when single-token name is opted in) */
  isExplicit: boolean;
}

export interface ObjectStateSetResult {
  object: MindObject;
  affected: {
    linked: number;
    mentions: number;
    mentionsApproximate?: boolean;
  };
  aliasHits: Record<string, number>;
}

export interface ObjectAliasUpdateResult {
  object: MindObject;
  aliases: string[];
  added: string[];
  removed: string[];
}

export interface ObjectCreateDrift {
  parentObjectId?: {
    existing: string | null;
    requested: string | null;
  };
  aliases?: {
    missing: string[];
  };
}

export interface CreateObjectInput {
  actor: Actor;
  viewerRealmId: string;
  targetRealmRef?: string;
  parentObjectId?: string | null;
  kind: string;
  name: string;
  id?: string;
  aliases?: string[];
  ifNotExists?: boolean;
  writeScope?: TokenWriteScope;
  scopeCeiling?: AccessScope;
}

export interface CreateObjectResult {
  object: MindObject;
  created: boolean;
  drift?: ObjectCreateDrift;
}

export interface EntryObjectLink {
  entryId: string;
  orgId: string;
  objectId: string;
}

export interface EntryExplicitNoneLink {
  entryId: string;
  orgId: string;
  objectId: null;
  explicitNone: true;
}

export type LinkObjectResult = EntryObjectLink | EntryExplicitNoneLink;

export interface ResourceTag {
  entryId: string;
  orgId: string;
  tag: string;
}

export interface ResourceTagSummary {
  tag: string;
  count: number;
}

export interface LedgerRecord {
  id: string;
  orgId: string;
  realmId: string;
  thingId: string | null;
  kind: RecordKind;
  extKind: string | null;
  status: RecordStatus;
  supersedesId: string | null;
  supersedesIds: string[];
  supersededById: string | null;
  /** Optional explicit applicability condition (`--when`); omitted when null. */
  appliesWhen?: string | null;
  /** Optional record ID that retired this record without replacing it; omitted when null. */
  retiredById?: string | null;
  authorId: string;
  authorKind: ActorKind;
  authorFamily: string | null;
  confirmedByHuman: boolean;
  /** True when the author (or admin via `object link <id> --to none`) explicitly declared this record has no object (omitted when false). */
  aboutExplicitNone?: boolean;
  title: string;
  payload: Record<string, unknown>;
  refs: string[];
  externalRef: string | null;
  sourceRef: string | null;
  occurredAt: string | null;
  originSessionId: string | null;
  /** Opaque org-scoped comparable session pseudonym (`sh_<32hex>`); omitted when absent. */
  originSessionHash?: string;
  sensitivity: Sensitivity;
  redactedAt: string | null;
  redactedBy: string | null;
  redactedReason: string | null;
  createdAt: string;
}

/** Pure-fact lifecycle status of a visible cited entry (non-active visible targets only). */
export type RefStatus =
  | {
      id: string;
      targetType: "record";
      status: "superseded" | "retired" | "retracted" | "redacted" | "missing";
      currentHeadId: string | null;
      retiredById?: string | null;
      orphanSuperseded?: true;
    }
  | {
      id: string;
      targetType: "seabed";
      status: "redacted" | "archived";
    };

/** Compact summary of a visible ledger record citing a target entry. */
export interface ReferencingRecord {
  id: string;
  kind: RecordKind;
  extKind?: string;
  title: string;
  status: "active" | "superseded" | "retired";
  realmPath: string;
  occurredAt: string | null;
}

/** Pure scope-derived disclosure when descendant seabed is excluded by default on a dive-eligible realm. */
export type SeabedScopeHint = "descendant_dive_available";

export type DistillationLayer =
  | "slice_shift"
  | "slice_day"
  | "slice_week"
  | "slice_month"
  | "card_realm"
  | "card_person"
  | "card_progress"
  | "card_object";

export interface Distillation {
  id: string;
  realmId: string;
  layer: DistillationLayer;
  periodKey: string;
  status: "active" | "superseded" | "retracted";
  /** Deterministic facts computed exclusively by system code */
  hardFacts: Record<string, unknown>;
  /** Narrative markdown with cited [id] references */
  narrativeMd: string;
  sourceIds: string[];
  createdAt: string;
}

export interface DriveFileMeta {
  realmId: string;
  relPath: string;
  sha256: string;
  version: number;
  updatedBy: string;
  updatedAt: string;
}

export interface DriveFileContent extends DriveFileMeta {
  content: string;
}

export interface LedgerRecordSummary {
  id: string;
  realmId: string;
  kind: RecordKind;
  status: RecordStatus;
  title: string;
  occurredAt: string | null;
  createdAt: string;
  authorId: string;
  authorKind: ActorKind;
  /** Opaque org-scoped session pseudonym (`sh_<32hex>`); omitted when unavailable or redacted. */
  originSessionHash?: string;
  sensitivity: Sensitivity;
  supersedesId: string | null;
  supersedesIds: string[];
  supersededById: string | null;
  /** Server-authoritative rule subtype classification when `kind` is a rule asset; omitted otherwise. */
  guidanceKind?: RuleGuidanceKind;
  /** Direct non-redacted attachment count visible to the current viewer; omitted when 0. */
  attachmentCount?: number;
}

export interface SupersedeChainResult {
  nodes: LedgerRecord[];
  currentHeadId: string | null;
  orphanSuperseded: boolean;
}

export interface ShowSupersedeChainResult {
  nodes: LedgerRecordSummary[];
  currentHeadId: string | null;
  orphanSuperseded: boolean;
}

export interface ShowWindow {
  start: number;
  end: number;
  total: number;
  shownChars: number;
  truncated: boolean;
  nextCursor: string | null;
  around?: string;
  aroundMatched?: boolean;
}

export interface BriefBudget {
  recentMessages?: number;
  maxQuestions?: number;
  maxActiveThings?: number;
  maxDecisions?: number;
  maxRecentConclusions?: number;
  maxRules?: number;
  maxChildSummaries?: number;
}

export interface BriefSection<T> {
  items: T[];
  totalCount: number;
  omittedCount: number;
}

export interface RecentProposalsBriefSection<T> extends BriefSection<T> {
  olderCount: number;
  windowDays: number;
}

export interface ChildRealmSummary {
  realmId: string;
  realmPath: string;
  realmName: string;
  activeRules: number;
  activeConclusions: number;
  activeObjects: number;
  activeThings: number;
  pendingQuestions: number;
  activeDecisions: number;
  latestCardSummary: string | null;
}

export interface BriefMountedRealm {
  realmPath: string;
  visibleScopes: Array<"ledger" | "drive" | "seabed">;
  archived?: true;
}

export type SearchSort = "relevance" | "recent";

export interface UnlinkedBodyMentions {
  ids: string[];
  total: number;
  verified: false;
  truncated?: true;
}

export interface BriefObjectIndexItem {
  id: string;
  ref: string;
  kind: string;
  name: string;
  scope?: string;
  state?: ObjectState;
  stateLabel?: string | null;
}

export interface BriefObjectIndexGroup {
  rootKind: string;
  items: BriefObjectIndexItem[];
}

/** Presentation extension of `LedgerRecord` for `BriefOutput` sections without altering persisted storage types. */
export type BriefLedgerRecord = LedgerRecord & {
  /** Direct non-redacted attachment count visible to the current viewer; omitted when 0. */
  attachmentCount?: number;
};

/** Presentation extension of `SeabedEntry` for `BriefOutput` sections without altering persisted storage types. */
export type BriefSeabedEntry = SeabedEntry & {
  /** Direct non-redacted attachment count visible to the current viewer; omitted when 0. */
  attachmentCount?: number;
};

export interface BriefOutput {
  realm: Realm;
  realmArchived?: boolean;
  generatedAt: string;
  kindHistogram: Record<string, number>;
  buckets?: {
    rules: number;
    conclusions: number;
    raw: number;
  };
  /** Objects owned by this realm grouped by root kind (omitted when 0 objects). */
  objectIndex?: BriefObjectIndexGroup[];
  /** Bounded count (capped at 1000 via LIMIT 1001) of relative-to-visibility unfiled active records in this realm (omitted when 0). */
  unfiledCount?: number;
  /** Display string for `unfiledCount` (e.g. "42" or "1000+"; omitted when 0). */
  unfiledCountDisplay?: string;
  recentConclusions: BriefSection<BriefLedgerRecord>;
  omittedChildRealmsCount: number;
  surface: {
    recentMessages: BriefSection<BriefSeabedEntry>;
  };
  upperLedger: {
    /** Recent unresolved proposals within `windowDays` (30d); canonical field (v0.8.5+). */
    recentProposals: RecentProposalsBriefSection<BriefLedgerRecord>;
    /** Backward-compatible mirror of `recentProposals` (includes `olderCount` and `windowDays`). */
    pendingQuestions: RecentProposalsBriefSection<BriefLedgerRecord>;
    activeThings: BriefSection<BriefLedgerRecord>;
    activeDecisions: BriefSection<BriefLedgerRecord>;
    /** Count of active decisions in visible ancestor realms (folded out of default L1; only rules bind downward) */
    inheritedDecisionsCount?: number;
    /** Recent findings in the target realm (L1 clean signal, excluding bulk claims) */
    recentFindings?: BriefSection<BriefLedgerRecord>;
    /** Compact 7-day + total active receipt count summary for the target realm (never crowds decisions/findings). */
    recentReceiptsSummary?: {
      count7d: number;
      totalCount: number;
    };
  };
  middleMind: {
    realmCard: Distillation | null;
    realmCardMeta?: {
      cardSeq: number | null;
      changesSinceCard: number;
      currentSeq: number;
      generation: number;
    };
    rules: BriefSection<{
      id: string;
      realmId: string;
      inherited: boolean;
      title: string;
      scopedObjectRefs?: string[];
    }>;
    realmRules?: Array<{
      id: string;
      realmId: string;
      realmPath: string;
      inherited: boolean;
      title: string;
    }>;
    scopedObjectRules?: Array<{
      id: string;
      realmId: string;
      realmPath: string;
      inherited: boolean;
      title: string;
      objectRefs: string[];
    }>;
    /** Active visible methodology trigger lines in this realm & visible ancestors (never body). */
    methodologies?: ApplicableGuidanceMethodology[];
    ancestorSummaries: Array<{
      realmId: string;
      realmPath: string;
      summary: string;
    }>;
    childSummaries: BriefSection<ChildRealmSummary>;
    /** Direct visible mount references from this realm (caller-scoped, omitted when empty). */
    mountedRealms?: BriefMountedRealm[];
  };
  /** Unified stateless applicable guidance for this realm (wall binding rules + unbound methodologies + stable digest); omitted when complete & empty. */
  applicableGuidance?: ApplicableGuidance;
  /** Shared server-authoritative governance inventory summary for this realm (consumed by doctor, brief, and Studio). */
  governanceStats?: GovernanceInventorySummary;
  drilldownHint: string;
}

export type RecallRetrievalMode = "lexical" | "hybrid";

export interface RecallQuery {
  viewerRealmId: string;
  actor: Actor;
  /** Stage 1: Direct lookup by ID or thingId */
  id?: string;
  thingId?: string;
  /** Stage 2: Structured filters */
  targetRealmId?: string;
  /** Optional narrowed realm IDs (e.g. search --in subtree intersected with scope) */
  realmIdsFilter?: string[];
  /** Optional narrowed entry IDs (e.g. search --about unified object) */
  allowedEntryIds?: string[];
  /** Optional history-eligible entry IDs on the same visible --about scope for auto historical fallback */
  historicalAllowedEntryIds?: string[];
  recordKinds?: RecordKind[];
  seabedKinds?: SeabedKind[];
  authorId?: string;
  since?: string;
  until?: string;
  includeSuperseded?: boolean;
  /** Alias for includeSuperseded */
  includeHistory?: boolean;
  /** Parent diving explicitly into descendant raw seabed */
  includeDescendantSeabed?: boolean;
  /** Optional process-level ceiling scope (e.g. MCP bound viewer intersection) */
  scopeCeiling?: AccessScope;
  /** Optional caller's full readable scope used strictly for distillation source-closure verification when `scopeCeiling` is narrowed by `--in` */
  distillationScope?: AccessScope;
  /** Optional opt-in intra-band focus tie-breaker (default: false) */
  focusBoost?: boolean;
  /** Stage 3 & 4: Keyword (FTS5) + Semantic (sqlite-vec) query */
  query?: string;
  /** Optional sort order: default "relevance" (frozen SEARCH_RANKING_SPEC) or "recent" (verified lexical recency). */
  sort?: SearchSort;
  /** Optional retrieval mode override ("lexical" skips vector stage completely, e.g. write-echo). */
  retrievalMode?: RecallRetrievalMode;
  /** Optional Wave 6 ablation switch disabling bounded interior CJK bigram coherence damping (default: false). */
  disableCoh?: boolean;
  /** Optional internal/SDK minimum coverageTier threshold (e.g. 2 for write-echo lexical filtering). */
  minCoverageTier?: number;
  limit?: number;
  offset?: number;
}

export type RecallItemStatus =
  | "active"
  | "superseded"
  | "retired"
  | "retracted"
  | "evidence"
  | "archived";

export type RecallItemLayer = "conclusion" | "receipt" | "material";

export interface SearchMatchedTerm {
  term: string;
  docCount: number;
  atLeast?: boolean;
}

export type SearchAliasHint =
  | {
      alias: string;
      ambiguous: false;
      objectId: string;
      objectRef: string;
      canonicalName: string;
      kind: string;
      realmPath: string;
      otherAliases: string[];
    }
  | {
      alias: string;
      ambiguous: true;
      candidates: Array<{
        objectRef: string;
        realmPath: string;
      }>;
    };

export interface MatchedAttachmentHint {
  id: string;
  filename: string;
  matchedIn: "filename" | "caption" | "both" | "body";
}

export interface RecallItem {
  id: string;
  behaviorClass?: BehaviorClass;
  /** @deprecated Will be removed in v0.3.0; prefer behaviorClass */
  sourceType: "record" | "seabed" | "distillation";
  /** Layered retrieval classification: conclusion (non-receipt records/distillations), receipt, or material (seabed). */
  layer?: RecallItemLayer;
  kind: string;
  extKind?: string | null;
  /** Server-authoritative rule classification when this hit is a rule asset; omitted for non-rules. */
  guidanceKind?: RuleGuidanceKind;
  realmId: string;
  realmPath?: string;
  status: RecallItemStatus;
  title: string;
  snippet: string;
  contentChars: number;
  shownChars: number;
  truncated: boolean;
  authorId: string;
  /** Opaque per-org session provenance pseudonym (`sh_<32hex>`); omitted when absent. */
  originSessionHash?: string;
  createdAt: string;
  occurredAt: string | null;
  sourceRefs: string[];
  supersedesId?: string | null;
  supersedesIds?: string[];
  supersededById?: string | null;
  /** When item is superseded, 1-hop pointer to the visible active chain head (null if retracted, invisible, or orphan) */
  currentHeadId?: string | null;
  /** True when status === "superseded" and supersededById === null (orphan superseded record) */
  orphanSuperseded?: boolean;
  matchedBy: Array<"id" | "filter" | "fts" | "vector">;
  score: number;
  /** Visible linked canonical object refs on this entry; omitted when empty. */
  objectRefs?: EntryLinkedObjectRef[];
  /** True when a record was explicitly declared no-object (`--about none` / `--to none`); omitted when false. */
  aboutExplicitNone?: boolean;
  /**
   * Authoritative relative-to-visibility unfiled flag computed during search hydration
   * (aligned with SQL `ls --unfiled` and `isRecordUnfiledRelativeToVisibleObjects`).
   */
  unfiled?: boolean;
  inactive?: string[];
  /** True when the entry's realm (or an ancestor realm) is archived; omitted when active */
  realmArchived?: boolean;
  /** Direct non-redacted attachment count visible to the current viewer; omitted when 0. */
  attachmentCount?: number;
  /** Verifiable bounded lexical attachment matches for FTS hits; omitted when empty or non-FTS. */
  matchedAttachments?: MatchedAttachmentHint[];
}

export interface RecallResult {
  viewerRealmId: string;
  items: RecallItem[];
  totalMatched: number;
  omittedCount: number;
  vectorUsed: boolean;
  /** Number of weak matches filtered out by `--sort recent`; omitted when 0. */
  filteredWeakCount?: number;
  /** Query concepts/terms with visible-scope document frequency > 0 (ordered rarest first, capped at MAX_MATCHED_TERMS). */
  matchedTerms?: SearchMatchedTerm[];
  /** Number of additional matched terms omitted beyond MAX_MATCHED_TERMS; omitted when 0. */
  matchedTermsOmittedCount?: number;
  /** Query concepts / >=2-char CJK spans with df_vis === 0 across indexed text in the caller's visible scope. */
  absentTerms?: string[];
  /** True when a very long CJK query exceeded the per-run window or multi-run probe budget; omitted otherwise. */
  termsTruncated?: boolean;
  /** Visible object alias matches (resolved expansions and visible-only ambiguities). */
  aliasHints?: SearchAliasHint[];
  /** Number of historical/archived leads automatically appended when active search found 0 strong hits. */
  fallbackHistoricalCount?: number;
  interpretedDates?: string[];
  /** True when the candidate scoring/FTS pool capped matching results before full traversal; omitted when uncapped. */
  resultsCapped?: boolean;
  /** Number of verified ranked candidates walkable via cursor pagination when resultsCapped is true; omitted otherwise. */
  walkableCount?: number;
  /** Upper bound on total candidates including unverified entries beyond the scan cap when resultsCapped is true and an upper bound is known; omitted when uncapped or when vector Top-K capping leaves the upper bound unknown. */
  candidateBound?: number;
  message: string;
}

export interface BackfillAttachmentBodyTextsResult {
  scanned: number;
  updated: number;
  skippedNonText: number;
  skippedSecret: number;
  skippedMissing: number;
  skippedIntegrityMismatch: number;
  reindexedEntries: number;
}

export interface SliceExportResult {
  realmId: string;
  outDir: string;
  exportedAt: string;
  fileCount: number;
  /** relPath -> sha256 manifest for post-run tamper verification */
  manifest: Record<string, string>;
}

export interface SliceVerificationResult {
  intact: boolean;
  modifiedPaths: string[];
  deletedPaths: string[];
  addedPaths: string[];
  findingId?: string;
}

export interface RebuildResult {
  ftsIndexed: number;
  vectorsIndexed: number;
  vectorsPending: number;
  driveFilesRestored: number;
  distillationsVerified: number;
  distillationMismatches: string[];
}

export interface SchemaMigrationRecord {
  version: number;
  name: string;
  appliedAt: string;
}

export interface IdempotencyRecord {
  orgId: string;
  key: string;
  targetTable: "records" | "seabed_entries";
  targetId: string;
  realmId: string;
  payloadHash: string;
  createdAt: string;
}

export type ChangeAssetClass = "rule" | "ledger" | "seabed" | "drive" | "org";

export interface ChangeLogEntry {
  seq: number;
  generation: number;
  orgId: string;
  realmId: string;
  entityType: string;
  entityId: string;
  op: string;
  assetClass?: ChangeAssetClass;
  actorId: string;
  createdAt: string;
}

export type AuthKind = "local" | "bearer" | "cookie";

export interface AuthTokenRecord {
  id: string;
  orgId: string;
  tokenHash: string;
  actorId: string;
  actorKind: "human" | "agent";
  actorFamily: string | null;
  boundRealmId: string | null;
  writeScope?: TokenWriteScope;
  noPulse?: boolean;
  strictAbout?: boolean;
  requireAbout?: boolean;
  label: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface AuthTokenPublic {
  id: string;
  orgId: string;
  actorId: string;
  actorKind: "human" | "agent";
  actorFamily: string | null;
  boundRealmId: string | null;
  writeScope: TokenWriteScope;
  noPulse: boolean;
  strictAbout: boolean;
  requireAbout: boolean;
  label: string | null;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface OidcIdentityRecord {
  id: string;
  orgId: string;
  issuer: string;
  subject: string;
  actorId: string;
  actorKind: "human" | "agent";
  boundRealmId: string | null;
  email: string | null;
  displayName: string | null;
  disabledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InviteRecord {
  id: string;
  orgId: string;
  codeHash: string;
  actorId: string;
  actorKind: "human" | "agent";
  actorRole?: ActorRole;
  boundRealmId: string | null;
  createdBy: string;
  expiresAt: string;
  usedAt: string | null;
  usedByIssuer: string | null;
  usedBySubject: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface InvitePublic {
  id: string;
  orgId: string;
  actorId: string;
  actorKind: "human" | "agent";
  actorRole?: ActorRole;
  boundRealmId: string | null;
  createdBy: string;
  expiresAt: string;
  usedAt: string | null;
  usedByIssuer: string | null;
  usedBySubject: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface DisabledActorRecord {
  orgId: string;
  actorId: string;
  reason: string | null;
  disabledBy: string;
  disabledAt: string;
}

export interface OidcConfig {
  /** Standard OIDC Issuer URL (e.g. https://id.example.com) */
  issuer: string;
  /** OIDC Client ID */
  clientId: string;
  /** Optional OIDC Client Secret (confidential clients); omit for public PKCE clients */
  clientSecret?: string | null;
  /** Optional public external base URL for redirect_uri (e.g. https://mind.example.com) */
  publicUrl?: string | null;
  /**
   * When true, users authenticated by this dedicated IdP can auto-provision on first login
   * without an invite code (still strictly keyed by (iss, sub) and rejecting actorId collisions).
   * Defaults to false (invite-only).
   */
  trustIssuer?: boolean;
  /** Default TTL in days for tokens minted via OIDC device-code login (default: 90) */
  tokenTtlDays?: number;
}

export interface Principal {
  tokenId: string | null;
  orgId: string;
  actor: Actor;
  boundRealmId: string;
  boundSource: string;
  authKind: AuthKind;
  writeScope?: TokenWriteScope;
  noPulse?: boolean;
  strictAbout?: boolean;
  requireAbout?: boolean;
}

export interface ConsumerCursor {
  consumer: string;
  generation: number;
  seq: number;
  updatedAt: string;
}

export type DeliveryState =
  | "pending"
  | "processing"
  | "succeeded"
  | "failed"
  | "dead";

export interface DeliveryRecord {
  consumer: string;
  seq: number;
  state: DeliveryState;
  attempts: number;
  dueAt: string;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PumpChangeFrame {
  seq: number;
  generation: number;
  realmId: string;
  entityType: string;
  entityId: string;
  op: string;
  assetClass: ChangeAssetClass;
  actorId: string;
  createdAt: string;
}

export interface ChangeCommittedEvent {
  orgId: string;
  realmId: string;
  seq?: number;
}

export interface SyncEmbeddingsResult {
  processed: number;
  indexed: number;
  skipped: number;
  failed: number;
  remaining: number;
  retryableRemaining: number;
  terminalFailed: number;
  nextRetryAt: string | null;
}

export interface WalCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

export interface RedactedBlocklistEntry {
  orgId: string;
  sourceRef: string;
  contentSha256: string;
  reason: string | null;
  redactedAt: string;
}

export interface RedactInput {
  actor: Actor;
  entryId: string;
  reason?: string;
  viewerRealmId?: string;
  visibleDriveRealmIds?: ReadonlySet<string>;
  /** Trusted internal caller-visible ledger realm set for P1-2 visible citing-record echo (omitted when no reliable viewer scope exists). */
  visibleLedgerRealmIds?: ReadonlySet<string>;
  /** Trusted internal visibility filter for P1-2 citing-record echo. */
  canSeeRecord?: (rec: LedgerRecord) => boolean;
  /** Trusted internal realm path sanitizer for P1-2 citing-record echo. */
  resolveRealmPath?: (realmId: string) => string;
}

export interface RedactResult {
  entryId: string;
  entityType: "record" | "seabed";
  orgId: string;
  realmId: string;
  redactedAt: string;
  redactedBy: string;
  reason: string | null;
  retractedDistillationIds: string[];
  clearedObjectIds: string[];
  deletedBlobSha256: string | null;
  blocklistRecorded: boolean;
  walCheckpoint: WalCheckpointResult;
  residualLocations: string[];
  pendingDeleteAttachmentKeys?: Array<{ attId: string; storageKey: string }>;
  /** Visible active/superseded records citing the redacted entry (caller-scoped, zero hidden count; omitted when unavailable or empty). */
  referencingRecords?: ReferencingRecord[];
}

export interface ObjectTreeNode {
  object: MindObject;
  children: ObjectTreeNode[];
}

export interface RealmTreeCounts {
  directRules: number;
  directConclusions: number;
  directRaw: number | null;
  directObjects: number;
  subtreeRules: number | null;
  subtreeConclusions: number | null;
  subtreeRaw: number | null;
  subtreeObjects: number | null;
  linkedViaObjects: number | null;
  childRealmsCount: number;
}

export interface RealmTreeNode {
  realm: Realm;
  counts: RealmTreeCounts;
  objects: ObjectTreeNode[];
  children: RealmTreeNode[];
  effectivelyArchived?: boolean;
}

export interface TreeResult {
  org: Organization;
  viewerRealmId: string;
  targetRealmId: string;
  depth: number | "all";
  includeObjects: boolean;
  lineLimit: number;
  realms: Realm[];
  objects: MindObject[];
  realmTree: RealmTreeNode[];
  objectTree: ObjectTreeNode[];
  hiddenArchivedCount?: number;
}

export type LsTargetType = "realm" | "object" | "thing" | "resource";

export type LsMode = "unfiled" | "mentions";

export interface EntryLinkedObjectRef {
  id: string;
  ref: string;
  kind: string;
  name: string;
  realmPath: string;
}

export interface LsEntry {
  id: string;
  behaviorClass: BehaviorClass;
  /** @deprecated Will be removed in v0.3.0; prefer behaviorClass */
  sourceType: "record" | "seabed";
  kind: string;
  extKind: string | null;
  /** Server-authoritative rule classification when this entry is a rule asset; omitted for non-rules. */
  guidanceKind?: RuleGuidanceKind;
  realmId: string;
  realmPath: string;
  status: string;
  title: string;
  snippet: string;
  authorId: string;
  /** Opaque per-org session provenance pseudonym (`sh_<32hex>`); omitted when absent. */
  originSessionHash?: string;
  confirmedByHuman: boolean;
  occurredAt: string | null;
  createdAt: string;
  externalRef: string | null;
  sourceRef: string | null;
  refs: string[];
  supersedesId: string | null;
  supersedesIds?: string[];
  supersededById: string | null;
  objectIds: string[];
  objectRefs?: EntryLinkedObjectRef[];
  resourceTags: string[];
  /** True when a record was explicitly declared no-object (`--about none` / `--to none`); omitted when false. */
  aboutExplicitNone?: boolean;
  inactive?: string[];
  /** Direct non-redacted attachment count visible to the current viewer; omitted when 0. */
  attachmentCount?: number;
}

export type LsOnlyFilter = "realms" | "objects" | "entries" | "files";

export interface LsObjectSummary {
  id: string;
  ref: string;
  kind: string;
  name: string;
  realmId: string;
  realmPath: string;
  parentObjectId: string | null;
  scope?: string;
  state?: ObjectState;
  stateLabel?: string | null;
  stateSince?: string | null;
}

export interface LsDriveFileItem extends DriveFileMeta {
  ref: string;
  realmPath: string;
}

export interface LsResult {
  targetType: LsTargetType;
  target: string;
  resolvedId: string;
  viewerRealmId: string;
  realmArchived?: boolean;
  only?: LsOnlyFilter;
  mode?: LsMode;
  items: LsEntry[];
  totalMatched: number;
  omittedCount: number;
  nextCursor?: string | null;
  subRealms?: Array<{ id: string; path: string; name: string; slug: string }>;
  objects?: LsObjectSummary[];
  driveFiles?: LsDriveFileItem[];
  skippedGenericAliases?: string[];
  /** Mention-eligible aliases skipped due to multiple visible owners (omitted when empty). */
  skippedAmbiguousAliases?: string[];
  approximate?: boolean;
  /** Count of active unfiled imported records (`about_explicit_none = 0 AND source_ref IS NOT NULL`) in this realm; populated only on `mode === "unfiled"` when > 0. */
  importedUnfiledCount?: number;
  /** Set when positional `/path` ref fell back to a visible object path alias (V8). */
  resolvedFrom?: string;
  resolvedAs?: string;
  /** Unified stateless applicable guidance for the target scope + visible objects on the current page; omitted when complete & empty. */
  applicableGuidance?: ApplicableGuidance;
}

export type WriteRouteSource =
  | "explicit"
  | "bound"
  | "workspace_marker"
  | "about"
  | "inbox";

export type RuleScope = "none" | "self" | "subtree" | "org";

export interface EntryGovernanceActions {
  reviseRule?: true;
  reviewRuleProposal?: true;
  promoteDecisionToRule?: true;
}

export type VectorRetrievalState =
  | "disabled"
  | "unavailable"
  | "partial"
  | "ready"
  | "model_mismatch";

export interface WhoamiRetrievalInfo {
  lexical: "fts5";
  vector: {
    state: VectorRetrievalState;
    model: string | null;
    dimensions: number;
    eligible: number;
    indexed: number;
    pending: number;
  };
}

export interface WhoamiResult {
  org: {
    id: string;
    name: string;
    policy: OrgPolicy;
  };
  actor: Actor;
  bound: {
    realmId: string;
    realmPath: string;
    realmName: string;
    source: string;
  };
  read: {
    policy: OrgPolicy;
    ledgerRealms: number;
    driveRealms: number;
    seabedRealms: number;
  };
  write: {
    scope?: TokenWriteScope;
    allowed: string;
    canWriteRules: boolean;
    ruleScope?: RuleScope;
    canRedact: boolean;
  };
  store: {
    path: string;
    localOnly: boolean;
  };
  corpus: {
    realms: number;
    objects: number;
    rules: number;
    conclusions: number;
    raw: number;
    files: number;
  };
  retrieval?: WhoamiRetrievalInfo;
  latestSeq: number;
  version: string;
  schemaVersion: number;
  noPulse?: boolean;
  pulseVisibility?: PulseVisibility;
  strictAbout?: boolean;
  requireAbout?: boolean;
  inbox?: {
    realmId: string;
    path: string;
    activeEntries: number;
  };
  next: string;
}

export type ScopedRuleSource = "realm" | "object" | "with";

export interface ObjectBriefRule {
  id: string;
  realmId: string;
  realmPath: string;
  title: string;
  body: string;
  scopeSource: ScopedRuleSource;
  sourceRef: string;
  occurredAt: string | null;
  createdAt: string;
}

export interface ApplicableGuidanceRule {
  id: string;
  realmPath: string;
  title: string;
  source: ScopedRuleSource;
  sourceRef: string;
  body?: string;
  /** True when brought in exclusively via hit-attached additionalScopes (excluded from primary-scope digest). Omitted for primary-scope rules. */
  fromHitObject?: boolean;
}

export interface ApplicableGuidanceMethodology {
  id: string;
  realmPath: string;
  title: string;
  source: ScopedRuleSource;
  sourceRef: string;
}

export interface ApplicableGuidanceOmittedScope {
  realm: string;
  bindingCount: number;
  ruleIds?: string[];
  try: string;
}

export type ApplicableGuidanceStatus =
  | "complete"
  | "partial"
  | "unavailable"
  | "withheld";

export interface ApplicableGuidance {
  version: 1;
  status: ApplicableGuidanceStatus;
  digest: string | null;
  scopeLabel: string;
  binding: ApplicableGuidanceRule[];
  bindingCount: number;
  methodologies: ApplicableGuidanceMethodology[];
  methodologyCount: number;
  omittedScopes?: ApplicableGuidanceOmittedScope[];
  retryRef?: string;
}

export interface GovernanceInventorySummary {
  bindingCount: number;
  ownBindingCount: number;
  inheritedBindingCount: number;
  objectScopedBindingCount: number;
  ownLimit: number;
  effectiveLimit: number;
  titleCodePoints: number;
  titleLimit: number;
  rootUnboundOwn?: number;
  methodologyCount: number;
  pendingProposalsCount: number;
  staleProposalsCount: number;
  overBudget: boolean;
  warnings: string[];
}

export interface ObjectBriefEntrySummary {
  id: string;
  kind: RecordKind;
  title: string;
  snippet: string;
  realmId: string;
  realmPath: string;
  authorId: string;
  occurredAt: string | null;
  createdAt: string;
  status: RecordStatus;
  /** Direct non-redacted attachment count visible to the current viewer; omitted when 0. */
  attachmentCount?: number;
}

export interface ObjectBriefSection<T> {
  items: T[];
  totalCount: number;
}

export interface ObjectBriefProposalsSection<T> extends ObjectBriefSection<T> {
  olderCount: number;
  windowDays: number;
}

export interface ObjectBriefChild {
  id: string;
  ref: string;
  kind: string;
  name: string;
  realmId: string;
  realmPath: string;
  state?: ObjectState;
  stateLabel?: string | null;
}

export interface ObjectBriefCoOccurring {
  id: string;
  ref: string;
  kind: string;
  name: string;
  realmPath: string;
  sharedCount: number;
  ruleCount: number;
  tryCommand: string;
}

export interface ObjectRelatedMentionItem {
  id: string;
  kind: RecordKind;
  title: string;
  realmPath: string;
  matchedForm: string;
  boundObjectRefs: string[];
  occurredAt: string | null;
}

export interface ObjectRelatedMentionsSection {
  items: ObjectRelatedMentionItem[];
  totalCount: number;
  truncated: boolean;
  /** Mention-eligible aliases skipped due to multiple visible owners (omitted when empty). */
  skippedAmbiguousAliases?: string[];
  /** Aliases skipped by the >200 generic-alias breaker (omitted when empty). */
  skippedGenericAliases?: string[];
  /** True when the 90d candidate pool exceeded 5,000 records (omitted when false). */
  approximate?: boolean;
}

export interface ObjectCrossRealmEvidenceItem {
  realmPath: string;
  boundCount: number;
  latest: {
    id: string;
    kind: RecordKind;
    title: string;
    occurredAt: string | null;
  };
}

export type CardFreshnessStatus = "fresh" | "soft_stale" | "hard_stale";

export interface CardStaleReason {
  kind:
    | "missing_basis"
    | "decision_superseded"
    | "decision_retired"
    | "decision_removed"
    | "decision_added"
    | "finding_superseded"
    | "finding_retired"
    | "finding_removed"
    | "finding_added"
    | "rule_added"
    | "rule_removed";
  entryId?: string;
  replacedById?: string | null;
  count?: number;
  message: string;
}

export interface ObjectCardFreshness {
  status: CardFreshnessStatus;
  reasons: CardStaleReason[];
  /** Concise single-line summary when soft_stale or hard_stale; null when fresh */
  summaryLine: string | null;
  addedDecisionIds: string[];
  removedDecisionIds: string[];
  addedRuleIds: string[];
  removedRuleIds: string[];
  addedFindingIds?: string[];
  removedFindingIds?: string[];
}

export interface ObjectCardNarrative {
  id: string;
  realmId: string;
  periodKey: string;
  createdAt: string;
  settledBy: string | null;
  sourceIds: string[];
  freshness: ObjectCardFreshness;
  /** Raw narrative markdown when fresh/soft_stale; strictly null on hard_stale */
  narrativeMd: string | null;
  /** Heading-demoted, blockquoted narrative markdown safe for agent rendering; null on hard_stale */
  safeNarrativeMd: string | null;
  /**
   * Populated ONLY when a human caller explicitly opts into historic stale preview
   * (`include_stale_narrative=1` in Studio UI); NEVER populated for agents or CLI/MCP output.
   */
  historicNarrativeMd?: string | null;
}

export interface ObjectCard {
  ref: string;
  kind: string;
  name: string;
  object: MindObject | null;
  parentRef?: string | null;
  aliases?: string[];
  realmPath: string | null;
  withRefs?: string[];
  counts: {
    total: number;
    viaObject: number;
    viaTag: number;
    viaThing: number;
    /** Optional ledger-record vs raw-seabed breakdown of `total` when raw seabed entries are included. */
    records?: number;
    raw?: number;
  };
  rules: ObjectBriefRule[];
  /** Applicable methodology trigger lines (NEVER body!) for this object & its governing realms / --with objects. */
  methodologies?: ApplicableGuidanceMethodology[];
  /** Unified stateless applicable guidance for this object (+ --with); omitted when complete & empty. */
  applicableGuidance?: ApplicableGuidance;
  /** Shared server-authoritative governance inventory summary for this object. */
  governanceStats?: GovernanceInventorySummary;
  /** Recent unresolved proposals within `windowDays` (30d); canonical field (v0.8.5+). */
  recentProposals: ObjectBriefProposalsSection<ObjectBriefEntrySummary>;
  /** Backward-compatible mirror of `recentProposals` (includes `olderCount` and `windowDays`). */
  pendingDecisions: ObjectBriefProposalsSection<ObjectBriefEntrySummary>;
  activeDecisions: ObjectBriefSection<ObjectBriefEntrySummary>;
  recentFindings: ObjectBriefSection<ObjectBriefEntrySummary>;
  children: ObjectBriefChild[];
  coOccurring: ObjectBriefCoOccurring[];
  narrativeCard?: ObjectCardNarrative;
  cardFreshness?: ObjectCardFreshness;
  /** Count of recent (90d) unfiled visible records mentioning this object's aliases (omitted when 0). */
  unfiledMentionsCount?: number;
  /** Generic aliases skipped by the >200 breaker during unfiled mention scan (omitted when empty). */
  skippedGenericAliases?: string[];
  /** Mention-eligible aliases skipped because >= 2 visible objects share the same normalized form (omitted when empty). */
  skippedAmbiguousAliases?: string[];
  /** True when the 90d unfiled candidate pool exceeded 5,000 records. */
  unfiledMentionsApproximate?: boolean;
  /** Read-time derived mentions in visible active records NOT bound to this object (max 5; omitted when 0). Strictly isolated from governance/rules/digest/bound counts. */
  relatedMentions?: ObjectRelatedMentionsSection;
  /** Read-time formal bound active conclusions (`decision`/`finding`) in other visible realms (max 5 realms; omitted when 0). */
  crossRealmEvidence?: ObjectCrossRealmEvidenceItem[];
  latestSeq: number;
  recentEntries: LsEntry[];
  /** Pure-fact non-active visible citation statuses keyed by citing entry ID already emitted in primary card sections; omitted when empty. */
  citedStatusAlerts?: Record<string, RefStatus[]>;
  try: string;
}

export type PulseMode = "observing" | "working";
export type PulseSource = "observed" | "hook" | "host" | "declared";
export type PulseEventKind = "turn_start" | "heartbeat" | "turn_end" | "session_end";
export type PulseSessionState = "working" | "turn_ended" | "silent" | "active" | "quiet";
export type PulseAssetClass = "ledger" | "drive" | "seabed";
export type PulseVisibility = "scoped" | "private";

export interface PulseCursor {
  realmId: string;
  realmPath: string;
  at: string;
  targetRef?: string;
}
export type PulseActionKind =
  | "read"
  | "search"
  | "write"
  | "raw"
  | "settle"
  | "move"
  | "object";

export type PulseActionDetail =
  | {
      op:
        | "inspect_object"
        | "read_file"
        | "create_object"
        | "ensure_object"
        | "move_object"
        | "delete_object"
        | "update_object_scope"
        | "update_object_aliases";
      target: string;
    }
  | { op: "link_object" | "unlink_object"; target?: string }
  | { op: "set_object_state"; target: string; state: ObjectState }
  | { op: "read_entry" | "add_rule"; title?: string }
  | { op: "write_entry"; recordKind?: RecordKind; title?: string }
  | { op: "read_raw" | "add_raw"; rawKind?: SeabedKind }
  | { op: "read_distillation"; periodKey: string }
  | { op: "settle"; layer: DistillationLayer; target?: string; periodKey?: string }
  | { op: "search"; query?: string }
  | { op: "move_entries"; count: number };

export type PulseActionOp = PulseActionDetail["op"];

export interface PulseTrailItem {
  realmId: string;
  realmPath: string;
  at: string;
  kind: PulseActionKind;
  summary: string;
  detail?: PulseActionDetail;
  keys: string[];
  targetRef?: string;
}

export interface ActivePeerSummary {
  sessionId: string;
  /** Optional sanitized explicit session tag for host routing (e.g. orchestrator peer routing), never contains tokens */
  sessionTag?: string | null;
  /** Same-principal parent external sessionId, if spawned as a sub-session */
  parentSessionId?: string | null;
  /** Root session ID of the collaborator tree (same root = collaborator, distinct root = potential collision) */
  rootSessionId?: string;
  actorId: string;
  actorDisplayName?: string | null;
  actorKind: "human" | "agent" | "system";
  /** Self-reported client label (e.g. "claude-code", "codex"); never used for auth or identity */
  clientHint: string | null;
  realmPath: string;
  focus: string[];
  /** Deterministic normalized work/target keys (`work:linear:ENG-42`, `service:auth`, `branch:repo@fix/x`, `file:a.ts`) */
  keys?: string[];
  /** Keys matched against the caller's query/handshake */
  matchedKeys?: string[];
  note: string | null;
  /** Server-observed latest safe action in this realm (e.g. `wrote decision: "..."`, `inspecting service:auth`) */
  activity?: string | null;
  /** Timestamp of newest visible substantive action or home declaration (never bumped by navigation) */
  lastActionAt?: string | null;
  /** Up to 5 most recent visible substantive actions (newest first) */
  trail?: PulseTrailItem[];
  /** Pinned latest visible write/mutation action (never evicted by reads or navigation) */
  lastWrite?: PulseTrailItem | null;
  /** Current focus/reading cursor visible to the viewer (null when hidden or unset) */
  cursor: PulseCursor | null;
  mode?: PulseMode;
  state?: PulseSessionState;
  source?: PulseSource;
  lastSeenAt: string;
  ageSeconds: number;
  heartbeat: boolean;
  online: boolean;
}

export type ShowResult =
  | {
      refType: "realm";
      ref: string;
      brief: BriefOutput;
      activePeers?: ActivePeerSummary[];
      applicableGuidance?: ApplicableGuidance;
    }
  | {
      refType: "object";
      ref: string;
      card: ObjectCard;
      activePeers?: ActivePeerSummary[];
      /** Set when positional `/path` ref fell back to a visible object path alias (V8). */
      resolvedFrom?: string;
      resolvedAs?: string;
      applicableGuidance?: ApplicableGuidance;
    }
  | {
      refType: "entry";
      ref: string;
      entry: CatResult;
      content: string;
      window: ShowWindow;
      attachments?: AttachmentCard[];
      history?: ShowSupersedeChainResult;
      context?: ShowContextResult;
      inactive?: string[];
      applicableGuidance?: ApplicableGuidance;
      actions?: EntryGovernanceActions;
    }
  | {
      refType: "file";
      ref: string;
      realmPath: string;
      file: DriveFileContent;
      window: ShowWindow;
    }
  | ShowAttachmentView;

export interface SearchScopeSummary {
  /** Distinct visible linked objects on this page, ordered by count DESC then ref ASC (max 5). */
  objects: Array<{ ref: string; count: number }>;
  /** Count of non-rule records on this page with zero visible linked objects. */
  unfiledCount: number;
}

export interface SearchResult extends RecallResult {
  query: string;
  in?: string;
  /** Exact replay `--in` selector when distinct from display `in` (e.g. `realm_...`, `@mounted/...`, or unnormalized input). */
  inSelector?: string;
  about?: string;
  /** Exact replay `--about` selector when distinct from display `about` (e.g. `obj_...`, `@obj/<encoded-id>`, `thing:Billing`, or raw tag). */
  aboutSelector?: string;
  kind?: string;
  history?: boolean;
  includeDescendantSeabed?: boolean;
  since?: string;
  until?: string;
  /** Present ONLY when non-default sort ("recent") was requested. */
  sort?: "recent";
  limit?: number;
  scopeSummary?: SearchScopeSummary;
  nextCursor: string | null;
  /** Unified stateless applicable guidance across query scope + current page hits; omitted when complete & empty. */
  applicableGuidance?: ApplicableGuidance;
}

export type GrepSort = "relevance" | "recent";
export type GrepDialect = "fixed-v1" | "re2-v1";

export interface GrepMatchLine {
  source: "title" | "body" | "applies_when" | "attachment";
  attachmentId?: string;
  filename?: string;
  attachmentPart?: "filename" | "caption" | "body";
  line: number;
  text: string;
  contextBefore?: string[];
  contextAfter?: string[];
  matchedPatterns: string[];
}

export interface GrepItem {
  id: string;
  behaviorClass: BehaviorClass;
  sourceType: "record" | "seabed";
  kind: string;
  extKind?: string | null;
  guidanceKind?: RuleGuidanceKind;
  realmId: string;
  realmPath: string;
  realmArchived?: boolean;
  status: RecallItemStatus;
  title: string;
  authorId: string;
  createdAt: string;
  occurredAt: string | null;
  matchedPatterns: string[];
  totalMatchLines: number;
  lines: GrepMatchLine[];
}

export interface GrepResult {
  mode: "grep";
  dialect: GrepDialect;
  pattern: string;
  patterns: string[];
  literal: boolean;
  caseSensitive: boolean;
  sort: GrepSort;
  in?: string;
  inSelector?: string;
  about?: string;
  aboutSelector?: string;
  kind?: string;
  history?: boolean;
  includeDescendantSeabed?: boolean;
  since?: string;
  until?: string;
  context: number;
  limit: number;
  items: GrepItem[];
  totalMatched: number;
  omittedCount: number;
  countsByKind?: Record<string, number>;
  scannedEntries: number;
  scanComplete: boolean;
  scanIncompleteReason?: "cap" | "malformed_payload" | "cap_and_malformed_payload";
  attachmentCoverage: "extracted-text-only";
  /** Non-expanding visible object alias tips matched against AST-provable literal pattern branches. */
  aliasHints?: SearchAliasHint[];
  nextCursor: string | null;
  applicableGuidance?: ApplicableGuidance;
  message: string;
}

export type CatResult =
  | {
      kind: "record";
      behaviorClass: "rule" | "conclusion";
      /** Server-authoritative rule classification when `record` is a rule asset; omitted otherwise. */
      guidanceKind?: RuleGuidanceKind;
      record: LedgerRecord;
      realmPath: string;
      objectIds: string[];
      objectRefs?: EntryLinkedObjectRef[];
      resourceTags: string[];
      attachments?: AttachmentCard[];
      currentHeadId: string | null;
      orphanSuperseded: boolean;
      /** Pure-fact lifecycle status for non-active visible cited entries (initial page only; omitted when empty or secret). */
      refStatuses?: RefStatus[];
      /** Visible ledger records citing this record (initial page only; active by default, +superseded/+retired with --history; cap 20). */
      referencedBy?: ReferencingRecord[];
      /** Total count of permitted matching referencing records when > 0. */
      referencedByTotal?: number;
      /** Pure scope-derived disclosure when descendant seabed is excluded by default on a dive-eligible realm (never inspects refs). */
      seabedScopeHint?: SeabedScopeHint;
    }
  | {
      kind: "seabed";
      behaviorClass: "raw";
      seabed: SeabedEntry;
      realmPath: string;
      objectIds: string[];
      objectRefs?: EntryLinkedObjectRef[];
      resourceTags: string[];
      attachments?: AttachmentCard[];
      /** Visible ledger records citing this seabed entry (initial page only; active by default, +superseded with --history; cap 20). */
      referencedBy?: ReferencingRecord[];
      /** Total count of permitted matching referencing records when > 0. */
      referencedByTotal?: number;
    }
  | {
      kind: "distillation";
      behaviorClass: "conclusion";
      distillation: Distillation;
      realmPath: string;
      freshness?: ObjectCardFreshness;
    }
  | {
      kind: "drive";
      behaviorClass: "raw";
      file: DriveFileContent;
      realmPath: string;
    };

export interface ReplayResult {
  anchorId: string;
  anchorBehaviorClass: BehaviorClass;
  anchorRealmId: string;
  anchorOccurredAt: string | null;
  timeBasis: "occurred_at" | "created_at";
  window: number;
  supersedeChain: LedgerRecord[];
  before: LsEntry[];
  anchor: LsEntry;
  after: LsEntry[];
}

export interface ShowContextResult {
  anchorId: string;
  anchorBehaviorClass: BehaviorClass;
  anchorRealmId: string;
  anchorOccurredAt: string | null;
  timeBasis: "occurred_at" | "created_at";
  window: number;
  supersedeChain: LedgerRecordSummary[];
  before: LsEntry[];
  anchor: LsEntry;
  after: LsEntry[];
}

export interface ChangesResult {
  generation: number;
  sinceSeq: number;
  latestSeq: number;
  topologyVersion?: number;
  resetRequired?: boolean;
  entries: ChangeLogEntry[];
}

export interface ImportMdItemResult {
  filePath: string;
  sourceRef: string;
  contentSha256: string;
  action:
    | "created"
    | "superseded"
    | "skipped_unchanged"
    | "skipped_redacted"
    | "skipped_secret";
  recordId: string | null;
  supersedesId: string | null;
  realmId: string;
  occurredAt: string | null;
}

export interface ImportMdResult {
  totalFiles: number;
  created: number;
  superseded: number;
  skippedUnchanged: number;
  skippedRedacted: number;
  skippedSecret: number;
  undatedCount: number;
  defaultRealmCount: number;
  items: ImportMdItemResult[];
  embeddingsSynced?: SyncEmbeddingsResult;
}

export interface ImportMappingConfig {
  /** Destination table: "record" (default) or "seabed" */
  target?: "record" | "seabed";
  /** Dot-path for source item ID */
  id?: string;
  /** Dot-path for kind + optional lookup map + default */
  kind?: string;
  kindMap?: Record<string, string>;
  defaultKind?: string;
  /** Dot-path for extKind */
  extKind?: string;
  /** Dot-path(s) for title */
  title?: string | string[];
  /** Dot-path(s) for body/text */
  body?: string | string[];
  /** Dot-path(s) or frontmatter field names for occurredAt timestamp */
  occurredAt?: string | string[];
  /** Optional explicit opt-in regex pattern (with 1st capture group) to extract a declared date from filenames */
  filenameDatePattern?: string;
  /** Dot-path or frontmatter field for lifecycle status + map strictly targeting "active" | "superseded" */
  status?: string;
  statusMap?: Record<string, string>;
  /** Dot-path(s) or frontmatter field for expiry ISO timestamp; values < now become initialStatus="superseded" */
  validUntil?: string | string[];
  /** Dot-path for realm path or key + optional lookup map + default */
  realmPath?: string;
  realmMap?: Record<string, string>;
  defaultRealm?: string;
  /** Dot-path for object references + optional lookup map */
  objectRefs?: string;
  objectMap?: Record<string, string>;
  /** Dot-path for resource tags + optional default tag type prefix */
  resourceTags?: string;
  defaultTagType?: string;
  /** Dot-path for thing reference (source ID, record ID, or external_ref) */
  thingRef?: string;
  /** Dot-path for external_ref on thing records */
  externalRef?: string;
  /** Dot-path for supersedes reference (supports scalar string or string[]) */
  supersedes?: string;
  /** Dot-path for refs array */
  refs?: string;
  /** Dot-path for sensitivity + default + skipSecret (default: true) */
  sensitivity?: string;
  defaultSensitivity?: Sensitivity;
  skipSecret?: boolean;
  /** Dot-path for sourceRef */
  sourceRef?: string;
  /** Optional allowlist of dot-paths to extract into payload */
  extractFields?: string[];
  /** Optional idempotency key prefix (default: "import-jsonl") */
  idempotencyPrefix?: string;
}

/** Backward-compatible alias for unified ImportMappingConfig */
export type JsonlMappingConfig = ImportMappingConfig;

export interface ImportJsonlResult {
  totalRows: number;
  imported: number;
  superseded: number;
  skippedSecret: number;
  skippedRedacted: number;
  treeDegradedCrossRealmSupersedes: number;
  undatedCount: number;
  defaultRealmCount: number;
  idMap: Record<string, string>;
  entryIds: string[];
  embeddingsSynced?: SyncEmbeddingsResult;
}

export type ImportTargetLayer = "record" | "seabed";

export interface ImportBatchItemInput {
  target: ImportTargetLayer;
  sourceRef: string;
  realmRef?: string;
  kind?: string;
  extKind?: string | null;
  title?: string;
  summary?: string;
  body?: string;
  text?: string;
  rawContentSha256?: string;
  contentSha256: string;
  frontmatter?: Record<string, unknown>;
  extraPayload?: Record<string, unknown>;
  externalRef?: string | null;
  sourceId?: string | null;
  thingRef?: string | null;
  objectRefs?: string[];
  resourceTags?: string[];
  refs?: string[];
  supersedesSourceRefs?: string[];
  supersedesIds?: string[];
  initialStatus?: "active" | "superseded";
  occurredAt?: string | null;
  sensitivity?: Sensitivity;
  filePath?: string;
  idempotencyPrefix?: string;
}

export interface ImportBatchInput {
  items: ImportBatchItemInput[];
  defaultRealmRef?: string;
  skipSecret?: boolean;
  dryRun?: boolean;
  relocate?: boolean;
}

export type ImportBatchItemAction =
  | "created"
  | "superseded"
  | "relocated"
  | "skipped_unchanged"
  | "skipped_redacted"
  | "skipped_secret";

export interface ImportBatchItemResult {
  index: number;
  sourceRef: string;
  target: ImportTargetLayer;
  contentSha256: string;
  action: ImportBatchItemAction;
  entryId: string | null;
  supersedesId: string | null;
  realmId: string;
  realmPath: string;
  occurredAt: string | null;
  filePath?: string;
  sourceId?: string | null;
}

export interface ImportBatchRealmProjection {
  realmId: string;
  realmPath: string;
  isLeaf: boolean;
  existingDirectCount: number;
  projectedDelta: number;
  projectedDirectCount: number;
  doctorThreshold: number;
  exceedsDoctorThreshold: boolean;
}

export interface ImportBatchResult {
  dryRun: boolean;
  totalItems: number;
  created: number;
  superseded: number;
  relocated: number;
  skippedUnchanged: number;
  skippedRedacted: number;
  skippedSecret: number;
  treeDegradedCrossRealmSupersedes: number;
  undatedCount: number;
  defaultRealmCount: number;
  items: ImportBatchItemResult[];
  realmProjections?: ImportBatchRealmProjection[];
}

export interface VerifyImportManifestItem {
  sourceRef: string;
  target: ImportTargetLayer;
  expectedRealmRef: string;
  contentSha256: string;
  rawContentSha256?: string;
  byteLength: number;
  expectedTitle?: string;
  expectedStatus: "active" | "superseded";
  expectedOccurredAt: string | null;
  secretSkipped?: boolean;
  filePath?: string;
}

export interface VerifyImportExpectedKey {
  realmRef: string;
  target: ImportTargetLayer;
  sourceRef: string;
}

export interface VerifyImportInput {
  items: VerifyImportManifestItem[];
  target?: ImportTargetLayer;
  checkUnexpectedInRealmRefs?: string[];
  allExpectedSourceRefs?: string[];
  allExpectedEntries?: VerifyImportExpectedKey[];
  allowSkips?: number;
  totalSourceFiles?: number;
  excludedCount?: number;
  unaccountedPaths?: string[];
}

export interface VerifyImportUnexpectedEntry {
  sourceRef: string;
  entryId: string;
  realmPath: string;
  layer: ImportTargetLayer;
}

export interface ImportConsistencyMismatch {
  sourceRef: string;
  recordId: string | null;
  expected: string | null;
  actual: string | null;
  reason: string;
}

export interface VerifyImportResult {
  passed: boolean;
  totalSourceFiles: number;
  expectedCount: number;
  excludedCount: number;
  unaccountedCount: number;
  unaccountedPaths: string[];
  foundCount: number;
  missingCount: number;
  contentMismatchCount: number;
  realmMismatchCount: number;
  layerMismatchCount: number;
  statusMismatchCount: number;
  timestampMismatchCount: number;
  unexpectedCount: number;
  skippedSecretCount: number;
  skippedRedactedCount: number;
  allowSkips: number;
  checkedLayers?: ImportTargetLayer[];
  mismatches: ImportConsistencyMismatch[];
  unexpectedEntries: VerifyImportUnexpectedEntry[];
  // Backward-compatible summary fields
  totalChecked: number;
  undatedCount: number;
  defaultRealmFallbackCount: number;
  activeSupersededMismatches: ImportConsistencyMismatch[];
  timestampMismatches: ImportConsistencyMismatch[];
}

export type ImportConsistencyResult = VerifyImportResult;

export interface ImportDryRunUnresolvedRealm {
  rawValue: string;
  targetRef: string;
  count: number;
}

export interface ImportDryRunOversizedFile {
  path: string;
  sizeBytes: number;
  limitBytes: number;
}

export interface ImportDryRunResult {
  dryRun: true;
  sourceType: "md" | "jsonl";
  totalItems: number;
  plannedDefaultRealm: string;
  defaultRealmCount: number;
  undatedCount: number;
  skippedSecret: number;
  skippedRedacted: number;
  realmDistribution: Record<string, number>;
  unmatchedRealmValues: Record<string, number>;
  unresolvedRealms: ImportDryRunUnresolvedRealm[];
  oversizedFiles: ImportDryRunOversizedFile[];
  valid: boolean;
}

export interface StorageBloatStats {
  recordsCount: number;
  recordsPayloadBytes: number;
  vecPendingCount: number;
  vecPendingTextBytes: number;
}

export interface ExportMdItemResult {
  recordId: string;
  realmPath: string;
  relativePath: string;
  bytes: number;
}

export interface ExportMdResult {
  oneWayProjection: true;
  dryRun: boolean;
  outDir: string;
  orgId: string;
  orgName: string;
  exportedCount: number;
  skippedSecret: number;
  skippedConfidential: number;
  skippedRedacted: number;
  includeConfidential: boolean;
  manifestPath: string | null;
  items: ExportMdItemResult[];
}

export interface ActorActivityItem {
  sourceType: "record" | "seabed";
  id: string;
  kind: string;
  extKind?: string;
  status: "active" | "superseded" | "retired" | "evidence" | "archived";
  title: string;
  snippet: string;
  realmPath: string;
  about: string[];
  at: string;
  createdAt: string;
  occurredAt: string | null;
  supersedesId?: string | null;
  supersededById?: string | null;
  authorId: string;
  realmArchived?: boolean;
}

export interface ActorActivityResult {
  actor: {
    id: string;
    displayName: string | null;
    kind: "human" | "agent" | null;
  };
  items: ActorActivityItem[];
  nextCursor: string | null;
}

// ---- Immutable Entry Attachments (v0.9.0) ----

export type AttachmentChannel = "image" | "video" | "audio" | "html" | "file";

export type AttachmentPreviewMode =
  | "image"
  | "video"
  | "audio"
  | "html-sandbox"
  | "markdown"
  | "download";

export interface EntryAttachmentRecord {
  id: string;
  orgId: string;
  entryId: string;
  ordinal: number;
  storageKey: string;
  filename: string;
  mime: string;
  channel: AttachmentChannel;
  bytes: number;
  sha256: string;
  companionText: string;
  /** Internal extracted attachment body text (never exposed on redacted attachments). */
  bodyText?: string | null;
  createdBy: string;
  createdAt: string;
  redactedAt: string | null;
  purgedAt: string | null;
}

export interface AttachmentCard {
  id: string;
  filename: string;
  mime: string;
  bytes: number;
  caption: string;
  previewMode: AttachmentPreviewMode;
}

export interface PendingUploadRecord {
  uploadId: string;
  orgId: string;
  actorId: string;
  boundRealmId: string;
  tmpKey: string;
  storageKey: string;
  filename: string;
  mime: string;
  expectedBytes: number;
  declaredSha256: string;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  consumedEntryId: string | null;
}

export interface AttachmentInput {
  uploadId: string;
  caption: string;
}

export interface UploadTicketResult {
  uploadId: string;
  method: "PUT";
  uploadUrl: string;
  headers: Record<string, string>;
  expiresAt: string;
  maxBytes: number;
}

export interface AttachmentDownloadTicket {
  url: string;
  expiresAt: string;
  mime: string;
  filename: string;
  bytes: number;
  previewMode: AttachmentPreviewMode;
}

export interface AttachmentPromoteInput {
  tmpKey: string;
  finalKey: string;
  expectBytes: number;
  expectSha256?: string;
}

export interface AttachmentStageLocalStreamInput {
  tmpKey: string;
  finalKey?: string;
  uploadId?: string;
  canAcceptUpload?: (uploadId: string) => boolean;
  source: NodeJS.ReadableStream;
  expectBytes: number;
  expectSha256: string;
}

export interface AttachmentSweepSummary {
  expiredPendingDeleted: number;
  expiredBlobsDeleted: number;
  redactedPurged: number;
  redactedFailed: number;
  tmpOrphansDeleted: number;
}

export interface ShowAttachmentView {
  refType: "attachment";
  ref: string;
  attachment: {
    id: string;
    entryId: string;
    realmId: string;
    realmPath: string;
    ordinal: number;
    filename: string;
    mime: string;
    channel: AttachmentChannel;
    bytes: number;
    sha256: string;
    previewMode: AttachmentPreviewMode;
    createdBy: string;
    createdAt: string;
  };
  content: string;
  window: ShowWindow;
  downloadHint: string;
}

export interface RuleBudgetSummary {
  own: number;
  ownLimit: number;
  effective: number;
  rootUnboundOwn?: number;
}

export type AddRuleResult = LedgerRecord & {
  budgetWarnings?: string[];
  ruleBudget?: RuleBudgetSummary;
};

export interface RuleApprovalReviewedAttachment {
  id: string;
  sha256: string;
  filename: string;
  bytes: number;
}

export interface RuleApprovalSupersedeSummary {
  id: string;
  title: string;
  subtype: RuleGuidanceKind;
}

export type RuleBindingMode = "preserve" | "realm" | "explicit";

export interface RuleBindingDiff {
  previousMode: "realm" | "explicit";
  nextMode: "realm" | "explicit";
  previousObjectIds: string[];
  nextObjectIds: string[];
  previousObjectRefs: string[];
  nextObjectRefs: string[];
  previousResourceTags: string[];
  nextResourceTags: string[];
  previousThingId: string | null;
  nextThingId: string | null;
  scopeExpanded: boolean;
  scopeNarrowed: boolean;
  bindingsChanged: boolean;
}

export interface RuleApprovalBindingsSummary {
  objectIds: string[];
  objectRefs: string[];
  resourceTags: string[];
  thingId: string | null;
}

export interface RuleAddPreviewResult {
  preview: true;
  reviewSha: string;
  idempotencyKey: string;
  targetRealmId: string;
  targetRealmPath: string;
  subtype: RuleGuidanceKind;
  suggestedSubtype: RuleGuidanceKind;
  title: string;
  body: string;
  sensitivity: Sensitivity;
  bindingMode: RuleBindingMode;
  effectiveBindings: RuleApprovalBindingsSummary;
  bindingDiff: RuleBindingDiff | null;
  isRealmWall: boolean;
  affectedDescendantCount: number;
  ruleBudget: RuleBudgetSummary | null;
  limits: RuleLimits;
  titleCodePoints: number;
  bodyCodePoints: number;
  warnings: string[];
  hiddenContentWarnings: HiddenRuleContentWarning[];
  missingMethodologySections: MethodologySectionId[];
  methodologyEmptySkeleton: boolean;
  methodologyTitleTriggerable: boolean;
  deadRuleWarning: string | null;
  reclassifyRequired: boolean;
  reclassify: boolean;
  supersedes: RuleApprovalSupersedeSummary[];
  expectedHead: string | null;
  occurredAt?: string | null;
}

export interface ApproveRulePreviewResult {
  preview: true;
  reviewSha: string;
  idempotencyKey?: string;
  proposalId: string;
  proposalRealmId: string;
  proposalRealmPath: string;
  targetRealmId: string;
  targetRealmPath: string;
  subtype: RuleGuidanceKind;
  suggestedSubtype?: RuleGuidanceKind;
  title: string;
  body: string;
  verdictBody: string;
  sourceClosureNeutral: boolean;
  sensitivity: Sensitivity;
  bindingMode?: RuleBindingMode;
  sourceBindings?: RuleApprovalBindingsSummary;
  bindings: RuleApprovalBindingsSummary;
  bindingDiff?: RuleBindingDiff;
  isRealmWall: boolean;
  affectedDescendantCount?: number;
  limits?: RuleLimits;
  titleCodePoints?: number;
  bodyCodePoints?: number;
  hiddenContentWarnings?: HiddenRuleContentWarning[];
  missingMethodologySections?: MethodologySectionId[];
  methodologyEmptySkeleton?: boolean;
  methodologyTitleTriggerable?: boolean;
  deadRuleWarning?: string | null;
  reclassifyRequired?: boolean;
  supersedes: RuleApprovalSupersedeSummary[];
  expectedHead?: string | null;
  reclassify: boolean;
  reviewedAttachments: RuleApprovalReviewedAttachment[];
  budgetWarnings?: string[];
  ruleBudget?: RuleBudgetSummary;
  confirmCommand: string;
  authHint?: string;
}

export interface ApproveRuleCommitResult {
  preview: false;
  proposalId: string;
  ruleId: string;
  closureId: string;
  reviewSha: string;
  replayed: boolean;
  rule: LedgerRecord;
  closure: LedgerRecord;
  budgetWarnings?: string[];
  ruleBudget?: RuleBudgetSummary;
}

export type ApproveRuleResult =
  | ApproveRulePreviewResult
  | ApproveRuleCommitResult;

export interface RejectRulePreviewResult {
  preview: true;
  reviewSha: string;
  idempotencyKey: string;
  proposalId: string;
  proposalRealmId: string;
  proposalRealmPath: string;
  proposalTitle: string;
  reason: string;
  bindings: RuleApprovalBindingsSummary;
  hiddenContentWarnings: HiddenRuleContentWarning[];
}

export interface RejectRuleResult {
  proposalId: string;
  closureId: string;
  replayed: boolean;
  closure: LedgerRecord;
  reviewSha?: string;
}

export interface ArchiveSeabedEntriesResult {
  dryRun: boolean;
  action: "archive" | "unarchive";
  matchedCount: number;
  changedCount: number;
  sampleIds: string[];
  reason: string;
}

export interface ReclassifyManifestItem {
  id: string;
  expectedKind: RecordKind;
  expectedContentHash: string;
  targetKind: RecordKind;
  reason: string;
  /** Optional atomic `applies_when` update (`undefined` = keep unchanged, `null` = clear, string = set). */
  appliesWhen?: string | null;
  /** Verified batch receipt hash emitted on undoManifest items to authorize restoring legacy conditionless decisions. */
  undoBatchHash?: string;
  redacted?: boolean;
}

export interface ReclassifyRecordChange {
  id: string;
  realmId: string;
  fromKind: RecordKind;
  toKind: RecordKind;
  contentHash: string;
  reason: string;
  fromAppliesWhen?: string | null;
  toAppliesWhen?: string | null;
  redacted?: boolean;
}

export interface ReclassifyRecordsResult {
  dryRun: boolean;
  totalRequested: number;
  changedCount: number;
  changes: ReclassifyRecordChange[];
  undoManifest: ReclassifyManifestItem[];
  undoOutPath?: string;
  invalidatedByRedaction?: boolean;
  invalidatedAt?: string;
}

export interface ReclassifyBatchRedactionTombstone {
  manifestHash: string;
  invalidatedByRedaction: true;
  invalidatedAt: string;
}

export interface MigrateV18OfflineOptions {
  sourceHomeDir: string;
  intoDir: string;
  now?: Date;
}

export interface MigrateV18OfflineResult {
  sourceHomeDir: string;
  intoDir: string;
  sourceSchemaVersion: number;
  targetSchemaVersion: number;
  hadLegacyVecItems: boolean;
  copiedTables: number;
  canonicalRowCounts: Record<string, number>;
  copiedAssetDirs: string[];
  copiedAssetFiles: number;
  vecPendingCount: number;
  migratedAt: string;
}

export interface RestoreVerificationRecord {
  verifiedAt: string;
  bundleId: string | null;
  bundleSha256: string | null;
}

export interface RecordRestoreVerificationInput {
  verifiedAt: string;
  bundleId?: string | null;
  bundleSha256?: string | null;
}

export interface RecordRestoreVerificationResult {
  updated: boolean;
  current: RestoreVerificationRecord;
}
