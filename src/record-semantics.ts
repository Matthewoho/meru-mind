import { isRuleAsset } from "./rule-semantics.js";
import type { BehaviorClass, RecordKind, RecordStatus } from "./types.js";

export interface RecordStatusMeta {
  readonly isCurrent: boolean;
  readonly visibleInDefaultSearch: boolean;
  readonly visibleInHistorySearch: boolean;
  readonly visibleInBrief: boolean;
  readonly searchStatusPriority: number;
  readonly allowedAsSupersedeTarget: boolean;
  readonly allowedAsRetireTarget: boolean;
  readonly allowedInIdempotentAutoReuse: boolean;
  readonly includedInReverseRefsActive: boolean;
  readonly includedInReverseRefsHistory: boolean;
}

export interface RecordKindMeta {
  readonly behaviorClass: BehaviorClass;
  readonly everydayWritable: boolean;
  readonly entersBriefActiveDecisions: boolean;
  readonly entersBriefRecentFindings: boolean;
  readonly entersBriefRecentConclusions: boolean;
  readonly authorityTier: number;
  readonly datedAuthorityBand: number;
}

/**
 * Compile-time exhaustive lifecycle semantics for every `RecordStatus`.
 * Any new status added to `RecordStatus` MUST be classified here before compiling.
 */
export const RECORD_STATUS_META: Readonly<
  Record<RecordStatus, RecordStatusMeta>
> = {
  active: {
    isCurrent: true,
    visibleInDefaultSearch: true,
    visibleInHistorySearch: true,
    visibleInBrief: true,
    searchStatusPriority: 3,
    allowedAsSupersedeTarget: true,
    allowedAsRetireTarget: true,
    allowedInIdempotentAutoReuse: true,
    includedInReverseRefsActive: true,
    includedInReverseRefsHistory: true,
  },
  superseded: {
    isCurrent: false,
    visibleInDefaultSearch: false,
    visibleInHistorySearch: true,
    visibleInBrief: false,
    searchStatusPriority: 1,
    allowedAsSupersedeTarget: false,
    allowedAsRetireTarget: false,
    allowedInIdempotentAutoReuse: false,
    includedInReverseRefsActive: false,
    includedInReverseRefsHistory: true,
  },
  retired: {
    isCurrent: false,
    visibleInDefaultSearch: false,
    visibleInHistorySearch: true,
    visibleInBrief: false,
    searchStatusPriority: 1,
    allowedAsSupersedeTarget: false,
    allowedAsRetireTarget: false,
    allowedInIdempotentAutoReuse: false,
    includedInReverseRefsActive: false,
    includedInReverseRefsHistory: true,
  },
  retracted: {
    isCurrent: false,
    visibleInDefaultSearch: false,
    visibleInHistorySearch: false,
    visibleInBrief: false,
    searchStatusPriority: 0,
    allowedAsSupersedeTarget: false,
    allowedAsRetireTarget: false,
    allowedInIdempotentAutoReuse: false,
    includedInReverseRefsActive: false,
    includedInReverseRefsHistory: false,
  },
} as const;

/**
 * Compile-time exhaustive semantics for every `RecordKind`.
 * Note: methodology rules (`kind: "rule", extKind: "methodology"`) override binding-rule
 * authority precedence via `isBindingRule()` in ranking, while `RECORD_KIND_META.rule`
 * holds the binding-rule tier and band.
 */
export const RECORD_KIND_META: Readonly<Record<RecordKind, RecordKindMeta>> = {
  thing: {
    behaviorClass: "conclusion",
    everydayWritable: false,
    entersBriefActiveDecisions: false,
    entersBriefRecentFindings: false,
    entersBriefRecentConclusions: true,
    authorityTier: 2,
    datedAuthorityBand: 1,
  },
  claim: {
    behaviorClass: "conclusion",
    everydayWritable: true,
    entersBriefActiveDecisions: false,
    entersBriefRecentFindings: false,
    entersBriefRecentConclusions: true,
    authorityTier: 1,
    datedAuthorityBand: 1,
  },
  proposal: {
    behaviorClass: "conclusion",
    everydayWritable: true,
    entersBriefActiveDecisions: false,
    entersBriefRecentFindings: false,
    entersBriefRecentConclusions: true,
    authorityTier: 1,
    datedAuthorityBand: 1,
  },
  verdict: {
    behaviorClass: "conclusion",
    everydayWritable: true,
    entersBriefActiveDecisions: false,
    entersBriefRecentFindings: false,
    entersBriefRecentConclusions: true,
    authorityTier: 2,
    datedAuthorityBand: 1,
  },
  finding: {
    behaviorClass: "conclusion",
    everydayWritable: true,
    entersBriefActiveDecisions: false,
    entersBriefRecentFindings: true,
    entersBriefRecentConclusions: true,
    authorityTier: 2,
    datedAuthorityBand: 1,
  },
  receipt: {
    behaviorClass: "conclusion",
    everydayWritable: true,
    entersBriefActiveDecisions: false,
    entersBriefRecentFindings: false,
    entersBriefRecentConclusions: false,
    authorityTier: 2,
    datedAuthorityBand: 1,
  },
  decision: {
    behaviorClass: "conclusion",
    everydayWritable: true,
    entersBriefActiveDecisions: true,
    entersBriefRecentFindings: false,
    entersBriefRecentConclusions: true,
    authorityTier: 4,
    datedAuthorityBand: 2,
  },
  rule: {
    behaviorClass: "rule",
    everydayWritable: false,
    entersBriefActiveDecisions: false,
    entersBriefRecentFindings: false,
    entersBriefRecentConclusions: false,
    authorityTier: 5,
    datedAuthorityBand: 3,
  },
} as const;

export const ALL_RECORD_KINDS = [
  "thing",
  "claim",
  "proposal",
  "verdict",
  "finding",
  "receipt",
  "decision",
  "rule",
] as const satisfies readonly RecordKind[];

export const ALL_RECORD_KINDS_SET: ReadonlySet<string> = new Set<string>(
  ALL_RECORD_KINDS,
);

export const NON_RULE_RECORD_KINDS: readonly RecordKind[] =
  ALL_RECORD_KINDS.filter((k) => !isRuleAsset({ kind: k }));

export const NON_RULE_RECORD_KINDS_SET: ReadonlySet<string> = new Set<string>(
  NON_RULE_RECORD_KINDS,
);

export const EVERYDAY_WRITABLE_RECORD_KINDS: readonly RecordKind[] = [
  "finding",
  "receipt",
  "decision",
  "proposal",
  "claim",
  "verdict",
].filter((k): k is RecordKind => RECORD_KIND_META[k as RecordKind].everydayWritable);

export const EVERYDAY_WRITABLE_RECORD_KINDS_SET: ReadonlySet<string> =
  new Set<string>(EVERYDAY_WRITABLE_RECORD_KINDS);

export const BRIEF_RECENT_CONCLUSION_KINDS: readonly RecordKind[] =
  ALL_RECORD_KINDS.filter((k) => RECORD_KIND_META[k].entersBriefRecentConclusions);

export const ALL_RECORD_STATUSES = [
  "active",
  "superseded",
  "retired",
  "retracted",
] as const satisfies readonly RecordStatus[];

export const ALL_RECORD_STATUSES_SET: ReadonlySet<string> = new Set<string>(
  ALL_RECORD_STATUSES,
);

export const HISTORY_VISIBLE_RECORD_STATUSES: readonly RecordStatus[] =
  ALL_RECORD_STATUSES.filter(
    (s) => RECORD_STATUS_META[s].visibleInHistorySearch,
  );

export const REVERSE_REF_ACTIVE_RECORD_STATUSES: readonly RecordStatus[] =
  ALL_RECORD_STATUSES.filter(
    (s) => RECORD_STATUS_META[s].includedInReverseRefsActive,
  );

export const REVERSE_REF_HISTORY_RECORD_STATUSES: readonly RecordStatus[] =
  ALL_RECORD_STATUSES.filter(
    (s) => RECORD_STATUS_META[s].includedInReverseRefsHistory,
  );

export function isValidRecordKind(kind: string): kind is RecordKind {
  return ALL_RECORD_KINDS_SET.has(kind);
}

export function isValidRecordStatus(status: string): status is RecordStatus {
  return ALL_RECORD_STATUSES_SET.has(status);
}

export function getRecordStatusMeta(status: RecordStatus): RecordStatusMeta {
  return RECORD_STATUS_META[status];
}

export function getRecordKindMeta(kind: RecordKind): RecordKindMeta {
  return RECORD_KIND_META[kind];
}
