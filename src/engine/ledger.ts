import crypto from "node:crypto";
import {
  assertSafeIdentifier,
  normalizeSafeRelPath,
} from "../adapters/local-drive.js";
import { buildRecordFtsBody } from "../format/snippet.js";
import {
  validateAppliesWhen,
  validateStrictOccurredAt,
} from "../query/params.js";
import {
  assertAccess,
  assertRuleGovernancePermission,
  assertRuleGovernanceWrite,
  assertWriteAccess,
  assertWritePermission,
  findEffectiveArchivedRealm,
  getAncestorIds,
  getDescendantIds,
  intersectAccessScopes,
  resolveAccess,
  resolveAccessScope,
  resolveRuleGovernanceWriteAccess,
  resolveWriteAccess,
} from "../policy.js";
import type {
  AttachmentStoragePort,
  BlobPort,
  DbPort,
  DrivePort,
  EmbedderPort,
} from "../ports.js";
import {
  ALL_RECORD_KINDS_SET,
  EVERYDAY_WRITABLE_RECORD_KINDS_SET,
  RECORD_STATUS_META,
  analyzeMethodologyStructure,
  detectHiddenRuleContent,
  getRuleGuidanceKind,
  getRuleLimits,
  isBindingRule,
  isRuleAsset,
  MindError,
  type AccessScope,
  type Actor,
  type ApproveRuleCommitResult,
  type ApproveRulePreviewResult,
  type ApproveRuleResult,
  type ArchiveSeabedEntriesResult,
  type AttachmentInput,
  type AttachmentSweepSummary,
  type DriveFileContent,
  type DriveFileMeta,
  type EntryAttachmentRecord,
  type LedgerRecord,
  type MountScope,
  type MovedEntryItem,
  type MoveEntriesResult,
  type Organization,
  type OrgPolicy,
  type PendingUploadRecord,
  type Realm,
  type RealmArchiveResult,
  type RealmMount,
  type RealmUnarchiveResult,
  type RecordKind,
  type ReclassifyManifestItem,
  type ReclassifyRecordChange,
  type ReclassifyRecordsResult,
  type RedactInput,
  type RedactResult,
  type ReferencingRecord,
  type RejectRulePreviewResult,
  type RejectRuleResult,
  type RuleAddPreviewResult,
  type RuleApprovalBindingsSummary,
  type RuleBindingDiff,
  type RuleBindingMode,
  type RuleBudgetSummary,
  type RuleSubtype,
  type SeabedEntry,
  type SeabedKind,
  type Sensitivity,
  type SupersedeChainResult,
  type TokenWriteScope,
} from "../types.js";
import {
  extKindToRuleSubtype,
  isRuleSubtypeMethodology,
  normalizeRuleText,
  ruleSubtypeToExtKind,
  ruleSubtypeToGuidanceKind,
} from "../rule-semantics.js";
import {
  appendAttachmentText,
  attachmentBlocklistKey,
  classifyAndExtractAttachmentBodyText,
  isIndexableAttachmentCandidate,
  normalizeAttachmentMime,
  OPAQUE_UPLOAD_NOT_FOUND,
  PENDING_UPLOAD_TTL_MS,
  readBoundedAttachmentBuffer,
  validateAttachmentInputs,
} from "./attachments.js";
import {
  computeDuplicateObjectKeys,
  formatCanonicalObjectRef,
  formatLocalRetryFlagParts,
  formatLosslessShellArg,
  formatShellSafeArg,
  type LocalActorRetryFlags,
} from "./refs.js";
import {
  computeRuleBudgetForRealm,
  extractRuleBodyText,
} from "./object-rules.js";
import {
  assertNoNulByte,
  assertValidRuleWriteContent,
  computeRuleAddReviewSha,
  computeRuleApprovalReviewSha,
  computeRuleApprovalReviewShaV1,
  computeRuleApprovalReviewShaV1WithVerdictBody,
  computeRuleApprovalReviewShaV2,
  computeRuleRejectReviewSha,
  deriveRuleGovernanceIdempotencyKey,
  normalizeReviewShaPrefix,
  parseOptionalRuleSubtype,
  type RuleHeadBindingDigest,
} from "./rule-validation.js";
import { assertNoAccidentalSecret } from "./secret-guard.js";
import { normalizeScopeText } from "./scope-text.js";
import {
  getOriginSessionHmacKey,
  isVerifiedStoredOriginSessionHash,
  resolveStoredOriginSession,
  sanitizePublicOriginSession,
} from "./session-provenance.js";
import { UNFILED_RECORD_KINDS_SET } from "./unfiled.js";
import {
  createVisibilityHelpers,
  normalizeRefValue,
  parseDriveSourceRef,
  RECORD_PAYLOAD_REF_KEYS,
  sanitizeRealmsForScope,
  type VisibilityHelpers,
} from "./visibility.js";
import {
  buildWriteRecordPayload,
  computeFileContentSha256,
  computePayloadHash,
  computeRecordContentSha256,
  computeSeabedContentSha256,
  REDACTED_CONTENT_BLOCKED_MSG,
  REDACTED_CONTENT_TRY_HINT,
  sha256Bytes,
} from "./content-hash.js";
import {
  normalizeResourceTag,
  OPAQUE_ENTRY_NOT_FOUND,
  OPAQUE_OBJECT_NOT_FOUND,
  resolveVisibleRealm,
} from "./objects.js";

export { computePayloadHash };

const VALID_SEABED_KINDS = new Set<string>([
  "message",
  "artifact",
  "evidence",
  "signal",
]);
const VALID_RECORD_KINDS = ALL_RECORD_KINDS_SET;
const VALID_MOUNT_SCOPES = new Set<string>(["all", "ledger", "drive"]);
const VALID_ACTOR_KINDS = new Set<string>(["human", "agent", "system"]);
const VALID_ORG_POLICIES = new Set<string>(["open", "tree"]);
const VALID_SENSITIVITIES = new Set<string>([
  "public",
  "internal",
  "confidential",
  "secret",
]);

function validateSensitivity(raw?: Sensitivity): Sensitivity {
  const sensitivity = raw ?? "internal";
  if (!VALID_SENSITIVITIES.has(sensitivity)) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid sensitivity: "${String(sensitivity)}"`,
    );
  }
  return sensitivity;
}

const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function assertValidIdempotencyKeyChars(raw?: string): void {
  if (typeof raw !== "string") return;
  if (raw.includes("\0")) {
    throw new MindError(
      "INVALID_INPUT",
      "idempotencyKey cannot contain NUL bytes",
    );
  }
  if (LONE_SURROGATE_RE.test(raw)) {
    throw new MindError(
      "INVALID_INPUT",
      "idempotencyKey must be well-formed Unicode (no lone surrogates)",
    );
  }
}

function hasInvalidIdempotencyKeyChars(raw: string): boolean {
  return raw.includes("\0") || LONE_SURROGATE_RE.test(raw);
}

function normalizeIdempotencyKey(raw?: string): string | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new MindError(
      "INVALID_INPUT",
      "idempotencyKey cannot be empty when provided",
    );
  }
  return trimmed;
}

function validateActor(actor: Actor): Actor {
  if (!actor || !actor.id?.trim()) {
    throw new MindError("INVALID_INPUT", "Actor id cannot be empty");
  }
  if (!VALID_ACTOR_KINDS.has(actor.kind)) {
    throw new MindError("INVALID_INPUT", `Invalid actor kind: "${String(actor.kind)}"`);
  }
  const family = actor.family?.trim();
  return {
    id: actor.id.trim(),
    kind: actor.kind,
    ...(family ? { family } : {}),
  };
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function normalizeSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug) {
    throw new MindError("INVALID_INPUT", `Invalid slug: "${raw}"`);
  }
  return slug;
}

function normalizeRealmScope(raw: string): string {
  const normalized = normalizeScopeText(raw, {
    label: "Realm scope",
    allowEmpty: false,
    surfaceHint: "Remove any plaintext credential from --scope",
  });
  return normalized!;
}

function stripIdFromHardFacts(value: unknown, entryId: string): unknown {
  const normTarget = normalizeRefValue(entryId);
  const matchesTarget = (candidate: unknown): boolean =>
    typeof candidate === "string" &&
    (candidate === entryId ||
      (normTarget.length > 0 && normalizeRefValue(candidate) === normTarget));
  if (Array.isArray(value)) {
    return value
      .filter((item) => !matchesTarget(item))
      .map((item) => stripIdFromHardFacts(item, entryId));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (matchesTarget(v)) continue;
      out[k] = stripIdFromHardFacts(v, entryId);
    }
    return out;
  }
  return value;
}

export interface IndexHooks {
  indexSeabed(entry: SeabedEntry): Promise<void>;
  indexRecord(record: LedgerRecord): Promise<void>;
}

export function isAllowedSupersedeKind(
  nextKind: RecordKind,
  prevKind: RecordKind,
): boolean {
  if (nextKind === prevKind) return true;
  if (nextKind === "rule" || prevKind === "rule") return false;
  if (
    nextKind === "decision" &&
    (prevKind === "proposal" || prevKind === "claim" || prevKind === "finding")
  ) {
    return true;
  }
  if (
    nextKind === "finding" &&
    (prevKind === "claim" || prevKind === "proposal")
  ) {
    return true;
  }
  return false;
}

export const DEFAULT_ROOT_REALM_SCOPE =
  "Include: org-wide rules and decisions that bind every realm. Exclude: anything a child realm owns.";

export interface PrepareAndPromoteAttachmentsParams {
  db: DbPort;
  storage: AttachmentStoragePort;
  orgId: string;
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  assetKind: "ledger" | "rule" | "seabed";
  sensitivity: Sensitivity;
  attachments?: AttachmentInput[];
  idempotencyKey?: string | null;
  writeScope?: TokenWriteScope;
  orgRuleAdmin?: boolean;
  allowRedactedReingest?: boolean;
  nowIso?: string;
}

const VERIFIED_PROMOTION_PROOF = Symbol("meru.verifiedPromotionProof");
const VERDICT_PROPOSAL_CLOSURE_PROOF = Symbol("meru.verdictProposalClosureProof");
export const INTERNAL_IDEMPOTENT_REPLAY = Symbol("meru.internalIdempotentReplay");

export function markInternalIdempotentReplay<T extends object>(value: T): T {
  Object.defineProperty(value, INTERNAL_IDEMPOTENT_REPLAY, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return value;
}

export function isInternalIdempotentReplay(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    (value as Record<symbol, unknown>)[INTERNAL_IDEMPOTENT_REPLAY] === true
  );
}

type VerifiedPromotionProofMap = Map<
  string,
  {
    storageKey: string;
    expectedBytes: number;
    sha256: string;
    bodyText: string | null;
  }
>;

interface VerdictProposalClosureProof {
  readonly actorId: string;
  readonly orgId: string;
  readonly sourceRealmId: string;
  readonly proposalId: string;
  readonly op: "approve" | "reject";
  readonly ruleId?: string;
  readonly freshRuleInsertProof?: symbol;
}

/**
 * Package-internal capability token allowing ONLY `src/engine/importer.ts` to ingest
 * historical `kind = "decision"` records without `appliesWhen`.
 * NEVER re-export from `src/index.ts`.
 */
export const INTERNAL_LEGACY_IMPORT_ALLOW_NULL_APPLIES_WHEN = Symbol(
  "meru.internal.legacyImportAllowNullAppliesWhen",
);

interface AttachmentTxInternalContext {
  readonly fromAsync?: true;
  readonly [VERIFIED_PROMOTION_PROOF]?: VerifiedPromotionProofMap;
  readonly [VERDICT_PROPOSAL_CLOSURE_PROOF]?: VerdictProposalClosureProof;
  readonly [INTERNAL_LEGACY_IMPORT_ALLOW_NULL_APPLIES_WHEN]?: true;
  readonly mintFreshRuleInsertProof?: true;
  idempotentHit: boolean;
  freshRuleInsertProof?: symbol;
  semanticRetryPendingRows: PendingUploadRecord[];
}

function buildMixedLifecycleConflictHint(params: {
  targetRealmPath: string;
  kind: RecordKind;
  isRule: boolean;
  validatedAppliesWhen: string | null;
  supersedesList: readonly string[];
  retiresList: readonly string[];
  replaceIn: "supersedes" | "retires";
  staleId: string;
  currentHeadId: string;
  refs: readonly string[];
  objectIds: readonly string[];
  resourceTags: readonly string[];
  retryAboutRefs?: readonly string[];
  thingId?: string | null;
}): string {
  const dedup = (ids: readonly string[]): string[] =>
    Array.from(new Set(ids.filter(Boolean)));
  const nextSupersedes = dedup(
    params.replaceIn === "supersedes"
      ? params.supersedesList.map((id) =>
          id === params.staleId ? params.currentHeadId : id,
        )
      : params.supersedesList,
  );
  const nextRetires = dedup(
    params.replaceIn === "retires"
      ? params.retiresList.map((id) =>
          id === params.staleId ? params.currentHeadId : id,
        )
      : params.retiresList,
  );
  const nextRetiresSet = new Set(nextRetires);
  const overlap = nextSupersedes.filter((id) => nextRetiresSet.has(id));
  if (overlap.length > 0) {
    const overlapJoined = overlap.join(", ");
    return `Replacing stale ${params.staleId} with ${params.currentHeadId} causes --supersedes / --retires overlap on ${overlapJoined}; run \`meru-mind show ${formatShellSafeArg(params.currentHeadId)}\` and choose either --supersedes or --retires without duplicating ${overlapJoined}.`;
  }
  const realmSafe = formatShellSafeArg(params.targetRealmPath);
  const supParts = nextSupersedes.map(
    (id) => `--supersedes ${formatShellSafeArg(id)}`,
  );
  if (params.isRule) {
    const supSegment = supParts.length > 0 ? ` ${supParts.join(" ")}` : "";
    return `meru-mind rule add --in ${realmSafe}${supSegment} --title "<title>" --body "<body>" --as-human`;
  }
  const whenPart =
    params.kind === "decision"
      ? params.validatedAppliesWhen
        ? ` --when ${formatLosslessShellArg(params.validatedAppliesWhen)}`
        : ' --when "<when it applies>"'
      : "";
  const lifecycleParts: string[] = [
    ...supParts,
    ...nextRetires.map((id) => `--retires ${formatShellSafeArg(id)}`),
  ];
  if (params.kind === "receipt") {
    let hasReceiptAnchor = false;
    for (const refId of params.refs) {
      lifecycleParts.push(`--because ${formatShellSafeArg(refId)}`);
      hasReceiptAnchor = true;
    }
    const rawAboutArgs =
      params.retryAboutRefs && params.retryAboutRefs.length > 0
        ? params.retryAboutRefs.filter(
            (a) => a.trim().toLowerCase() !== "none",
          )
        : [...params.objectIds, ...params.resourceTags];
    for (const aboutArg of rawAboutArgs) {
      lifecycleParts.push(`--about ${formatLosslessShellArg(aboutArg)}`);
      hasReceiptAnchor = true;
    }
    if (!hasReceiptAnchor) {
      const fallbackAnchor =
        typeof params.thingId === "string" && params.thingId.trim()
          ? params.thingId.trim()
          : "<rec_id>";
      lifecycleParts.push(`--because ${formatShellSafeArg(fallbackAnchor)}`);
    }
  }
  const lifecycleSuffix =
    lifecycleParts.length > 0 ? ` ${lifecycleParts.join(" ")}` : "";
  return `meru-mind write --in ${realmSafe} --kind ${params.kind}${whenPart}${lifecycleSuffix} --title "<title>" --body "<body>"`;
}

const RULE_REVIEW_IDEM_HASH_RE =
  /^rule_review_v1:([0-9a-f]{64}):([0-9a-f]{64})$/i;

function formatRuleReviewIdemPayloadHash(
  basePayloadHash: string,
  committedReviewSha: string,
): string {
  return `rule_review_v1:${basePayloadHash.toLowerCase()}:${committedReviewSha.toLowerCase()}`;
}

function parseRuleReviewIdemPayloadHash(
  raw: string,
): { basePayloadHash: string; committedReviewSha: string } | null {
  const m = RULE_REVIEW_IDEM_HASH_RE.exec(raw);
  if (!m) return null;
  return {
    basePayloadHash: m[1]!.toLowerCase(),
    committedReviewSha: m[2]!.toLowerCase(),
  };
}

function parseOptionalRuleBindingMode(
  raw: unknown,
): RuleBindingMode | undefined {
  if (raw === undefined) return undefined;
  if (raw === "preserve" || raw === "realm" || raw === "explicit") {
    return raw;
  }
  throw new MindError(
    "INVALID_INPUT",
    `Invalid bindingMode "${String(raw)}"; expected "preserve", "realm", or "explicit"`,
    { reason: "invalid_binding_mode" },
  );
}

function assertExpectedHeadMatchesSupersedes(
  expectedHead: string | null | undefined,
  supersedesIds: string[],
): string | null | undefined {
  if (expectedHead === undefined) return undefined;
  if (expectedHead === null) {
    if (supersedesIds.length > 0) {
      throw new MindError(
        "CONFLICT",
        `expectedHead is null (create new rule) but supersedesIds were provided: ${supersedesIds.join(", ")}`,
        { reason: "expected_head_mismatch" },
      );
    }
    return null;
  }
  const exp = expectedHead.trim();
  if (!exp) {
    throw new MindError(
      "INVALID_INPUT",
      "expectedHead must be null or a non-empty record ID",
    );
  }
  if (supersedesIds.length !== 1 || supersedesIds[0] !== exp) {
    throw new MindError(
      "CONFLICT",
      `expectedHead "${exp}" requires supersedesIds to match ["${exp}"]`,
      { reason: "expected_head_mismatch" },
    );
  }
  return exp;
}

/**
 * Authorizes closing a proposal with a controlled `verdict` in its owning realm:
 * permits normal `ledger/content` writers (preserving self & subtree human flows)
 * OR a verified `orgRuleAdmin` acting under rule-governance authority on that realm
 * without ever granting general descendant `ledger/content` write permissions.
 */
function assertProposalClosureWriteAccess(params: {
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  proposalRealmId: string;
  orgPolicy: OrgPolicy;
  writeScope: TokenWriteScope;
  orgRuleAdmin?: boolean;
  scope?: AccessScope;
}): void {
  const contentAccess = resolveWriteAccess({
    realms: params.realms,
    mounts: params.mounts,
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.proposalRealmId,
    assetKind: "ledger",
    orgPolicy: params.orgPolicy,
    writeScope: params.writeScope,
    category: "content",
  });
  if (contentAccess === "write") {
    assertWriteAccess({
      realms: params.realms,
      mounts: params.mounts,
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId: params.proposalRealmId,
      assetKind: "ledger",
      orgPolicy: params.orgPolicy,
      writeScope: params.writeScope,
      category: "content",
      scope: params.scope,
    });
    return;
  }
  if (params.orgRuleAdmin === true) {
    assertRuleGovernanceWrite({
      realms: params.realms,
      mounts: params.mounts,
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId: params.proposalRealmId,
      orgPolicy: params.orgPolicy,
      writeScope: params.writeScope,
      orgRuleAdmin: true,
      scope: params.scope,
    });
    return;
  }
  assertWriteAccess({
    realms: params.realms,
    mounts: params.mounts,
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.proposalRealmId,
    assetKind: "ledger",
    orgPolicy: params.orgPolicy,
    writeScope: params.writeScope,
    category: "content",
    scope: params.scope,
  });
}

function computeRuleBindingDiff(params: {
  previous: RuleApprovalBindingsSummary;
  next: RuleApprovalBindingsSummary;
}): RuleBindingDiff {
  const prevKeys = new Set<string>([
    ...params.previous.objectIds.map((id) => `obj:${id}`),
    ...params.previous.resourceTags.map((t) => `tag:${t}`),
    ...(params.previous.thingId ? [`thing:${params.previous.thingId}`] : []),
  ]);
  const nextKeys = new Set<string>([
    ...params.next.objectIds.map((id) => `obj:${id}`),
    ...params.next.resourceTags.map((t) => `tag:${t}`),
    ...(params.next.thingId ? [`thing:${params.next.thingId}`] : []),
  ]);
  const previousMode: "realm" | "explicit" =
    prevKeys.size === 0 ? "realm" : "explicit";
  const nextMode: "realm" | "explicit" =
    nextKeys.size === 0 ? "realm" : "explicit";

  let hasAdded = false;
  for (const k of nextKeys) {
    if (!prevKeys.has(k)) {
      hasAdded = true;
      break;
    }
  }
  let hasRemoved = false;
  for (const k of prevKeys) {
    if (!nextKeys.has(k)) {
      hasRemoved = true;
      break;
    }
  }
  const bindingsChanged = hasAdded || hasRemoved;

  let scopeExpanded = false;
  let scopeNarrowed = false;
  if (previousMode === "explicit" && nextMode === "realm") {
    scopeExpanded = true;
  } else if (previousMode === "realm" && nextMode === "explicit") {
    scopeNarrowed = true;
  } else if (previousMode === "explicit" && nextMode === "explicit") {
    scopeExpanded = hasAdded;
    scopeNarrowed = hasRemoved;
  }

  return {
    previousMode,
    nextMode,
    previousObjectIds: [...params.previous.objectIds],
    nextObjectIds: [...params.next.objectIds],
    previousObjectRefs: [...params.previous.objectRefs],
    nextObjectRefs: [...params.next.objectRefs],
    previousResourceTags: [...params.previous.resourceTags],
    nextResourceTags: [...params.next.resourceTags],
    previousThingId: params.previous.thingId,
    nextThingId: params.next.thingId,
    scopeExpanded,
    scopeNarrowed,
    bindingsChanged,
  };
}

/**
 * Checks whether any bound object sits outside the governed subtree of `targetRealmId`.
 * `collectObjectScopedRules` only delivers rules located in `{ object.realmId } ∪ ancestors(object.realmId)`,
 * so placing an object-scoped rule in a descendant or sibling of the object's realm produces a dead rule.
 */
function computeDeadRuleWarning(params: {
  orgRealmsById: Map<string, Realm>;
  targetRealmId: string;
  targetRealmPath: string;
  effectiveObjectIds: string[];
  visibleObjectsById: Map<string, { id: string; realmId: string; kind: string; name: string }>;
  formatObjectRef: (oid: string) => string;
  getRealmPath: (realmId: string) => string;
}): string | null {
  if (params.effectiveObjectIds.length === 0) return null;
  const unreachable: string[] = [];
  for (const oid of params.effectiveObjectIds) {
    const obj = params.visibleObjectsById.get(oid);
    if (!obj) continue;
    const objAncestors = getAncestorIds(params.orgRealmsById, obj.realmId);
    const isGovernedByTarget =
      obj.realmId === params.targetRealmId ||
      objAncestors.includes(params.targetRealmId);
    if (!isGovernedByTarget) {
      unreachable.push(
        `${params.formatObjectRef(oid)} (in ${params.getRealmPath(obj.realmId)})`,
      );
    }
  }
  if (unreachable.length === 0) return null;
  return `Dead-rule risk: bound object(s) ${unreachable.join(", ")} are outside the governed subtree of "${params.targetRealmPath}" (object-scoped rules only govern objects in the rule's own realm or its descendants). Place this rule in a common ancestor realm or switch bindingMode to "realm".`;
}

function countVisibleActiveDescendants(params: {
  orgRealms: Realm[];
  targetRealmId: string;
  readableLedgerSet: Set<string>;
}): number {
  return getDescendantIds(params.orgRealms, params.targetRealmId).filter(
    (id) =>
      params.readableLedgerSet.has(id) &&
      !findEffectiveArchivedRealm(params.orgRealms, id),
  ).length;
}

export interface PreparedAttachmentsResult {
  normalizedAttachments: AttachmentInput[];
  tmpKeysToCleanup: string[];
  [VERIFIED_PROMOTION_PROOF]?: VerifiedPromotionProofMap;
}

/**
 * Out-of-transaction preflight and idempotent storage promotion for entry attachments.
 * Runs strictly BEFORE `BEGIN IMMEDIATE` so no network/filesystem I/O happens inside SQLite locks.
 * If the subsequent SQLite transaction fails, no rollback compensation is needed: pending rows stay
 * unconsumed, promoted bytes remain at their pre-allocated final key, retries succeed idempotently,
 * and abandoned uploads are swept after 24 hours.
 */
export async function prepareAndPromoteAttachments(
  params: PrepareAndPromoteAttachmentsParams,
): Promise<PreparedAttachmentsResult> {
  const normalizedAttachments = validateAttachmentInputs(params.attachments);
  if (normalizedAttachments.length === 0) {
    return { normalizedAttachments: [], tmpKeysToCleanup: [] };
  }
  if (params.sensitivity === "secret") {
    throw new MindError(
      "INVALID_INPUT",
      "Secret entries cannot accept file attachments",
    );
  }

  const actor = validateActor(params.actor);
  const nowIso = params.nowIso ?? new Date().toISOString();
  const idempotencyKey = normalizeIdempotencyKey(
    params.idempotencyKey ?? undefined,
  );
  const allowRedacted =
    params.allowRedactedReingest === true && actor.kind === "human";

  const realms = params.db.listRealms();
  const mounts = params.db.listMounts();
  const orgPolicy = params.db.getOrg(params.orgId)?.policy ?? "tree";
  const assertAttachmentPermission = () => {
    if (params.assetKind === "rule") {
      assertRuleGovernancePermission({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        targetRealmId: params.targetRealmId,
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        orgRuleAdmin: params.orgRuleAdmin === true,
      });
    } else {
      assertWritePermission({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        targetRealmId: params.targetRealmId,
        assetKind: params.assetKind,
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        category: "content",
      });
    }
  };
  const assertAttachmentWrite = () => {
    if (params.assetKind === "rule") {
      assertRuleGovernanceWrite({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        targetRealmId: params.targetRealmId,
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        orgRuleAdmin: params.orgRuleAdmin === true,
      });
    } else {
      assertWriteAccess({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        targetRealmId: params.targetRealmId,
        assetKind: params.assetKind,
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        category: "content",
      });
    }
  };
  // Check write permission WITHOUT archive freeze BEFORE idempotency lookup so archived-realm replays succeed.
  assertAttachmentPermission();

  if (idempotencyKey) {
    assertValidIdempotencyKeyChars(idempotencyKey);
    const existingKey = params.db.getIdempotencyKey(
      params.orgId,
      idempotencyKey,
    );
    if (existingKey) {
      // If any incoming uploadId is an unconsumed reservation owned by this actor,
      // verify real uploaded bytes exist BEFORE letting the existing-key replay/mismatch branch run
      // (eliminates pre-upload idempotency/blocklist probes while preserving post-GC exact replays).
      for (const att of normalizedAttachments) {
        const row = params.db.getPendingUpload(att.uploadId);
        if (
          row &&
          row.orgId === params.orgId &&
          row.actorId === actor.id &&
          row.boundRealmId === params.viewerRealmId &&
          row.consumedAt === null
        ) {
          if (row.expiresAt <= nowIso) {
            throw new MindError("NOT_FOUND", OPAQUE_UPLOAD_NOT_FOUND);
          }
          if (
            params.storage.hasStagedObject ||
            params.storage.hasCommittedObject
          ) {
            const hasBytes =
              (params.storage.hasStagedObject?.(
                row.tmpKey,
                row.expectedBytes,
              ) ??
                false) ||
              (params.storage.hasCommittedObject?.(
                row.storageKey,
                row.expectedBytes,
              ) ??
                false);
            if (!hasBytes) {
              throw new MindError(
                "INVALID_INPUT",
                "Uploaded file not found; upload bytes before writing entry",
              );
            }
          } else {
            try {
              await params.storage.promote({
                tmpKey: row.tmpKey,
                finalKey: row.storageKey,
                expectBytes: row.expectedBytes,
                expectSha256: row.declaredSha256,
              });
            } catch (err) {
              if (err instanceof MindError && err.code === "NOT_FOUND") {
                throw new MindError(
                  "INVALID_INPUT",
                  "Uploaded file not found; upload bytes before writing entry",
                );
              }
              throw err;
            }
          }
        }
      }
      return { normalizedAttachments, tmpKeysToCleanup: [] };
    }
  }

  // Not an existing-key replay: enforce archive freeze BEFORE promoting any bytes.
  assertAttachmentWrite();

  const toPromote: PendingUploadRecord[] = [];
  for (const att of normalizedAttachments) {
    const row = params.db.getPendingUpload(att.uploadId);
    if (
      !row ||
      row.orgId !== params.orgId ||
      row.actorId !== actor.id ||
      row.boundRealmId !== params.viewerRealmId ||
      row.consumedAt !== null ||
      row.expiresAt <= nowIso
    ) {
      throw new MindError("NOT_FOUND", OPAQUE_UPLOAD_NOT_FOUND);
    }
    toPromote.push(row);
  }

  const tmpKeysToCleanup: string[] = [];
  const promotionProof: VerifiedPromotionProofMap = new Map();
  const captionByUploadId = new Map(
    normalizedAttachments.map((a) => [a.uploadId, a.caption]),
  );
  for (const row of toPromote) {
    // Promote FIRST: local staging only publishes <tmpKey> after SHA-256 verification,
    // so succeeding here proves possession of the real plaintext bytes before checking blocklist.
    await params.storage.promote({
      tmpKey: row.tmpKey,
      finalKey: row.storageKey,
      expectBytes: row.expectedBytes,
      expectSha256: row.declaredSha256,
    });
    let extractedBodyText: string | null = null;
    if (
      isIndexableAttachmentCandidate(row.filename, row.mime) &&
      typeof params.storage.openReadStream === "function"
    ) {
      const { buffer, streamTruncated } = await readBoundedAttachmentBuffer(
        params.storage.openReadStream(row.storageKey),
      );
      const classified = classifyAndExtractAttachmentBodyText({
        filename: row.filename,
        mime: row.mime,
        buffer,
        streamTruncated,
      });
      extractedBodyText =
        classified.status === "extracted"
          ? classified.text
          : classified.status === "empty_text"
            ? ""
            : null;
    }
    promotionProof.set(row.uploadId, {
      storageKey: row.storageKey,
      expectedBytes: row.expectedBytes,
      sha256: row.declaredSha256,
      bodyText: extractedBodyText,
    });
    tmpKeysToCleanup.push(row.tmpKey);
  }

  // Zero hash-only blocklist oracle: check redacted_blocklist ONLY AFTER verified bytes exist.
  if (!allowRedacted) {
    for (const row of toPromote) {
      if (
        params.db.isContentShaBlocked(
          params.orgId,
          attachmentBlocklistKey(row.declaredSha256),
        )
      ) {
        throw new MindError("ACCESS_DENIED", REDACTED_CONTENT_BLOCKED_MSG, {
          reason: "redacted_blocklist",
          try: REDACTED_CONTENT_TRY_HINT,
        });
      }
    }
  }

  // Pre-index secret guard: scan attachment filenames, captions, and extracted .md/.txt body text
  // BEFORE committing or indexing any non-secret attachment.
  for (const row of toPromote) {
    const proof = promotionProof.get(row.uploadId);
    assertNoAccidentalSecret({
      texts: [
        row.filename,
        captionByUploadId.get(row.uploadId),
        proof?.bodyText,
      ],
      sensitivity: params.sensitivity,
      surfaceHint:
        "Remove the plaintext credential from the attachment filename, caption, or file contents before attaching",
    });
  }

  return {
    normalizedAttachments,
    tmpKeysToCleanup,
    [VERIFIED_PROMOTION_PROOF]: promotionProof,
  };
}

const PURE_SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const pendingSweepCursors = new WeakMap<
  DbPort,
  { expiresAt: string; uploadId: string }
>();
const redactedSweepCursors = new WeakMap<
  DbPort,
  { redactedAt: string; id: string }
>();

/**
 * DB-driven lazy attachment garbage collector (zero background timers).
 * Intended to run once on startup and at most once per hour on upload creation:
 * 1. Scans expired `pending_uploads` rows (`expires_at <= now`); for unconsumed rows atomically
 *    claims the reservation in SQLite before deleting BOTH `tmp_key` and `storage_key` so
 *    concurrent writes cannot commit a row under cleanup and failed deletes are retried.
 *    Persists the sweep cursor across runs (and scans newest rows on bounded runs) so
 *    persistently failing reservations never starve newer expired reservations.
 *    Consumed rows only drop the DB tracking row (never touching committed blob bytes).
 * 2. Retries deleting `entry_blobs` where `redacted_at IS NOT NULL AND purged_at IS NULL`,
 *    persisting the sweep cursor across runs so persistently failing rows never starve later blobs.
 * 3. Sweeps orphaned local `tmp/` files (including `.part_*`) older than 24h (no-op on S3).
 */
export async function sweepAttachments(
  db: DbPort,
  storage: AttachmentStoragePort,
  nowMs: number = Date.now(),
  options?: {
    batchLimit?: number;
    tmpOlderThanMs?: number;
    maxPendingBatches?: number;
    maxRedactedBatches?: number;
  },
): Promise<AttachmentSweepSummary> {
  const nowIso = new Date(nowMs).toISOString();
  const batchLimit = Math.max(1, options?.batchLimit ?? 100);
  const rawMaxPendingBatches = options?.maxPendingBatches ?? 10;
  const isUnboundedPending =
    rawMaxPendingBatches === Number.POSITIVE_INFINITY;
  const maxPendingBatches = isUnboundedPending
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.floor(rawMaxPendingBatches));

  const attemptedPendingIds = new Set<string>();
  let expiredPendingDeleted = 0;
  let expiredBlobsDeleted = 0;

  const attemptPendingBatch = async (
    rows: PendingUploadRecord[],
  ): Promise<number> => {
    let attemptedNow = 0;
    for (const row of rows) {
      if (attemptedPendingIds.has(row.uploadId)) continue;
      attemptedPendingIds.add(row.uploadId);
      attemptedNow += 1;
      if (row.consumedAt !== null) {
        if (db.deletePendingUpload(row.uploadId, false)) {
          expiredPendingDeleted += 1;
        }
        continue;
      }
      // Atomically fence the unconsumed reservation in SQLite before touching storage.
      if (!db.claimPendingUploadForCleanup(row.uploadId)) {
        continue;
      }
      const tmpOk = await storage.delete(row.tmpKey).catch(() => false);
      const finalOk = await storage.delete(row.storageKey).catch(() => false);
      if (tmpOk && finalOk && db.deletePendingUpload(row.uploadId, true)) {
        expiredPendingDeleted += 1;
        expiredBlobsDeleted += 1;
      }
    }
    return attemptedNow;
  };

  // On bounded sweeps with >= 2 batches (including right after restart when the in-memory
  // cursor is empty), reserve 1 batch to scan the newest expired rows (`DESC`)
  // so newly expired reservations are attempted immediately instead of starving behind old failures.
  let forwardPendingBudget = maxPendingBatches;
  if (Number.isFinite(maxPendingBatches) && maxPendingBatches >= 2) {
    const newestExpired = db.listExpiredPendingUploads(
      nowIso,
      batchLimit,
      undefined,
      "desc",
    );
    if (newestExpired.length > 0) {
      await attemptPendingBatch(newestExpired);
    }
    forwardPendingBudget = maxPendingBatches - 1;
  }

  let pendingCursor: { expiresAt: string; uploadId: string } | undefined =
    isUnboundedPending ? undefined : pendingSweepCursors.get(db);
  let pendingWrapped = false;
  let forwardPendingAttempted = 0;
  for (let i = 0; i < forwardPendingBudget; i += 1) {
    const candidates = db.listExpiredPendingUploads(
      nowIso,
      batchLimit,
      pendingCursor,
      "asc",
    );
    if (candidates.length === 0) {
      pendingSweepCursors.delete(db);
      if (
        !isUnboundedPending &&
        pendingCursor !== undefined &&
        !pendingWrapped &&
        forwardPendingAttempted === 0
      ) {
        pendingCursor = undefined;
        pendingWrapped = true;
        i -= 1;
        continue;
      }
      break;
    }
    forwardPendingAttempted += await attemptPendingBatch(candidates);
    const last = candidates[candidates.length - 1]!;
    if (candidates.length < batchLimit) {
      pendingSweepCursors.delete(db);
      break;
    }
    pendingCursor = { expiresAt: last.expiresAt, uploadId: last.uploadId };
    if (!isUnboundedPending) {
      pendingSweepCursors.set(db, pendingCursor);
    }
  }

  let redactedPurged = 0;
  let redactedFailed = 0;
  const rawMaxRedactedBatches = options?.maxRedactedBatches ?? 20;
  const isUnboundedRedacted =
    rawMaxRedactedBatches === Number.POSITIVE_INFINITY;
  const maxRedactedBatches = isUnboundedRedacted
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.floor(rawMaxRedactedBatches));
  const attemptedRedactedIds = new Set<string>();

  const attemptRedactedBatch = async (
    blobs: EntryAttachmentRecord[],
  ): Promise<number> => {
    let attemptedNow = 0;
    for (const blob of blobs) {
      if (attemptedRedactedIds.has(blob.id)) continue;
      attemptedRedactedIds.add(blob.id);
      attemptedNow += 1;
      const deleted = await storage.delete(blob.storageKey).catch(() => false);
      if (deleted) {
        db.markEntryBlobPurged(blob.id, nowIso);
        redactedPurged += 1;
      } else {
        redactedFailed += 1;
      }
    }
    return attemptedNow;
  };

  // On bounded sweeps with >= 2 batches (including right after restart when the in-memory
  // cursor is empty), reserve 1 batch to scan the newest unpurged redacted rows (`DESC`)
  // so newly redacted blobs are attempted immediately instead of starving behind old failures.
  let forwardBatchBudget = maxRedactedBatches;
  if (Number.isFinite(maxRedactedBatches) && maxRedactedBatches >= 2) {
    const newestUnpurged = db.listUnpurgedRedactedEntryBlobs(
      batchLimit,
      undefined,
      "desc",
    );
    if (newestUnpurged.length > 0) {
      await attemptRedactedBatch(newestUnpurged);
    }
    forwardBatchBudget = maxRedactedBatches - 1;
  }

  let redactedCursor: { redactedAt: string; id: string } | undefined =
    isUnboundedRedacted ? undefined : redactedSweepCursors.get(db);
  let wrappedAround = false;
  let forwardAttempted = 0;
  for (let i = 0; i < forwardBatchBudget; i += 1) {
    const unpurged = db.listUnpurgedRedactedEntryBlobs(
      batchLimit,
      redactedCursor,
      "asc",
    );
    if (unpurged.length === 0) {
      redactedSweepCursors.delete(db);
      if (
        !isUnboundedRedacted &&
        redactedCursor !== undefined &&
        !wrappedAround &&
        forwardAttempted === 0
      ) {
        redactedCursor = undefined;
        wrappedAround = true;
        i -= 1;
        continue;
      }
      break;
    }
    forwardAttempted += await attemptRedactedBatch(unpurged);
    const last = unpurged[unpurged.length - 1]!;
    if (!last.redactedAt || unpurged.length < batchLimit) {
      redactedSweepCursors.delete(db);
      break;
    }
    redactedCursor = { redactedAt: last.redactedAt, id: last.id };
    if (!isUnboundedRedacted) {
      redactedSweepCursors.set(db, redactedCursor);
    }
  }

  const tmpOlderThanMs = options?.tmpOlderThanMs ?? PENDING_UPLOAD_TTL_MS;
  const tmpOrphansDeleted = await storage.sweepTmp(tmpOlderThanMs);

  return {
    expiredPendingDeleted,
    expiredBlobsDeleted,
    redactedPurged,
    redactedFailed,
    tmpOrphansDeleted,
  };
}

export class LedgerEngine {
  private readonly freshRuleInsertProofs = new Map<
    symbol,
    { orgId: string; ruleId: string }
  >();

  constructor(
    private readonly db: DbPort,
    private readonly blobs: BlobPort,
    private readonly drive: DrivePort,
    _embedder?: EmbedderPort,
    private readonly attachmentStorage?: AttachmentStoragePort,
  ) {}

  private loadPendingUploadsForTx(params: {
    orgId: string;
    actorId: string;
    boundRealmId: string;
    attachments: AttachmentInput[];
    allowRedacted: boolean;
    promotionProof?: VerifiedPromotionProofMap;
  }): PendingUploadRecord[] {
    if (!params.promotionProof) {
      throw new MindError(
        "INVALID_INPUT",
        "Entries with attachments require async appendRecord/captureSeabed with verified promotion",
      );
    }
    const pendingList: PendingUploadRecord[] = [];
    for (const att of params.attachments) {
      const pending = this.db.getPendingUpload(att.uploadId);
      if (
        !pending ||
        pending.orgId !== params.orgId ||
        pending.actorId !== params.actorId ||
        pending.boundRealmId !== params.boundRealmId
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_UPLOAD_NOT_FOUND);
      }
      const proof = params.promotionProof.get(pending.uploadId);
      if (
        !proof ||
        proof.storageKey !== pending.storageKey ||
        proof.expectedBytes !== pending.expectedBytes ||
        proof.sha256 !== pending.declaredSha256
      ) {
        throw new MindError(
          "INVALID_INPUT",
          "Attachment upload lacks verified promotion proof",
        );
      }
      if (
        this.attachmentStorage?.hasCommittedObject &&
        !this.attachmentStorage.hasCommittedObject(
          pending.storageKey,
          pending.expectedBytes,
        )
      ) {
        throw new MindError(
          "NOT_FOUND",
          "Uploaded attachment bytes not found; complete the upload before writing the entry",
        );
      }
      if (
        !params.allowRedacted &&
        this.db.isContentShaBlocked(
          params.orgId,
          attachmentBlocklistKey(pending.declaredSha256),
        )
      ) {
        throw new MindError("ACCESS_DENIED", REDACTED_CONTENT_BLOCKED_MSG, {
          reason: "redacted_blocklist",
          try: REDACTED_CONTENT_TRY_HINT,
        });
      }
      pendingList.push(pending);
    }
    return pendingList;
  }

  private consumeAndInsertEntryBlobsTx(params: {
    orgId: string;
    actorId: string;
    boundRealmId: string;
    entryId: string;
    now: string;
    attachments: AttachmentInput[];
    pendingList: PendingUploadRecord[];
    promotionProof?: VerifiedPromotionProofMap;
  }): EntryAttachmentRecord[] {
    const proofMap = params.promotionProof;
    if (!proofMap) {
      throw new MindError(
        "INVALID_INPUT",
        "Entries with attachments require async appendRecord/captureSeabed with verified promotion",
      );
    }
    const inserted: EntryAttachmentRecord[] = [];
    for (let idx = 0; idx < params.attachments.length; idx += 1) {
      const attInput = params.attachments[idx]!;
      const pending = params.pendingList[idx]!;
      const proof = proofMap.get(pending.uploadId);
      if (
        !proof ||
        proof.storageKey !== pending.storageKey ||
        proof.expectedBytes !== pending.expectedBytes ||
        proof.sha256 !== pending.declaredSha256
      ) {
        throw new MindError(
          "INVALID_INPUT",
          "Attachment upload lacks verified promotion proof",
        );
      }
      if (
        this.attachmentStorage?.hasCommittedObject &&
        !this.attachmentStorage.hasCommittedObject(
          pending.storageKey,
          pending.expectedBytes,
        )
      ) {
        throw new MindError(
          "NOT_FOUND",
          "Uploaded attachment bytes not found; complete the upload before writing the entry",
        );
      }
      const consumed = this.db.consumePendingUploadCas({
        uploadId: pending.uploadId,
        orgId: params.orgId,
        actorId: params.actorId,
        boundRealmId: params.boundRealmId,
        consumedAt: params.now,
        consumedEntryId: params.entryId,
        nowIso: params.now,
      });
      if (!consumed) {
        throw new MindError("NOT_FOUND", OPAQUE_UPLOAD_NOT_FOUND);
      }
      const normMime = normalizeAttachmentMime(pending.mime);
      const blobRow: EntryAttachmentRecord = {
        id: makeId("att"),
        orgId: params.orgId,
        entryId: params.entryId,
        ordinal: idx,
        storageKey: pending.storageKey,
        filename: pending.filename,
        mime: normMime.mime,
        channel: normMime.channel,
        bytes: pending.expectedBytes,
        sha256: pending.declaredSha256,
        companionText: attInput.caption,
        ...(proof.bodyText != null ? { bodyText: proof.bodyText } : {}),
        createdBy: params.actorId,
        createdAt: params.now,
        redactedAt: null,
        purgedAt: null,
      };
      this.db.insertEntryBlob(blobRow);
      inserted.push(blobRow);
    }
    return inserted;
  }

  private matchPendingAttachmentsSemantic(params: {
    orgId: string;
    actorId: string;
    boundRealmId: string;
    entryId: string;
    incoming: AttachmentInput[];
    nowIso: string;
  }): PendingUploadRecord[] | null {
    if (params.incoming.length === 0) return null;
    const existingBlobs = this.db.listEntryBlobsByEntryId(params.entryId, true);
    if (existingBlobs.length !== params.incoming.length) return null;
    const matchedPending: PendingUploadRecord[] = [];
    for (let i = 0; i < params.incoming.length; i += 1) {
      const att = params.incoming[i]!;
      const blob = existingBlobs[i]!;
      if (blob.redactedAt !== null) return null;
      const pending = this.db.getPendingUpload(att.uploadId);
      if (
        !pending ||
        pending.orgId !== params.orgId ||
        pending.actorId !== params.actorId ||
        pending.boundRealmId !== params.boundRealmId ||
        pending.consumedAt !== null ||
        pending.expiresAt <= params.nowIso
      ) {
        return null;
      }
      if (
        pending.declaredSha256 !== blob.sha256 ||
        pending.expectedBytes !== blob.bytes ||
        normalizeAttachmentMime(pending.mime).mime !== blob.mime ||
        pending.filename !== blob.filename ||
        att.caption !== blob.companionText
      ) {
        return null;
      }
      matchedPending.push(pending);
    }
    return matchedPending;
  }

  private async cleanupRedundantRetryUploads(
    rows: PendingUploadRecord[],
  ): Promise<void> {
    if (!this.attachmentStorage || rows.length === 0) return;
    for (const row of rows) {
      // Atomically fence the reservation in SQLite BEFORE touching storage so no concurrent
      // `consumePendingUploadCas` can commit this uploadId while its files are being deleted.
      if (!this.db.claimPendingUploadForCleanup(row.uploadId)) continue;
      const okTmp = await this.attachmentStorage
        .delete(row.tmpKey)
        .catch(() => false);
      const okFinal = await this.attachmentStorage
        .delete(row.storageKey)
        .catch(() => false);
      if (okTmp && okFinal) {
        this.db.deletePendingUpload(row.uploadId, true);
      }
    }
  }

  private getOrgPolicy(orgId: string | undefined): OrgPolicy {
    if (!orgId) return "tree";
    return this.db.getOrg(orgId)?.policy ?? "tree";
  }

  private upsertFtsSync(params: {
    itemId: string;
    sourceType: "record" | "seabed" | "distillation";
    orgId: string;
    realmId: string;
    status: string;
    kind: string;
    occurredAt: string | null;
    title: string;
    body: string;
    sensitivity: Sensitivity;
    queuedAt: string;
  }): void {
    if (params.sensitivity === "secret") {
      return;
    }
    this.db.upsertFtsItem({
      itemId: params.itemId,
      orgId: params.orgId,
      sourceType: params.sourceType,
      realmId: params.realmId,
      status: params.status,
      kind: params.kind,
      occurredAt: params.occurredAt,
      title: params.title,
      body: params.body,
    });
    const embedText = `${params.title}\n${params.body}`.trim();
    if (!embedText) return;
    // v0.5.5: Store ID/metadata pointer only (text="") so vec_pending never duplicates record/seabed bodies.
    // syncEmbeddings() hydrates live text on demand from the canonical row when vectors are enabled.
    this.db.markVectorPending({
      itemId: params.itemId,
      sourceType: params.sourceType,
      orgId: params.orgId,
      realmId: params.realmId,
      status: params.status,
      text: "",
      queuedAt: params.queuedAt,
    });
  }

  // ---- Organizations & Realms ----

  createOrg(params: {
    id?: string;
    name: string;
    isPersonalRoot?: boolean;
    policy?: OrgPolicy;
  }): { org: Organization; rootRealm: Realm } {
    const name = params.name.trim();
    if (!name) {
      throw new MindError("INVALID_INPUT", "Organization name cannot be empty");
    }
    const policy = params.policy ?? "open";
    if (!VALID_ORG_POLICIES.has(policy)) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid organization policy: "${String(policy)}"`,
      );
    }
    const orgId = params.id?.trim() || makeId("org");
    assertSafeIdentifier(orgId, "orgId");
    const now = new Date().toISOString();
    const org: Organization = {
      id: orgId,
      name,
      isPersonalRoot: Boolean(params.isPersonalRoot),
      policy,
      createdAt: now,
    };
    const rootRealm: Realm = {
      id: makeId("realm"),
      orgId: org.id,
      parentId: null,
      slug: "root",
      path: "/",
      name: `${name} Root`,
      scope: DEFAULT_ROOT_REALM_SCOPE,
      archivedAt: null,
      createdAt: now,
    };

    this.db.transaction(() => {
      this.db.insertOrg(org);
      this.db.insertRealm(rootRealm);
    });
    return { org, rootRealm };
  }

  setOrgPolicy(params: {
    orgId: string;
    policy: OrgPolicy;
    actor: Actor;
  }): Organization {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can change organization policy (actor "${actor.id}" is "${actor.kind}")`,
      );
    }
    if (!VALID_ORG_POLICIES.has(params.policy)) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid organization policy: "${String(params.policy)}"`,
      );
    }

    return this.db.transaction(() => {
      const existing = this.db.getOrg(params.orgId);
      if (!existing) {
        throw new MindError(
          "NOT_FOUND",
          `Organization not found: ${params.orgId}`,
        );
      }
      this.db.updateOrgPolicy(existing.id, params.policy);
      const rootRealm = this.db.getRealmByPath(existing.id, "/");
      const now = new Date().toISOString();
      this.db.appendChangeLog({
        orgId: existing.id,
        realmId: rootRealm?.id ?? "__org__",
        entityType: "org",
        entityId: existing.id,
        op: "org_policy_change",
        actorId: actor.id,
        createdAt: now,
      });
      return {
        ...existing,
        policy: params.policy,
      };
    });
  }

  listOrgs(): Organization[] {
    return this.db.listOrgs();
  }

  createRealm(params: {
    id?: string;
    orgId: string;
    parentId: string;
    slug: string;
    name: string;
    scope?: string | null;
    actor: Actor;
  }): Realm {
    const actor = validateActor(params.actor);
    const name = params.name.trim();
    if (!name) {
      throw new MindError("INVALID_INPUT", "Realm name cannot be empty");
    }

    return this.db.transaction(() => {
      const org = this.db.getOrg(params.orgId);
      if (!org) {
        throw new MindError(
          "NOT_FOUND",
          `Organization not found: ${params.orgId}`,
        );
      }
      if (actor.kind !== "human") {
        throw new MindError(
          "ACCESS_DENIED",
          `Only human actors can create realms (actor "${actor.id}" is "${actor.kind}")`,
          {
            try: 'meru-mind realm create --parent / --slug <slug> --name "<name>" --as-human',
          },
        );
      }
      const parent = this.db.getRealm(params.parentId);
      if (!parent) {
        throw new MindError(
          "NOT_FOUND",
          `Parent realm not found: ${params.parentId}`,
        );
      }
      if (parent.orgId !== params.orgId) {
        throw new MindError(
          "ACCESS_DENIED",
          `Parent realm "${params.parentId}" belongs to a different organization`,
        );
      }

      const normalizedScope =
        params.scope !== undefined && params.scope !== null
          ? normalizeRealmScope(params.scope)
          : null;

      const allOrgRealms = this.db.listRealms(params.orgId);
      const archivedParent = findEffectiveArchivedRealm(allOrgRealms, parent.id);
      if (archivedParent) {
        throw new MindError(
          "CONFLICT",
          `Cannot create child realm under archived realm "${archivedParent.path}".`,
          {
            reason: "realm_archived",
            archivedRealmId: archivedParent.id,
            try: `meru-mind realm unarchive ${archivedParent.path} --as-human`,
          },
        );
      }

      const slug = normalizeSlug(params.slug);
      const realmPath =
        parent.path === "/" ? `/${slug}` : `${parent.path}/${slug}`;
      if (this.db.getRealmByPath(params.orgId, realmPath)) {
        throw new MindError(
          "CONFLICT",
          `Realm already exists at path "${realmPath}" in org "${params.orgId}"`,
        );
      }

      const realmId = params.id?.trim() || makeId("realm");
      assertSafeIdentifier(realmId, "realmId");
      const now = new Date().toISOString();
      const realm: Realm = {
        id: realmId,
        orgId: params.orgId,
        parentId: parent.id,
        slug,
        path: realmPath,
        name,
        ...(normalizedScope !== null ? { scope: normalizedScope } : {}),
        archivedAt: null,
        createdAt: now,
      };
      this.db.insertRealm(realm);
      this.db.appendChangeLog({
        orgId: org.id,
        realmId: realm.id,
        entityType: "realm",
        entityId: realm.id,
        op: "create_realm",
        actorId: actor.id,
        createdAt: now,
      });
      return realm;
    });
  }

  /**
   * Org-admin human-only realm metadata update (display name and/or single-line scope).
   * Slug and path are strictly immutable. Allowed on archived realms (e.g. to document archive reason).
   */
  updateRealm(params: {
    actor: Actor;
    orgId: string;
    realmId: string;
    name?: string;
    scope?: string;
  }): Realm {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can update realm metadata (actor "${actor.id}" is "${actor.kind}")`,
        {
          try: 'meru-mind realm set <realm> --scope "<scope>" --as-human',
        },
      );
    }
    if (params.name === undefined && params.scope === undefined) {
      throw new MindError(
        "INVALID_INPUT",
        "At least one of --name or --scope must be provided to update a realm",
        {
          try: 'meru-mind realm set <realm> --scope "<scope>" --as-human',
        },
      );
    }
    const nextName =
      params.name !== undefined ? params.name.trim() : undefined;
    if (nextName !== undefined && !nextName) {
      throw new MindError("INVALID_INPUT", "Realm name cannot be empty");
    }
    const nextScope =
      params.scope !== undefined ? normalizeRealmScope(params.scope) : undefined;

    return this.db.transaction(() => {
      const existing = this.db.getRealm(params.realmId);
      if (!existing || existing.orgId !== params.orgId) {
        throw new MindError("NOT_FOUND", `Realm not found: ${params.realmId}`);
      }
      this.db.updateRealmMetadata(existing.id, {
        ...(nextName !== undefined ? { name: nextName } : {}),
        ...(nextScope !== undefined ? { scope: nextScope } : {}),
      });
      const now = new Date().toISOString();
      this.db.appendChangeLog({
        orgId: existing.orgId,
        realmId: existing.id,
        entityType: "realm",
        entityId: existing.id,
        op: "update_realm",
        actorId: actor.id,
        createdAt: now,
      });
      return this.db.getRealm(existing.id)!;
    });
  }

  /**
   * Org-admin human-only realm archive (idempotent).
   * Freezes writes on this realm and all descendants (computed at read/write time);
   * root "/" and open-mode "/inbox" cannot be archived.
   */
  archiveRealm(params: {
    actor: Actor;
    orgId: string;
    realmId: string;
  }): RealmArchiveResult {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can archive realms (actor "${actor.id}" is "${actor.kind}")`,
        {
          try: "meru-mind realm archive <realm> --as-human",
        },
      );
    }

    return this.db.transaction(() => {
      const org = this.db.getOrg(params.orgId);
      if (!org) {
        throw new MindError("NOT_FOUND", `Organization not found: ${params.orgId}`);
      }
      const existing = this.db.getRealm(params.realmId);
      if (!existing || existing.orgId !== params.orgId) {
        throw new MindError("NOT_FOUND", `Realm not found: ${params.realmId}`);
      }
      if (existing.path === "/") {
        throw new MindError("INVALID_INPUT", 'Root realm "/" cannot be archived');
      }
      if (org.policy === "open" && existing.path === "/inbox") {
        throw new MindError(
          "INVALID_INPUT",
          'Inbox realm "/inbox" cannot be archived in an open policy organization',
        );
      }
      if (existing.archivedAt !== null) {
        return {
          realm: existing,
          alreadyArchived: true,
          effectivelyArchived: true,
        };
      }
      const now = new Date().toISOString();
      this.db.setRealmArchivedAt(existing.id, now);
      this.db.appendChangeLog({
        orgId: existing.orgId,
        realmId: existing.id,
        entityType: "realm",
        entityId: existing.id,
        op: "archive_realm",
        actorId: actor.id,
        createdAt: now,
      });
      const updated = this.db.getRealm(existing.id)!;
      return {
        realm: updated,
        alreadyArchived: false,
        effectivelyArchived: true,
      };
    });
  }

  /**
   * Org-admin human-only realm unarchive (idempotent).
   * If an ancestor realm is still archived, clears this realm's own archivedAt and reports
   * `effectivelyArchived: true` plus `archivedAncestorPath`.
   */
  unarchiveRealm(params: {
    actor: Actor;
    orgId: string;
    realmId: string;
  }): RealmUnarchiveResult {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can unarchive realms (actor "${actor.id}" is "${actor.kind}")`,
        {
          try: "meru-mind realm unarchive <realm> --as-human",
        },
      );
    }

    return this.db.transaction(() => {
      const existing = this.db.getRealm(params.realmId);
      if (!existing || existing.orgId !== params.orgId) {
        throw new MindError("NOT_FOUND", `Realm not found: ${params.realmId}`);
      }
      const alreadyActive = existing.archivedAt === null;
      if (!alreadyActive) {
        const now = new Date().toISOString();
        this.db.setRealmArchivedAt(existing.id, null);
        this.db.appendChangeLog({
          orgId: existing.orgId,
          realmId: existing.id,
          entityType: "realm",
          entityId: existing.id,
          op: "unarchive_realm",
          actorId: actor.id,
          createdAt: now,
        });
      }
      const updated = this.db.getRealm(existing.id)!;
      const orgRealms = this.db.listRealms(existing.orgId);
      const stillArchivedBy = findEffectiveArchivedRealm(orgRealms, updated.id);
      return {
        realm: updated,
        alreadyActive,
        effectivelyArchived: stillArchivedBy !== null,
        ...(stillArchivedBy ? { archivedAncestorPath: stillArchivedBy.path } : {}),
      };
    });
  }

  /**
   * Org-admin human-only in-place entry move across realms within one BEGIN IMMEDIATE transaction.
   * - Updates all 4 realm_id copies: records/seabed_entries, fts_docs, vec_items+vec_pending, idempotency_keys.
   * - Rejects effectively archived target realms (CONFLICT reason="realm_archived"), while allowing
   *   evacuation OUT of archived source realms into active realms.
   * - Rejects drive://-backed seabed artifacts (drive files remain bound to their realm).
   * - In `tree` mode, atomically expands to the full connected supersede component (enforcing same-realm invariant).
   * - In `open` mode, moves strictly the requested entry IDs (preserving legal cross-realm supersedes).
   * - Caps total moved entries per transaction at 500; appends dual `move_out` / `move_in` change_log rows.
   */
  moveEntries(params: {
    actor: Actor;
    orgId: string;
    entryIds: string[];
    targetRealmId: string;
    dryRun?: boolean;
    /** Optional caller visibility guard: entries outside these sets throw opaque NOT_FOUND */
    allowedSourceLedgerIds?: ReadonlySet<string>;
    allowedSourceSeabedIds?: ReadonlySet<string>;
    /** Optional caller write-boundary guard (e.g. tree-mode bound subtree): readable-only ancestors/mounts throw ACCESS_DENIED */
    writableSourceRealmIds?: ReadonlySet<string>;
  }): MoveEntriesResult {
    const MAX_MOVE_BATCH = 500;
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can move entries between realms (actor "${actor.id}" is "${actor.kind}")`,
        {
          try: "meru-mind entry move <entryId> --to <realm> --as-human",
        },
      );
    }
    const requestedIds = Array.from(
      new Set(params.entryIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (requestedIds.length === 0) {
      throw new MindError(
        "INVALID_INPUT",
        "At least one entry ID (rec_... or sea_...) is required for entry move",
        { try: "meru-mind entry move <entryId> --to <realm> --as-human" },
      );
    }
    if (requestedIds.length > MAX_MOVE_BATCH) {
      throw new MindError(
        "INVALID_INPUT",
        `entry move batch size (${requestedIds.length}) exceeds maximum of ${MAX_MOVE_BATCH}`,
      );
    }

    return this.db.transaction(() => {
      const org = this.db.getOrg(params.orgId);
      if (!org) {
        throw new MindError("NOT_FOUND", `Organization not found: ${params.orgId}`);
      }
      const orgRealms = this.db.listRealms(org.id);
      const realmsById = new Map(orgRealms.map((r) => [r.id, r]));
      const targetRealm = realmsById.get(params.targetRealmId);
      if (!targetRealm) {
        throw new MindError(
          "NOT_FOUND",
          `Target realm not found in org "${org.id}": ${params.targetRealmId}`,
        );
      }
      const archivedTarget = findEffectiveArchivedRealm(
        orgRealms,
        targetRealm.id,
      );
      if (archivedTarget) {
        throw new MindError(
          "CONFLICT",
          `Target realm "${archivedTarget.path}" is archived and frozen for writes.`,
          {
            reason: "realm_archived",
            targetRealmId: targetRealm.id,
            archivedRealmId: archivedTarget.id,
            try: `meru-mind realm unarchive ${archivedTarget.path} --as-human`,
          },
        );
      }

      // Resolve requested entries & expand connected supersede component in tree mode
      interface PlannedMove {
        id: string;
        entityType: "record" | "seabed";
        fromRealmId: string;
        chainExpanded: boolean;
      }
      const plannedById = new Map<string, PlannedMove>();
      const queue: Array<{ id: string; chainExpanded: boolean }> =
        requestedIds.map((id) => ({ id, chainExpanded: false }));

      while (queue.length > 0) {
        const cur = queue.shift()!;
        if (plannedById.has(cur.id)) continue;

        const rec = this.db.getRecord(cur.id);
        if (rec) {
          if (
            rec.orgId !== org.id ||
            (params.allowedSourceLedgerIds &&
              !params.allowedSourceLedgerIds.has(rec.realmId))
          ) {
            throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
          }
          if (
            params.writableSourceRealmIds &&
            !params.writableSourceRealmIds.has(rec.realmId)
          ) {
            const fromPath = realmsById.get(rec.realmId)?.path ?? rec.realmId;
            throw new MindError(
              "ACCESS_DENIED",
              `Cannot move entry "${rec.id}" out of read-only realm "${fromPath}" (outside bound subtree).`,
            );
          }
          plannedById.set(rec.id, {
            id: rec.id,
            entityType: "record",
            fromRealmId: rec.realmId,
            chainExpanded: cur.chainExpanded,
          });
          if (plannedById.size > MAX_MOVE_BATCH) {
            throw new MindError(
              "INVALID_INPUT",
              `Expanded supersede chain exceeds maximum batch size of ${MAX_MOVE_BATCH} entries`,
            );
          }
          if (org.policy === "tree") {
            const neighbors = this.db.listRecordSupersedeNeighborIds(
              org.id,
              rec.id,
            );
            for (const nid of neighbors) {
              if (!plannedById.has(nid)) {
                queue.push({ id: nid, chainExpanded: true });
              }
            }
          }
          continue;
        }

        const sea = this.db.getSeabedEntry(cur.id);
        if (sea) {
          if (
            sea.orgId !== org.id ||
            (params.allowedSourceSeabedIds &&
              !params.allowedSourceSeabedIds.has(sea.realmId))
          ) {
            throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
          }
          if (
            params.writableSourceRealmIds &&
            !params.writableSourceRealmIds.has(sea.realmId)
          ) {
            const fromPath = realmsById.get(sea.realmId)?.path ?? sea.realmId;
            throw new MindError(
              "ACCESS_DENIED",
              `Cannot move entry "${sea.id}" out of read-only realm "${fromPath}" (outside bound subtree).`,
            );
          }
          if (sea.sourceRef && parseDriveSourceRef(sea.sourceRef)) {
            throw new MindError(
              "INVALID_INPUT",
              `Cannot move drive-backed seabed entry "${sea.id}" (${sea.sourceRef}): drive files remain bound to their realm.`,
            );
          }
          plannedById.set(sea.id, {
            id: sea.id,
            entityType: "seabed",
            fromRealmId: sea.realmId,
            chainExpanded: false,
          });
          if (plannedById.size > MAX_MOVE_BATCH) {
            throw new MindError(
              "INVALID_INPUT",
              `entry move batch exceeds maximum of ${MAX_MOVE_BATCH} entries`,
            );
          }
          continue;
        }

        throw new MindError(
          "NOT_FOUND",
          params.allowedSourceLedgerIds
            ? OPAQUE_ENTRY_NOT_FOUND
            : `Entry not found in organization "${org.id}": ${cur.id}`,
        );
      }

      const moved: MovedEntryItem[] = [];
      const skippedAlreadyInTargetIds: string[] = [];
      const now = new Date().toISOString();
      const dryRun = Boolean(params.dryRun);

      for (const item of plannedById.values()) {
        if (item.fromRealmId === targetRealm.id) {
          skippedAlreadyInTargetIds.push(item.id);
          continue;
        }
        const fromRealmPath =
          realmsById.get(item.fromRealmId)?.path ?? item.fromRealmId;
        if (!dryRun) {
          this.db.moveEntryRealm({
            orgId: org.id,
            targetTable:
              item.entityType === "record" ? "records" : "seabed_entries",
            entryId: item.id,
            newRealmId: targetRealm.id,
          });
          this.db.appendChangeLog({
            orgId: org.id,
            realmId: item.fromRealmId,
            entityType: item.entityType,
            entityId: item.id,
            op: "move_out",
            actorId: actor.id,
            createdAt: now,
          });
          this.db.appendChangeLog({
            orgId: org.id,
            realmId: targetRealm.id,
            entityType: item.entityType,
            entityId: item.id,
            op: "move_in",
            actorId: actor.id,
            createdAt: now,
          });
        }
        moved.push({
          id: item.id,
          entityType: item.entityType,
          fromRealmId: item.fromRealmId,
          fromRealmPath,
          toRealmId: targetRealm.id,
          toRealmPath: targetRealm.path,
          ...(item.chainExpanded ? { chainExpanded: true } : {}),
        });
      }

      return {
        targetRealmId: targetRealm.id,
        targetRealmPath: targetRealm.path,
        dryRun,
        moved,
        skippedAlreadyInTargetIds,
      };
    });
  }

  getRealm(id: string): Realm | null {
    return this.db.getRealm(id);
  }

  /**
   * Lazily guarantees `/inbox` exists for Tier-4 automatic write routing in `open` organizations.
   * - If `/inbox` exists and is active, returns it directly.
   * - If `/inbox` exists but is archived, throws CONFLICT (reason="realm_archived") with unarchive hint.
   * - If `/inbox` does not exist yet, creates it atomically under system actor with default triage scope.
   */
  ensureInboxRealm(orgId: string): Realm {
    return this.db.transaction(() => {
      const org = this.db.getOrg(orgId);
      if (!org) {
        throw new MindError("NOT_FOUND", `Organization not found: ${orgId}`);
      }
      if (org.policy !== "open") {
        throw new MindError(
          "INVALID_INPUT",
          'Automatic "/inbox" routing is only available in open policy organizations',
        );
      }
      const existing = this.db.getRealmByPath(org.id, "/inbox");
      const orgRealms = this.db.listRealms(org.id);
      if (existing) {
        const archivedBy = findEffectiveArchivedRealm(orgRealms, existing.id);
        if (archivedBy) {
          throw new MindError(
            "CONFLICT",
            `Inbox realm "/inbox" is archived (via "${archivedBy.path}") and cannot accept routed writes.`,
            {
              reason: "realm_archived",
              targetRealmId: existing.id,
              archivedRealmId: archivedBy.id,
              try: `meru-mind realm unarchive ${archivedBy.path} --as-human`,
            },
          );
        }
        return existing;
      }
      const root = this.db.getRealmByPath(org.id, "/");
      if (!root) {
        throw new MindError(
          "NOT_FOUND",
          `Root realm "/" not found in organization "${org.id}"`,
        );
      }
      const now = new Date().toISOString();
      const inbox: Realm = {
        id: makeId("realm"),
        orgId: org.id,
        parentId: root.id,
        slug: "inbox",
        path: "/inbox",
        name: "Inbox",
        scope:
          "Triage inbox: unrouted entries awaiting review via entry move. Exclude: entries whose owning realm is already known.",
        archivedAt: null,
        createdAt: now,
      };
      this.db.insertRealm(inbox);
      this.db.appendChangeLog({
        orgId: org.id,
        realmId: inbox.id,
        entityType: "realm",
        entityId: inbox.id,
        op: "create_realm",
        actorId: "system",
        createdAt: now,
      });
      return inbox;
    });
  }

  listRealms(params: {
    orgId: string;
    viewerRealmId?: string;
    scopeCeiling?: AccessScope;
  }): Realm[] {
    const orgId = params?.orgId?.trim();
    if (!orgId) {
      throw new MindError("INVALID_INPUT", "orgId is required for listRealms");
    }
    const org = this.db.getOrg(orgId);
    if (!org) {
      throw new MindError("NOT_FOUND", `Organization not found: ${orgId}`);
    }
    if (params.scopeCeiling && params.scopeCeiling.orgId !== org.id) {
      throw new MindError(
        "ACCESS_DENIED",
        `Organization "${orgId}" is outside bound scope`,
      );
    }

    const orgRealms = this.db.listRealms(org.id);
    if (org.policy === "tree") {
      const viewerRealmId = params.viewerRealmId?.trim();
      if (!viewerRealmId) {
        throw new MindError(
          "INVALID_INPUT",
          `viewerRealmId is required for listRealms in 'tree' policy organization "${org.id}"`,
        );
      }
      const mounts = this.db.listMounts();
      const baseScope = resolveAccessScope({
        realms: orgRealms,
        mounts,
        viewerRealmId,
        orgPolicy: "tree",
        includeDescendantSeabed: false,
      });
      const effective = params.scopeCeiling
        ? intersectAccessScopes(baseScope, params.scopeCeiling)
        : baseScope;
      const sanitizedMap = sanitizeRealmsForScope(orgRealms, effective);
      return orgRealms
        .filter((r) => sanitizedMap.has(r.id))
        .map((r) => sanitizedMap.get(r.id)!);
    }

    if (params.scopeCeiling) {
      const sanitizedMap = sanitizeRealmsForScope(orgRealms, params.scopeCeiling);
      return orgRealms
        .filter((r) => sanitizedMap.has(r.id))
        .map((r) => sanitizedMap.get(r.id)!);
    }
    return orgRealms;
  }

  mountRealm(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId: string;
    scope?: MountScope;
  }): RealmMount {
    const actor = validateActor(params.actor);
    const scope = params.scope ?? "all";
    if (!VALID_MOUNT_SCOPES.has(scope)) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid mount scope: "${String(scope)}"`,
      );
    }
    if (params.viewerRealmId === params.targetRealmId) {
      throw new MindError("INVALID_INPUT", "Cannot mount a realm onto itself");
    }

    return this.db.transaction(() => {
      const viewer = this.db.getRealm(params.viewerRealmId);
      const target = this.db.getRealm(params.targetRealmId);
      if (!viewer) {
        throw new MindError(
          "NOT_FOUND",
          `Viewer realm not found: ${params.viewerRealmId}`,
        );
      }
      if (!target) {
        throw new MindError(
          "NOT_FOUND",
          `Target realm not found: ${params.targetRealmId}`,
        );
      }
      if (viewer.orgId !== target.orgId) {
        throw new MindError(
          "ACCESS_DENIED",
          "Cross-organization realm mounts are forbidden",
        );
      }

      if (actor.kind !== "human") {
        throw new MindError(
          "ACCESS_DENIED",
          `Only human actors can mount realms (actor "${actor.id}" is "${actor.kind}")`,
          {
            try: "meru-mind realm mount --viewer <realm> --target <realm> --as-human",
          },
        );
      }

      const now = new Date().toISOString();
      const existingMount = this.db
        .listMounts(viewer.id)
        .find((m) => m.targetRealmId === target.id);
      const mount: RealmMount = {
        id: existingMount?.id ?? makeId("mnt"),
        viewerRealmId: viewer.id,
        targetRealmId: target.id,
        scope,
        mountedBy: actor.id,
        createdAt: now,
      };
      this.db.insertMount(mount);
      this.db.appendChangeLog({
        orgId: viewer.orgId,
        realmId: viewer.id,
        entityType: "mount",
        entityId: mount.id,
        op: "mount_realm",
        actorId: actor.id,
        createdAt: now,
      });
      return mount;
    });
  }

  unmountRealm(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId: string;
  }): boolean {
    const actor = validateActor(params.actor);
    return this.db.transaction(() => {
      const viewer = this.db.getRealm(params.viewerRealmId);
      if (!viewer) {
        throw new MindError(
          "NOT_FOUND",
          `Viewer realm not found: ${params.viewerRealmId}`,
        );
      }
      if (actor.kind !== "human") {
        throw new MindError(
          "ACCESS_DENIED",
          `Only human actors can unmount realms (actor "${actor.id}" is "${actor.kind}")`,
          {
            try: "meru-mind realm unmount --viewer <realm> --target <realm> --as-human",
          },
        );
      }
      const target = this.db.getRealm(params.targetRealmId);
      if (target && target.orgId !== viewer.orgId) {
        throw new MindError(
          "ACCESS_DENIED",
          "Cross-organization realm unmounts are forbidden",
        );
      }
      const removed = this.db.deleteMount(viewer.id, params.targetRealmId);
      if (removed) {
        this.db.appendChangeLog({
          orgId: viewer.orgId,
          realmId: viewer.id,
          entityType: "mount",
          entityId: `${viewer.id}->${params.targetRealmId}`,
          op: "unmount_realm",
          actorId: actor.id,
          createdAt: new Date().toISOString(),
        });
      }
      return removed;
    });
  }

  listMounts(params: {
    orgId: string;
    viewerRealmId?: string;
    scopeCeiling?: AccessScope;
  }): RealmMount[] {
    const visibleRealms = this.listRealms(params);
    const visibleIds = new Set(visibleRealms.map((r) => r.id));
    const allMounts = this.db.listMounts();
    return allMounts.filter(
      (m) => visibleIds.has(m.viewerRealmId) && visibleIds.has(m.targetRealmId),
    );
  }

  // ---- Seabed (Truth Source 1) ----

  private projectPublicSeabed(entry: SeabedEntry): SeabedEntry {
    return sanitizePublicOriginSession(
      entry,
      getOriginSessionHmacKey(this.db, entry.orgId),
    );
  }

  private projectPublicRecord(record: LedgerRecord): LedgerRecord {
    return sanitizePublicOriginSession(
      record,
      getOriginSessionHmacKey(this.db, record.orgId),
    );
  }

  captureSeabedSync(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    kind: SeabedKind;
    topicId?: string | null;
    text: string;
    blobContent?: Buffer | string;
    sourceRef?: string | null;
    metadata?: Record<string, unknown>;
    objectIds?: string[];
    resourceTags?: string[];
    occurredAt?: string | null;
    originSessionId?: string | null;
    sensitivity?: Sensitivity;
    idempotencyKey?: string;
    writeScope?: TokenWriteScope;
    /** Preserve exact UTF-8 bytes of `text` without trimming (used by lossless seabed import). */
    preserveExactText?: boolean;
    /** Explicit human-only override to allow writing content matching redacted_blocklist */
    allowRedactedReingest?: boolean;
    /** Optional pre-uploaded immutable attachments (`uploadId` + required `caption`) */
    attachments?: AttachmentInput[];
  }): SeabedEntry {
    return this.captureSeabedSyncInternal(params, undefined);
  }

  private captureSeabedSyncInternal(
    params: {
      actor: Actor;
      viewerRealmId: string;
      targetRealmId?: string;
      kind: SeabedKind;
      topicId?: string | null;
      text: string;
      blobContent?: Buffer | string;
      sourceRef?: string | null;
      metadata?: Record<string, unknown>;
      objectIds?: string[];
      resourceTags?: string[];
      occurredAt?: string | null;
      originSessionId?: string | null;
      sensitivity?: Sensitivity;
      idempotencyKey?: string;
      writeScope?: TokenWriteScope;
      preserveExactText?: boolean;
      allowRedactedReingest?: boolean;
      attachments?: AttachmentInput[];
    },
    internalCtx?: AttachmentTxInternalContext,
  ): SeabedEntry {
    const actor = validateActor(params.actor);
    if (!VALID_SEABED_KINDS.has(params.kind)) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid seabed kind: "${String(params.kind)}"`,
      );
    }
    const sensitivity = validateSensitivity(params.sensitivity);
    const idempotencyKey = normalizeIdempotencyKey(
      params.idempotencyKey ?? undefined,
    );
    const targetRealmId = params.targetRealmId ?? params.viewerRealmId;
    const normalizedAttachments = validateAttachmentInputs(params.attachments);
    if (normalizedAttachments.length > 0 && !internalCtx?.fromAsync) {
      throw new MindError(
        "INVALID_INPUT",
        "Entries with attachments require async appendRecord/captureSeabed with verified promotion",
      );
    }
    if (normalizedAttachments.length > 0 && sensitivity === "secret") {
      throw new MindError(
        "INVALID_INPUT",
        "Secret entries cannot accept file attachments",
      );
    }

    const trimmedText = params.text.trim();
    const text = params.preserveExactText ? params.text : trimmedText;
    if (
      !params.preserveExactText &&
      !trimmedText &&
      !params.blobContent &&
      normalizedAttachments.length === 0
    ) {
      throw new MindError(
        "INVALID_INPUT",
        "Seabed entry requires non-empty text or blobContent",
      );
    }

    const metadata = params.metadata ?? {};
    const objectIds = Array.from(
      new Set((params.objectIds ?? []).map((s) => s.trim()).filter(Boolean)),
    ).sort();
    const resourceTags = Array.from(
      new Set((params.resourceTags ?? []).map((t) => normalizeResourceTag(t))),
    ).sort();
    const pendingBlobSha256 =
      params.blobContent !== undefined
        ? sha256Bytes(params.blobContent)
        : null;
    const hasExplicitNullOccurredAt = params.occurredAt === null;
    const validatedOccurredAt = validateStrictOccurredAt(params.occurredAt);
    const explicitOccurredAt =
      typeof validatedOccurredAt === "string" ? validatedOccurredAt : null;
    const sourceRef =
      typeof params.sourceRef === "string"
        ? normalizeRefValue(params.sourceRef) || null
        : null;

    const basePayloadForHash = idempotencyKey
      ? {
          targetTable: "seabed_entries",
          targetRealmId,
          kind: params.kind,
          topicId: params.topicId ?? null,
          text,
          blobSha256: pendingBlobSha256,
          sourceRef,
          metadata,
          ...(objectIds.length > 0 ? { objectIds } : {}),
          ...(resourceTags.length > 0 ? { resourceTags } : {}),
          ...(normalizedAttachments.length > 0
            ? {
                attachments: normalizedAttachments.map((a) => ({
                  uploadId: a.uploadId,
                  caption: a.caption,
                })),
              }
            : {}),
          occurredAt: explicitOccurredAt,
          originSessionId: null,
          sensitivity,
        }
      : null;
    const fullPayloadForHash = basePayloadForHash
      ? {
          ...basePayloadForHash,
          ...(hasExplicitNullOccurredAt
            ? { occurredAtExplicitNull: true }
            : {}),
        }
      : null;
    const payloadHash = fullPayloadForHash
      ? computePayloadHash(fullPayloadForHash)
      : "";

    return this.db.transaction(() => {
      const realms = this.db.listRealms();
      const mounts = this.db.listMounts();
      const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
      const orgPolicy = this.getOrgPolicy(viewerRealm?.orgId);

      // 0. Enforce write permission BEFORE malformed idempotencyKey rejection so read-only mounts
      //    and unwritable realms fail with ACCESS_DENIED regardless of key characters.
      if (idempotencyKey && hasInvalidIdempotencyKeyChars(idempotencyKey)) {
        assertWritePermission({
          realms,
          mounts,
          actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId,
          assetKind: "seabed",
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          category: "content",
        });
        assertValidIdempotencyKeyChars(idempotencyKey);
      }

      // 1. Idempotency check at the very start of BEGIN IMMEDIATE
      if (idempotencyKey && viewerRealm) {
        const existingKey = this.db.getIdempotencyKey(
          viewerRealm.orgId,
          idempotencyKey,
        );
        if (existingKey) {
          const canWriteExistingSeabed =
            existingKey.targetTable === "seabed_entries" &&
            resolveWriteAccess({
              realms,
              mounts,
              actor,
              viewerRealmId: params.viewerRealmId,
              targetRealmId: existingKey.realmId,
              assetKind: "seabed",
              orgPolicy,
              writeScope: params.writeScope ?? "self",
              category: "content",
            }) === "write";
          const existingAccess =
            existingKey.targetTable === "seabed_entries"
              ? resolveAccess({
                  realms,
                  mounts,
                  actor,
                  viewerRealmId: params.viewerRealmId,
                  targetRealmId: existingKey.realmId,
                  assetKind: "seabed",
                  explicitDescendantDive: canWriteExistingSeabed,
                  orgPolicy,
                })
              : (() => {
                  const rec = this.db.getRecord(existingKey.targetId);
                  return resolveAccess({
                    realms,
                    mounts,
                    actor,
                    viewerRealmId: params.viewerRealmId,
                    targetRealmId: existingKey.realmId,
                    assetKind: isRuleAsset(rec) ? "rule" : "ledger",
                    orgPolicy,
                  });
                })();

          if (existingAccess === "none") {
            throw new MindError(
              "NOT_FOUND",
              "Entry not found in visible scope",
            );
          }
          if (existingKey.targetTable !== "seabed_entries") {
            throw new MindError(
              "IDEMPOTENCY_MISMATCH",
              `Idempotency key "${idempotencyKey}" already exists with a different payload`,
            );
          }
          const existingEntry = this.db.getSeabedEntry(existingKey.targetId);
          if (!existingEntry) {
            throw new MindError(
              "NOT_FOUND",
              "Entry not found in visible scope",
            );
          }
          const isLegacyOmittedCollisionOnExplicitNull =
            !hasExplicitNullOccurredAt &&
            explicitOccurredAt === null &&
            existingEntry.occurredAt === null;
          if (
            existingKey.payloadHash === payloadHash &&
            !isLegacyOmittedCollisionOnExplicitNull
          ) {
            if (internalCtx) internalCtx.idempotentHit = true;
            return this.projectPublicSeabed(existingEntry);
          }
          // Backwards-compatibility fallback for pre-v0.9.7 explicit `occurredAt: null` writes:
          // omitted `occurredAt` always persisted a non-null timestamp, so `existingEntry.occurredAt === null`
          // plus a matching legacy hash (without `occurredAtExplicitNull`) proves an idempotent replay.
          if (
            hasExplicitNullOccurredAt &&
            existingEntry.occurredAt === null &&
            basePayloadForHash !== null &&
            existingKey.payloadHash === computePayloadHash(basePayloadForHash)
          ) {
            if (internalCtx) internalCtx.idempotentHit = true;
            return this.projectPublicSeabed(existingEntry);
          }
          // Backwards-compatibility fallback for pre-v0.9.8 writes that hashed a raw non-null
          // `originSessionId` into `idempotency_keys.payload_hash`.
          if (
            basePayloadForHash !== null &&
            existingEntry.redactedAt === null &&
            existingEntry.originSessionId !== null &&
            !isVerifiedStoredOriginSessionHash(
              existingEntry.originSessionId,
              existingEntry.id,
              getOriginSessionHmacKey(this.db, existingEntry.orgId),
            )
          ) {
            const legacyBasePayload = {
              ...basePayloadForHash,
              originSessionId: existingEntry.originSessionId,
            };
            const legacyPayloadHash = computePayloadHash({
              ...legacyBasePayload,
              ...(hasExplicitNullOccurredAt
                ? { occurredAtExplicitNull: true }
                : {}),
            });
            if (
              (existingKey.payloadHash === legacyPayloadHash &&
                !isLegacyOmittedCollisionOnExplicitNull) ||
              (hasExplicitNullOccurredAt &&
                existingEntry.occurredAt === null &&
                existingKey.payloadHash ===
                  computePayloadHash(legacyBasePayload))
            ) {
              if (internalCtx) internalCtx.idempotentHit = true;
              return this.projectPublicSeabed(existingEntry);
            }
          }
          if (
            normalizedAttachments.length > 0 &&
            canWriteExistingSeabed &&
            existingEntry.redactedAt === null &&
            existingEntry.sensitivity !== "secret"
          ) {
            const existingObjIds = this.db
              .listObjectIdsForEntry(existingEntry.id, existingEntry.orgId)
              .sort();
            const existingTags = this.db
              .listResourceTagsForEntry(existingEntry.id, existingEntry.orgId)
              .sort();
            const occurredAtMatches = hasExplicitNullOccurredAt
              ? existingEntry.occurredAt === null
              : explicitOccurredAt !== null
                ? existingEntry.occurredAt === explicitOccurredAt
                : existingEntry.occurredAt === existingEntry.createdAt;
            const fieldsMatch =
              existingKey.realmId === targetRealmId &&
              existingEntry.kind === params.kind &&
              (existingEntry.topicId ?? null) === (params.topicId ?? null) &&
              existingEntry.text === text &&
              (existingEntry.blobSha256 ?? null) === pendingBlobSha256 &&
              (existingEntry.sourceRef ?? null) === sourceRef &&
              computePayloadHash(existingEntry.metadata) ===
                computePayloadHash(metadata) &&
              existingObjIds.length === objectIds.length &&
              existingObjIds.every((id, idx) => id === objectIds[idx]) &&
              existingTags.length === resourceTags.length &&
              existingTags.every((t, idx) => t === resourceTags[idx]) &&
              occurredAtMatches &&
              existingEntry.sensitivity === sensitivity;
            const matchedPending = fieldsMatch
              ? this.matchPendingAttachmentsSemantic({
                  orgId: viewerRealm.orgId,
                  actorId: actor.id,
                  boundRealmId: params.viewerRealmId,
                  entryId: existingEntry.id,
                  incoming: normalizedAttachments,
                  nowIso: new Date().toISOString(),
                })
              : null;
            if (matchedPending) {
              if (internalCtx) {
                internalCtx.idempotentHit = true;
                internalCtx.semanticRetryPendingRows = matchedPending;
              }
              return this.projectPublicSeabed(existingEntry);
            }
          }
          throw new MindError(
            "IDEMPOTENCY_MISMATCH",
            `Idempotency key "${idempotencyKey}" already exists with a different payload`,
          );
        }
      }

      assertWriteAccess({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        targetRealmId,
        assetKind: "seabed",
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        category: "content",
      });

      const targetRealm = realms.find((r) => r.id === targetRealmId)!;

      // Global content-hash redaction blocklist check across org regardless of source_ref
      const allowRedacted =
        params.allowRedactedReingest === true && actor.kind === "human";
      if (!allowRedacted) {
        const textSha = trimmedText ? computeSeabedContentSha256(trimmedText) : null;
        const exactTextSha = text ? sha256Bytes(text) : null;
        const rawMetaSha =
          typeof metadata.contentSha256 === "string"
            ? metadata.contentSha256.trim()
            : "";
        const metaSha = PURE_SHA256_HEX_RE.test(rawMetaSha) ? rawMetaSha : null;
        if (
          (textSha !== null &&
            this.db.isContentShaBlocked(targetRealm.orgId, textSha)) ||
          (exactTextSha !== null &&
            exactTextSha !== textSha &&
            this.db.isContentShaBlocked(targetRealm.orgId, exactTextSha)) ||
          (pendingBlobSha256 !== null &&
            this.db.isContentShaBlocked(targetRealm.orgId, pendingBlobSha256)) ||
          (metaSha !== null &&
            this.db.isContentShaBlocked(targetRealm.orgId, metaSha))
        ) {
          throw new MindError("ACCESS_DENIED", REDACTED_CONTENT_BLOCKED_MSG, {
            reason: "redacted_blocklist",
            try: REDACTED_CONTENT_TRY_HINT,
          });
        }
      }

      if (objectIds.length > 0) {
        const callerScope = resolveAccessScope({
          realms,
          mounts,
          viewerRealmId: params.viewerRealmId,
          orgPolicy,
          includeDescendantSeabed: false,
        });
        const readableSet = new Set(callerScope.readableLedgerIds);
        for (const objId of objectIds) {
          const obj = this.db.getObject(objId);
          if (
            !obj ||
            obj.orgId !== targetRealm.orgId ||
            !readableSet.has(obj.realmId)
          ) {
            throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
          }
        }
      }

      const pendingAttachments =
        normalizedAttachments.length > 0
          ? this.loadPendingUploadsForTx({
              orgId: targetRealm.orgId,
              actorId: actor.id,
              boundRealmId: params.viewerRealmId,
              attachments: normalizedAttachments,
              allowRedacted,
              promotionProof: internalCtx?.[VERIFIED_PROMOTION_PROOF],
            })
          : [];

      let blobSha256: string | null = null;
      if (params.blobContent !== undefined) {
        blobSha256 = this.blobs.put(params.blobContent).sha256;
      }

      const id = makeId("sea");
      const now = new Date().toISOString();
      const storedOriginSessionHash = resolveStoredOriginSession(
        this.db,
        targetRealm.orgId,
        params.originSessionId,
        id,
      );
      const entry: SeabedEntry = {
        id,
        orgId: targetRealm.orgId,
        realmId: targetRealmId,
        topicId: params.topicId ?? null,
        kind: params.kind,
        authorId: actor.id,
        authorKind: actor.kind,
        authorFamily: actor.family ?? null,
        text,
        blobSha256,
        sourceRef,
        metadata,
        occurredAt: hasExplicitNullOccurredAt
          ? null
          : (explicitOccurredAt ?? now),
        originSessionId: storedOriginSessionHash,
        sensitivity,
        redactedAt: null,
        redactedBy: null,
        redactedReason: null,
        archivedAt: null,
        createdAt: now,
      };

      this.db.insertSeabedEntry(entry);

      const insertedAttachments =
        normalizedAttachments.length > 0
          ? this.consumeAndInsertEntryBlobsTx({
              orgId: entry.orgId,
              actorId: actor.id,
              boundRealmId: params.viewerRealmId,
              entryId: entry.id,
              now,
              attachments: normalizedAttachments,
              pendingList: pendingAttachments,
              promotionProof: internalCtx?.[VERIFIED_PROMOTION_PROOF],
            })
          : [];

      for (const objId of objectIds) {
        this.db.insertEntryObject({
          entryId: entry.id,
          orgId: entry.orgId,
          objectId: objId,
        });
      }
      for (const tag of resourceTags) {
        this.db.insertResourceTag({
          entryId: entry.id,
          orgId: entry.orgId,
          tag,
        });
      }

      if (idempotencyKey) {
        this.db.insertIdempotencyKey({
          orgId: targetRealm.orgId,
          key: idempotencyKey,
          targetTable: "seabed_entries",
          targetId: entry.id,
          realmId: entry.realmId,
          payloadHash,
          createdAt: now,
        });
      }

      this.upsertFtsSync({
        itemId: entry.id,
        sourceType: "seabed",
        orgId: entry.orgId,
        realmId: entry.realmId,
        status: "evidence",
        kind: entry.kind,
        occurredAt: entry.occurredAt,
        title: `${entry.kind}:${entry.topicId ?? entry.realmId}`,
        body: appendAttachmentText(entry.text, insertedAttachments),
        sensitivity: entry.sensitivity,
        queuedAt: now,
      });

      this.db.appendChangeLog({
        orgId: entry.orgId,
        realmId: entry.realmId,
        entityType: "seabed",
        entityId: entry.id,
        op: "create",
        actorId: actor.id,
        createdAt: now,
      });

      return this.projectPublicSeabed(entry);
    });
  }

  async captureSeabed(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    kind: SeabedKind;
    topicId?: string | null;
    text: string;
    blobContent?: Buffer | string;
    sourceRef?: string | null;
    metadata?: Record<string, unknown>;
    objectIds?: string[];
    resourceTags?: string[];
    occurredAt?: string | null;
    originSessionId?: string | null;
    sensitivity?: Sensitivity;
    idempotencyKey?: string;
    writeScope?: TokenWriteScope;
    preserveExactText?: boolean;
    /** Explicit human-only override to allow writing content matching redacted_blocklist */
    allowRedactedReingest?: boolean;
    /** Optional pre-uploaded immutable attachments (`uploadId` + required `caption`) */
    attachments?: AttachmentInput[];
  }): Promise<SeabedEntry> {
    let tmpKeysToCleanup: string[] = [];
    let promotionProof: VerifiedPromotionProofMap | undefined;
    if (params.attachments && params.attachments.length > 0) {
      if (!this.attachmentStorage) {
        throw new MindError(
          "INVALID_INPUT",
          "Attachment storage is not configured",
        );
      }
      const targetRealmId = params.targetRealmId ?? params.viewerRealmId;
      const orgId =
        this.db.getRealm(targetRealmId)?.orgId ??
        this.db.getRealm(params.viewerRealmId)?.orgId;
      if (orgId) {
        const prepared = await prepareAndPromoteAttachments({
          db: this.db,
          storage: this.attachmentStorage,
          orgId,
          actor: params.actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId,
          assetKind: "seabed",
          sensitivity: validateSensitivity(params.sensitivity),
          attachments: params.attachments,
          idempotencyKey: params.idempotencyKey,
          writeScope: params.writeScope,
          allowRedactedReingest: params.allowRedactedReingest,
        });
        tmpKeysToCleanup = prepared.tmpKeysToCleanup;
        promotionProof = prepared[VERIFIED_PROMOTION_PROOF];
      }
    }
    const internalCtx: AttachmentTxInternalContext = {
      fromAsync: true,
      [VERIFIED_PROMOTION_PROOF]: promotionProof,
      idempotentHit: false,
      semanticRetryPendingRows: [],
    };
    const entry = this.captureSeabedSyncInternal(params, internalCtx);
    if (
      internalCtx.idempotentHit &&
      internalCtx.semanticRetryPendingRows.length > 0
    ) {
      await this.cleanupRedundantRetryUploads(
        internalCtx.semanticRetryPendingRows,
      );
    }
    if (tmpKeysToCleanup.length > 0 && this.attachmentStorage) {
      for (const tmpKey of tmpKeysToCleanup) {
        await this.attachmentStorage.delete(tmpKey).catch(() => {});
      }
    }
    return entry;
  }

  // ---- Ledger Records (Truth Source 2) ----

  appendRecordSync(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    thingId?: string | null;
    kind: RecordKind;
    extKind?: string | null;
    title: string;
    payload?: Record<string, unknown>;
    refs?: string[];
    externalRef?: string | null;
    sourceRef?: string | null;
    objectIds?: string[];
    resourceTags?: string[];
    aboutExplicitNone?: boolean;
    /** Optional caller `--about` refs (or `["none"]`) preserved in supersede retry hints. */
    retryAboutRefs?: string[];
    /** True when caller explicitly opted into `--strict-about` (preserved in CLI supersede retry hints). */
    retryStrictAbout?: boolean;
    /** Optional caller-supplied explicit idempotency key (NEVER auto-generated keys) preserved in supersede retry hints. */
    retryIdempotencyKey?: string;
    /** Local CLI explicit actor flags (`--as-human`, `--actor`, `--actor-kind`, `--family`). */
    retryLocalActor?: LocalActorRetryFlags;
    supersedesId?: string | null;
    supersedesIds?: string[];
    /** Optional applicability condition for `kind = "decision"` (`--when` / `--from-now-on`). */
    appliesWhen?: string | null;
    /** Optional active record IDs to retire atomically without replacement (`--retires`). */
    retiresIds?: string[];
    /** Explicit human opt-in to supersede a rule with a different subtype (binding <-> methodology). */
    reclassify?: boolean;
    /** Optional rule binding mode (`"preserve" | "realm" | "explicit"`) for rule writes. */
    bindingMode?: RuleBindingMode;
    /** Optional preview reviewSha verified atomically inside the rule write transaction. */
    reviewSha?: string;
    /** Optional expected superseded rule head (`null` for new rule, or exact superseded rule ID). */
    expectedHead?: string | null;
    /** Optional verified org-root human rule governance admin flag (orthogonal to `orgAdmin`). */
    orgRuleAdmin?: boolean;
    /** Optional visibility scope ceiling for rule reviewSha/binding verification. */
    scopeCeiling?: AccessScope;
    initialStatus?: "active" | "superseded";
    occurredAt?: string | null;
    originSessionId?: string | null;
    sensitivity?: Sensitivity;
    idempotencyKey?: string;
    writeScope?: TokenWriteScope;
    /** Explicit human-only override to allow writing content matching redacted_blocklist */
    allowRedactedReingest?: boolean;
    /** Optional pre-uploaded immutable attachments (`uploadId` + required `caption`) */
    attachments?: AttachmentInput[];
  }): LedgerRecord {
    return this.appendRecordSyncInternal(params, undefined);
  }

  /**
   * @internal Package-private legacy-import entry point allowing historical
   * `kind = "decision"` records without `appliesWhen`. Imported ONLY by `src/engine/importer.ts`;
   * never exposed on public `appendRecord`/`appendRecordSync` or `src/index.ts`.
   */
  [INTERNAL_LEGACY_IMPORT_ALLOW_NULL_APPLIES_WHEN](
    params: Parameters<LedgerEngine["appendRecordSync"]>[0],
  ): LedgerRecord {
    return this.appendRecordSyncInternal(params, {
      [INTERNAL_LEGACY_IMPORT_ALLOW_NULL_APPLIES_WHEN]: true,
      idempotentHit: false,
      semanticRetryPendingRows: [],
    });
  }

  private resolveVisibleNonRedactedRecordId(
    targetId: string | null | undefined,
    orgId: string,
    vis: VisibilityHelpers | null | undefined,
  ): string | null {
    if (!targetId || !vis) return null;
    const rec = this.db.getRecord(targetId);
    if (!rec || rec.orgId !== orgId) return null;
    if (rec.sensitivity === "secret") return null;
    if (rec.redactedAt !== null || rec.status === "retracted") return null;
    if (!vis.canSeeRecord(rec)) return null;
    return rec.id;
  }

  private appendRecordSyncInternal(
    params: {
      actor: Actor;
      viewerRealmId: string;
      targetRealmId?: string;
      thingId?: string | null;
      kind: RecordKind;
      extKind?: string | null;
      title: string;
      payload?: Record<string, unknown>;
      refs?: string[];
      externalRef?: string | null;
      sourceRef?: string | null;
      objectIds?: string[];
      resourceTags?: string[];
      aboutExplicitNone?: boolean;
      retryAboutRefs?: string[];
      retryStrictAbout?: boolean;
      retryIdempotencyKey?: string;
      retryLocalActor?: LocalActorRetryFlags;
      supersedesId?: string | null;
      supersedesIds?: string[];
      appliesWhen?: string | null;
      retiresIds?: string[];
      reclassify?: boolean;
      bindingMode?: RuleBindingMode;
      reviewSha?: string;
      expectedHead?: string | null;
      orgRuleAdmin?: boolean;
      scopeCeiling?: AccessScope;
      initialStatus?: "active" | "superseded";
      occurredAt?: string | null;
      originSessionId?: string | null;
      sensitivity?: Sensitivity;
      idempotencyKey?: string;
      writeScope?: TokenWriteScope;
      allowRedactedReingest?: boolean;
      attachments?: AttachmentInput[];
    },
    internalCtx?: AttachmentTxInternalContext,
  ): LedgerRecord {
    const actor = validateActor(params.actor);
    if (!VALID_RECORD_KINDS.has(params.kind)) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid record kind: "${String(params.kind)}"`,
      );
    }
    const initialStatus = params.initialStatus ?? "active";
    if (initialStatus !== "active" && initialStatus !== "superseded") {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid initialStatus "${String(initialStatus)}": only "active" or "superseded" is allowed ("retracted" is reserved for redact())`,
      );
    }
    const sensitivity = validateSensitivity(params.sensitivity);
    const idempotencyKey = normalizeIdempotencyKey(
      params.idempotencyKey ?? undefined,
    );
    const targetRealmId = params.targetRealmId ?? params.viewerRealmId;
    const normalizedAttachments = validateAttachmentInputs(params.attachments);
    if (normalizedAttachments.length > 0 && !internalCtx?.fromAsync) {
      throw new MindError(
        "INVALID_INPUT",
        "Entries with attachments require async appendRecord/captureSeabed with verified promotion",
      );
    }
    if (normalizedAttachments.length > 0 && sensitivity === "secret") {
      throw new MindError(
        "INVALID_INPUT",
        "Secret entries cannot accept file attachments",
      );
    }

    const title = params.title.trim();
    if (!title) {
      throw new MindError("INVALID_INPUT", "Record title cannot be empty");
    }

    const extKind = params.extKind?.trim() || null;
    const rawThingId = params.thingId ?? null;
    const normalizedThingId =
      typeof params.thingId === "string" && params.thingId.trim()
        ? params.thingId.trim()
        : null;
    const rawPayload = params.payload ?? {};
    let payload = rawPayload;
    let payloadNormalized = false;
    for (const key of RECORD_PAYLOAD_REF_KEYS) {
      const val = rawPayload[key];
      if (typeof val === "string") {
        const norm = normalizeRefValue(val);
        if (norm.length > 0 && norm !== val) {
          if (!payloadNormalized) {
            payload = { ...rawPayload };
            payloadNormalized = true;
          }
          payload[key] = norm;
        }
      }
    }
    const refs = Array.from(new Set(params.refs ?? []));
    const objectIds = Array.from(
      new Set((params.objectIds ?? []).map((s) => s.trim()).filter(Boolean)),
    ).sort();
    const resourceTags = Array.from(
      new Set((params.resourceTags ?? []).map((t) => normalizeResourceTag(t))),
    ).sort();
    const externalRef =
      params.externalRef?.trim() ||
      (typeof payload.externalRef === "string" && payload.externalRef.trim()
        ? payload.externalRef.trim()
        : null);
    const normalizedParamSourceRef =
      typeof params.sourceRef === "string"
        ? normalizeRefValue(params.sourceRef)
        : "";
    const normalizedPayloadSourceRef =
      typeof payload.sourceRef === "string"
        ? normalizeRefValue(payload.sourceRef)
        : "";
    const sourceRef =
      normalizedParamSourceRef || normalizedPayloadSourceRef || null;
    const supersedesList = Array.from(
      new Set(
        [
          ...(params.supersedesIds ?? []),
          ...(params.supersedesId ? [params.supersedesId] : []),
        ]
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    );
    const retiresList = Array.from(
      new Set((params.retiresIds ?? []).map((s) => s.trim()).filter(Boolean)),
    ).sort();
    if (retiresList.length > 0) {
      const supersedesSet = new Set(supersedesList);
      const overlapId = retiresList.find((id) => supersedesSet.has(id));
      if (overlapId) {
        throw new MindError(
          "INVALID_INPUT",
          `Record "${overlapId}" cannot appear in both --supersedes and --retires`,
          {
            try: `Pass either --supersedes ${formatShellSafeArg(overlapId)} or --retires ${formatShellSafeArg(overlapId)}`,
          },
        );
      }
      if (isRuleAsset(params)) {
        throw new MindError(
          "INVALID_INPUT",
          "Rule writes cannot use --retires; use rule governance supersede or redact instead.",
        );
      }
    }
    let validatedAppliesWhen: string | null = null;
    if (params.kind === "decision") {
      if (
        internalCtx?.[INTERNAL_LEGACY_IMPORT_ALLOW_NULL_APPLIES_WHEN] ===
          true &&
        (params.appliesWhen === undefined || params.appliesWhen === null)
      ) {
        validatedAppliesWhen = null;
      } else {
        validatedAppliesWhen = validateAppliesWhen(params.appliesWhen, title, {
          becauseRef: refs[0],
        });
      }
    } else if (params.appliesWhen !== undefined && params.appliesWhen !== null) {
      throw new MindError(
        "INVALID_INPUT",
        "Only kind=decision accepts --when / appliesWhen",
      );
    }
    if (params.kind === "receipt") {
      const hasAnchor =
        refs.some((r) => typeof r === "string" && r.trim().length > 0) ||
        objectIds.length > 0 ||
        resourceTags.length > 0 ||
        normalizedThingId !== null;
      if (!hasAnchor) {
        throw new MindError(
          "INVALID_INPUT",
          "kind=receipt requires at least one --because <id> or --about <object> anchor",
          {
            reason: "receipt_anchor_required",
            try: 'meru-mind write --kind receipt --because <rec_id> --title "<title>" --body "<body>" (or pass --about <kind>:<name>)',
          },
        );
      }
    }
    const explicitBindingMode = parseOptionalRuleBindingMode(params.bindingMode);
    if (explicitBindingMode !== undefined && !isRuleAsset(params)) {
      throw new MindError(
        "INVALID_INPUT",
        'Field "bindingMode" is only supported for rule writes',
      );
    }
    let callerRuleReviewSha: string | null = null;
    if (params.reviewSha !== undefined) {
      if (!isRuleAsset(params)) {
        throw new MindError(
          "INVALID_INPUT",
          'Field "reviewSha" is only supported for rule writes',
        );
      }
      callerRuleReviewSha = normalizeReviewShaPrefix(params.reviewSha);
      if (!callerRuleReviewSha) {
        throw new MindError(
          "INVALID_INPUT",
          'Rule commit requires a valid "reviewSha" (12..64 hex characters from preview)',
        );
      }
    }
    let validatedExpectedHead: string | null | undefined;
    if (params.expectedHead !== undefined) {
      if (!isRuleAsset(params)) {
        throw new MindError(
          "INVALID_INPUT",
          'Field "expectedHead" is only supported for rule writes',
        );
      }
      validatedExpectedHead = assertExpectedHeadMatchesSupersedes(
        params.expectedHead,
        [...supersedesList].sort(),
      );
    }
    const hasExplicitNullOccurredAt = params.occurredAt === null;
    const validatedOccurredAt = validateStrictOccurredAt(params.occurredAt);
    const explicitOccurredAt =
      typeof validatedOccurredAt === "string" ? validatedOccurredAt : null;
    const aboutExplicitNone =
      params.aboutExplicitNone === true &&
      UNFILED_RECORD_KINDS_SET.has(params.kind) &&
      objectIds.length === 0 &&
      resourceTags.length === 0 &&
      normalizedThingId === null;

    const basePayloadForHash = idempotencyKey
      ? {
          targetTable: "records",
          targetRealmId,
          thingId: normalizedThingId,
          kind: params.kind,
          extKind,
          title,
          payload,
          refs,
          ...(externalRef ? { externalRef } : {}),
          ...(sourceRef ? { sourceRef } : {}),
          ...(objectIds.length > 0 ? { objectIds } : {}),
          ...(resourceTags.length > 0 ? { resourceTags } : {}),
          ...(aboutExplicitNone ? { aboutExplicitNone: true } : {}),
          ...(explicitBindingMode !== undefined
            ? { bindingMode: explicitBindingMode }
            : {}),
          ...(normalizedAttachments.length > 0
            ? {
                attachments: normalizedAttachments.map((a) => ({
                  uploadId: a.uploadId,
                  caption: a.caption,
                })),
              }
            : {}),
          supersedesId: supersedesList[0] ?? null,
          ...(supersedesList.length > 1 ? { supersedesIds: supersedesList } : {}),
          ...(validatedAppliesWhen !== null
            ? { appliesWhen: validatedAppliesWhen }
            : {}),
          ...(retiresList.length > 0 ? { retiresIds: retiresList } : {}),
          ...(params.reclassify ? { reclassify: true } : {}),
          ...(initialStatus !== "active" ? { initialStatus } : {}),
          occurredAt: explicitOccurredAt,
          originSessionId: null,
          sensitivity,
        }
      : null;
    const fullPayloadForHash = basePayloadForHash
      ? {
          ...basePayloadForHash,
          ...(hasExplicitNullOccurredAt
            ? { occurredAtExplicitNull: true }
            : {}),
        }
      : null;
    const payloadHash = fullPayloadForHash
      ? computePayloadHash(fullPayloadForHash)
      : "";

    return this.db.transaction(() => {
      const realms = this.db.listRealms();
      const mounts = this.db.listMounts();
      const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
      const orgPolicy = this.getOrgPolicy(viewerRealm?.orgId);

      // 0. Enforce write permission BEFORE malformed idempotencyKey rejection so read-only mounts
      //    and unwritable realms fail with ACCESS_DENIED regardless of key characters.
      if (idempotencyKey && hasInvalidIdempotencyKeyChars(idempotencyKey)) {
        if (isRuleAsset(params)) {
          assertRuleGovernancePermission({
            realms,
            mounts,
            actor,
            viewerRealmId: params.viewerRealmId,
            targetRealmId,
            orgPolicy,
            writeScope: params.writeScope ?? "self",
            orgRuleAdmin: params.orgRuleAdmin === true,
          });
        } else {
          assertWritePermission({
            realms,
            mounts,
            actor,
            viewerRealmId: params.viewerRealmId,
            targetRealmId,
            assetKind: "ledger",
            orgPolicy,
            writeScope: params.writeScope ?? "self",
            category: "content",
          });
        }
        assertValidIdempotencyKeyChars(idempotencyKey);
      }

      // 1. Idempotency check at the very start of BEGIN IMMEDIATE
      if (idempotencyKey && viewerRealm) {
        const existingKey = this.db.getIdempotencyKey(
          viewerRealm.orgId,
          idempotencyKey,
        );
        if (existingKey) {
          const canWriteExistingSeabed =
            existingKey.targetTable === "seabed_entries" &&
            resolveWriteAccess({
              realms,
              mounts,
              actor,
              viewerRealmId: params.viewerRealmId,
              targetRealmId: existingKey.realmId,
              assetKind: "seabed",
              orgPolicy,
              writeScope: params.writeScope ?? "self",
              category: "content",
            }) === "write";
          const existingAccess =
            existingKey.targetTable === "seabed_entries"
              ? resolveAccess({
                  realms,
                  mounts,
                  actor,
                  viewerRealmId: params.viewerRealmId,
                  targetRealmId: existingKey.realmId,
                  assetKind: "seabed",
                  explicitDescendantDive: canWriteExistingSeabed,
                  orgPolicy,
                })
              : (() => {
                  const rec = this.db.getRecord(existingKey.targetId);
                  return resolveAccess({
                    realms,
                    mounts,
                    actor,
                    viewerRealmId: params.viewerRealmId,
                    targetRealmId: existingKey.realmId,
                    assetKind: isRuleAsset(rec) ? "rule" : "ledger",
                    orgPolicy,
                  });
                })();

          if (existingAccess === "none") {
            throw new MindError(
              "NOT_FOUND",
              "Entry not found in visible scope",
            );
          }
          if (existingKey.targetTable !== "records") {
            throw new MindError(
              "IDEMPOTENCY_MISMATCH",
              `Idempotency key "${idempotencyKey}" already exists with a different payload`,
            );
          }
          const existingRecord = this.db.getRecord(existingKey.targetId);
          if (!existingRecord) {
            throw new MindError(
              "NOT_FOUND",
              "Entry not found in visible scope",
            );
          }
          // Re-verify rule governance permission (without archive freeze) before returning
          // an idempotent replay of a rule write, so demoted/unauthorized callers fail closed.
          if (isRuleAsset(params) || isRuleAsset(existingRecord)) {
            assertRuleGovernancePermission({
              realms,
              mounts,
              actor,
              viewerRealmId: params.viewerRealmId,
              targetRealmId: existingKey.realmId,
              orgPolicy,
              writeScope: params.writeScope ?? "self",
              orgRuleAdmin: params.orgRuleAdmin === true,
            });
          }
          const replayBaseScope = resolveAccessScope({
            realms,
            mounts,
            viewerRealmId: params.viewerRealmId,
            orgPolicy,
            includeDescendantSeabed: false,
          });
          const replayScope = params.scopeCeiling
            ? intersectAccessScopes(replayBaseScope, params.scopeCeiling)
            : replayBaseScope;
          const replayVis = createVisibilityHelpers({
            db: this.db,
            realms,
            mounts,
            actor,
            viewerRealmId: params.viewerRealmId,
            scope: replayScope,
          });
          if (!replayVis.canSeeRecord(existingRecord)) {
            throw new MindError(
              "NOT_FOUND",
              "Entry not found in visible scope",
            );
          }
          const projectReplayRecord = (rec: LedgerRecord): LedgerRecord => {
            const sanitized = replayVis.sanitizeRecord(rec);
            if (
              rec.kind === "thing" &&
              rec.thingId === rec.id &&
              sanitized.thingId === null
            ) {
              return this.projectPublicRecord({ ...sanitized, thingId: rec.id });
            }
            return this.projectPublicRecord(sanitized);
          };
          const isLegacyOmittedCollisionOnExplicitNull =
            !hasExplicitNullOccurredAt &&
            explicitOccurredAt === null &&
            existingRecord.occurredAt === null;
          const existingNormalizedThingId =
            typeof existingRecord.thingId === "string" &&
            existingRecord.thingId.trim()
              ? existingRecord.thingId.trim()
              : null;
          const legacyThingIdCandidates: Array<string | null> = [];
          const pushLegacyThingIdCandidate = (val: string | null): void => {
            if (val === normalizedThingId) return;
            if (!legacyThingIdCandidates.includes(val)) {
              legacyThingIdCandidates.push(val);
            }
          };
          if (rawThingId !== normalizedThingId) {
            pushLegacyThingIdCandidate(rawThingId);
          }
          if (
            typeof existingRecord.thingId === "string" &&
            existingRecord.thingId !== normalizedThingId &&
            existingNormalizedThingId === normalizedThingId
          ) {
            pushLegacyThingIdCandidate(existingRecord.thingId);
          }
          const matchesLegacyThingIdPayloadHash = (
            targetHash: string,
            allowNullOccurredAtBaseFallback: boolean,
          ): boolean => {
            if (!basePayloadForHash || legacyThingIdCandidates.length === 0) {
              return false;
            }
            for (const candidateThingId of legacyThingIdCandidates) {
              const legacyAboutExplicitNone =
                params.aboutExplicitNone === true &&
                UNFILED_RECORD_KINDS_SET.has(params.kind) &&
                objectIds.length === 0 &&
                resourceTags.length === 0 &&
                !candidateThingId;
              const legacyBase: Record<string, unknown> = {
                ...basePayloadForHash,
                thingId: candidateThingId,
              };
              if (legacyAboutExplicitNone) {
                legacyBase.aboutExplicitNone = true;
              } else {
                delete legacyBase.aboutExplicitNone;
              }
              const legacyFull: Record<string, unknown> = {
                ...legacyBase,
                ...(hasExplicitNullOccurredAt
                  ? { occurredAtExplicitNull: true }
                  : {}),
              };
              if (
                !isLegacyOmittedCollisionOnExplicitNull &&
                targetHash === computePayloadHash(legacyFull)
              ) {
                return true;
              }
              if (
                allowNullOccurredAtBaseFallback &&
                hasExplicitNullOccurredAt &&
                existingRecord.occurredAt === null &&
                targetHash === computePayloadHash(legacyBase)
              ) {
                return true;
              }
            }
            return false;
          };

          // Reviewed rule-add replay: verify caller's reviewSha (both full 64-hex and 12..63-char
          // prefixes) directly against the immutable committed review digest stored in
          // `idempotency_keys.payload_hash`, so post-commit binding edits (`object link`/`unlink`)
          // NEVER break valid prefix replays while unrelated/stale SHAs or different payloads fail.
          if (
            isRuleAsset(params) &&
            callerRuleReviewSha !== null &&
            fullPayloadForHash !== null &&
            !isLegacyOmittedCollisionOnExplicitNull
          ) {
            const parsedRuleIdem = parseRuleReviewIdemPayloadHash(
              existingKey.payloadHash,
            );
            if (parsedRuleIdem !== null) {
              if (
                parsedRuleIdem.basePayloadHash !== payloadHash &&
                !matchesLegacyThingIdPayloadHash(
                  parsedRuleIdem.basePayloadHash,
                  false,
                )
              ) {
                throw new MindError(
                  "IDEMPOTENCY_MISMATCH",
                  `Idempotency key "${idempotencyKey}" already exists with a different payload`,
                );
              }
              if (
                !parsedRuleIdem.committedReviewSha.startsWith(
                  callerRuleReviewSha,
                )
              ) {
                throw new MindError(
                  "CONFLICT",
                  `Rule reviewSha "${callerRuleReviewSha}" is stale (does not match committed rule review digest)`,
                  { reason: "review_stale" },
                );
              }
              if (internalCtx) internalCtx.idempotentHit = true;
              return projectReplayRecord(existingRecord);
            }
            if (
              callerRuleReviewSha.length === 64 &&
              existingKey.payloadHash ===
                computePayloadHash({
                  ...fullPayloadForHash,
                  ruleReviewSha: callerRuleReviewSha,
                })
            ) {
              if (internalCtx) internalCtx.idempotentHit = true;
              return projectReplayRecord(existingRecord);
            }
            if (isRuleAsset(existingRecord)) {
              const existingObjIds = Array.from(
                new Set(
                  this.db.listObjectIdsForEntry(
                    existingRecord.id,
                    existingRecord.orgId,
                  ),
                ),
              ).sort();
              const existingTags = Array.from(
                new Set(
                  this.db.listResourceTagsForEntry(
                    existingRecord.id,
                    existingRecord.orgId,
                  ),
                ),
              ).sort();
              const existingThingId = existingRecord.thingId ?? null;
              const existingSupSorted = [...existingRecord.supersedesIds].sort();
              const existingOldHeadHashes: Array<{
                id: string;
                contentHash: string;
              }> = [];
              const existingOldHeadBindings: RuleHeadBindingDigest[] = [];
              let allOldHeadsFound = true;
              for (const supId of existingSupSorted) {
                const oldRec = this.db.getRecord(supId);
                if (!oldRec || oldRec.orgId !== existingRecord.orgId) {
                  allOldHeadsFound = false;
                  break;
                }
                existingOldHeadHashes.push({
                  id: oldRec.id,
                  contentHash: computeRecordContentSha256(
                    oldRec.title,
                    oldRec.payload,
                  ),
                });
                existingOldHeadBindings.push({
                  id: oldRec.id,
                  objectIds: Array.from(
                    new Set(
                      this.db.listObjectIdsForEntry(oldRec.id, oldRec.orgId),
                    ),
                  ).sort(),
                  resourceTags: Array.from(
                    new Set(
                      this.db.listResourceTagsForEntry(oldRec.id, oldRec.orgId),
                    ),
                  ).sort(),
                  thingId: oldRec.thingId ?? null,
                });
              }
              if (allOldHeadsFound) {
                const hasExplicitInput =
                  objectIds.length > 0 ||
                  resourceTags.length > 0 ||
                  normalizedThingId !== null;
                const replayBindingMode: RuleBindingMode =
                  explicitBindingMode ??
                  (hasExplicitInput
                    ? "explicit"
                    : existingSupSorted.length === 1
                      ? "preserve"
                      : "realm");
                const expectedHeadForReplay =
                  validatedExpectedHead !== undefined
                    ? validatedExpectedHead
                    : existingSupSorted.length === 1
                      ? existingSupSorted[0]!
                      : null;
                const existingBody =
                  typeof existingRecord.payload.body === "string"
                    ? normalizeRuleText(existingRecord.payload.body)
                    : extractRuleBodyText(existingRecord);
                const recomputedRuleAddSha = computeRuleAddReviewSha({
                  orgId: existingRecord.orgId,
                  targetRealmId: existingRecord.realmId,
                  subtype: ruleSubtypeToGuidanceKind(
                    extKindToRuleSubtype(existingRecord.extKind),
                  ),
                  title: normalizeRuleText(existingRecord.title),
                  body: existingBody,
                  sensitivity: existingRecord.sensitivity,
                  bindingMode: replayBindingMode,
                  effectiveObjectIds: existingObjIds,
                  effectiveResourceTags: existingTags,
                  effectiveThingId: existingThingId,
                  refs: [...existingRecord.refs].sort(),
                  supersedesIds: existingSupSorted,
                  oldHeadHashes: existingOldHeadHashes,
                  oldHeadBindings: existingOldHeadBindings,
                  reclassify: Boolean(params.reclassify),
                  expectedHead: expectedHeadForReplay,
                  occurredAt: validatedOccurredAt,
                });
                const recomputedReviewedHash = computePayloadHash({
                  ...fullPayloadForHash,
                  ruleReviewSha: recomputedRuleAddSha,
                });
                if (
                  existingKey.payloadHash === recomputedReviewedHash ||
                  existingKey.payloadHash === payloadHash
                ) {
                  if (!recomputedRuleAddSha.startsWith(callerRuleReviewSha)) {
                    throw new MindError(
                      "CONFLICT",
                      `Rule reviewSha "${callerRuleReviewSha}" is stale (does not match committed rule review digest)`,
                      { reason: "review_stale" },
                    );
                  }
                  if (internalCtx) internalCtx.idempotentHit = true;
                  return projectReplayRecord(existingRecord);
                }
              }
            }
            throw new MindError(
              "IDEMPOTENCY_MISMATCH",
              `Idempotency key "${idempotencyKey}" already exists with a different payload`,
            );
          }

          if (
            existingKey.payloadHash === payloadHash &&
            !isLegacyOmittedCollisionOnExplicitNull
          ) {
            if (internalCtx) internalCtx.idempotentHit = true;
            return projectReplayRecord(existingRecord);
          }
          // Backwards-compatibility fallback for pre-Cycle-2 writes that hashed an unnormalized
          // (padded/whitespace) `thingId` into `idempotency_keys.payload_hash`.
          if (matchesLegacyThingIdPayloadHash(existingKey.payloadHash, true)) {
            if (internalCtx) internalCtx.idempotentHit = true;
            return projectReplayRecord(existingRecord);
          }
          // Backwards-compatibility fallback for pre-v0.9.7 explicit `occurredAt: null` writes:
          // omitted `occurredAt` always persisted a non-null timestamp, so `existingRecord.occurredAt === null`
          // plus a matching legacy hash (without `occurredAtExplicitNull`) proves an idempotent replay.
          if (
            hasExplicitNullOccurredAt &&
            existingRecord.occurredAt === null &&
            basePayloadForHash !== null &&
            existingKey.payloadHash === computePayloadHash(basePayloadForHash)
          ) {
            if (internalCtx) internalCtx.idempotentHit = true;
            return projectReplayRecord(existingRecord);
          }
          // Backwards-compatibility fallback for pre-v0.9.8 writes that hashed a raw non-null
          // `originSessionId` into `idempotency_keys.payload_hash`.
          if (
            basePayloadForHash !== null &&
            existingRecord.redactedAt === null &&
            existingRecord.originSessionId !== null &&
            !isVerifiedStoredOriginSessionHash(
              existingRecord.originSessionId,
              existingRecord.id,
              getOriginSessionHmacKey(this.db, existingRecord.orgId),
            )
          ) {
            const legacyBasePayload = {
              ...basePayloadForHash,
              originSessionId: existingRecord.originSessionId,
            };
            const legacyPayloadHash = computePayloadHash({
              ...legacyBasePayload,
              ...(hasExplicitNullOccurredAt
                ? { occurredAtExplicitNull: true }
                : {}),
            });
            if (
              (existingKey.payloadHash === legacyPayloadHash &&
                !isLegacyOmittedCollisionOnExplicitNull) ||
              (hasExplicitNullOccurredAt &&
                existingRecord.occurredAt === null &&
                existingKey.payloadHash ===
                  computePayloadHash(legacyBasePayload))
            ) {
              if (internalCtx) internalCtx.idempotentHit = true;
              return projectReplayRecord(existingRecord);
            }
          }
          if (
            normalizedAttachments.length > 0 &&
            existingRecord.redactedAt === null &&
            existingRecord.status !== "retracted" &&
            existingRecord.sensitivity !== "secret"
          ) {
            const canWriteExistingRecord = isRuleAsset(existingRecord)
              ? resolveRuleGovernanceWriteAccess({
                  realms,
                  mounts,
                  actor,
                  viewerRealmId: params.viewerRealmId,
                  targetRealmId: existingKey.realmId,
                  orgPolicy,
                  writeScope: params.writeScope ?? "self",
                  orgRuleAdmin: params.orgRuleAdmin === true,
                }) === "write"
              : resolveWriteAccess({
                  realms,
                  mounts,
                  actor,
                  viewerRealmId: params.viewerRealmId,
                  targetRealmId: existingKey.realmId,
                  assetKind: "ledger",
                  orgPolicy,
                  writeScope: params.writeScope ?? "self",
                  category: "content",
                }) === "write";
            if (canWriteExistingRecord) {
              const existingObjIds = this.db
                .listObjectIdsForEntry(existingRecord.id, existingRecord.orgId)
                .sort();
              const existingTags = this.db
                .listResourceTagsForEntry(existingRecord.id, existingRecord.orgId)
                .sort();
              const existingRetiredIds = this.db
                .listRetiredRecordIdsByRetirer(
                  existingRecord.id,
                  viewerRealm.orgId,
                )
                .sort();
              const expectedThingId =
                params.kind === "thing"
                  ? (normalizedThingId ?? existingRecord.id)
                  : normalizedThingId;
              const existingInitialStatus =
                existingRecord.status === "superseded" &&
                existingRecord.supersededById === null
                  ? "superseded"
                  : "active";
              const occurredAtMatches = hasExplicitNullOccurredAt
                ? existingRecord.occurredAt === null
                : explicitOccurredAt !== null
                  ? existingRecord.occurredAt === explicitOccurredAt
                  : existingRecord.occurredAt === existingRecord.createdAt;
              const fieldsMatch =
                existingKey.realmId === targetRealmId &&
                existingNormalizedThingId === expectedThingId &&
                existingRecord.kind === params.kind &&
                (existingRecord.extKind ?? null) === extKind &&
                existingRecord.title === title &&
                computePayloadHash(existingRecord.payload) ===
                  computePayloadHash(payload) &&
                existingRecord.refs.length === refs.length &&
                existingRecord.refs.every((r, idx) => r === refs[idx]) &&
                (existingRecord.externalRef ?? null) === externalRef &&
                (existingRecord.sourceRef ?? null) === sourceRef &&
                existingObjIds.length === objectIds.length &&
                existingObjIds.every((id, idx) => id === objectIds[idx]) &&
                existingTags.length === resourceTags.length &&
                existingTags.every((t, idx) => t === resourceTags[idx]) &&
                Boolean(existingRecord.aboutExplicitNone) === aboutExplicitNone &&
                existingRecord.supersedesIds.length === supersedesList.length &&
                existingRecord.supersedesIds.every(
                  (id, idx) => id === supersedesList[idx],
                ) &&
                existingRetiredIds.length === retiresList.length &&
                existingRetiredIds.every(
                  (id, idx) => id === retiresList[idx],
                ) &&
                (existingRecord.appliesWhen ?? null) === validatedAppliesWhen &&
                existingInitialStatus === initialStatus &&
                occurredAtMatches &&
                existingRecord.sensitivity === sensitivity;
              const matchedPending = fieldsMatch
                ? this.matchPendingAttachmentsSemantic({
                    orgId: viewerRealm.orgId,
                    actorId: actor.id,
                    boundRealmId: params.viewerRealmId,
                    entryId: existingRecord.id,
                    incoming: normalizedAttachments,
                    nowIso: new Date().toISOString(),
                  })
                : null;
              if (matchedPending) {
                if (internalCtx) {
                  internalCtx.idempotentHit = true;
                  internalCtx.semanticRetryPendingRows = matchedPending;
                }
                return projectReplayRecord(existingRecord);
              }
            }
          }
          throw new MindError(
            "IDEMPOTENCY_MISMATCH",
            `Idempotency key "${idempotencyKey}" already exists with a different payload`,
          );
        }
      }

      // 2. Access control & all validations inside BEGIN IMMEDIATE (zero TOCTOU)
      const rawClosureProof = internalCtx?.[VERDICT_PROPOSAL_CLOSURE_PROOF];
      const targetRealmCandidate = realms.find((r) => r.id === targetRealmId);
      let hasBoundClosureProof = false;
      if (rawClosureProof !== undefined) {
        const proofOpValid =
          rawClosureProof.op === "approve" || rawClosureProof.op === "reject";
        const proofBaseValid =
          targetRealmCandidate !== undefined &&
          params.kind === "verdict" &&
          supersedesList.length === 1 &&
          rawClosureProof.actorId === actor.id &&
          rawClosureProof.orgId === targetRealmCandidate.orgId &&
          rawClosureProof.sourceRealmId === targetRealmCandidate.id &&
          rawClosureProof.proposalId === supersedesList[0] &&
          payload.proposalId === rawClosureProof.proposalId &&
          refs.includes(rawClosureProof.proposalId);

        let proofOutcomeAndRuleValid = false;
        if (proofBaseValid && proofOpValid) {
          if (rawClosureProof.op === "approve") {
            const proofRuleId =
              typeof rawClosureProof.ruleId === "string"
                ? rawClosureProof.ruleId.trim()
                : "";
            const freshProofEntry =
              typeof rawClosureProof.freshRuleInsertProof === "symbol"
                ? this.freshRuleInsertProofs.get(
                    rawClosureProof.freshRuleInsertProof,
                  )
                : undefined;
            const ruleRec = proofRuleId ? this.db.getRecord(proofRuleId) : null;
            proofOutcomeAndRuleValid =
              payload.outcome === "approved" &&
              proofRuleId.length > 0 &&
              rawClosureProof.ruleId === proofRuleId &&
              payload.ruleId === proofRuleId &&
              refs.includes(proofRuleId) &&
              freshProofEntry !== undefined &&
              freshProofEntry.orgId === rawClosureProof.orgId &&
              freshProofEntry.ruleId === proofRuleId &&
              ruleRec !== null &&
              ruleRec.orgId === rawClosureProof.orgId &&
              isRuleAsset(ruleRec) &&
              ruleRec.redactedAt === null &&
              ruleRec.status === "active" &&
              ruleRec.supersededById === null &&
              ruleRec.refs.includes(rawClosureProof.proposalId);
          } else {
            proofOutcomeAndRuleValid =
              payload.outcome === "rejected" &&
              rawClosureProof.ruleId === undefined &&
              rawClosureProof.freshRuleInsertProof === undefined &&
              payload.ruleId === undefined;
          }
        }

        if (!proofBaseValid || !proofOpValid || !proofOutcomeAndRuleValid) {
          throw new MindError(
            "ACCESS_DENIED",
            "Controlled verdict closure proof failed op/rule/payload integrity validation.",
            { reason: "verdict_closure_invariant_failed" },
          );
        }
        hasBoundClosureProof = true;
      }

      let usedControlledVerdictClosureFallback = false;
      if (isRuleAsset(params)) {
        assertRuleGovernanceWrite({
          realms,
          mounts,
          actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId,
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          orgRuleAdmin: params.orgRuleAdmin === true,
        });
      } else if (hasBoundClosureProof) {
        const contentAccess = resolveWriteAccess({
          realms,
          mounts,
          actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId,
          assetKind: "ledger",
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          category: "content",
        });
        if (contentAccess === "write") {
          assertWriteAccess({
            realms,
            mounts,
            actor,
            viewerRealmId: params.viewerRealmId,
            targetRealmId,
            assetKind: "ledger",
            orgPolicy,
            writeScope: params.writeScope ?? "self",
            category: "content",
          });
        } else {
          assertRuleGovernanceWrite({
            realms,
            mounts,
            actor,
            viewerRealmId: params.viewerRealmId,
            targetRealmId,
            orgPolicy,
            writeScope: params.writeScope ?? "self",
            orgRuleAdmin: params.orgRuleAdmin === true,
          });
          usedControlledVerdictClosureFallback = true;
        }
      } else {
        assertWriteAccess({
          realms,
          mounts,
          actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId,
          assetKind: "ledger",
          orgPolicy,
          writeScope: params.writeScope ?? "self",
          category: "content",
        });
      }

      const targetRealm = realms.find((r) => r.id === targetRealmId)!;

      // Enforce rule content, subtype structure, and non-secret invariants centrally in the ledger
      // so direct SDK calls and batch/file importers can never bypass rule governance constraints.
      let validatedRuleContent: ReturnType<typeof assertValidRuleWriteContent> | null =
        null;
      if (isRuleAsset({ kind: params.kind })) {
        const rawRuleBody =
          typeof payload.body === "string"
            ? payload.body
            : typeof payload.summary === "string"
              ? payload.summary
              : Object.keys(payload).length > 0
                ? JSON.stringify(payload)
                : "";
        validatedRuleContent = assertValidRuleWriteContent({
          title,
          body: rawRuleBody,
          subtype: extKindToRuleSubtype(extKind),
          sensitivity,
        });
      }

      // Global content-hash redaction blocklist check across org regardless of source_ref
      const allowRedacted =
        params.allowRedactedReingest === true && actor.kind === "human";
      if (!allowRedacted) {
        const recordSha = computeRecordContentSha256(title, payload);
        const rawPayloadContentSha =
          typeof payload.contentSha256 === "string"
            ? payload.contentSha256.trim()
            : "";
        const payloadContentSha = PURE_SHA256_HEX_RE.test(rawPayloadContentSha)
          ? rawPayloadContentSha
          : null;
        if (
          this.db.isContentShaBlocked(targetRealm.orgId, recordSha) ||
          (payloadContentSha !== null &&
            this.db.isContentShaBlocked(targetRealm.orgId, payloadContentSha))
        ) {
          throw new MindError("ACCESS_DENIED", REDACTED_CONTENT_BLOCKED_MSG, {
            reason: "redacted_blocklist",
            try: REDACTED_CONTENT_TRY_HINT,
          });
        }
      }

      if (objectIds.length > 0) {
        const callerScope = resolveAccessScope({
          realms,
          mounts,
          viewerRealmId: params.viewerRealmId,
          orgPolicy,
          includeDescendantSeabed: false,
        });
        const readableSet = new Set(callerScope.readableLedgerIds);
        for (const objId of objectIds) {
          const obj = this.db.getObject(objId);
          if (
            !obj ||
            obj.orgId !== targetRealm.orgId ||
            !readableSet.has(obj.realmId)
          ) {
            throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
          }
        }
      }

      const resolveVisibleRecord = (id: string): LedgerRecord | null => {
        const rec = this.db.getRecord(id);
        if (!rec) return null;
        const access = resolveAccess({
          realms,
          mounts,
          actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId: rec.realmId,
          assetKind: isRuleAsset(rec) ? "rule" : "ledger",
          orgPolicy,
        });
        return access === "none" ? null : rec;
      };

      const resolveVisibleSeabed = (id: string): SeabedEntry | null => {
        const sea = this.db.getSeabedEntry(id);
        if (!sea) return null;
        const access = resolveAccess({
          realms,
          mounts,
          actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId: sea.realmId,
          assetKind: "seabed",
          explicitDescendantDive: true,
          orgPolicy,
        });
        return access === "none" ? null : sea;
      };

      // Opaque existence & visibility check: nonexistent and hidden-sibling IDs produce
      // the exact same error code and message (zero blind-ID oracle).
      for (const refId of refs) {
        const rec = resolveVisibleRecord(refId);
        if (rec) {
          continue;
        }
        const sea = resolveVisibleSeabed(refId);
        if (sea) {
          continue;
        }
        throw new MindError(
          "NOT_FOUND",
          `Entry not found in visible scope: ${refId}`,
        );
      }

      // 3. Validate all predecessors inside BEGIN IMMEDIATE (all-or-nothing multi-predecessor DAG CAS)
      // - open mode: allows same-org cross-realm supersedes (prevents dual-active heads across realms)
      // - tree mode: enforces strict same-realm supersedes
      // Order: (a) existence & visibility for ALL IDs first (zero blind-ID oracle),
      //        (b) active status check before kind hint generation (so stale predecessors never get unusable kind-change retries),
      //        (c) human-authored decision protection,
      //        (d) kind compatibility check with full-intent retry hint.
      const needsReceiptThingAnchorCheck =
        params.kind === "receipt" &&
        !refs.some((r) => typeof r === "string" && r.trim().length > 0) &&
        objectIds.length === 0 &&
        resourceTags.length === 0;
      const callerBaseScope =
        supersedesList.length > 0 ||
        retiresList.length > 0 ||
        needsReceiptThingAnchorCheck
          ? resolveAccessScope({
              realms,
              mounts,
              viewerRealmId: params.viewerRealmId,
              orgPolicy,
              includeDescendantSeabed: false,
            })
          : null;
      const callerScope =
        callerBaseScope && params.scopeCeiling
          ? intersectAccessScopes(callerBaseScope, params.scopeCeiling)
          : callerBaseScope;
      const callerVis = callerScope
        ? createVisibilityHelpers({
            db: this.db,
            realms,
            mounts,
            actor,
            viewerRealmId: params.viewerRealmId,
            scope: callerScope,
            excludeSensitivities: ["secret"],
          })
        : null;

      if (needsReceiptThingAnchorCheck) {
        const thingRec = normalizedThingId
          ? this.db.getRecord(normalizedThingId)
          : null;
        const validThingAnchor = Boolean(
          thingRec &&
            viewerRealm &&
            thingRec.kind === "thing" &&
            thingRec.orgId === viewerRealm.orgId &&
            thingRec.redactedAt === null &&
            thingRec.status !== "retracted" &&
            thingRec.sensitivity !== "secret" &&
            callerVis?.canSeeRecord(thingRec),
        );
        if (!validThingAnchor) {
          throw new MindError(
            "INVALID_INPUT",
            "kind=receipt requires at least one --because <id> or --about <object> anchor",
            {
              reason: "receipt_anchor_required",
              try: 'meru-mind write --kind receipt --because <rec_id> --title "<title>" --body "<body>" (or pass --about <kind>:<name>)',
            },
          );
        }
      }

      const oldRecords: LedgerRecord[] = [];
      for (const supId of supersedesList) {
        const oldRec = this.db.getRecord(supId);
        const allowedSupersedeTarget =
          oldRec &&
          (orgPolicy === "open"
            ? oldRec.orgId === targetRealm.orgId
            : oldRec.realmId === targetRealmId);
        if (!oldRec || !allowedSupersedeTarget) {
          throw new MindError(
            "NOT_FOUND",
            `Entry not found in visible scope: ${supId}`,
          );
        }
        oldRecords.push(oldRec);
      }

      for (const oldRec of oldRecords) {
        if (
          !RECORD_STATUS_META[oldRec.status].allowedAsSupersedeTarget ||
          oldRec.supersededById !== null ||
          oldRec.retiredById != null ||
          oldRec.redactedAt !== null
        ) {
          const isRuleReview = isRuleAsset(params) && callerRuleReviewSha !== null;
          if (oldRec.status === "superseded" && oldRec.redactedAt === null) {
            const currentHeadId = callerVis?.resolveCurrentHeadId(oldRec) ?? null;
            const tryHint = currentHeadId
              ? buildMixedLifecycleConflictHint({
                  targetRealmPath: targetRealm.path,
                  kind: params.kind,
                  isRule: isRuleAsset(params),
                  validatedAppliesWhen,
                  supersedesList,
                  retiresList,
                  replaceIn: "supersedes",
                  staleId: oldRec.id,
                  currentHeadId,
                  refs,
                  objectIds,
                  resourceTags,
                  retryAboutRefs: params.retryAboutRefs,
                  thingId: normalizedThingId,
                })
              : undefined;
            throw new MindError(
              "CONFLICT",
              `Record "${oldRec.id}" is already superseded (currentHead=${currentHeadId ?? "none"})`,
              {
                reason: isRuleReview ? "review_stale" : "already_superseded",
                ...(currentHeadId ? { currentHeadId } : {}),
                ...(tryHint ? { try: tryHint } : {}),
              },
            );
          }
          if (oldRec.status === "retired" && oldRec.redactedAt === null) {
            const visibleRetiredBy = this.resolveVisibleNonRedactedRecordId(
              oldRec.retiredById,
              targetRealm.orgId,
              callerVis,
            );
            throw new MindError(
              "CONFLICT",
              visibleRetiredBy
                ? `Record "${oldRec.id}" is already retired (retiredBy=${visibleRetiredBy})`
                : `Record "${oldRec.id}" is already retired`,
              {
                reason: isRuleReview ? "review_stale" : "already_retired",
                ...(visibleRetiredBy ? { retiredById: visibleRetiredBy } : {}),
              },
            );
          }
          if (oldRec.redactedAt !== null || oldRec.status === "retracted") {
            throw new MindError(
              "CONFLICT",
              `Record "${oldRec.id}" is already ${oldRec.status}`,
              isRuleReview ? { reason: "review_stale" } : undefined,
            );
          }
          const visibleSupersededBy = this.resolveVisibleNonRedactedRecordId(
            oldRec.supersededById,
            targetRealm.orgId,
            callerVis,
          );
          throw new MindError(
            "CONFLICT",
            visibleSupersededBy
              ? `Record "${oldRec.id}" is already ${oldRec.status} (supersededBy=${visibleSupersededBy})`
              : `Record "${oldRec.id}" is already ${oldRec.status}`,
            isRuleReview ? { reason: "review_stale" } : undefined,
          );
        }
      }

      for (const oldRec of oldRecords) {
        if (
          oldRec.kind === "decision" &&
          oldRec.confirmedByHuman === true &&
          actor.kind !== "human"
        ) {
          throw new MindError(
            "ACCESS_DENIED",
            `Agent cannot supersede human-authored decision "${oldRec.id}". Propose a change with --kind proposal --because ${oldRec.id} for human review.`,
            {
              reason: "human_decision_protected",
              targetId: oldRec.id,
              try: `meru-mind write --kind proposal --because ${oldRec.id} --title "<proposed change>" --body "<rationale>"`,
            },
          );
        }
      }

      const allowVerdictProposalClosure =
        hasBoundClosureProof &&
        oldRecords.length === 1 &&
        oldRecords[0]!.id === rawClosureProof!.proposalId &&
        oldRecords[0]!.realmId === targetRealm.id &&
        oldRecords[0]!.kind === "proposal";
      if (
        (usedControlledVerdictClosureFallback || hasBoundClosureProof) &&
        !allowVerdictProposalClosure
      ) {
        throw new MindError(
          "ACCESS_DENIED",
          "Controlled verdict closure fallback is only permitted when closing a verified active proposal in its owning realm.",
          { reason: "verdict_closure_invariant_failed" },
        );
      }
      const incompatible = allowVerdictProposalClosure
        ? undefined
        : oldRecords.find(
            (r) => !isAllowedSupersedeKind(params.kind, r.kind),
          );
      if (incompatible) {
        const realmSafe = formatShellSafeArg(targetRealm.path);
        const allSupFlags = oldRecords
          .map((r) => `--supersedes ${formatShellSafeArg(r.id)}`)
          .join(" ");
        const extraContextParts: string[] = [];
        if (sensitivity !== "internal") {
          extraContextParts.push(`--sensitivity ${sensitivity}`);
        }
        for (const refId of refs) {
          extraContextParts.push(`--because ${formatShellSafeArg(refId)}`);
        }
        if (hasExplicitNullOccurredAt) {
          extraContextParts.push("--occurred-at none");
        } else if (explicitOccurredAt) {
          extraContextParts.push(
            `--occurred-at ${formatShellSafeArg(explicitOccurredAt)}`,
          );
        }
        const retryIdemKey = params.retryIdempotencyKey?.trim();
        if (retryIdemKey) {
          extraContextParts.push(
            `--idempotency-key ${formatLosslessShellArg(retryIdemKey)}`,
          );
        }
        const extraContextSuffix =
          extraContextParts.length > 0 ? ` ${extraContextParts.join(" ")}` : "";
        const supIdSet = new Set(oldRecords.map((r) => r.id));
        const independentRetires = retiresList.filter((id) => !supIdSet.has(id));
        const writeExtraContextParts = [
          ...extraContextParts,
          ...independentRetires.map((id) => `--retires ${formatShellSafeArg(id)}`),
        ];
        const writeExtraContextSuffix =
          writeExtraContextParts.length > 0
            ? ` ${writeExtraContextParts.join(" ")}`
            : "";
        const strictSuffix =
          params.retryStrictAbout === true
            ? " --strict-about"
            : params.retryStrictAbout === false
              ? " --strict-about=false"
              : "";
        const writeLocalParts = formatLocalRetryFlagParts(
          params.retryLocalActor,
          "write",
        );
        const writeLocalSuffix =
          writeLocalParts.length > 0 ? ` ${writeLocalParts.join(" ")}` : "";
        const ruleLocalParts = formatLocalRetryFlagParts(
          params.retryLocalActor,
          "rule",
        );
        const ruleLocalSuffix =
          ruleLocalParts.length > 0 ? ` ${ruleLocalParts.join(" ")}` : "";
        const rawAboutArgs =
          params.retryAboutRefs && params.retryAboutRefs.length > 0
            ? params.retryAboutRefs
            : aboutExplicitNone
              ? ["none"]
              : [...objectIds, ...resourceTags];
        const writeAboutSuffix =
          rawAboutArgs.length > 0
            ? ` ${rawAboutArgs.map((a) => `--about ${formatLosslessShellArg(a)}`).join(" ")}`
            : "";
        const ruleAboutArgs = rawAboutArgs.filter(
          (a) => a.trim().toLowerCase() !== "none",
        );
        const ruleAboutSuffix =
          ruleAboutArgs.length > 0
            ? ` ${ruleAboutArgs.map((a) => `--about ${formatLosslessShellArg(a)}`).join(" ")}`
            : "";

        const EVERYDAY_SUPERSEDE_ORDER: RecordKind[] = [
          "finding",
          "receipt",
          "claim",
          "proposal",
          "decision",
          "verdict",
        ];
        const sharedEverydayKind =
          EVERYDAY_SUPERSEDE_ORDER.find((candidateKind) =>
            oldRecords.every((r) => isAllowedSupersedeKind(candidateKind, r.kind)),
          ) ?? null;
        const allRules = oldRecords.every((r) => isRuleAsset(r));
        const hasRule = oldRecords.some((r) => isRuleAsset(r));
        const hasThing = oldRecords.some((r) => r.kind === "thing");
        const hasDecisionPredecessor = oldRecords.some(
          (r) => r.kind === "decision",
        );
        const entryWord = oldRecords.length === 1 ? "entry" : "entries";

        let tryHint: string;
        if (allRules) {
          tryHint = `Rules can only be superseded by rules; ask a human to run: meru-mind rule add --in ${realmSafe} ${allSupFlags}${extraContextSuffix}${ruleAboutSuffix} --title "<title>" --body "<body>"${strictSuffix}${ruleLocalSuffix}`;
        } else if (hasRule) {
          tryHint =
            "Rules can only be superseded by rules and cannot be combined with non-rule predecessors; supersede rules separately with 'meru-mind rule add --as-human'";
        } else if (isRuleAsset(params)) {
          tryHint = sharedEverydayKind
            ? sharedEverydayKind === "decision"
              ? `Rules can only supersede other rules; drop --supersedes to add a new rule, or supersede the existing ${entryWord} with: meru-mind write --in ${realmSafe} --kind decision --when "<when it applies>" ${allSupFlags}${writeExtraContextSuffix}${writeAboutSuffix} --title "<title>" --body "<body>"${strictSuffix}${writeLocalSuffix}`
              : `Rules can only supersede other rules; drop --supersedes to add a new rule, or supersede the existing ${entryWord} with: meru-mind write --in ${realmSafe} --kind ${sharedEverydayKind} ${allSupFlags}${writeExtraContextSuffix}${writeAboutSuffix} --title "<title>" --body "<body>"${strictSuffix}${writeLocalSuffix}`
            : "Rules can only supersede other rules; drop --supersedes to add a new rule";
        } else if (hasThing) {
          const becauseFlags = oldRecords
            .filter((r) => r.kind === "thing")
            .map((r) => `--because ${formatShellSafeArg(r.id)}`)
            .join(" ");
          tryHint = `Thing records cannot be superseded via everyday write; drop --supersedes (optionally cite it with ${becauseFlags})`;
        } else if (hasDecisionPredecessor && sharedEverydayKind === "decision") {
          const decIdSet = new Set(oldRecords.map((r) => r.id));
          const receiptBecauseFlags = oldRecords
            .map((r) => `--because ${formatShellSafeArg(r.id)}`)
            .join(" ");
          const receiptExtraParts: string[] = [];
          if (sensitivity !== "internal") {
            receiptExtraParts.push(`--sensitivity ${sensitivity}`);
          }
          for (const refId of refs) {
            if (!decIdSet.has(refId)) {
              receiptExtraParts.push(`--because ${formatShellSafeArg(refId)}`);
            }
          }
          if (hasExplicitNullOccurredAt) {
            receiptExtraParts.push("--occurred-at none");
          } else if (explicitOccurredAt) {
            receiptExtraParts.push(
              `--occurred-at ${formatShellSafeArg(explicitOccurredAt)}`,
            );
          }
          if (retryIdemKey) {
            receiptExtraParts.push(
              `--idempotency-key ${formatLosslessShellArg(retryIdemKey)}`,
            );
          }
          for (const retId of independentRetires) {
            receiptExtraParts.push(`--retires ${formatShellSafeArg(retId)}`);
          }
          const receiptExtraSuffix =
            receiptExtraParts.length > 0
              ? ` ${receiptExtraParts.join(" ")}`
              : "";
          tryHint =
            `Execution result/evidence -> meru-mind write --in ${realmSafe} --kind receipt ${receiptBecauseFlags}${receiptExtraSuffix}${writeAboutSuffix} --title "<title>" --body "<body>"${strictSuffix}${writeLocalSuffix} | ` +
            `Change standing choice -> meru-mind write --in ${realmSafe} --kind decision --when "<when it applies>" ${allSupFlags}${writeExtraContextSuffix}${writeAboutSuffix} --title "<title>" --body "<body>"${strictSuffix}${writeLocalSuffix}`;
        } else if (sharedEverydayKind) {
          const whenFlag =
            sharedEverydayKind === "decision"
              ? ' --when "<when it applies>"'
              : "";
          tryHint = `meru-mind write --in ${realmSafe} --kind ${sharedEverydayKind}${whenFlag} ${allSupFlags}${writeExtraContextSuffix}${writeAboutSuffix} --title "<title>" --body "<body>"${strictSuffix}${writeLocalSuffix}`;
        } else {
          tryHint =
            "These predecessors have incompatible kinds and cannot be superseded in one write; supersede them separately with matching --kind values";
        }
        throw new MindError(
          "INVALID_INPUT",
          `Superseding record kind "${params.kind}" cannot supersede record kind "${incompatible.kind}" (allowed: same kind; decision -> proposal/claim/finding; finding -> claim/proposal; rule <-> rule only)`,
          { try: tryHint },
        );
      }

      if (isRuleAsset(params) && oldRecords.length > 0) {
        const nextIsBinding = isBindingRule({ kind: params.kind, extKind });
        const mismatched = oldRecords.find(
          (oldRec) => isBindingRule(oldRec) !== nextIsBinding,
        );
        if (mismatched && params.reclassify !== true) {
          const fromLabel = isBindingRule(mismatched)
            ? "binding rule"
            : "methodology";
          const toLabel = nextIsBinding ? "binding rule" : "methodology";
          const realmSafe = formatShellSafeArg(targetRealm.path);
          const allSupFlags = oldRecords
            .map((r) => `--supersedes ${formatShellSafeArg(r.id)}`)
            .join(" ");
          const methFlag = nextIsBinding ? "" : " --methodology";
          const extraParts: string[] = [];
          if (sensitivity !== "internal") {
            extraParts.push(`--sensitivity ${sensitivity}`);
          }
          for (const refId of refs) {
            extraParts.push(`--because ${formatShellSafeArg(refId)}`);
          }
          if (hasExplicitNullOccurredAt) {
            extraParts.push("--occurred-at none");
          } else if (explicitOccurredAt) {
            extraParts.push(
              `--occurred-at ${formatShellSafeArg(explicitOccurredAt)}`,
            );
          }
          const retryIdemKey = params.retryIdempotencyKey?.trim();
          if (retryIdemKey) {
            extraParts.push(
              `--idempotency-key ${formatLosslessShellArg(retryIdemKey)}`,
            );
          }
          const extraSuffix =
            extraParts.length > 0 ? ` ${extraParts.join(" ")}` : "";
          const rawAboutArgs =
            params.retryAboutRefs && params.retryAboutRefs.length > 0
              ? params.retryAboutRefs
              : [...objectIds, ...resourceTags];
          const ruleAboutArgs = rawAboutArgs.filter(
            (a) => a.trim().toLowerCase() !== "none",
          );
          const ruleAboutSuffix =
            ruleAboutArgs.length > 0
              ? ` ${ruleAboutArgs.map((a) => `--about ${formatLosslessShellArg(a)}`).join(" ")}`
              : "";
          const strictSuffix =
            params.retryStrictAbout === true
              ? " --strict-about"
              : params.retryStrictAbout === false
                ? " --strict-about=false"
                : "";
          const ruleLocalParts = formatLocalRetryFlagParts(
            params.retryLocalActor,
            "rule",
          );
          const ruleLocalSuffix =
            ruleLocalParts.length > 0 ? ` ${ruleLocalParts.join(" ")}` : "";
          throw new MindError(
            "INVALID_INPUT",
            `Cannot supersede ${fromLabel} "${mismatched.id}" with a ${toLabel} without explicit --reclassify`,
            {
              reason: "rule_subtype_mismatch",
              try: `meru-mind rule add --in ${realmSafe}${methFlag} --reclassify ${allSupFlags}${extraSuffix}${ruleAboutSuffix} --title "<title>" --body "<body>"${strictSuffix}${ruleLocalSuffix}`,
            },
          );
        }
      }

      // 3b. Validate all `--retires` targets inside BEGIN IMMEDIATE (all-or-nothing CAS retire)
      const retireTargets: LedgerRecord[] = [];
      if (retiresList.length > 0) {
        const retireVis = createVisibilityHelpers({
          db: this.db,
          realms,
          mounts,
          actor,
          viewerRealmId: params.viewerRealmId,
          scope: callerScope!,
        });
        for (const retId of retiresList) {
          const prev = this.db.getRecord(retId);
          if (
            !prev ||
            prev.orgId !== targetRealm.orgId ||
            !retireVis.canSeeRecord(prev)
          ) {
            throw new MindError(
              "NOT_FOUND",
              `Entry not found in visible scope: ${retId}`,
            );
          }
          retireTargets.push(prev);
        }
        for (const prev of retireTargets) {
          if (prev.sensitivity === "secret") {
            throw new MindError(
              "ACCESS_DENIED",
              `Secret record "${prev.id}" cannot be retired via --retires; use redact instead.`,
            );
          }
          if (isRuleAsset(prev)) {
            throw new MindError(
              "ACCESS_DENIED",
              "Rules cannot be retired via everyday write --retires; use the dedicated rule governance workflow.",
              {
                reason: "rule_retire_requires_governance",
                targetId: prev.id,
              },
            );
          }
          assertWriteAccess({
            realms,
            mounts,
            actor,
            viewerRealmId: params.viewerRealmId,
            targetRealmId: prev.realmId,
            assetKind: "ledger",
            orgPolicy,
            writeScope: params.writeScope ?? "self",
            category: "content",
          });
          if (prev.redactedAt !== null) {
            throw new MindError(
              "CONFLICT",
              `Record "${prev.id}" is redacted and cannot be retired`,
            );
          }
          if (
            !RECORD_STATUS_META[prev.status].allowedAsRetireTarget ||
            prev.supersededById !== null ||
            prev.retiredById != null
          ) {
            if (prev.status === "retired") {
              const visibleRetiredBy = this.resolveVisibleNonRedactedRecordId(
                prev.retiredById,
                targetRealm.orgId,
                callerVis,
              );
              throw new MindError(
                "CONFLICT",
                visibleRetiredBy
                  ? `Record "${prev.id}" is already retired (retiredBy=${visibleRetiredBy})`
                  : `Record "${prev.id}" is already retired`,
                {
                  reason: "already_retired",
                  ...(visibleRetiredBy ? { retiredById: visibleRetiredBy } : {}),
                },
              );
            }
            if (prev.status === "superseded") {
              const currentHeadId = callerVis?.resolveCurrentHeadId(prev) ?? null;
              const tryHint = currentHeadId
                ? buildMixedLifecycleConflictHint({
                    targetRealmPath: targetRealm.path,
                    kind: params.kind,
                    isRule: false,
                    validatedAppliesWhen,
                    supersedesList,
                    retiresList,
                    replaceIn: "retires",
                    staleId: prev.id,
                    currentHeadId,
                    refs,
                    objectIds,
                    resourceTags,
                    retryAboutRefs: params.retryAboutRefs,
                    thingId: normalizedThingId,
                  })
                : undefined;
              throw new MindError(
                "CONFLICT",
                `Record "${prev.id}" is already superseded (currentHead=${currentHeadId ?? "none"})`,
                {
                  reason: "already_superseded",
                  ...(currentHeadId ? { currentHeadId } : {}),
                  ...(tryHint ? { try: tryHint } : {}),
                },
              );
            }
            throw new MindError(
              "CONFLICT",
              `Record "${prev.id}" has status "${prev.status}" and cannot be retired`,
            );
          }
          if (
            prev.kind === "decision" &&
            prev.confirmedByHuman === true &&
            actor.kind !== "human"
          ) {
            throw new MindError(
              "ACCESS_DENIED",
              `Agent cannot retire human-authored decision "${prev.id}". Propose a change with --kind proposal --because ${prev.id} for human review.`,
              {
                reason: "human_decision_protected",
                targetId: prev.id,
                try: `meru-mind write --kind proposal --because ${prev.id} --title "<proposed change>" --body "<rationale>"`,
              },
            );
          }
        }
      }

      // Resolve effective bindings & verify preview reviewSha atomically inside BEGIN IMMEDIATE
      // whenever rule bindingMode or reviewSha is supplied.
      let effectiveObjectIds = objectIds;
      let effectiveResourceTags = resourceTags;
      let effectiveThingId: string | null = normalizedThingId;
      let committedRuleReviewSha: string | null = null;
      if (
        isRuleAsset(params) &&
        (explicitBindingMode !== undefined || callerRuleReviewSha !== null)
      ) {
        const baseScope = resolveAccessScope({
          realms,
          mounts,
          viewerRealmId: params.viewerRealmId,
          orgPolicy,
          includeDescendantSeabed: false,
        });
        const scope = params.scopeCeiling
          ? intersectAccessScopes(baseScope, params.scopeCeiling)
          : baseScope;
        const vis = createVisibilityHelpers({
          db: this.db,
          realms,
          mounts,
          actor,
          viewerRealmId: params.viewerRealmId,
          scope,
        });
        const readableLedgerSet = new Set(scope.readableLedgerIds);

        const oldHeadBindings: RuleHeadBindingDigest[] = [];
        for (const oldRec of oldRecords) {
          const oldBindings = this.resolveVisibleEntryBindingsForGovernance({
            entry: oldRec,
            readableLedgerSet,
            vis,
            action: "revise",
          });
          oldHeadBindings.push({
            id: oldRec.id,
            objectIds: oldBindings.objectIds,
            resourceTags: oldBindings.resourceTags,
            thingId: oldBindings.thingId,
          });
        }

        const hasExplicitInput =
          objectIds.length > 0 ||
          resourceTags.length > 0 ||
          normalizedThingId !== null;
        const effectiveBindingMode: RuleBindingMode =
          explicitBindingMode ??
          (hasExplicitInput
            ? "explicit"
            : oldRecords.length === 1
              ? "preserve"
              : "realm");

        if (effectiveBindingMode === "preserve") {
          if (oldRecords.length !== 1) {
            throw new MindError(
              "INVALID_INPUT",
              'bindingMode "preserve" requires superseding a single active rule',
              { reason: "invalid_binding_mode" },
            );
          }
          if (hasExplicitInput) {
            throw new MindError(
              "INVALID_INPUT",
              'bindingMode "preserve" cannot be combined with explicit object, resourceTag, or thingId bindings',
              { reason: "invalid_binding_mode" },
            );
          }
          effectiveObjectIds = [...oldHeadBindings[0]!.objectIds];
          effectiveResourceTags = [...oldHeadBindings[0]!.resourceTags];
          effectiveThingId = oldHeadBindings[0]!.thingId;
        } else if (effectiveBindingMode === "realm") {
          if (hasExplicitInput) {
            throw new MindError(
              "INVALID_INPUT",
              'bindingMode "realm" cannot be combined with explicit object, resourceTag, or thingId bindings',
              { reason: "invalid_binding_mode" },
            );
          }
          effectiveObjectIds = [];
          effectiveResourceTags = [];
          effectiveThingId = null;
        } else {
          if (!hasExplicitInput) {
            throw new MindError(
              "INVALID_INPUT",
              'bindingMode "explicit" requires at least one object, resourceTag, or thingId binding; use bindingMode "realm" for an unbound rule',
              { reason: "invalid_binding_mode" },
            );
          }
          for (const oid of objectIds) {
            const obj = this.db.getObject(oid);
            if (
              !obj ||
              obj.orgId !== targetRealm.orgId ||
              !readableLedgerSet.has(obj.realmId)
            ) {
              throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
            }
          }
          if (normalizedThingId) {
            const thingRec = this.db.getRecord(normalizedThingId);
            if (
              !thingRec ||
              thingRec.orgId !== targetRealm.orgId ||
              !vis.canSeeRecord(thingRec)
            ) {
              throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
            }
          }
          effectiveObjectIds = objectIds;
          effectiveResourceTags = resourceTags;
          effectiveThingId = normalizedThingId;
        }

        if (callerRuleReviewSha !== null) {
          const supersedesSorted = [...supersedesList].sort();
          const expectedHeadForSha =
            validatedExpectedHead !== undefined
              ? validatedExpectedHead
              : supersedesSorted.length === 1
                ? supersedesSorted[0]!
                : null;
          const computedRuleAddSha = computeRuleAddReviewSha({
            orgId: targetRealm.orgId,
            targetRealmId: targetRealm.id,
            subtype: ruleSubtypeToGuidanceKind(extKindToRuleSubtype(extKind)),
            title: validatedRuleContent!.title,
            body: validatedRuleContent!.body,
            sensitivity,
            bindingMode: effectiveBindingMode,
            effectiveObjectIds,
            effectiveResourceTags,
            effectiveThingId,
            refs: [...refs].sort(),
            supersedesIds: supersedesSorted,
            oldHeadHashes: oldRecords.map((r) => ({
              id: r.id,
              contentHash: computeRecordContentSha256(r.title, r.payload),
            })),
            oldHeadBindings,
            reclassify: Boolean(params.reclassify),
            expectedHead: expectedHeadForSha,
            occurredAt: validatedOccurredAt,
          });
          if (!computedRuleAddSha.startsWith(callerRuleReviewSha)) {
            throw new MindError(
              "CONFLICT",
              `Rule reviewSha "${callerRuleReviewSha}" is stale (target, content, bindings, or superseded rule changed since preview)`,
              { reason: "review_stale" },
            );
          }
          committedRuleReviewSha = computedRuleAddSha;
        }
      }

      const pendingAttachments =
        normalizedAttachments.length > 0
          ? this.loadPendingUploadsForTx({
              orgId: targetRealm.orgId,
              actorId: actor.id,
              boundRealmId: params.viewerRealmId,
              attachments: normalizedAttachments,
              allowRedacted,
              promotionProof: internalCtx?.[VERIFIED_PROMOTION_PROOF],
            })
          : [];

      const id = makeId("rec");
      const thingId =
        params.kind === "thing"
          ? (normalizedThingId ?? id)
          : effectiveThingId;
      const now = new Date().toISOString();
      const storedOriginSessionHash = resolveStoredOriginSession(
        this.db,
        targetRealm.orgId,
        params.originSessionId,
        id,
      );

      const record: LedgerRecord = {
        id,
        orgId: targetRealm.orgId,
        realmId: targetRealmId,
        thingId,
        kind: params.kind,
        extKind,
        status: initialStatus,
        supersedesId: oldRecords[0]?.id ?? null,
        supersedesIds: oldRecords.map((r) => r.id),
        supersededById: null,
        ...(validatedAppliesWhen !== null
          ? { appliesWhen: validatedAppliesWhen }
          : {}),
        authorId: actor.id,
        authorKind: actor.kind,
        authorFamily: actor.family ?? null,
        confirmedByHuman: actor.kind === "human",
        ...(aboutExplicitNone ? { aboutExplicitNone: true } : {}),
        title,
        payload,
        refs,
        externalRef,
        sourceRef,
        occurredAt: hasExplicitNullOccurredAt
          ? null
          : (explicitOccurredAt ?? now),
        originSessionId: storedOriginSessionHash,
        sensitivity,
        redactedAt: null,
        redactedBy: null,
        redactedReason: null,
        createdAt: now,
      };

      this.db.insertRecord(record);
      if (internalCtx?.mintFreshRuleInsertProof && isRuleAsset(record)) {
        const freshToken = Symbol("meru.freshRuleInsert");
        this.freshRuleInsertProofs.set(freshToken, {
          orgId: record.orgId,
          ruleId: record.id,
        });
        internalCtx.freshRuleInsertProof = freshToken;
      }

      const insertedAttachments =
        normalizedAttachments.length > 0
          ? this.consumeAndInsertEntryBlobsTx({
              orgId: record.orgId,
              actorId: actor.id,
              boundRealmId: params.viewerRealmId,
              entryId: record.id,
              now,
              attachments: normalizedAttachments,
              pendingList: pendingAttachments,
              promotionProof: internalCtx?.[VERIFIED_PROMOTION_PROOF],
            })
          : [];

      for (const objId of effectiveObjectIds) {
        this.db.insertEntryObject({
          entryId: record.id,
          orgId: record.orgId,
          objectId: objId,
        });
      }
      for (const tag of effectiveResourceTags) {
        this.db.insertResourceTag({
          entryId: record.id,
          orgId: record.orgId,
          tag,
        });
      }

      // 4. Atomic CAS on every superseded predecessor (assert changes === 1 with org_id guard, else rollback entire txn)
      for (const oldRec of oldRecords) {
        const casOk = this.db.markRecordSuperseded(
          oldRec.id,
          record.id,
          targetRealm.orgId,
        );
        if (!casOk) {
          throw new MindError(
            "CONFLICT",
            `Concurrent supersede conflict on record "${oldRec.id}"`,
          );
        }
        this.db.updateFtsStatus(oldRec.id, "superseded");
        this.db.updateVectorStatus(oldRec.id, "superseded");
      }

      // 4b. Atomic CAS on every retired target (assert changes === 1 with org_id guard, else rollback entire txn)
      for (const prev of retireTargets) {
        const casOk = this.db.markRecordRetired(
          prev.id,
          record.id,
          targetRealm.orgId,
        );
        if (!casOk) {
          throw new MindError(
            "CONFLICT",
            `Concurrent retire conflict on record "${prev.id}"`,
          );
        }
        this.db.updateFtsStatus(prev.id, "retired");
        this.db.updateVectorStatus(prev.id, "retired");
        this.db.appendChangeLog({
          orgId: record.orgId,
          realmId: prev.realmId,
          entityType: "record",
          entityId: prev.id,
          op: "retire",
          actorId: actor.id,
          createdAt: now,
        });
      }

      if (idempotencyKey) {
        const storedIdemPayloadHash =
          committedRuleReviewSha !== null && fullPayloadForHash !== null
            ? formatRuleReviewIdemPayloadHash(
                payloadHash,
                committedRuleReviewSha,
              )
            : payloadHash;
        this.db.insertIdempotencyKey({
          orgId: targetRealm.orgId,
          key: idempotencyKey,
          targetTable: "records",
          targetId: record.id,
          realmId: record.realmId,
          payloadHash: storedIdemPayloadHash,
          createdAt: now,
        });
      }

      const payloadText = appendAttachmentText(
        buildRecordFtsBody(record.payload),
        insertedAttachments,
      );

      // 5. Synchronous FTS5 + vec_pending + change_log in the same transaction (zero sync embed())
      this.upsertFtsSync({
        itemId: record.id,
        sourceType: "record",
        orgId: record.orgId,
        realmId: record.realmId,
        status: record.status,
        kind: record.kind,
        occurredAt: record.occurredAt,
        title: record.title,
        body: payloadText,
        sensitivity: record.sensitivity,
        queuedAt: now,
      });

      this.db.appendChangeLog({
        orgId: record.orgId,
        realmId: record.realmId,
        entityType: "record",
        entityId: record.id,
        op: oldRecords.length > 0 ? "supersede" : "create",
        actorId: actor.id,
        createdAt: now,
      });

      return this.projectPublicRecord(record);
    });
  }

  async appendRecord(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    thingId?: string | null;
    kind: RecordKind;
    extKind?: string | null;
    title: string;
    payload?: Record<string, unknown>;
    refs?: string[];
    externalRef?: string | null;
    sourceRef?: string | null;
    objectIds?: string[];
    resourceTags?: string[];
    aboutExplicitNone?: boolean;
    /** Optional caller `--about` refs (or `["none"]`) preserved in supersede retry hints. */
    retryAboutRefs?: string[];
    /** True when caller explicitly opted into `--strict-about` (preserved in CLI supersede retry hints). */
    retryStrictAbout?: boolean;
    /** Optional caller-supplied explicit idempotency key (NEVER auto-generated keys) preserved in supersede retry hints. */
    retryIdempotencyKey?: string;
    /** Local CLI explicit actor flags (`--as-human`, `--actor`, `--actor-kind`, `--family`). */
    retryLocalActor?: LocalActorRetryFlags;
    supersedesId?: string | null;
    supersedesIds?: string[];
    /** Optional applicability condition for `kind = "decision"` (`--when` / `--from-now-on`). */
    appliesWhen?: string | null;
    /** Optional active record IDs to retire atomically without replacement (`--retires`). */
    retiresIds?: string[];
    /** Explicit human opt-in to supersede a rule with a different subtype (binding <-> methodology). */
    reclassify?: boolean;
    /** Optional rule binding mode (`"preserve" | "realm" | "explicit"`) for rule writes. */
    bindingMode?: RuleBindingMode;
    /** Optional preview reviewSha verified atomically inside the rule write transaction. */
    reviewSha?: string;
    /** Optional expected superseded rule head (`null` for new rule, or exact superseded rule ID). */
    expectedHead?: string | null;
    /** Optional verified org-root human rule governance admin flag (orthogonal to `orgAdmin`). */
    orgRuleAdmin?: boolean;
    /** Optional visibility scope ceiling for rule reviewSha/binding verification. */
    scopeCeiling?: AccessScope;
    initialStatus?: "active" | "superseded";
    occurredAt?: string | null;
    originSessionId?: string | null;
    sensitivity?: Sensitivity;
    idempotencyKey?: string;
    writeScope?: TokenWriteScope;
    /** Explicit human-only override to allow writing content matching redacted_blocklist */
    allowRedactedReingest?: boolean;
    /** Optional pre-uploaded immutable attachments (`uploadId` + required `caption`) */
    attachments?: AttachmentInput[];
  }): Promise<LedgerRecord> {
    let tmpKeysToCleanup: string[] = [];
    let promotionProof: VerifiedPromotionProofMap | undefined;
    if (params.attachments && params.attachments.length > 0) {
      if (!this.attachmentStorage) {
        throw new MindError(
          "INVALID_INPUT",
          "Attachment storage is not configured",
        );
      }
      const targetRealmId = params.targetRealmId ?? params.viewerRealmId;
      const orgId =
        this.db.getRealm(targetRealmId)?.orgId ??
        this.db.getRealm(params.viewerRealmId)?.orgId;
      if (orgId) {
        const prepared = await prepareAndPromoteAttachments({
          db: this.db,
          storage: this.attachmentStorage,
          orgId,
          actor: params.actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId,
          assetKind: isRuleAsset(params) ? "rule" : "ledger",
          sensitivity: validateSensitivity(params.sensitivity),
          attachments: params.attachments,
          idempotencyKey: params.idempotencyKey,
          writeScope: params.writeScope,
          orgRuleAdmin: params.orgRuleAdmin,
          allowRedactedReingest: params.allowRedactedReingest,
        });
        tmpKeysToCleanup = prepared.tmpKeysToCleanup;
        promotionProof = prepared[VERIFIED_PROMOTION_PROOF];
      }
    }
    const internalCtx: AttachmentTxInternalContext = {
      fromAsync: true,
      [VERIFIED_PROMOTION_PROOF]: promotionProof,
      idempotentHit: false,
      semanticRetryPendingRows: [],
    };
    const record = this.appendRecordSyncInternal(params, internalCtx);
    if (internalCtx.idempotentHit) {
      markInternalIdempotentReplay(record);
    }
    if (
      internalCtx.idempotentHit &&
      internalCtx.semanticRetryPendingRows.length > 0
    ) {
      await this.cleanupRedundantRetryUploads(
        internalCtx.semanticRetryPendingRows,
      );
    }
    if (tmpKeysToCleanup.length > 0 && this.attachmentStorage) {
      for (const tmpKey of tmpKeysToCleanup) {
        await this.attachmentStorage.delete(tmpKey).catch(() => {});
      }
    }
    return record;
  }

  private resolveVisibleEntryBindingsForGovernance(params: {
    entry: LedgerRecord;
    readableLedgerSet: Set<string>;
    vis: ReturnType<typeof createVisibilityHelpers>;
    action: "approve" | "reject" | "revise";
  }): {
    objectIds: string[];
    resourceTags: string[];
    thingId: string | null;
  } {
    const { entry, readableLedgerSet, vis, action } = params;
    const objectIds = Array.from(
      new Set(this.db.listObjectIdsForEntry(entry.id, entry.orgId)),
    ).sort();
    const resourceTags = Array.from(
      new Set(this.db.listResourceTagsForEntry(entry.id, entry.orgId)),
    ).sort();
    const thingId = entry.thingId ?? null;
    const verb =
      action === "approve"
        ? "approve"
        : action === "reject"
          ? "reject"
          : "revise";
    const Verb =
      action === "approve"
        ? "Approve"
        : action === "reject"
          ? "Reject"
          : "Revise";
    const noun = action === "revise" ? "rule" : "proposal";
    const reasonCode =
      action === "revise"
        ? "invisible_rule_binding"
        : "invisible_proposal_binding";

    for (const objId of objectIds) {
      const obj = this.db.getObject(objId);
      if (
        !obj ||
        obj.orgId !== entry.orgId ||
        !readableLedgerSet.has(obj.realmId)
      ) {
        throw new MindError(
          "ACCESS_DENIED",
          `Cannot ${verb} ${noun} "${entry.id}": one or more bound objects are outside your visible scope`,
          {
            reason: reasonCode,
            try: `${Verb} this ${noun} using a human identity that can see all bound objects`,
          },
        );
      }
    }
    if (thingId) {
      const thingRec = this.db.getRecord(thingId);
      if (
        !thingRec ||
        thingRec.orgId !== entry.orgId ||
        !vis.canSeeRecord(thingRec)
      ) {
        throw new MindError(
          "ACCESS_DENIED",
          `Cannot ${verb} ${noun} "${entry.id}": a bound thing is outside your visible scope`,
          {
            reason: reasonCode,
            try: `${Verb} this ${noun} using a human identity that can see all bound objects`,
          },
        );
      }
    }
    return { objectIds, resourceTags, thingId };
  }

  private resolveVisibleProposalBindingsForGovernance(params: {
    proposal: LedgerRecord;
    readableLedgerSet: Set<string>;
    vis: ReturnType<typeof createVisibilityHelpers>;
    action: "approve" | "reject";
  }): {
    proposalObjectIds: string[];
    proposalResourceTags: string[];
    proposalThingId: string | null;
  } {
    const resolved = this.resolveVisibleEntryBindingsForGovernance({
      entry: params.proposal,
      readableLedgerSet: params.readableLedgerSet,
      vis: params.vis,
      action: params.action,
    });
    return {
      proposalObjectIds: resolved.objectIds,
      proposalResourceTags: resolved.resourceTags,
      proposalThingId: resolved.thingId,
    };
  }

  /**
   * Zero-write dry-run preview for creating or revising a rule (`rule add`).
   * Validates ACL, archive freeze, content caps/structure, Secret Guard, redaction blocklist,
   * superseded heads & old-head binding visibility, effective bindings & diff, dead-rule risk,
   * rule budget, hidden-content warnings, and produces a deterministic `reviewSha` & `idempotencyKey`.
   */
  previewAddRule(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    subtype?: RuleSubtype;
    title: string;
    body: string;
    sensitivity?: Sensitivity;
    bindingMode?: RuleBindingMode;
    objectIds?: string[];
    resourceTags?: string[];
    thingId?: string | null;
    refs?: string[];
    supersedesIds?: string[];
    reclassify?: boolean;
    expectedHead?: string | null;
    occurredAt?: string | null;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    orgRuleAdmin?: boolean;
    allowRedactedReingest?: boolean;
  }): RuleAddPreviewResult {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "RULE_REQUIRES_HUMAN",
        `Only human actors can create or modify rules (actor "${actor.id}" is "${actor.kind}").`,
        {
          actorId: actor.id,
          actorKind: actor.kind,
        },
      );
    }

    const subtype = parseOptionalRuleSubtype(params.subtype);
    const guidanceSubtype = ruleSubtypeToGuidanceKind(subtype);
    const nextIsMethodology = isRuleSubtypeMethodology(subtype);
    const nextIsBinding = !nextIsMethodology;
    const reclassify = Boolean(params.reclassify);
    const sensitivity = validateSensitivity(params.sensitivity);
    const explicitBindingMode = parseOptionalRuleBindingMode(params.bindingMode);

    const refs = Array.from(
      new Set((params.refs ?? []).map((s) => s.trim()).filter(Boolean)),
    ).sort();
    const rawObjectIds = Array.from(
      new Set((params.objectIds ?? []).map((s) => s.trim()).filter(Boolean)),
    ).sort();
    const rawResourceTags = Array.from(
      new Set((params.resourceTags ?? []).map((t) => normalizeResourceTag(t))),
    ).sort();
    const rawThingId =
      typeof params.thingId === "string" ? params.thingId.trim() || null : null;
    const supersedesIds = Array.from(
      new Set(
        (params.supersedesIds ?? []).map((s) => s.trim()).filter(Boolean),
      ),
    ).sort();
    const validatedExpectedHead = assertExpectedHeadMatchesSupersedes(
      params.expectedHead,
      supersedesIds,
    );
    const validatedOccurredAt = validateStrictOccurredAt(params.occurredAt);

    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", "Realm not found in visible scope");
    }
    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: params.viewerRealmId,
      orgPolicy,
      includeDescendantSeabed: false,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;
    const vis = createVisibilityHelpers({
      db: this.db,
      realms,
      mounts,
      actor,
      viewerRealmId: params.viewerRealmId,
      scope,
    });
    const readableLedgerSet = new Set(scope.readableLedgerIds);

    const targetRealmId = params.targetRealmId ?? params.viewerRealmId;
    const targetRealm = realms.find(
      (r) =>
        r.id === targetRealmId &&
        r.orgId === viewerRealm.orgId &&
        readableLedgerSet.has(r.id),
    );
    if (!targetRealm) {
      throw new MindError("NOT_FOUND", "Realm not found in visible scope");
    }

    assertRuleGovernanceWrite({
      realms,
      mounts,
      actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId: targetRealm.id,
      orgPolicy,
      writeScope: params.writeScope ?? "self",
      orgRuleAdmin: params.orgRuleAdmin === true,
      scope,
    });

    const validated = assertValidRuleWriteContent({
      title: params.title,
      body: params.body,
      subtype,
      sensitivity,
    });
    assertNoAccidentalSecret({
      texts: [validated.title, validated.body],
      sensitivity,
      surfaceHint: "Remove plaintext credentials before adding a rule.",
    });

    const allowRedacted =
      params.allowRedactedReingest === true && actor.kind === "human";
    if (!allowRedacted) {
      const recordSha = computeRecordContentSha256(
        validated.title,
        buildWriteRecordPayload(validated.body),
      );
      if (this.db.isContentShaBlocked(targetRealm.orgId, recordSha)) {
        throw new MindError("ACCESS_DENIED", REDACTED_CONTENT_BLOCKED_MSG, {
          reason: "redacted_blocklist",
          try: REDACTED_CONTENT_TRY_HINT,
        });
      }
    }

    const resolveVisibleRecord = (id: string): LedgerRecord | null => {
      const rec = this.db.getRecord(id);
      if (!rec || rec.orgId !== targetRealm.orgId) return null;
      return vis.canSeeRecord(rec) ? rec : null;
    };
    const resolveVisibleSeabed = (id: string): SeabedEntry | null => {
      const sea = this.db.getSeabedEntry(id);
      if (!sea || sea.orgId !== targetRealm.orgId) return null;
      const access = resolveAccess({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        targetRealmId: sea.realmId,
        assetKind: "seabed",
        explicitDescendantDive: true,
        orgPolicy,
      });
      return access === "none" ? null : sea;
    };
    for (const refId of refs) {
      if (!resolveVisibleRecord(refId) && !resolveVisibleSeabed(refId)) {
        throw new MindError(
          "NOT_FOUND",
          `Entry not found in visible scope: ${refId}`,
        );
      }
    }

    const oldRecords: LedgerRecord[] = [];
    const oldHeadBindings: RuleHeadBindingDigest[] = [];
    for (const supId of supersedesIds) {
      const oldRec = this.db.getRecord(supId);
      const allowedSupersedeTarget =
        oldRec &&
        vis.canSeeRecord(oldRec) &&
        (orgPolicy === "open"
          ? oldRec.orgId === targetRealm.orgId
          : oldRec.realmId === targetRealm.id);
      if (!oldRec || !allowedSupersedeTarget) {
        throw new MindError(
          "NOT_FOUND",
          `Entry not found in visible scope: ${supId}`,
        );
      }
      if (
        oldRec.status !== "active" ||
        oldRec.supersededById !== null ||
        oldRec.redactedAt !== null
      ) {
        if (oldRec.redactedAt !== null || oldRec.status === "retracted") {
          throw new MindError(
            "CONFLICT",
            `Record "${oldRec.id}" is already ${oldRec.status}`,
          );
        }
        const visibleSupersededBy = this.resolveVisibleNonRedactedRecordId(
          oldRec.supersededById,
          targetRealm.orgId,
          vis,
        );
        throw new MindError(
          "CONFLICT",
          visibleSupersededBy
            ? `Record "${oldRec.id}" is already ${oldRec.status} (supersededBy=${visibleSupersededBy})`
            : `Record "${oldRec.id}" is already ${oldRec.status}`,
        );
      }
      if (!isRuleAsset(oldRec)) {
        throw new MindError(
          "INVALID_INPUT",
          `Superseded entry "${oldRec.id}" has kind "${oldRec.kind}", expected a rule`,
        );
      }
      const resolvedOldBindings =
        this.resolveVisibleEntryBindingsForGovernance({
          entry: oldRec,
          readableLedgerSet,
          vis,
          action: "revise",
        });
      oldRecords.push(oldRec);
      oldHeadBindings.push({
        id: oldRec.id,
        objectIds: resolvedOldBindings.objectIds,
        resourceTags: resolvedOldBindings.resourceTags,
        thingId: resolvedOldBindings.thingId,
      });
    }

    const hasExplicitInput =
      rawObjectIds.length > 0 ||
      rawResourceTags.length > 0 ||
      rawThingId !== null;
    const bindingMode: RuleBindingMode =
      explicitBindingMode ??
      (hasExplicitInput
        ? "explicit"
        : oldRecords.length === 1
          ? "preserve"
          : "realm");

    let effectiveObjectIds: string[];
    let effectiveResourceTags: string[];
    let effectiveThingId: string | null;

    if (bindingMode === "preserve") {
      if (oldRecords.length !== 1) {
        throw new MindError(
          "INVALID_INPUT",
          'bindingMode "preserve" requires superseding a single active rule',
          { reason: "invalid_binding_mode" },
        );
      }
      if (hasExplicitInput) {
        throw new MindError(
          "INVALID_INPUT",
          'bindingMode "preserve" cannot be combined with explicit object, resourceTag, or thingId bindings',
          { reason: "invalid_binding_mode" },
        );
      }
      effectiveObjectIds = [...oldHeadBindings[0]!.objectIds];
      effectiveResourceTags = [...oldHeadBindings[0]!.resourceTags];
      effectiveThingId = oldHeadBindings[0]!.thingId;
    } else if (bindingMode === "realm") {
      if (hasExplicitInput) {
        throw new MindError(
          "INVALID_INPUT",
          'bindingMode "realm" cannot be combined with explicit object, resourceTag, or thingId bindings',
          { reason: "invalid_binding_mode" },
        );
      }
      effectiveObjectIds = [];
      effectiveResourceTags = [];
      effectiveThingId = null;
    } else {
      if (!hasExplicitInput) {
        throw new MindError(
          "INVALID_INPUT",
          'bindingMode "explicit" requires at least one object, resourceTag, or thingId binding; use bindingMode "realm" for an unbound rule',
          { reason: "invalid_binding_mode" },
        );
      }
      for (const oid of rawObjectIds) {
        const obj = this.db.getObject(oid);
        if (
          !obj ||
          obj.orgId !== targetRealm.orgId ||
          !readableLedgerSet.has(obj.realmId)
        ) {
          throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
        }
      }
      if (rawThingId) {
        const thingRec = this.db.getRecord(rawThingId);
        if (
          !thingRec ||
          thingRec.orgId !== targetRealm.orgId ||
          !vis.canSeeRecord(thingRec)
        ) {
          throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
        }
      }
      effectiveObjectIds = rawObjectIds;
      effectiveResourceTags = rawResourceTags;
      effectiveThingId = rawThingId;
    }

    const sanitizedVisibleObjects = vis.sanitizeObjects(
      this.db.listObjects({
        orgId: targetRealm.orgId,
        realmIds: scope.readableLedgerIds,
      }),
    );
    const visibleObjectsById = new Map(
      sanitizedVisibleObjects.map((o) => [o.id, o]),
    );
    const dupKeys = computeDuplicateObjectKeys(sanitizedVisibleObjects);
    const formatObjectRef = (oid: string): string => {
      const obj = visibleObjectsById.get(oid);
      if (!obj) return oid;
      return formatCanonicalObjectRef(
        obj,
        vis.getSanitizedRealmPath(obj.realmId),
        dupKeys,
      );
    };

    const effectiveBindings: RuleApprovalBindingsSummary = {
      objectIds: effectiveObjectIds,
      objectRefs: effectiveObjectIds.map(formatObjectRef).sort(),
      resourceTags: effectiveResourceTags,
      thingId: effectiveThingId,
    };

    let bindingDiff: RuleBindingDiff | null = null;
    if (oldHeadBindings.length > 0) {
      const prevObjIds = Array.from(
        new Set(oldHeadBindings.flatMap((b) => b.objectIds)),
      ).sort();
      const prevTags = Array.from(
        new Set(oldHeadBindings.flatMap((b) => b.resourceTags)),
      ).sort();
      const prevThingId =
        oldHeadBindings.length === 1
          ? oldHeadBindings[0]!.thingId
          : (oldHeadBindings.find((b) => b.thingId !== null)?.thingId ?? null);
      const previousSummary: RuleApprovalBindingsSummary = {
        objectIds: prevObjIds,
        objectRefs: prevObjIds.map(formatObjectRef).sort(),
        resourceTags: prevTags,
        thingId: prevThingId,
      };
      bindingDiff = computeRuleBindingDiff({
        previous: previousSummary,
        next: effectiveBindings,
      });
    }

    const orgRealms = realms.filter((r) => r.orgId === targetRealm.orgId);
    const orgRealmsById = new Map(orgRealms.map((r) => [r.id, r]));
    const targetRealmPath = vis.getSanitizedRealmPath(targetRealm.id);
    const deadRuleWarning = computeDeadRuleWarning({
      orgRealmsById,
      targetRealmId: targetRealm.id,
      targetRealmPath,
      effectiveObjectIds,
      visibleObjectsById,
      formatObjectRef,
      getRealmPath: (rid) => vis.getSanitizedRealmPath(rid),
    });

    const affectedDescendantCount = countVisibleActiveDescendants({
      orgRealms,
      targetRealmId: targetRealm.id,
      readableLedgerSet,
    });

    const isUnbound =
      effectiveObjectIds.length === 0 &&
      effectiveResourceTags.length === 0 &&
      !effectiveThingId;
    const isRealmWall = isUnbound && !nextIsMethodology;

    let budgetInfo: {
      ruleBudget: RuleBudgetSummary;
      warnings: string[];
    } | null = null;
    if (!nextIsMethodology) {
      const replacedBindingCount = oldRecords.filter((r) =>
        isBindingRule(r),
      ).length;
      let replacedRootUnboundCount = 0;
      if (targetRealm.parentId === null && oldRecords.length > 0) {
        const oldBindingsById = new Map(oldHeadBindings.map((b) => [b.id, b]));
        for (const oldRec of oldRecords) {
          if (!isBindingRule(oldRec)) continue;
          const ob = oldBindingsById.get(oldRec.id);
          if (
            ob &&
            ob.objectIds.length === 0 &&
            ob.resourceTags.length === 0 &&
            !ob.thingId
          ) {
            replacedRootUnboundCount += 1;
          }
        }
      }
      budgetInfo = computeRuleBudgetForRealm({
        db: this.db,
        realms,
        orgId: targetRealm.orgId,
        targetRealmId: targetRealm.id,
        scope,
        vis,
        sanitizedVisibleObjects,
        projectedDelta: {
          ownDelta: 1 - replacedBindingCount,
          rootUnboundOwnDelta: (isUnbound ? 1 : 0) - replacedRootUnboundCount,
        },
      });
    }

    const structure = analyzeMethodologyStructure(params.title, params.body);
    const hiddenContentWarnings = detectHiddenRuleContent(
      params.title,
      params.body,
    );
    const reclassifyRequired = oldRecords.some(
      (r) => isBindingRule(r) !== nextIsBinding,
    );

    const warnings = [
      ...validated.warnings,
      ...(budgetInfo?.warnings ?? []),
    ];
    if (reclassifyRequired && !reclassify) {
      warnings.push(
        "Reclassification required: superseding a rule with a different subtype (binding <-> methodology) requires explicit reclassify confirmation before commit.",
      );
    }
    if (nextIsMethodology && structure.isEmptySkeleton) {
      warnings.push(
        "Methodology contains all 4 required section headings but no body text under them yet.",
      );
    }
    if (nextIsMethodology && !structure.titleTriggerable) {
      warnings.push(
        'Methodology title does not follow trigger morphology (use "当... → ..." or "When ... -> ...").',
      );
    }
    if (deadRuleWarning) {
      warnings.push(deadRuleWarning);
    }

    const expectedHead =
      validatedExpectedHead !== undefined
        ? validatedExpectedHead
        : supersedesIds.length === 1
          ? supersedesIds[0]!
          : null;

    const reviewSha = computeRuleAddReviewSha({
      orgId: targetRealm.orgId,
      targetRealmId: targetRealm.id,
      subtype: guidanceSubtype,
      title: validated.title,
      body: validated.body,
      sensitivity,
      bindingMode,
      effectiveObjectIds,
      effectiveResourceTags,
      effectiveThingId,
      refs,
      supersedesIds,
      oldHeadHashes: oldRecords.map((r) => ({
        id: r.id,
        contentHash: computeRecordContentSha256(r.title, r.payload),
      })),
      oldHeadBindings,
      reclassify,
      expectedHead,
      occurredAt: validatedOccurredAt,
    });
    const idempotencyKey = deriveRuleGovernanceIdempotencyKey(
      "rule_add",
      reviewSha,
    );

    return {
      preview: true,
      reviewSha,
      idempotencyKey,
      targetRealmId: targetRealm.id,
      targetRealmPath,
      subtype: guidanceSubtype,
      suggestedSubtype: structure.suggestedSubtype,
      title: validated.title,
      body: validated.body,
      sensitivity,
      bindingMode,
      effectiveBindings,
      bindingDiff,
      isRealmWall,
      affectedDescendantCount,
      ruleBudget: budgetInfo?.ruleBudget ?? null,
      limits: getRuleLimits(guidanceSubtype),
      titleCodePoints: validated.titleCodePoints,
      bodyCodePoints: validated.bodyCodePoints,
      warnings,
      hiddenContentWarnings,
      missingMethodologySections: structure.missingSections,
      methodologyEmptySkeleton: structure.isEmptySkeleton,
      methodologyTitleTriggerable: structure.titleTriggerable,
      deadRuleWarning,
      reclassifyRequired,
      reclassify,
      supersedes: oldRecords.map((r) => ({
        id: r.id,
        title: r.title,
        subtype: getRuleGuidanceKind(r) ?? "binding",
      })),
      expectedHead,
      ...(validatedOccurredAt !== undefined
        ? { occurredAt: validatedOccurredAt }
        : {}),
    };
  }

  approveRuleProposal(params: {
    actor: Actor;
    viewerRealmId: string;
    mode: "preview" | "commit";
    proposalId: string;
    targetRealmId?: string;
    explicitTargetRealmRef?: string;
    subtype?: RuleSubtype;
    title?: string;
    body?: string;
    sensitivity?: Sensitivity;
    bindingMode?: RuleBindingMode;
    objectIds?: string[];
    resourceTags?: string[];
    thingId?: string | null;
    explicitAboutRefs?: string[];
    supersedesIds?: string[];
    reclassify?: boolean;
    reviewSha?: string;
    expectedHead?: string | null;
    verdictBody?: string;
    idempotencyKey?: string;
    originSessionId?: string | null;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    orgRuleAdmin?: boolean;
    allowRedactedReingest?: boolean;
    includeAsHumanHint?: boolean;
    retryLocalActor?: LocalActorRetryFlags;
  }): ApproveRuleResult {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "RULE_REQUIRES_HUMAN",
        `Only human actors can approve rule proposals (actor "${actor.id}" is "${actor.kind}").`,
        {
          actorId: actor.id,
          actorKind: actor.kind,
        },
      );
    }
    if (params.mode !== "preview" && params.mode !== "commit") {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid approval mode "${String(params.mode)}"; expected "preview" or "commit"`,
      );
    }
    const proposalId =
      typeof params.proposalId === "string" ? params.proposalId.trim() : "";
    if (!proposalId) {
      throw new MindError("INVALID_INPUT", "proposalId must be a non-empty string");
    }
    if (typeof params.verdictBody === "string") {
      assertNoNulByte(params.verdictBody, "verdictBody");
    }
    if (params.idempotencyKey !== undefined) {
      const validatedIdemKey = normalizeIdempotencyKey(params.idempotencyKey);
      assertValidIdempotencyKeyChars(validatedIdemKey ?? undefined);
    }
    const subtype = parseOptionalRuleSubtype(params.subtype);
    const extKind = ruleSubtypeToExtKind(subtype);
    const guidanceSubtype = ruleSubtypeToGuidanceKind(subtype);
    const nextIsMethodology = isRuleSubtypeMethodology(subtype);
    const reclassify = Boolean(params.reclassify);
    const bindingMode: RuleBindingMode =
      parseOptionalRuleBindingMode(params.bindingMode) ?? "preserve";
    const explicitObjectIds = Array.from(
      new Set((params.objectIds ?? []).map((s) => s.trim()).filter(Boolean)),
    ).sort();
    const explicitResourceTags = Array.from(
      new Set((params.resourceTags ?? []).map((t) => normalizeResourceTag(t))),
    ).sort();
    const explicitThingId =
      typeof params.thingId === "string" ? params.thingId.trim() || null : null;
    const hasExplicitBindingOverride =
      explicitObjectIds.length > 0 ||
      explicitResourceTags.length > 0 ||
      explicitThingId !== null;
    if (bindingMode === "preserve" && hasExplicitBindingOverride) {
      throw new MindError(
        "INVALID_INPUT",
        'bindingMode "preserve" cannot be combined with explicit object, resourceTag, or thingId bindings',
        { reason: "invalid_binding_mode" },
      );
    }
    if (bindingMode === "realm" && hasExplicitBindingOverride) {
      throw new MindError(
        "INVALID_INPUT",
        'bindingMode "realm" cannot be combined with explicit object, resourceTag, or thingId bindings',
        { reason: "invalid_binding_mode" },
      );
    }
    if (bindingMode === "explicit" && !hasExplicitBindingOverride) {
      throw new MindError(
        "INVALID_INPUT",
        'bindingMode "explicit" requires at least one object, resourceTag, or thingId binding; use bindingMode "realm" for an unbound rule',
        { reason: "invalid_binding_mode" },
      );
    }

    const supersedesIds = Array.from(
      new Set(
        (params.supersedesIds ?? [])
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ).sort();

    const canonicalExpectedHead = assertExpectedHeadMatchesSupersedes(
      params.expectedHead,
      supersedesIds,
    );

    return this.db.transaction<ApproveRuleResult>(() => {
      const realms = this.db.listRealms();
      const mounts = this.db.listMounts();
      const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
      if (!viewerRealm) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
      const baseScope = resolveAccessScope({
        realms,
        mounts,
        viewerRealmId: params.viewerRealmId,
        orgPolicy,
        includeDescendantSeabed: false,
      });
      const scope = params.scopeCeiling
        ? intersectAccessScopes(baseScope, params.scopeCeiling)
        : baseScope;
      const vis = createVisibilityHelpers({
        db: this.db,
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        scope,
      });
      const readableLedgerSet = new Set(scope.readableLedgerIds);

      const proposal = this.db.getRecord(proposalId);
      if (
        !proposal ||
        proposal.orgId !== viewerRealm.orgId ||
        !vis.canSeeRecord(proposal)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }

      const proposalRealm = realms.find(
        (r) => r.id === proposal.realmId && r.orgId === viewerRealm.orgId,
      );
      if (!proposalRealm) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }

      const targetRealmId = params.targetRealmId ?? proposal.realmId;
      const targetRealm = realms.find(
        (r) =>
          r.id === targetRealmId &&
          r.orgId === viewerRealm.orgId &&
          readableLedgerSet.has(r.id),
      );
      if (!targetRealm) {
        throw new MindError("NOT_FOUND", "Realm not found in visible scope");
      }

      // 1. Assert human rule-governance ACL on targetRealm AND proposal-closure ACL on proposalRealm
      assertRuleGovernanceWrite({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        targetRealmId: targetRealm.id,
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        orgRuleAdmin: params.orgRuleAdmin === true,
        scope,
      });
      assertProposalClosureWriteAccess({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        proposalRealmId: proposalRealm.id,
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        orgRuleAdmin: params.orgRuleAdmin === true,
        scope,
      });

      if (proposal.kind !== "proposal") {
        throw new MindError(
          "CONFLICT",
          `Record "${proposal.id}" has kind "${proposal.kind}", expected "proposal"`,
        );
      }
      if (proposal.redactedAt !== null || proposal.status === "retracted") {
        throw new MindError(
          "CONFLICT",
          `Proposal "${proposal.id}" has been redacted and cannot be approved`,
        );
      }
      if (proposal.sensitivity === "secret") {
        throw new MindError(
          "CONFLICT",
          `Proposal "${proposal.id}" has sensitivity "secret" and cannot be approved into a rule`,
        );
      }

      // Invisible-binding guard ALWAYS runs on original proposal bindings BEFORE applying bindingMode
      // so a reviewer can NEVER launder invisible bindings into a realm wall or explicit override.
      const { proposalObjectIds, proposalResourceTags, proposalThingId } =
        this.resolveVisibleProposalBindingsForGovernance({
          proposal,
          readableLedgerSet,
          vis,
          action: "approve",
        });

      let effectiveObjectIds: string[];
      let effectiveResourceTags: string[];
      let effectiveThingId: string | null;
      if (bindingMode === "preserve") {
        effectiveObjectIds = proposalObjectIds;
        effectiveResourceTags = proposalResourceTags;
        effectiveThingId = proposalThingId;
      } else if (bindingMode === "realm") {
        effectiveObjectIds = [];
        effectiveResourceTags = [];
        effectiveThingId = null;
      } else {
        for (const oid of explicitObjectIds) {
          const obj = this.db.getObject(oid);
          if (
            !obj ||
            obj.orgId !== targetRealm.orgId ||
            !readableLedgerSet.has(obj.realmId)
          ) {
            throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
          }
        }
        if (explicitThingId) {
          const thingRec = this.db.getRecord(explicitThingId);
          if (
            !thingRec ||
            thingRec.orgId !== targetRealm.orgId ||
            !vis.canSeeRecord(thingRec)
          ) {
            throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
          }
        }
        effectiveObjectIds = explicitObjectIds;
        effectiveResourceTags = explicitResourceTags;
        effectiveThingId = explicitThingId;
      }

      const reviewedAttachments = this.db
        .listEntryBlobsByEntryId(proposal.id, false)
        .filter((a) => a.orgId === proposal.orgId && a.redactedAt === null)
        .map((a) => ({
          id: a.id,
          sha256: a.sha256,
          filename: a.filename,
          bytes: a.bytes,
        }))
        .sort((a, b) => a.id.localeCompare(b.id));

      const rawTitle = params.title !== undefined ? params.title : proposal.title;
      const rawBody =
        params.body !== undefined
          ? params.body
          : typeof proposal.payload.body === "string"
            ? proposal.payload.body
            : extractRuleBodyText(proposal);
      const sensitivity = validateSensitivity(
        params.sensitivity ?? proposal.sensitivity,
      );
      const validated = assertValidRuleWriteContent({
        title: rawTitle,
        body: rawBody,
        subtype,
        sensitivity,
      });
      const orgRealms = realms.filter((r) => r.orgId === proposal.orgId);
      const orgRealmsById = new Map(orgRealms.map((r) => [r.id, r]));
      // Keep persisted source-realm verdict text target-neutral for EVERY cross-realm approval
      // (including child -> parent and open-org approvals), because a reader with a ledger `@mount`
      // strictly to `proposalRealm` may NOT have visibility of `targetRealm`. Target identity is
      // exposed cleanly through visibility-filtered structured `refs` / `payload.ruleId`.
      const targetAlwaysVisibleFromSource = targetRealm.id === proposalRealm.id;
      const sourceClosureNeutral = !targetAlwaysVisibleFromSource;

      const proposalRealmPath = vis.getSanitizedRealmPath(proposalRealm.id);
      const targetRealmPath = vis.getSanitizedRealmPath(targetRealm.id);
      const historicalDefaultVerdictBody = `Approved proposal ${proposal.id} as ${nextIsMethodology ? "methodology" : "binding rule"} in ${targetRealmPath}.`;
      const defaultVerdictBody = targetAlwaysVisibleFromSource
        ? historicalDefaultVerdictBody
        : `Approved proposal ${proposal.id} as ${nextIsMethodology ? "methodology" : "binding rule"}.`;
      const rawVerdictBody =
        typeof params.verdictBody === "string"
          ? normalizeRuleText(params.verdictBody)
          : "";
      const allowHistoricalCrossRealmCustomNoteReplay =
        params.mode === "commit" &&
        proposal.supersededById !== null &&
        sourceClosureNeutral &&
        rawVerdictBody.length > 0;
      if (
        sourceClosureNeutral &&
        rawVerdictBody.length > 0 &&
        !allowHistoricalCrossRealmCustomNoteReplay
      ) {
        throw new MindError(
          "INVALID_INPUT",
          "Custom verdict notes are not allowed when approving into a different realm; the source closure stays target-neutral to avoid leaking target details to mounted readers.",
          { reason: "cross_realm_verdict_note_forbidden" },
        );
      }
      const normalizedVerdictBody = sourceClosureNeutral
        ? defaultVerdictBody
        : rawVerdictBody || defaultVerdictBody;
      const verdictSensitivity: Sensitivity =
        proposal.sensitivity === "confidential" ? "confidential" : sensitivity;

      assertNoAccidentalSecret({
        texts: [validated.title, validated.body],
        sensitivity,
        surfaceHint: "Remove plaintext credentials before approving a rule.",
      });
      assertNoAccidentalSecret({
        texts: [
          allowHistoricalCrossRealmCustomNoteReplay
            ? rawVerdictBody
            : normalizedVerdictBody,
        ],
        sensitivity: verdictSensitivity,
        surfaceHint: "Remove plaintext credentials from approval verdict note.",
      });

      // Resolve oldHeads (load immutably first so exact idempotent replay works even after oldHeads were superseded)
      const oldHeads: LedgerRecord[] = [];
      const oldHeadBindings: RuleHeadBindingDigest[] = [];
      for (const supId of supersedesIds) {
        const oldRec = this.db.getRecord(supId);
        if (
          !oldRec ||
          oldRec.orgId !== targetRealm.orgId ||
          !vis.canSeeRecord(oldRec)
        ) {
          throw new MindError(
            "NOT_FOUND",
            `Entry not found in visible scope: ${supId}`,
          );
        }
        if (oldRec.realmId !== targetRealm.id) {
          throw new MindError(
            "CONFLICT",
            `Superseded rule "${oldRec.id}" belongs to realm "${vis.getSanitizedRealmPath(oldRec.realmId)}", which does not match target realm "${vis.getSanitizedRealmPath(targetRealm.id)}"`,
          );
        }
        if (!isRuleAsset(oldRec)) {
          throw new MindError(
            "INVALID_INPUT",
            `Superseded entry "${oldRec.id}" has kind "${oldRec.kind}", expected a rule`,
          );
        }
        const resolvedOldBindings =
          this.resolveVisibleEntryBindingsForGovernance({
            entry: oldRec,
            readableLedgerSet,
            vis,
            action: "revise",
          });
        oldHeads.push(oldRec);
        oldHeadBindings.push({
          id: oldRec.id,
          objectIds: resolvedOldBindings.objectIds,
          resourceTags: resolvedOldBindings.resourceTags,
          thingId: resolvedOldBindings.thingId,
        });
      }

      const proposalContentHash = computeRecordContentSha256(
        proposal.title,
        proposal.payload,
      );
      const reviewShaBaseInput = {
        orgId: proposal.orgId,
        proposalId: proposal.id,
        proposalRealmId: proposal.realmId,
        proposalContentHash,
        proposalTitle: proposal.title,
        proposalObjectIds,
        proposalResourceTags,
        proposalThingId,
        targetRealmId: targetRealm.id,
        subtype: guidanceSubtype,
        title: validated.title,
        body: validated.body,
        sensitivity,
        supersedesIds,
        oldHeadHashes: oldHeads.map((r) => ({
          id: r.id,
          contentHash: computeRecordContentSha256(r.title, r.payload),
        })),
        reclassify,
        reviewedAttachments: reviewedAttachments.map((a) => ({
          id: a.id,
          sha256: a.sha256,
        })),
      };
      const computedReviewSha = computeRuleApprovalReviewSha({
        ...reviewShaBaseInput,
        verdictBody: normalizedVerdictBody,
        ...(bindingMode !== "preserve"
          ? {
              bindingMode,
              effectiveObjectIds,
              effectiveResourceTags,
              effectiveThingId,
            }
          : {}),
        ...(oldHeadBindings.length > 0 ? { oldHeadBindings } : {}),
        ...(canonicalExpectedHead !== undefined
          ? { expectedHead: canonicalExpectedHead }
          : {}),
      });
      const computedReviewShaV2Legacy = computeRuleApprovalReviewShaV2({
        ...reviewShaBaseInput,
        verdictBody: normalizedVerdictBody,
      });
      const computedReviewShaV1WithVerdictBody =
        computeRuleApprovalReviewShaV1WithVerdictBody({
          ...reviewShaBaseInput,
          verdictBody: normalizedVerdictBody,
        });
      const computedReviewShaV1 =
        computeRuleApprovalReviewShaV1(reviewShaBaseInput);

      const sanitizedVisibleObjects = vis.sanitizeObjects(
        this.db.listObjects({
          orgId: proposal.orgId,
          realmIds: scope.readableLedgerIds,
        }),
      );
      const visibleObjectsById = new Map(
        sanitizedVisibleObjects.map((o) => [o.id, o]),
      );
      const dupKeys = computeDuplicateObjectKeys(sanitizedVisibleObjects);
      const formatObjectRef = (oid: string): string => {
        const obj = visibleObjectsById.get(oid);
        if (!obj) return oid;
        return formatCanonicalObjectRef(
          obj,
          vis.getSanitizedRealmPath(obj.realmId),
          dupKeys,
        );
      };
      const explicitAboutCliRefs: string[] =
        bindingMode === "explicit"
          ? params.explicitAboutRefs && params.explicitAboutRefs.length > 0
            ? Array.from(
                new Set(
                  params.explicitAboutRefs
                    .map((a) => a.trim())
                    .filter((a) => a.length > 0),
                ),
              )
            : [
                ...effectiveObjectIds.map(formatObjectRef).sort(),
                ...effectiveResourceTags,
                ...(effectiveThingId ? [effectiveThingId] : []),
              ]
          : [];

      const buildCliCommand = (withSha: string | null): string => {
        const parts: string[] = [
          "meru-mind",
          "rule",
          "approve",
          formatShellSafeArg(proposal.id),
        ];
        if (nextIsMethodology) {
          parts.push("--methodology");
        }
        if (
          params.explicitTargetRealmRef !== undefined ||
          targetRealm.id !== proposalRealm.id
        ) {
          parts.push("--in", formatShellSafeArg(targetRealmPath));
        }
        if (bindingMode !== "preserve") {
          parts.push("--binding-mode", bindingMode);
        }
        if (bindingMode === "explicit") {
          for (const aboutRef of explicitAboutCliRefs) {
            parts.push("--about", formatLosslessShellArg(aboutRef));
          }
        }
        for (const sid of supersedesIds) {
          parts.push("--supersedes", formatShellSafeArg(sid));
        }
        if (params.title !== undefined) {
          parts.push("--title", formatLosslessShellArg(validated.title));
        }
        if (params.body !== undefined) {
          parts.push("--body", formatLosslessShellArg(validated.body));
        }
        if (rawVerdictBody.length > 0) {
          parts.push("--verdict-body", formatLosslessShellArg(rawVerdictBody));
        }
        if (params.sensitivity !== undefined) {
          parts.push("--sensitivity", sensitivity);
        }
        if (reclassify) {
          parts.push("--reclassify");
        }
        if (canonicalExpectedHead !== undefined) {
          parts.push(
            "--expect-head",
            canonicalExpectedHead === null
              ? "none"
              : formatShellSafeArg(canonicalExpectedHead),
          );
        }
        if (withSha) {
          parts.push("--sha", withSha);
        } else {
          parts.push("--preview");
        }
        if (params.includeAsHumanHint) {
          const localParts = formatLocalRetryFlagParts(
            params.retryLocalActor ?? { asHuman: true },
            "rule",
          );
          if (localParts.length > 0) {
            parts.push(...localParts);
          } else {
            parts.push("--as-human");
          }
        }
        return parts.join(" ");
      };

      // 2. Check idempotent replay BEFORE failing on already-settled!
      //    Look up the original closure directly via `proposal.supersededById`; a later ordinary
      //    verdict superseding the closure (`status === "superseded"`) MUST NOT break replay,
      //    while redaction or invisibility strictly blocks replay.
      //    Supports current reviewSha (v3/v2) as well as legacy v2, v1+verdictBody, and v1 SHAs
      //    for backward-compatible replay of previously committed approvals.
      if (params.mode === "commit" && proposal.supersededById !== null) {
        const callerSha = normalizeReviewShaPrefix(params.reviewSha);
        const existingVerdict = this.db.getRecord(proposal.supersededById);
        if (
          callerSha &&
          existingVerdict &&
          existingVerdict.orgId === proposal.orgId &&
          existingVerdict.realmId === proposal.realmId &&
          vis.canSeeRecord(existingVerdict) &&
          existingVerdict.kind === "verdict" &&
          existingVerdict.redactedAt === null &&
          existingVerdict.status !== "retracted" &&
          existingVerdict.authorId === actor.id &&
          existingVerdict.authorKind === "human" &&
          existingVerdict.payload.outcome === "approved" &&
          existingVerdict.payload.proposalId === proposal.id &&
          typeof existingVerdict.payload.ruleId === "string"
        ) {
          const existingRule = this.db.getRecord(existingVerdict.payload.ruleId);
          if (
            existingRule &&
            existingRule.orgId === targetRealm.orgId &&
            existingRule.realmId === targetRealm.id &&
            vis.canSeeRecord(existingRule) &&
            existingRule.redactedAt === null &&
            existingRule.status !== "retracted" &&
            isRuleAsset(existingRule) &&
            existingRule.refs.includes(proposal.id)
          ) {
            const existingSupSorted = [...existingRule.supersedesIds].sort();
            const supMatches =
              existingSupSorted.length === supersedesIds.length &&
              existingSupSorted.every((id, idx) => id === supersedesIds[idx]);
            const expectedHeadMatchesExisting =
              canonicalExpectedHead === undefined
                ? true
                : canonicalExpectedHead === null
                  ? existingSupSorted.length === 0
                  : existingSupSorted.includes(canonicalExpectedHead);
            const storedReviewSha =
              typeof existingVerdict.payload.reviewSha === "string"
                ? existingVerdict.payload.reviewSha
                : null;
            const existingBodyNorm =
              typeof existingVerdict.payload.body === "string"
                ? normalizeRuleText(existingVerdict.payload.body)
                : "";
            const legacyDefaultVerdictBody = `Approved proposal ${proposal.id} as ${nextIsMethodology ? "methodology" : "binding rule"} ${existingRule.id} in ${targetRealmPath}.`;
            const computedReviewShaV2HistoricalDefault =
              sourceClosureNeutral && rawVerdictBody.length === 0
                ? computeRuleApprovalReviewShaV2({
                    ...reviewShaBaseInput,
                    verdictBody: historicalDefaultVerdictBody,
                  })
                : null;
            const computedReviewShaV1WithVerdictBodyHistoricalDefault =
              sourceClosureNeutral && rawVerdictBody.length === 0
                ? computeRuleApprovalReviewShaV1WithVerdictBody({
                    ...reviewShaBaseInput,
                    verdictBody: historicalDefaultVerdictBody,
                  })
                : null;
            const computedReviewShaV2HistoricalCustom =
              allowHistoricalCrossRealmCustomNoteReplay
                ? computeRuleApprovalReviewShaV2({
                    ...reviewShaBaseInput,
                    verdictBody: rawVerdictBody,
                  })
                : null;
            const computedReviewShaV1WithVerdictBodyHistoricalCustom =
              allowHistoricalCrossRealmCustomNoteReplay
                ? computeRuleApprovalReviewShaV1WithVerdictBody({
                    ...reviewShaBaseInput,
                    verdictBody: rawVerdictBody,
                  })
                : null;
            const matchesCurrent =
              !allowHistoricalCrossRealmCustomNoteReplay &&
              storedReviewSha === computedReviewSha &&
              computedReviewSha.startsWith(callerSha) &&
              existingBodyNorm === normalizedVerdictBody;
            const matchesLegacyV2 =
              bindingMode === "preserve" &&
              expectedHeadMatchesExisting &&
              ((!allowHistoricalCrossRealmCustomNoteReplay &&
                storedReviewSha === computedReviewShaV2Legacy &&
                computedReviewShaV2Legacy.startsWith(callerSha) &&
                existingBodyNorm === normalizedVerdictBody) ||
                (computedReviewShaV2HistoricalDefault !== null &&
                  storedReviewSha === computedReviewShaV2HistoricalDefault &&
                  computedReviewShaV2HistoricalDefault.startsWith(callerSha) &&
                  existingBodyNorm === historicalDefaultVerdictBody) ||
                (computedReviewShaV2HistoricalCustom !== null &&
                  storedReviewSha === computedReviewShaV2HistoricalCustom &&
                  computedReviewShaV2HistoricalCustom.startsWith(callerSha) &&
                  existingBodyNorm === rawVerdictBody));
            const matchesV1WithVerdictBody =
              bindingMode === "preserve" &&
              expectedHeadMatchesExisting &&
              ((!allowHistoricalCrossRealmCustomNoteReplay &&
                storedReviewSha === computedReviewShaV1WithVerdictBody &&
                computedReviewShaV1WithVerdictBody.startsWith(callerSha) &&
                existingBodyNorm === normalizedVerdictBody) ||
                (computedReviewShaV1WithVerdictBodyHistoricalDefault !== null &&
                  storedReviewSha ===
                    computedReviewShaV1WithVerdictBodyHistoricalDefault &&
                  computedReviewShaV1WithVerdictBodyHistoricalDefault.startsWith(
                    callerSha,
                  ) &&
                  existingBodyNorm === historicalDefaultVerdictBody) ||
                (computedReviewShaV1WithVerdictBodyHistoricalCustom !== null &&
                  storedReviewSha ===
                    computedReviewShaV1WithVerdictBodyHistoricalCustom &&
                  computedReviewShaV1WithVerdictBodyHistoricalCustom.startsWith(
                    callerSha,
                  ) &&
                  existingBodyNorm === rawVerdictBody));
            const matchesLegacyV1 =
              bindingMode === "preserve" &&
              expectedHeadMatchesExisting &&
              storedReviewSha === computedReviewShaV1 &&
              computedReviewShaV1.startsWith(callerSha) &&
              (rawVerdictBody.length > 0
                ? existingBodyNorm === rawVerdictBody
                : existingBodyNorm === legacyDefaultVerdictBody ||
                  existingBodyNorm === defaultVerdictBody ||
                  existingBodyNorm === historicalDefaultVerdictBody);

            const matchedReplaySha =
              matchesCurrent ||
              matchesLegacyV2 ||
              matchesV1WithVerdictBody ||
              matchesLegacyV1
                ? storedReviewSha
                : null;

            if (supMatches && matchedReplaySha !== null) {
              const budgetInfo = !nextIsMethodology
                ? computeRuleBudgetForRealm({
                    db: this.db,
                    realms,
                    orgId: proposal.orgId,
                    targetRealmId: targetRealm.id,
                    scope,
                    vis,
                    sanitizedVisibleObjects,
                  })
                : null;
              const budgetWarnings = [
                ...validated.warnings,
                ...(budgetInfo?.warnings ?? []),
              ];
              return {
                preview: false,
                proposalId: proposal.id,
                ruleId: existingRule.id,
                closureId: existingVerdict.id,
                reviewSha: matchedReplaySha,
                replayed: true,
                rule: this.projectPublicRecord(vis.sanitizeRecord(existingRule)),
                closure: this.projectPublicRecord(
                  vis.sanitizeRecord(existingVerdict),
                ),
                ...(budgetWarnings.length > 0 ? { budgetWarnings } : {}),
                ...(budgetInfo ? { ruleBudget: budgetInfo.ruleBudget } : {}),
              };
            }
          }
        }
        const visibleProposalSup = this.resolveVisibleNonRedactedRecordId(
          proposal.supersededById,
          proposal.orgId,
          vis,
        );
        throw new MindError(
          "CONFLICT",
          visibleProposalSup
            ? `Proposal "${proposal.id}" is already ${proposal.status} (supersededBy=${visibleProposalSup})`
            : `Proposal "${proposal.id}" is already ${proposal.status}`,
          { reason: "proposal_already_settled" },
        );
      }

      // 3. Verify proposal is active, unsuperseded, and not settled by a legacy human verdict
      //    (unified single settlement truth shared with pending queues)
      if (proposal.status !== "active" || proposal.supersededById !== null) {
        const visibleProposalSup = this.resolveVisibleNonRedactedRecordId(
          proposal.supersededById,
          proposal.orgId,
          vis,
        );
        throw new MindError(
          "CONFLICT",
          visibleProposalSup
            ? `Proposal "${proposal.id}" is already ${proposal.status} (supersededBy=${visibleProposalSup})`
            : `Proposal "${proposal.id}" is already ${proposal.status}`,
          { reason: "proposal_already_settled" },
        );
      }
      const legacySettlingVerdict =
        this.db.findLegacySettlingHumanVerdictForProposal(
          proposal.realmId,
          proposal.id,
        );
      if (legacySettlingVerdict) {
        throw new MindError(
          "CONFLICT",
          `Proposal "${proposal.id}" is already settled by legacy human verdict "${legacySettlingVerdict.id}"`,
          { reason: "proposal_already_settled" },
        );
      }

      // 4. Verify every superseded head is active, unredacted, and subtype-compatible (unless --reclassify)
      const nextIsBinding = !nextIsMethodology;
      const reclassifyRequired = oldHeads.some(
        (oldRec) => isBindingRule(oldRec) !== nextIsBinding,
      );
      const callerCommitSha =
        params.mode === "commit"
          ? normalizeReviewShaPrefix(params.reviewSha)
          : null;
      for (const oldRec of oldHeads) {
        if (
          oldRec.status !== "active" ||
          oldRec.supersededById !== null ||
          oldRec.redactedAt !== null
        ) {
          const visibleOldSup = this.resolveVisibleNonRedactedRecordId(
            oldRec.supersededById,
            oldRec.orgId,
            vis,
          );
          throw new MindError(
            "CONFLICT",
            visibleOldSup
              ? `Superseded rule "${oldRec.id}" is already ${oldRec.status} (supersededBy=${visibleOldSup})`
              : `Superseded rule "${oldRec.id}" is already ${oldRec.status}`,
            callerCommitSha !== null
              ? { reason: "review_stale", try: buildCliCommand(null) }
              : undefined,
          );
        }
        if (isBindingRule(oldRec) !== nextIsBinding && !reclassify) {
          const fromLabel = isBindingRule(oldRec)
            ? "binding rule"
            : "methodology";
          const toLabel = nextIsBinding ? "binding rule" : "methodology";
          throw new MindError(
            "INVALID_INPUT",
            `Cannot supersede ${fromLabel} "${oldRec.id}" with a ${toLabel} without explicit --reclassify`,
            {
              reason: "rule_subtype_mismatch",
              try: `${buildCliCommand(null)} --reclassify`,
            },
          );
        }
      }

      if (params.mode === "preview") {
        const sourceBindings: RuleApprovalBindingsSummary = {
          objectIds: proposalObjectIds,
          objectRefs: proposalObjectIds.map(formatObjectRef).sort(),
          resourceTags: proposalResourceTags,
          thingId: proposalThingId,
        };
        const effectiveBindings: RuleApprovalBindingsSummary = {
          objectIds: effectiveObjectIds,
          objectRefs: effectiveObjectIds.map(formatObjectRef).sort(),
          resourceTags: effectiveResourceTags,
          thingId: effectiveThingId,
        };
        const bindingDiff = computeRuleBindingDiff({
          previous: sourceBindings,
          next: effectiveBindings,
        });
        const deadRuleWarning = computeDeadRuleWarning({
          orgRealmsById,
          targetRealmId: targetRealm.id,
          targetRealmPath,
          effectiveObjectIds,
          visibleObjectsById,
          formatObjectRef,
          getRealmPath: (rid) => vis.getSanitizedRealmPath(rid),
        });
        const affectedDescendantCount = countVisibleActiveDescendants({
          orgRealms,
          targetRealmId: targetRealm.id,
          readableLedgerSet,
        });
        const structure = analyzeMethodologyStructure(rawTitle, rawBody);
        const hiddenContentWarnings = detectHiddenRuleContent(
          rawTitle,
          rawBody,
        );

        const isUnbound =
          effectiveObjectIds.length === 0 &&
          effectiveResourceTags.length === 0 &&
          !effectiveThingId;

        let budgetInfo: {
          ruleBudget: RuleBudgetSummary;
          warnings: string[];
        } | null = null;
        if (!nextIsMethodology) {
          const replacedBindingCount = oldHeads.filter((r) =>
            isBindingRule(r),
          ).length;
          let replacedRootUnboundCount = 0;
          if (targetRealm.parentId === null && oldHeads.length > 0) {
            const oldBindingsById = new Map(
              oldHeadBindings.map((b) => [b.id, b]),
            );
            for (const oldRec of oldHeads) {
              if (!isBindingRule(oldRec)) continue;
              const ob = oldBindingsById.get(oldRec.id);
              if (
                ob &&
                ob.objectIds.length === 0 &&
                ob.resourceTags.length === 0 &&
                !ob.thingId
              ) {
                replacedRootUnboundCount += 1;
              }
            }
          }
          budgetInfo = computeRuleBudgetForRealm({
            db: this.db,
            realms,
            orgId: proposal.orgId,
            targetRealmId: targetRealm.id,
            scope,
            vis,
            sanitizedVisibleObjects,
            projectedDelta: {
              ownDelta: 1 - replacedBindingCount,
              rootUnboundOwnDelta:
                (isUnbound ? 1 : 0) - replacedRootUnboundCount,
            },
          });
        }
        const budgetWarnings = [
          ...validated.warnings,
          ...(budgetInfo?.warnings ?? []),
          ...(deadRuleWarning ? [deadRuleWarning] : []),
        ];

        const previewResult: ApproveRulePreviewResult = {
          preview: true,
          reviewSha: computedReviewSha,
          idempotencyKey: deriveRuleGovernanceIdempotencyKey(
            "rule_approve",
            computedReviewSha,
          ),
          proposalId: proposal.id,
          proposalRealmId: proposal.realmId,
          proposalRealmPath,
          targetRealmId: targetRealm.id,
          targetRealmPath,
          subtype: guidanceSubtype,
          suggestedSubtype: structure.suggestedSubtype,
          title: validated.title,
          body: validated.body,
          verdictBody: normalizedVerdictBody,
          sourceClosureNeutral,
          sensitivity,
          bindingMode,
          sourceBindings,
          bindings: effectiveBindings,
          bindingDiff,
          isRealmWall: isUnbound && !nextIsMethodology,
          affectedDescendantCount,
          limits: getRuleLimits(guidanceSubtype),
          titleCodePoints: validated.titleCodePoints,
          bodyCodePoints: validated.bodyCodePoints,
          hiddenContentWarnings,
          missingMethodologySections: structure.missingSections,
          methodologyEmptySkeleton: structure.isEmptySkeleton,
          methodologyTitleTriggerable: structure.titleTriggerable,
          deadRuleWarning,
          reclassifyRequired,
          supersedes: oldHeads.map((r) => ({
            id: r.id,
            title: r.title,
            subtype: getRuleGuidanceKind(r) ?? "binding",
          })),
          ...(canonicalExpectedHead !== undefined
            ? { expectedHead: canonicalExpectedHead }
            : {}),
          reclassify,
          reviewedAttachments,
          ...(budgetWarnings.length > 0 ? { budgetWarnings } : {}),
          ...(budgetInfo ? { ruleBudget: budgetInfo.ruleBudget } : {}),
          confirmCommand: buildCliCommand(computedReviewSha.slice(0, 16)),
        };
        return previewResult;
      }

      // 5. Commit mode: require valid reviewSha (>= 12 hex) matching computed 64-hex reviewSha
      const callerSha = normalizeReviewShaPrefix(params.reviewSha);
      if (!callerSha) {
        throw new MindError(
          "INVALID_INPUT",
          'Approval commit requires a valid "reviewSha" (12..64 hex characters from preview)',
          { try: buildCliCommand(null) },
        );
      }
      if (!computedReviewSha.startsWith(callerSha)) {
        throw new MindError(
          "CONFLICT",
          `Approval reviewSha "${callerSha}" is stale (proposal content, bindings, attachments, target, or old head changed since preview)`,
          {
            reason: "review_stale",
            try: buildCliCommand(null),
          },
        );
      }

      // 6. Write new rule in targetRealm (refs: [proposalId], effective bindings, NO attachment copy).
      //    NEVER forward caller's raw `idempotencyKey` here: legitimate approval replays are already
      //    resolved via `proposal.supersededById` in step 2, whereas reusing a caller's key from an
      //    earlier `addRule` could return a pre-existing or superseded rule!
      const ruleWriteCtx: AttachmentTxInternalContext = {
        mintFreshRuleInsertProof: true,
        idempotentHit: false,
        semanticRetryPendingRows: [],
      };
      let newRule: LedgerRecord;
      let closure: LedgerRecord;
      try {
        newRule = this.appendRecordSyncInternal(
          {
            actor,
            viewerRealmId: params.viewerRealmId,
            targetRealmId: targetRealm.id,
            thingId: effectiveThingId,
            kind: "rule",
            extKind,
            title: validated.title,
            payload: buildWriteRecordPayload(validated.body),
            refs: [proposal.id],
            objectIds: effectiveObjectIds,
            resourceTags: effectiveResourceTags,
            supersedesIds: supersedesIds.length > 0 ? supersedesIds : undefined,
            reclassify,
            originSessionId: params.originSessionId,
            sensitivity,
            writeScope: params.writeScope,
            orgRuleAdmin: params.orgRuleAdmin,
            allowRedactedReingest: params.allowRedactedReingest,
            attachments: [],
          },
          ruleWriteCtx,
        );
        if (
          ruleWriteCtx.idempotentHit ||
          ruleWriteCtx.freshRuleInsertProof === undefined ||
          newRule.status !== "active" ||
          newRule.supersededById !== null ||
          newRule.redactedAt !== null
        ) {
          throw new MindError(
            "ACCESS_DENIED",
            "Controlled rule approval requires a freshly inserted active rule.",
            { reason: "verdict_closure_invariant_failed" },
          );
        }

        // 7. Write closing verdict IN proposalRealm with bound controlled verdict-closure proof.
        //    Closing verdict ALWAYS retains the proposal's ORIGINAL bindings (never mutated by bindingMode).
        const verdictHasNoBindings =
          proposalObjectIds.length === 0 &&
          proposalResourceTags.length === 0 &&
          !proposalThingId;
        const verdictTitle = targetAlwaysVisibleFromSource
          ? `Approved rule ${newRule.id}`
          : `Approved proposal ${proposal.id}`;

        const verdictClosureCtx: AttachmentTxInternalContext = {
          [VERDICT_PROPOSAL_CLOSURE_PROOF]: Object.freeze({
            actorId: actor.id,
            orgId: proposal.orgId,
            sourceRealmId: proposal.realmId,
            proposalId: proposal.id,
            op: "approve",
            ruleId: newRule.id,
            freshRuleInsertProof: ruleWriteCtx.freshRuleInsertProof,
          }),
          idempotentHit: false,
          semanticRetryPendingRows: [],
        };
        closure = this.appendRecordSyncInternal(
          {
            actor,
            viewerRealmId: params.viewerRealmId,
            targetRealmId: proposal.realmId,
            thingId: proposalThingId,
            kind: "verdict",
            title: verdictTitle,
            payload: {
              body: normalizedVerdictBody,
              proposalId: proposal.id,
              outcome: "approved",
              ruleId: newRule.id,
              reviewSha: computedReviewSha,
            },
            refs: [proposal.id, newRule.id],
            objectIds: proposalObjectIds,
            resourceTags: proposalResourceTags,
            aboutExplicitNone: verdictHasNoBindings,
            supersedesIds: [proposal.id],
            originSessionId: params.originSessionId,
            sensitivity: verdictSensitivity,
            writeScope: params.writeScope,
            orgRuleAdmin: params.orgRuleAdmin,
            allowRedactedReingest: params.allowRedactedReingest,
          },
          verdictClosureCtx,
        );
      } finally {
        if (ruleWriteCtx.freshRuleInsertProof !== undefined) {
          this.freshRuleInsertProofs.delete(ruleWriteCtx.freshRuleInsertProof);
        }
      }

      const budgetInfo = !nextIsMethodology
        ? computeRuleBudgetForRealm({
            db: this.db,
            realms,
            orgId: proposal.orgId,
            targetRealmId: targetRealm.id,
            scope,
            vis,
            sanitizedVisibleObjects,
          })
        : null;
      const budgetWarnings = [
        ...validated.warnings,
        ...(budgetInfo?.warnings ?? []),
      ];

      const commitResult: ApproveRuleCommitResult = {
        preview: false,
        proposalId: proposal.id,
        ruleId: newRule.id,
        closureId: closure.id,
        reviewSha: computedReviewSha,
        replayed: false,
        rule: newRule,
        closure,
        ...(budgetWarnings.length > 0 ? { budgetWarnings } : {}),
        ...(budgetInfo ? { ruleBudget: budgetInfo.ruleBudget } : {}),
      };
      return commitResult;
    });
  }

  /**
   * Zero-write dry-run preview for rejecting a rule proposal.
   * Verifies ACL, proposal visibility & unsettled status, invisible-binding guard,
   * NUL/Secret Guard on reason, and produces deterministic `reviewSha` & `idempotencyKey`.
   */
  previewRejectRuleProposal(params: {
    actor: Actor;
    viewerRealmId: string;
    proposalId: string;
    reason: string;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    orgRuleAdmin?: boolean;
  }): RejectRulePreviewResult {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "RULE_REQUIRES_HUMAN",
        `Only human actors can reject rule proposals (actor "${actor.id}" is "${actor.kind}").`,
        {
          actorId: actor.id,
          actorKind: actor.kind,
        },
      );
    }
    const proposalId =
      typeof params.proposalId === "string" ? params.proposalId.trim() : "";
    if (!proposalId) {
      throw new MindError(
        "INVALID_INPUT",
        "proposalId must be a non-empty string",
      );
    }
    if (typeof params.reason === "string") {
      assertNoNulByte(params.reason, "reason");
    }
    const reason =
      typeof params.reason === "string" ? normalizeRuleText(params.reason) : "";
    if (!reason) {
      throw new MindError(
        "INVALID_INPUT",
        "Rejection reason must be a non-empty string",
        {
          try: `meru-mind rule reject ${formatShellSafeArg(proposalId)} --reason "<reason>"`,
        },
      );
    }

    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
    }
    const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: params.viewerRealmId,
      orgPolicy,
      includeDescendantSeabed: false,
    });
    const scope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;
    const vis = createVisibilityHelpers({
      db: this.db,
      realms,
      mounts,
      actor,
      viewerRealmId: params.viewerRealmId,
      scope,
    });
    const readableLedgerSet = new Set(scope.readableLedgerIds);

    const proposal = this.db.getRecord(proposalId);
    if (
      !proposal ||
      proposal.orgId !== viewerRealm.orgId ||
      !vis.canSeeRecord(proposal)
    ) {
      throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
    }

    assertRuleGovernanceWrite({
      realms,
      mounts,
      actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId: proposal.realmId,
      orgPolicy,
      writeScope: params.writeScope ?? "self",
      orgRuleAdmin: params.orgRuleAdmin === true,
      scope,
    });
    assertProposalClosureWriteAccess({
      realms,
      mounts,
      actor,
      viewerRealmId: params.viewerRealmId,
      proposalRealmId: proposal.realmId,
      orgPolicy,
      writeScope: params.writeScope ?? "self",
      orgRuleAdmin: params.orgRuleAdmin === true,
      scope,
    });

    if (proposal.kind !== "proposal") {
      throw new MindError(
        "CONFLICT",
        `Record "${proposal.id}" has kind "${proposal.kind}", expected "proposal"`,
      );
    }
    if (proposal.redactedAt !== null || proposal.status === "retracted") {
      throw new MindError(
        "CONFLICT",
        `Proposal "${proposal.id}" has been redacted and cannot be rejected`,
      );
    }
    if (proposal.sensitivity === "secret") {
      throw new MindError(
        "CONFLICT",
        `Proposal "${proposal.id}" has sensitivity "secret" and cannot be closed via rule reject`,
      );
    }

    const { proposalObjectIds, proposalResourceTags, proposalThingId } =
      this.resolveVisibleProposalBindingsForGovernance({
        proposal,
        readableLedgerSet,
        vis,
        action: "reject",
      });

    assertNoAccidentalSecret({
      texts: [reason],
      sensitivity: proposal.sensitivity,
      surfaceHint: "Remove plaintext credentials from rejection reason.",
    });

    if (proposal.status !== "active" || proposal.supersededById !== null) {
      const visibleProposalSup = this.resolveVisibleNonRedactedRecordId(
        proposal.supersededById,
        proposal.orgId,
        vis,
      );
      throw new MindError(
        "CONFLICT",
        visibleProposalSup
          ? `Proposal "${proposal.id}" is already ${proposal.status} (supersededBy=${visibleProposalSup})`
          : `Proposal "${proposal.id}" is already ${proposal.status}`,
        { reason: "proposal_already_settled" },
      );
    }
    const legacySettlingVerdict =
      this.db.findLegacySettlingHumanVerdictForProposal(
        proposal.realmId,
        proposal.id,
      );
    if (legacySettlingVerdict) {
      throw new MindError(
        "CONFLICT",
        `Proposal "${proposal.id}" is already settled by legacy human verdict "${legacySettlingVerdict.id}"`,
        { reason: "proposal_already_settled" },
      );
    }

    const sanitizedVisibleObjects = vis.sanitizeObjects(
      this.db.listObjects({
        orgId: proposal.orgId,
        realmIds: scope.readableLedgerIds,
      }),
    );
    const visibleObjectsById = new Map(
      sanitizedVisibleObjects.map((o) => [o.id, o]),
    );
    const dupKeys = computeDuplicateObjectKeys(sanitizedVisibleObjects);
    const objectRefs = proposalObjectIds
      .map((oid) => {
        const obj = visibleObjectsById.get(oid);
        if (!obj) return oid;
        return formatCanonicalObjectRef(
          obj,
          vis.getSanitizedRealmPath(obj.realmId),
          dupKeys,
        );
      })
      .sort();

    const proposalContentHash = computeRecordContentSha256(
      proposal.title,
      proposal.payload,
    );
    const reviewSha = computeRuleRejectReviewSha({
      orgId: proposal.orgId,
      proposalId: proposal.id,
      proposalRealmId: proposal.realmId,
      proposalContentHash,
      proposalTitle: proposal.title,
      proposalObjectIds,
      proposalResourceTags,
      proposalThingId,
      reason,
    });
    const idempotencyKey = deriveRuleGovernanceIdempotencyKey(
      "rule_reject",
      reviewSha,
    );
    const hiddenContentWarnings = detectHiddenRuleContent(
      proposal.title,
      params.reason,
    );

    return {
      preview: true,
      reviewSha,
      idempotencyKey,
      proposalId: proposal.id,
      proposalRealmId: proposal.realmId,
      proposalRealmPath: vis.getSanitizedRealmPath(proposal.realmId),
      proposalTitle: proposal.title,
      reason,
      bindings: {
        objectIds: proposalObjectIds,
        objectRefs,
        resourceTags: proposalResourceTags,
        thingId: proposalThingId,
      },
      hiddenContentWarnings,
    };
  }

  rejectRuleProposal(params: {
    actor: Actor;
    viewerRealmId: string;
    proposalId: string;
    reason: string;
    reviewSha?: string;
    idempotencyKey?: string;
    originSessionId?: string | null;
    writeScope?: TokenWriteScope;
    scopeCeiling?: AccessScope;
    orgRuleAdmin?: boolean;
    allowRedactedReingest?: boolean;
  }): RejectRuleResult {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "RULE_REQUIRES_HUMAN",
        `Only human actors can reject rule proposals (actor "${actor.id}" is "${actor.kind}").`,
        {
          actorId: actor.id,
          actorKind: actor.kind,
        },
      );
    }
    const proposalId =
      typeof params.proposalId === "string" ? params.proposalId.trim() : "";
    if (!proposalId) {
      throw new MindError("INVALID_INPUT", "proposalId must be a non-empty string");
    }
    if (typeof params.reason === "string") {
      assertNoNulByte(params.reason, "reason");
    }
    const reason =
      typeof params.reason === "string" ? normalizeRuleText(params.reason) : "";
    if (!reason) {
      throw new MindError(
        "INVALID_INPUT",
        "Rejection reason must be a non-empty string",
        { try: `meru-mind rule reject ${formatShellSafeArg(proposalId)} --reason "<reason>"` },
      );
    }
    if (params.idempotencyKey !== undefined) {
      const validatedIdemKey = normalizeIdempotencyKey(params.idempotencyKey);
      assertValidIdempotencyKeyChars(validatedIdemKey ?? undefined);
    }
    let callerSha: string | null = null;
    if (params.reviewSha !== undefined) {
      callerSha = normalizeReviewShaPrefix(params.reviewSha);
      if (!callerSha) {
        throw new MindError(
          "INVALID_INPUT",
          'Rejection commit requires a valid "reviewSha" (12..64 hex characters from preview)',
        );
      }
    }

    return this.db.transaction<RejectRuleResult>(() => {
      const realms = this.db.listRealms();
      const mounts = this.db.listMounts();
      const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
      if (!viewerRealm) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const orgPolicy = this.getOrgPolicy(viewerRealm.orgId);
      const baseScope = resolveAccessScope({
        realms,
        mounts,
        viewerRealmId: params.viewerRealmId,
        orgPolicy,
        includeDescendantSeabed: false,
      });
      const scope = params.scopeCeiling
        ? intersectAccessScopes(baseScope, params.scopeCeiling)
        : baseScope;
      const vis = createVisibilityHelpers({
        db: this.db,
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        scope,
      });
      const readableLedgerSet = new Set(scope.readableLedgerIds);

      const proposal = this.db.getRecord(proposalId);
      if (
        !proposal ||
        proposal.orgId !== viewerRealm.orgId ||
        !vis.canSeeRecord(proposal)
      ) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }

      // 1. Assert human rule-governance AND proposal-closure permissions on proposalRealm
      assertRuleGovernanceWrite({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        targetRealmId: proposal.realmId,
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        orgRuleAdmin: params.orgRuleAdmin === true,
        scope,
      });
      assertProposalClosureWriteAccess({
        realms,
        mounts,
        actor,
        viewerRealmId: params.viewerRealmId,
        proposalRealmId: proposal.realmId,
        orgPolicy,
        writeScope: params.writeScope ?? "self",
        orgRuleAdmin: params.orgRuleAdmin === true,
        scope,
      });

      if (proposal.kind !== "proposal") {
        throw new MindError(
          "CONFLICT",
          `Record "${proposal.id}" has kind "${proposal.kind}", expected "proposal"`,
        );
      }
      if (proposal.redactedAt !== null || proposal.status === "retracted") {
        throw new MindError(
          "CONFLICT",
          `Proposal "${proposal.id}" has been redacted and cannot be rejected`,
        );
      }
      if (proposal.sensitivity === "secret") {
        throw new MindError(
          "CONFLICT",
          `Proposal "${proposal.id}" has sensitivity "secret" and cannot be closed via rule reject`,
        );
      }

      // Invisible-binding guard: inspect ALL persisted links on the proposal so a rejector
      // can NEVER silently drop invisible bindings and fabricate `aboutExplicitNone: true`.
      const { proposalObjectIds, proposalResourceTags, proposalThingId } =
        this.resolveVisibleProposalBindingsForGovernance({
          proposal,
          readableLedgerSet,
          vis,
          action: "reject",
        });

      assertNoAccidentalSecret({
        texts: [reason],
        sensitivity: proposal.sensitivity,
        surfaceHint: "Remove plaintext credentials from rejection reason.",
      });

      const proposalContentHash = computeRecordContentSha256(
        proposal.title,
        proposal.payload,
      );
      const computedReviewSha = computeRuleRejectReviewSha({
        orgId: proposal.orgId,
        proposalId: proposal.id,
        proposalRealmId: proposal.realmId,
        proposalContentHash,
        proposalTitle: proposal.title,
        proposalObjectIds,
        proposalResourceTags,
        proposalThingId,
        reason,
      });

      // 2. Check idempotent replay BEFORE failing on already-settled
      //    Look up the original closure directly via `proposal.supersededById`; a later ordinary
      //    verdict superseding the closure (`status === "superseded"`) MUST NOT break replay,
      //    while redaction or invisibility strictly blocks replay.
      if (proposal.supersededById !== null) {
        const existingVerdict = this.db.getRecord(proposal.supersededById);
        const storedReviewSha =
          existingVerdict &&
          typeof existingVerdict.payload.reviewSha === "string"
            ? existingVerdict.payload.reviewSha
            : null;
        const shaReplayOk =
          callerSha === null ||
          (computedReviewSha.startsWith(callerSha) &&
            (storedReviewSha === null || storedReviewSha === computedReviewSha));
        if (
          shaReplayOk &&
          existingVerdict &&
          existingVerdict.orgId === proposal.orgId &&
          existingVerdict.realmId === proposal.realmId &&
          vis.canSeeRecord(existingVerdict) &&
          existingVerdict.kind === "verdict" &&
          existingVerdict.redactedAt === null &&
          existingVerdict.status !== "retracted" &&
          existingVerdict.authorId === actor.id &&
          existingVerdict.authorKind === "human" &&
          existingVerdict.payload.outcome === "rejected" &&
          existingVerdict.payload.proposalId === proposal.id &&
          typeof existingVerdict.payload.reason === "string" &&
          typeof existingVerdict.payload.body === "string" &&
          normalizeRuleText(existingVerdict.payload.reason) === reason &&
          normalizeRuleText(existingVerdict.payload.body) === reason
        ) {
          return {
            proposalId: proposal.id,
            closureId: existingVerdict.id,
            replayed: true,
            closure: this.projectPublicRecord(
              vis.sanitizeRecord(existingVerdict),
            ),
            ...(storedReviewSha ? { reviewSha: storedReviewSha } : {}),
          };
        }
        const visibleProposalSup = this.resolveVisibleNonRedactedRecordId(
          proposal.supersededById,
          proposal.orgId,
          vis,
        );
        throw new MindError(
          "CONFLICT",
          visibleProposalSup
            ? `Proposal "${proposal.id}" is already ${proposal.status} (supersededBy=${visibleProposalSup})`
            : `Proposal "${proposal.id}" is already ${proposal.status}`,
          { reason: "proposal_already_settled" },
        );
      }

      // 3. Verify proposal is active, unsuperseded, and not settled by a legacy human verdict
      if (proposal.status !== "active" || proposal.supersededById !== null) {
        const visibleProposalSup = this.resolveVisibleNonRedactedRecordId(
          proposal.supersededById,
          proposal.orgId,
          vis,
        );
        throw new MindError(
          "CONFLICT",
          visibleProposalSup
            ? `Proposal "${proposal.id}" is already ${proposal.status} (supersededBy=${visibleProposalSup})`
            : `Proposal "${proposal.id}" is already ${proposal.status}`,
          { reason: "proposal_already_settled" },
        );
      }
      const legacySettlingVerdict =
        this.db.findLegacySettlingHumanVerdictForProposal(
          proposal.realmId,
          proposal.id,
        );
      if (legacySettlingVerdict) {
        throw new MindError(
          "CONFLICT",
          `Proposal "${proposal.id}" is already settled by legacy human verdict "${legacySettlingVerdict.id}"`,
          { reason: "proposal_already_settled" },
        );
      }

      if (callerSha !== null && !computedReviewSha.startsWith(callerSha)) {
        throw new MindError(
          "CONFLICT",
          `Rejection reviewSha "${callerSha}" is stale (proposal content, bindings, or reason changed since preview)`,
          { reason: "review_stale" },
        );
      }

      // 4. Preserve ALL persisted bindings (or set aboutExplicitNone: true only when proposal truly has none)
      const verdictHasNoBindings =
        proposalObjectIds.length === 0 &&
        proposalResourceTags.length === 0 &&
        !proposalThingId;

      const verdictClosureCtx: AttachmentTxInternalContext = {
        [VERDICT_PROPOSAL_CLOSURE_PROOF]: Object.freeze({
          actorId: actor.id,
          orgId: proposal.orgId,
          sourceRealmId: proposal.realmId,
          proposalId: proposal.id,
          op: "reject",
        }),
        idempotentHit: false,
        semanticRetryPendingRows: [],
      };
      const closure = this.appendRecordSyncInternal(
        {
          actor,
          viewerRealmId: params.viewerRealmId,
          targetRealmId: proposal.realmId,
          thingId: proposalThingId,
          kind: "verdict",
          title: `Rejected proposal ${proposal.id}`,
          payload: {
            body: reason,
            proposalId: proposal.id,
            outcome: "rejected",
            reason,
            ...(callerSha !== null ? { reviewSha: computedReviewSha } : {}),
          },
          refs: [proposal.id],
          objectIds: proposalObjectIds,
          resourceTags: proposalResourceTags,
          aboutExplicitNone: verdictHasNoBindings,
          supersedesIds: [proposal.id],
          idempotencyKey: params.idempotencyKey,
          originSessionId: params.originSessionId,
          sensitivity: proposal.sensitivity,
          writeScope: params.writeScope,
          orgRuleAdmin: params.orgRuleAdmin,
          allowRedactedReingest: params.allowRedactedReingest,
        },
        verdictClosureCtx,
      );

      return {
        proposalId: proposal.id,
        closureId: closure.id,
        replayed: false,
        closure,
        ...(callerSha !== null ? { reviewSha: computedReviewSha } : {}),
      };
    });
  }

  // ---- Identity Anchors (Reusing records.kind = 'thing' + external_ref, no separate things table) ----

  async createThing(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    title: string;
    externalRef?: string | null;
    payload?: Record<string, unknown>;
    refs?: string[];
    objectIds?: string[];
    resourceTags?: string[];
    occurredAt?: string | null;
    originSessionId?: string | null;
    sensitivity?: Sensitivity;
    idempotencyKey?: string;
    dedupeByExternalRef?: boolean;
  }): Promise<LedgerRecord> {
    const extRef = params.externalRef?.trim() || null;
    if (params.dedupeByExternalRef && extRef) {
      const existing = this.findThingByExternalRef({
        actor: params.actor,
        viewerRealmId: params.viewerRealmId,
        externalRef: extRef,
      });
      if (existing) {
        return existing;
      }
    }
    return this.appendRecord({
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId: params.targetRealmId,
      kind: "thing",
      title: params.title,
      externalRef: extRef,
      payload: params.payload,
      refs: params.refs,
      objectIds: params.objectIds,
      resourceTags: params.resourceTags,
      occurredAt: params.occurredAt,
      originSessionId: params.originSessionId,
      sensitivity: params.sensitivity,
      idempotencyKey: params.idempotencyKey,
    });
  }

  findThingByExternalRef(params: {
    actor: Actor;
    viewerRealmId: string;
    externalRef: string;
    scopeCeiling?: AccessScope;
  }): LedgerRecord | null {
    const actor = validateActor(params.actor);
    const extRef = params.externalRef.trim();
    if (!extRef) return null;

    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) return null;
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

    const vis = createVisibilityHelpers({
      db: this.db,
      realms,
      mounts,
      actor,
      viewerRealmId: viewerRealm.id,
      scope,
      includeDescendantSeabed: false,
    });

    const matches = this.db.findRecordsByExternalRef(
      viewerRealm.orgId,
      extRef,
      scope.readableLedgerIds,
      ["secret"],
    );
    const found = matches.find(
      (r) =>
        r.kind === "thing" &&
        r.sensitivity !== "secret" &&
        r.redactedAt === null &&
        vis.canSeeRecord(r),
    );
    return found ? this.projectPublicRecord(vis.sanitizeRecord(found)) : null;
  }

  listThings(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmRef?: string;
    externalRef?: string;
    includeSuperseded?: boolean;
    limit?: number;
    offset?: number;
    scopeCeiling?: AccessScope;
  }): { items: LedgerRecord[]; total: number } {
    const actor = validateActor(params.actor);
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    if (!viewerRealm) {
      throw new MindError(
        "NOT_FOUND",
        `Realm not found: ${params.viewerRealmId}`,
      );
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

    let realmIds = scope.readableLedgerIds;
    if (params.targetRealmRef) {
      const target = resolveVisibleRealm({
        realms,
        orgId: viewerRealm.orgId,
        ref: params.targetRealmRef,
        scope,
      });
      realmIds = scope.readableLedgerIds.includes(target.id) ? [target.id] : [];
    }

    const vis = createVisibilityHelpers({
      db: this.db,
      realms,
      mounts,
      actor,
      viewerRealmId: viewerRealm.id,
      scope,
      ledgerRealmIds: realmIds,
      includeDescendantSeabed: false,
    });

    const res = this.db.listRecords({
      realmIds,
      kinds: ["thing"],
      externalRef: params.externalRef?.trim() || undefined,
      includeSuperseded: Boolean(params.includeSuperseded),
      excludeSensitivities: ["secret"],
      limit: params.limit ?? 50,
      offset: params.offset ?? 0,
    });

    return {
      items: res.items
        .filter((r) => r.sensitivity !== "secret" && vis.canSeeRecord(r))
        .map((r) => this.projectPublicRecord(vis.sanitizeRecord(r))),
      total: res.total,
    };
  }

  getSupersedeChain(params: {
    actor: Actor;
    viewerRealmId: string;
    recordId: string;
    scopeCeiling?: AccessScope;
  }): SupersedeChainResult {
    const actor = validateActor(params.actor);
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    const orgPolicy = this.getOrgPolicy(viewerRealm?.orgId);
    if (!viewerRealm) {
      throw new MindError(
        "NOT_FOUND",
        `Entry not found in visible scope: ${params.recordId}`,
      );
    }

    const baseScope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: params.viewerRealmId,
      orgPolicy,
      includeDescendantSeabed: false,
    });
    const effectiveScope = params.scopeCeiling
      ? intersectAccessScopes(baseScope, params.scopeCeiling)
      : baseScope;

    const vis = createVisibilityHelpers({
      db: this.db,
      realms,
      mounts,
      actor,
      viewerRealmId: params.viewerRealmId,
      scope: effectiveScope,
      includeDescendantSeabed: false,
    });

    const start = this.db.getRecord(params.recordId);
    if (!start || !vis.canSeeRecord(start)) {
      throw new MindError(
        "NOT_FOUND",
        `Entry not found in visible scope: ${params.recordId}`,
      );
    }

    const dag = vis.traverseSupersedeDag(start);
    return {
      ...dag,
      nodes: dag.nodes.map((n) => this.projectPublicRecord(n)),
    };
  }

  // ---- Full-Chain Redact (Human-Only Withdrawal + Blob Refcount + FTS Optimize + WAL Checkpoint) ----

  redact(params: RedactInput): RedactResult {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can redact entries (actor "${actor.id}" is "${actor.kind}")`,
      );
    }
    const entryId = params.entryId?.trim();
    if (!entryId) {
      throw new MindError("INVALID_INPUT", "entryId is required for redact");
    }
    const reason = params.reason?.trim() || null;

    const txResult = this.db.transaction(() => {
      const rec = this.db.getRecord(entryId);
      const sea = rec ? null : this.db.getSeabedEntry(entryId);
      if (!rec && !sea) {
        throw new MindError("NOT_FOUND", `Entry not found: ${entryId}`);
      }

      const entityType: "record" | "seabed" = rec ? "record" : "seabed";
      const realmId = rec ? rec.realmId : sea!.realmId;
      const realm = this.db.getRealm(realmId);
      const orgId = (rec ? rec.orgId : sea!.orgId) || realm?.orgId || "";

      if (params.viewerRealmId) {
        const viewerRealm = this.db.getRealm(params.viewerRealmId);
        if (!viewerRealm || viewerRealm.orgId !== orgId) {
          throw new MindError("NOT_FOUND", `Entry not found: ${entryId}`);
        }
      }

      // P1-2: Caller-scoped visible citing-record echo (strictly before wiping target row;
      // omitted completely unless caller supplied all three trusted visibility fields; zero hidden count).
      const referencingRecords: ReferencingRecord[] = [];
      if (
        params.visibleLedgerRealmIds &&
        params.canSeeRecord &&
        params.resolveRealmPath
      ) {
        const candidates = this.db.findRecordsReferencingEntry({
          orgId,
          targetId: entryId,
          ledgerRealmIds: Array.from(params.visibleLedgerRealmIds),
          includeSuperseded: true,
          excludeSensitivities: ["secret"],
        });
        for (const citing of candidates) {
          if (citing.id === entryId) continue;
          if (!params.canSeeRecord(citing)) continue;
          referencingRecords.push({
            id: citing.id,
            kind: citing.kind,
            ...(citing.extKind ? { extKind: citing.extKind } : {}),
            title: citing.title,
            status:
              citing.status === "superseded"
                ? "superseded"
                : citing.status === "retired"
                  ? "retired"
                  : "active",
            realmPath: params.resolveRealmPath(citing.realmId),
            occurredAt: citing.occurredAt,
          });
        }
      }

      const now = new Date().toISOString();
      const residualLocations: string[] = [];
      let blobToDelete: string | null = null;

      // Compute canonical content hashes before wiping content
      let sourceRef: string;
      const contentHashes = new Set<string>();
      let blobSha256: string | null = null;

      // Collect non-redacted entry attachment hashes under domain-separated `att:<sha256>` keys
      // so non-attachment hash checks (e.g. `/v1/import/verify`) can never probe redacted attachments.
      const activeEntryAttachments = this.db.listEntryBlobsByEntryId(
        entryId,
        false,
      );
      for (const att of activeEntryAttachments) {
        if (att.sha256) {
          contentHashes.add(attachmentBlocklistKey(att.sha256));
        }
      }

      if (rec) {
        sourceRef =
          (rec.sourceRef ? normalizeRefValue(rec.sourceRef) : "") ||
          (typeof rec.payload.sourceRef === "string"
            ? normalizeRefValue(rec.payload.sourceRef)
            : "") ||
          `record://${rec.id}`;
        contentHashes.add(computeRecordContentSha256(rec.title, rec.payload));
        if (
          typeof rec.payload.contentSha256 === "string" &&
          PURE_SHA256_HEX_RE.test(rec.payload.contentSha256.trim())
        ) {
          contentHashes.add(rec.payload.contentSha256.trim());
        }
        this.db.redactRecordRow({
          id: rec.id,
          redactedAt: now,
          redactedBy: actor.id,
          redactedReason: reason,
        });
      } else {
        const s = sea!;
        blobSha256 = s.blobSha256;
        sourceRef =
          (s.sourceRef ? normalizeRefValue(s.sourceRef) : "") ||
          `seabed://${s.id}`;
        if (s.blobSha256) {
          contentHashes.add(s.blobSha256);
        }
        if (
          typeof s.metadata.contentSha256 === "string" &&
          PURE_SHA256_HEX_RE.test(s.metadata.contentSha256.trim())
        ) {
          contentHashes.add(s.metadata.contentSha256.trim());
        }
        if (s.text.trim()) {
          contentHashes.add(computeSeabedContentSha256(s.text));
        }
        this.db.redactSeabedRow({
          id: s.id,
          redactedAt: now,
          redactedBy: actor.id,
          redactedReason: reason,
        });
      }

      // Remove target from FTS5, sqlite-vec, vec_pending, entry_objects, resource_tags, entry_blobs, and sanitize change_log suffixes
      this.db.deleteFtsItem(entryId);
      this.db.deleteVectorItem(entryId);
      this.db.deleteEntryObjectsByEntry(entryId);
      this.db.deleteResourceTagsByEntry(entryId);
      this.db.redactChangeLogForEntry(entryId);

      const redactedAttachments = this.db.redactEntryBlobsForEntry(entryId, now);
      const pendingDeleteMap = new Map<
        string,
        { attId: string; storageKey: string }
      >();
      for (const att of redactedAttachments) {
        if (att.purgedAt === null) {
          pendingDeleteMap.set(att.id, {
            attId: att.id,
            storageKey: att.storageKey,
          });
        }
      }
      for (const att of this.db.listEntryBlobsByEntryId(entryId, true)) {
        if (att.redactedAt !== null && att.purgedAt === null) {
          pendingDeleteMap.set(att.id, {
            attId: att.id,
            storageKey: att.storageKey,
          });
        }
      }
      const pendingDeleteAttachmentKeys = Array.from(pendingDeleteMap.values());

      // Clear state_label & state_evidence_id on inactive objects citing this evidence record
      // (preserves state='inactive' and state_since; never resurrects to active)
      const clearedObjects = this.db.clearObjectStateEvidenceByEntry(entryId);
      const clearedObjectIds: string[] = [];
      for (const clearedObj of clearedObjects) {
        clearedObjectIds.push(clearedObj.id);
        this.db.appendChangeLog({
          orgId: clearedObj.orgId,
          realmId: clearedObj.realmId,
          entityType: "object",
          entityId: clearedObj.id,
          op: "object_evidence_redacted",
          actorId: actor.id,
          createdAt: now,
        });
      }

      // Cascade retraction transitively to every distillation citing this entryId,
      // its drive:// sourceRef (both pinned `@vN` and unpinned base URI), or any retracted nested distillation
      const parsedDriveRef = parseDriveSourceRef(sourceRef);
      const initialRetractSources = new Set<string>([entryId]);
      if (parsedDriveRef) {
        initialRetractSources.add(sourceRef);
        if (
          !parsedDriveRef.invalidVersion &&
          parsedDriveRef.version !== undefined
        ) {
          initialRetractSources.add(
            `drive://${parsedDriveRef.realmId}/${parsedDriveRef.relPath}`,
          );
        }
      }
      const retractedDistillationIds: string[] = [];
      const retractedDistIdSet = new Set<string>();
      const retractQueue: string[] = Array.from(initialRetractSources);
      while (retractQueue.length > 0) {
        const currentSourceId = retractQueue.shift()!;
        const affectedDists = this.db.findDistillationsBySourceId(currentSourceId);
        for (const dist of affectedDists) {
          if (retractedDistIdSet.has(dist.id)) continue;
          retractedDistIdSet.add(dist.id);
          const cleanedHardFacts = stripIdFromHardFacts(
            dist.hardFacts,
            currentSourceId,
          ) as Record<string, unknown>;
          this.db.redactDistillationRow({
            id: dist.id,
            hardFacts: cleanedHardFacts,
          });
          this.db.deleteFtsItem(dist.id);
          this.db.deleteVectorItem(dist.id);
          retractedDistillationIds.push(dist.id);
          retractQueue.push(dist.id);
        }
      }

      // Blob reference count check across seabed_entries and drive_files
      // (actual disk deletion happens AFTER transaction COMMIT so a rollback never orphans DB refs).
      // Global refcount decides deletion; residual display strictly filters drive paths to visible realms.
      const residualSet = new Set<string>();
      const visibleDriveRealmIds =
        params.visibleDriveRealmIds ?? new Set<string>([realmId]);
      let hiddenDriveRefs = 0;
      const seenDriveKeys = new Set<string>();
      const addDriveResidual = (df: DriveFileMeta) => {
        const key = `${df.realmId}/${df.relPath}@v${df.version}`;
        if (seenDriveKeys.has(key)) return;
        seenDriveKeys.add(key);
        if (visibleDriveRealmIds.has(df.realmId)) {
          residualSet.add(`drive://${key}`);
        } else {
          hiddenDriveRefs += 1;
        }
      };

      if (blobSha256) {
        const refs = this.db.countBlobReferences(blobSha256);
        for (const df of refs.driveFiles) {
          addDriveResidual(df);
        }
        if (refs.seabedCount === 0 && refs.driveFiles.length === 0) {
          blobToDelete = blobSha256;
        }
      }

      // Also inspect sourceRef if it points to a live drive file (exact rawRelPath first for `@v` filenames)
      if (parsedDriveRef) {
        const df =
          this.db.getDriveFileMeta(
            parsedDriveRef.realmId,
            parsedDriveRef.rawRelPath,
          ) ??
          (!parsedDriveRef.invalidVersion
            ? this.db.getDriveFileMeta(
                parsedDriveRef.realmId,
                parsedDriveRef.relPath,
              )
            : null);
        if (df) {
          addDriveResidual(df);
        }
      }
      if (hiddenDriveRefs > 0) {
        residualSet.add(`drive://(+${hiddenDriveRefs} outside visible scope)`);
      }
      residualLocations.push(...Array.from(residualSet).sort());

      // Record exact (org_id, source_ref, content_sha256) entries in redacted_blocklist
      for (const contentSha256 of contentHashes) {
        this.db.insertRedactedBlocklist({
          orgId,
          sourceRef,
          contentSha256,
          reason,
          redactedAt: now,
        });
      }

      // Record redact op in change_log
      this.db.appendChangeLog({
        orgId,
        realmId,
        entityType,
        entityId: entryId,
        op: "redact",
        actorId: actor.id,
        createdAt: now,
      });

      return {
        entryId,
        entityType,
        orgId,
        realmId,
        redactedAt: now,
        redactedBy: actor.id,
        reason,
        retractedDistillationIds,
        clearedObjectIds,
        blobToDelete,
        blocklistRecorded: true,
        residualLocations,
        ...(pendingDeleteAttachmentKeys.length > 0
          ? { pendingDeleteAttachmentKeys }
          : {}),
        ...(referencingRecords.length > 0 ? { referencingRecords } : {}),
      };
    });

    // Post-commit: unlink unreferenced blob from disk only after SQLite COMMIT succeeded
    let deletedBlobSha256: string | null = null;
    if (txResult.blobToDelete && this.blobs.delete(txResult.blobToDelete)) {
      deletedBlobSha256 = txResult.blobToDelete;
    }

    // Post-commit: optimize FTS5 b-trees and truncate WAL
    const walCheckpoint = this.db.optimizeFtsAndCheckpoint();

    const { blobToDelete: _ignored, ...publicResult } = txResult;
    return {
      ...publicResult,
      deletedBlobSha256,
      walCheckpoint,
    };
  }

  // ---- MindRealm Shared Drive (Local + Immutable Blob Mirror, Experimental) ----

  async writeDriveFile(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    relPath: string;
    content: string;
    expectedVersion?: number;
    message?: string;
    /** Explicit human-only override to allow writing content matching redacted_blocklist */
    allowRedactedReingest?: boolean;
  }): Promise<{ meta: DriveFileMeta; commitId?: string; artifactId: string }> {
    const targetRealmId = params.targetRealmId ?? params.viewerRealmId;
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    const orgPolicy = this.getOrgPolicy(viewerRealm?.orgId);

    assertAccess({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId,
      assetKind: "drive",
      required: "write",
      orgPolicy,
    });

    const targetRealm = realms.find((r) => r.id === targetRealmId)!;
    const allowRedacted =
      params.allowRedactedReingest === true && params.actor.kind === "human";
    if (!allowRedacted) {
      const fileSha = computeFileContentSha256(params.content);
      if (this.db.isContentShaBlocked(targetRealm.orgId, fileSha)) {
        throw new MindError("ACCESS_DENIED", REDACTED_CONTENT_BLOCKED_MSG, {
          reason: "redacted_blocklist",
          try: REDACTED_CONTENT_TRY_HINT,
        });
      }
    }

    // Normalize Drive relative paths to Unicode NFC so macOS NFD inputs and NFC lookups never split.
    const canonicalRelPath = normalizeSafeRelPath(params.relPath).normalize(
      "NFC",
    );

    // Write via DrivePort (LocalFs) with optimistic conflict detection
    const res = await this.drive.writeFile({
      realmId: targetRealmId,
      relPath: canonicalRelPath,
      content: params.content,
      authorId: params.actor.id,
      expectedVersion: params.expectedVersion,
      message: params.message,
    });

    // Mirror committed snapshot into immutable BlobPort + SQLite metadata
    // so the entire drive survives a working-tree loss/reset.
    const blob = this.blobs.put(params.content);
    const meta: DriveFileMeta = {
      ...res.meta,
      relPath: normalizeSafeRelPath(res.meta.relPath).normalize("NFC"),
      sha256: blob.sha256,
    };
    this.db.upsertDriveFileMeta(meta);

    const artifact = await this.captureSeabed({
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId,
      kind: "artifact",
      text: `Updated drive file ${meta.relPath} (v${meta.version})${params.message ? `: ${params.message}` : ""}`,
      blobContent: params.content,
      sourceRef: `drive://${targetRealmId}/${meta.relPath}@v${meta.version}`,
      metadata: {
        relPath: meta.relPath,
        version: meta.version,
        sha256: meta.sha256,
        commitId: res.commitId ?? null,
      },
      allowRedactedReingest: params.allowRedactedReingest,
    });

    return { meta, commitId: res.commitId, artifactId: artifact.id };
  }

  async readDriveFile(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    relPath: string;
    scopeCeiling?: AccessScope;
  }): Promise<DriveFileContent | null> {
    const targetRealmId = params.targetRealmId ?? params.viewerRealmId;
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    const orgPolicy = this.getOrgPolicy(viewerRealm?.orgId);

    assertAccess({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId,
      assetKind: "drive",
      required: "read",
      orgPolicy,
    });

    if (
      params.scopeCeiling &&
      !params.scopeCeiling.readableDriveIds.includes(targetRealmId)
    ) {
      throw new MindError(
        "ACCESS_DENIED",
        `Read access denied for drive in realm "${targetRealmId}" outside bound scope.`,
      );
    }

    return this.drive.readFile(targetRealmId, params.relPath);
  }

  async listDriveFiles(params: {
    actor: Actor;
    viewerRealmId: string;
    targetRealmId?: string;
    scopeCeiling?: AccessScope;
  }): Promise<DriveFileMeta[]> {
    const targetRealmId = params.targetRealmId ?? params.viewerRealmId;
    const realms = this.db.listRealms();
    const mounts = this.db.listMounts();
    const viewerRealm = realms.find((r) => r.id === params.viewerRealmId);
    const orgPolicy = this.getOrgPolicy(viewerRealm?.orgId);

    assertAccess({
      realms,
      mounts,
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId,
      assetKind: "drive",
      required: "read",
      orgPolicy,
    });

    if (
      params.scopeCeiling &&
      !params.scopeCeiling.readableDriveIds.includes(targetRealmId)
    ) {
      throw new MindError(
        "ACCESS_DENIED",
        `Read access denied for drive in realm "${targetRealmId}" outside bound scope.`,
      );
    }

    return this.drive.listFiles(targetRealmId);
  }

  /**
   * Human-only reversible archival/unarchival of seabed entries matching an explicit
   * provenance selector (`ids`, `sourceRefPrefix`, or `sourceRefPattern`).
   * Bare-date-only bulk archiving is strictly refused.
   */
  archiveSeabedEntries(params: {
    actor: Actor;
    orgId: string;
    action?: "archive" | "unarchive";
    ids?: string[];
    sourceRefPrefix?: string;
    sourceRefPattern?: string;
    kind?: SeabedKind;
    realmId?: string;
    createdBefore?: string;
    occurredBefore?: string;
    reason?: string;
    dryRun?: boolean;
  }): ArchiveSeabedEntriesResult {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can archive or unarchive seabed entries (actor "${actor.id}" is "${actor.kind}")`,
        {
          try: "meru-mind admin archive-seabed --source-ref-prefix <prefix> --dry-run --as-human",
        },
      );
    }
    const org = this.db.getOrg(params.orgId);
    if (!org) {
      throw new MindError("NOT_FOUND", `Organization not found: ${params.orgId}`);
    }
    const action = params.action ?? "archive";
    if (action !== "archive" && action !== "unarchive") {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid archive action "${String(action)}": expected "archive" or "unarchive"`,
      );
    }
    if (params.kind !== undefined && !VALID_SEABED_KINDS.has(params.kind)) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid seabed kind "${String(params.kind)}". Allowed: message, artifact, evidence, signal`,
      );
    }
    if (params.realmId) {
      const realm = this.db.getRealm(params.realmId);
      if (!realm || realm.orgId !== org.id) {
        throw new MindError("NOT_FOUND", `Realm not found: ${params.realmId}`);
      }
    }
    const reason = (params.reason ?? "").trim() || `${action} seabed entries`;
    return this.db.archiveSeabedEntries({
      orgId: org.id,
      action,
      ids: params.ids,
      sourceRefPrefix: params.sourceRefPrefix,
      sourceRefPattern: params.sourceRefPattern,
      kind: params.kind,
      realmId: params.realmId,
      createdBefore: params.createdBefore,
      occurredBefore: params.occurredBefore,
      reason,
      dryRun: Boolean(params.dryRun),
      actorId: actor.id,
    });
  }

  /**
   * Human-only atomic, content-hash CAS-guarded, reversible batch reclassification of
   * non-rule record kinds (`records.kind` + `fts_docs.kind`), validating post-batch
   * supersede-edge compatibility across all affected neighbors.
   */
  reclassifyRecords(params: {
    actor: Actor;
    orgId: string;
    items: ReclassifyManifestItem[];
    dryRun?: boolean;
  }): ReclassifyRecordsResult & { idempotentReplay?: boolean } {
    const actor = validateActor(params.actor);
    if (actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can reclassify records (actor "${actor.id}" is "${actor.kind}")`,
        {
          try: "meru-mind admin reclassify --manifest <file.jsonl> --dry-run --as-human",
        },
      );
    }
    const org = this.db.getOrg(params.orgId);
    if (!org) {
      throw new MindError("NOT_FOUND", `Organization not found: ${params.orgId}`);
    }
    if (!Array.isArray(params.items) || params.items.length === 0) {
      throw new MindError(
        "INVALID_INPUT",
        "Reclassify manifest must contain at least one entry",
      );
    }

    const seenIds = new Set<string>();
    const normalizedItems: ReclassifyManifestItem[] = [];
    for (let idx = 0; idx < params.items.length; idx++) {
      const raw = params.items[idx];
      if (!raw || typeof raw !== "object") {
        throw new MindError(
          "INVALID_INPUT",
          `Invalid manifest entry at line ${idx + 1}: expected JSON object`,
        );
      }
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      const expectedKind =
        typeof raw.expectedKind === "string"
          ? (raw.expectedKind.trim().toLowerCase() as RecordKind)
          : ("" as RecordKind);
      const targetKind =
        typeof raw.targetKind === "string"
          ? (raw.targetKind.trim().toLowerCase() as RecordKind)
          : ("" as RecordKind);
      const expectedContentHash =
        typeof raw.expectedContentHash === "string"
          ? raw.expectedContentHash.trim().toLowerCase()
          : "";
      const reason = typeof raw.reason === "string" ? raw.reason.trim() : "";

      if (!id) {
        throw new MindError(
          "INVALID_INPUT",
          `Manifest line ${idx + 1} is missing a valid "id"`,
        );
      }
      if (seenIds.has(id)) {
        throw new MindError(
          "INVALID_INPUT",
          `Duplicate record id "${id}" in reclassify manifest (line ${idx + 1})`,
        );
      }
      seenIds.add(id);

      if (!EVERYDAY_WRITABLE_RECORD_KINDS_SET.has(expectedKind)) {
        throw new MindError(
          "INVALID_INPUT",
          `Manifest line ${idx + 1} ("${id}"): expectedKind "${String(raw.expectedKind)}" is not a reclassifiable non-rule kind (rules and thing records cannot be reclassified)`,
        );
      }
      if (!EVERYDAY_WRITABLE_RECORD_KINDS_SET.has(targetKind)) {
        throw new MindError(
          "INVALID_INPUT",
          `Manifest line ${idx + 1} ("${id}"): targetKind "${String(raw.targetKind)}" is not a reclassifiable non-rule kind (rules cannot be reclassified; thing records cannot be reclassified)`,
        );
      }
      if (expectedKind === targetKind) {
        throw new MindError(
          "INVALID_INPUT",
          `Manifest line ${idx + 1} ("${id}"): targetKind "${targetKind}" must differ from expectedKind`,
        );
      }
      if (!expectedContentHash) {
        throw new MindError(
          "INVALID_INPUT",
          `Manifest line ${idx + 1} ("${id}") is missing "expectedContentHash"`,
        );
      }
      if (!reason) {
        throw new MindError(
          "INVALID_INPUT",
          `Manifest line ${idx + 1} ("${id}") is missing a non-empty "reason"`,
        );
      }
      let undoBatchHash: string | undefined;
      if (raw.undoBatchHash !== undefined) {
        if (typeof raw.undoBatchHash !== "string") {
          throw new MindError(
            "INVALID_INPUT",
            `Manifest line ${idx + 1} ("${id}"): "undoBatchHash" must be a string`,
          );
        }
        const trimmedUndoHash = raw.undoBatchHash.trim().toLowerCase();
        if (trimmedUndoHash) {
          undoBatchHash = trimmedUndoHash;
        }
      }
      let appliesWhen: string | null | undefined;
      if (raw.appliesWhen !== undefined) {
        if (raw.appliesWhen !== null && typeof raw.appliesWhen !== "string") {
          throw new MindError(
            "INVALID_INPUT",
            `Manifest line ${idx + 1} ("${id}"): "appliesWhen" must be a string or null`,
          );
        }
        if (!undoBatchHash && targetKind !== "decision" && raw.appliesWhen !== null) {
          throw new MindError(
            "INVALID_INPUT",
            `Manifest line ${idx + 1} ("${id}"): only targetKind="decision" accepts a non-null "appliesWhen"`,
          );
        }
        appliesWhen = raw.appliesWhen;
      }
      normalizedItems.push({
        id,
        expectedKind,
        expectedContentHash,
        targetKind,
        reason,
        ...(appliesWhen !== undefined ? { appliesWhen } : {}),
        ...(undoBatchHash ? { undoBatchHash } : {}),
      });
    }

    const dryRun = Boolean(params.dryRun);
    const manifestHash = crypto
      .createHash("sha256")
      .update(JSON.stringify({ orgId: org.id, items: normalizedItems }))
      .digest("hex");

    const runBody = (): ReclassifyRecordsResult & {
      idempotentReplay?: boolean;
    } => {
      if (!dryRun) {
        const storedReceipt =
          this.db.getReclassifyBatchReceipt<ReclassifyRecordsResult>(
            manifestHash,
          );
        if (storedReceipt?.invalidatedByRedaction === true) {
          throw new MindError(
            "CONFLICT",
            "Reclassify batch receipt was invalidated by a subsequent redaction and cannot be replayed.",
            { reason: "reclassify_receipt_invalidated" },
          );
        }
        if (
          storedReceipt &&
          !storedReceipt.invalidatedByRedaction &&
          Array.isArray(storedReceipt.changes) &&
          storedReceipt.changes.length === normalizedItems.length
        ) {
          const allMatchCommittedPostState = storedReceipt.changes.every(
            (change, i) => {
              const item = normalizedItems[i]!;
              if (change.id !== item.id || change.toKind !== item.targetKind) {
                return false;
              }
              const rec = this.db.getRecord(item.id);
              if (
                !rec ||
                rec.orgId !== org.id ||
                rec.redactedAt !== null ||
                rec.status === "retracted"
              ) {
                return false;
              }
              if (rec.kind !== item.targetKind) {
                return false;
              }
              if (
                computeRecordContentSha256(rec.title, rec.payload) !==
                item.expectedContentHash
              ) {
                return false;
              }
              const expectedPostAppliesWhen =
                change.toAppliesWhen !== undefined
                  ? (change.toAppliesWhen ?? null)
                  : null;
              return (rec.appliesWhen ?? null) === expectedPostAppliesWhen;
            },
          );
          if (allMatchCommittedPostState) {
            return { ...storedReceipt, idempotentReplay: true };
          }
        }
      }

      const plannedKindById = new Map<string, RecordKind>();
      for (const item of normalizedItems) {
        plannedKindById.set(item.id, item.targetKind);
      }

      const orgRealms = this.db.listRealms(org.id);

      const loaded: Array<{
        item: ReclassifyManifestItem;
        rec: LedgerRecord;
        contentHash: string;
        nextAppliesWhen: string | null;
      }> = [];

      for (const item of normalizedItems) {
        const rec = this.db.getRecord(item.id);
        if (!rec || rec.orgId !== org.id) {
          throw new MindError("NOT_FOUND", `Record not found: ${item.id}`);
        }
        const archivedRealm = findEffectiveArchivedRealm(orgRealms, rec.realmId);
        if (archivedRealm) {
          throw new MindError(
            "CONFLICT",
            `Cannot reclassify record "${rec.id}" in archived realm "${archivedRealm.path}".`,
            {
              reason: "realm_archived",
              realmId: rec.realmId,
              archivedRealmId: archivedRealm.id,
              recordId: rec.id,
              try: `meru-mind realm unarchive ${archivedRealm.path} --as-human`,
            },
          );
        }
        if (rec.redactedAt !== null || rec.status === "retracted") {
          throw new MindError(
            "CONFLICT",
            `Record "${rec.id}" is redacted/retracted and cannot be reclassified`,
          );
        }
        if (rec.kind !== item.expectedKind) {
          throw new MindError(
            "CONFLICT",
            `Record "${rec.id}" kind mismatch: expected "${item.expectedKind}", found "${rec.kind}"`,
            { reason: "kind_mismatch", recordId: rec.id },
          );
        }
        const actualHash = computeRecordContentSha256(rec.title, rec.payload);
        if (actualHash !== item.expectedContentHash) {
          throw new MindError(
            "CONFLICT",
            `Record "${rec.id}" content hash mismatch (CAS check failed): expected ${item.expectedContentHash}, actual ${actualHash}`,
            { reason: "content_hash_mismatch", recordId: rec.id },
          );
        }
        let matchedUndoChange: ReclassifyRecordChange | undefined;
        if (
          typeof item.undoBatchHash === "string" &&
          item.undoBatchHash.length > 0
        ) {
          const prevBatch =
            this.db.findReclassifyBatchReceiptByHash<ReclassifyRecordsResult>(
              item.undoBatchHash,
            );
          if (
            !prevBatch ||
            prevBatch.invalidatedByRedaction === true ||
            !Array.isArray(prevBatch.changes)
          ) {
            throw new MindError(
              "CONFLICT",
              `Undo batch receipt "${item.undoBatchHash}" for record "${rec.id}" is missing or invalidated by redaction`,
              {
                reason: "undo_receipt_invalid",
                recordId: rec.id,
                undoBatchHash: item.undoBatchHash,
              },
            );
          }
          matchedUndoChange = prevBatch.changes.find(
            (c) =>
              c.id === item.id &&
              c.fromKind === item.targetKind &&
              c.toKind === item.expectedKind &&
              c.realmId === rec.realmId &&
              c.contentHash === actualHash &&
              c.redacted !== true,
          );
          if (!matchedUndoChange) {
            throw new MindError(
              "CONFLICT",
              `Undo manifest item for record "${rec.id}" does not match committed reverse transition in batch "${item.undoBatchHash}"`,
              {
                reason: "undo_mismatch",
                recordId: rec.id,
                undoBatchHash: item.undoBatchHash,
              },
            );
          }
          if ((rec.appliesWhen ?? null) !== (matchedUndoChange.toAppliesWhen ?? null)) {
            throw new MindError(
              "CONFLICT",
              `Record "${rec.id}" appliesWhen has changed since undo batch "${item.undoBatchHash}" was committed (stale undo rejected)`,
              {
                reason: "undo_stale_applies_when",
                recordId: rec.id,
                undoBatchHash: item.undoBatchHash,
              },
            );
          }
        }
        let nextAppliesWhen: string | null = null;
        if (matchedUndoChange) {
          const originalAppliesWhen = matchedUndoChange.fromAppliesWhen ?? null;
          if (item.appliesWhen !== undefined) {
            if (item.appliesWhen !== originalAppliesWhen) {
              throw new MindError(
                "CONFLICT",
                `Undo manifest item for record "${rec.id}" supplied appliesWhen that differs from original receipt value in batch "${item.undoBatchHash}"`,
                {
                  reason: "undo_applies_when_mismatch",
                  recordId: rec.id,
                  undoBatchHash: item.undoBatchHash,
                },
              );
            }
          }
          nextAppliesWhen =
            item.targetKind === "decision" ? originalAppliesWhen : null;
        } else if (item.targetKind === "decision") {
          const candidateAppliesWhen =
            item.appliesWhen !== undefined ? item.appliesWhen : rec.appliesWhen;
          nextAppliesWhen = validateAppliesWhen(
            candidateAppliesWhen,
            rec.title,
            { becauseRef: rec.refs[0] },
          );
        } else {
          nextAppliesWhen = null;
        }
        if (nextAppliesWhen !== null) {
          assertNoAccidentalSecret({
            texts: [nextAppliesWhen],
            sensitivity: rec.sensitivity,
            surfaceHint:
              "Remove the credential value from appliesWhen before reclassifying",
          });
        }
        if (item.targetKind === "receipt") {
          const linkedObjIds = this.db.listObjectIdsForEntry(rec.id, org.id);
          const linkedResourceTags = this.db.listResourceTagsForEntry(
            rec.id,
            org.id,
          );
          const hasValidThingAnchor = (() => {
            const tid =
              typeof rec.thingId === "string" ? rec.thingId.trim() : "";
            if (!tid) return false;
            const thingRec = this.db.getRecord(tid);
            return Boolean(
              thingRec &&
                thingRec.kind === "thing" &&
                thingRec.orgId === org.id &&
                thingRec.redactedAt === null &&
                thingRec.status !== "retracted" &&
                thingRec.sensitivity !== "secret",
            );
          })();
          const hasAnchor =
            rec.refs.some((r) => typeof r === "string" && r.trim().length > 0) ||
            linkedObjIds.length > 0 ||
            linkedResourceTags.length > 0 ||
            hasValidThingAnchor;
          if (!hasAnchor) {
            throw new MindError(
              "INVALID_INPUT",
              `Record "${rec.id}" cannot be reclassified to kind=receipt without at least one --because ref or --about object/tag anchor`,
              {
                reason: "receipt_anchor_required",
                recordId: rec.id,
              },
            );
          }
        }
        loaded.push({ item, rec, contentHash: actualHash, nextAppliesWhen });
      }

      const postKind = (r: LedgerRecord): RecordKind =>
        plannedKindById.get(r.id) ?? r.kind;

      for (const { item, rec } of loaded) {
        const predIds =
          rec.supersedesIds && rec.supersedesIds.length > 0
            ? rec.supersedesIds
            : rec.supersedesId
              ? [rec.supersedesId]
              : [];
        for (const predId of predIds) {
          const pred = this.db.getRecord(predId);
          if (
            !pred ||
            pred.orgId !== org.id ||
            pred.redactedAt !== null ||
            pred.status === "retracted"
          ) {
            continue;
          }
          const nextRecKind = postKind(rec);
          const nextPredKind = postKind(pred);
          if (!isAllowedSupersedeKind(nextRecKind, nextPredKind)) {
            throw new MindError(
              "CONFLICT",
              `Reclassifying "${rec.id}" (${rec.kind} -> ${item.targetKind}) breaks supersede edge ${rec.id} -> ${pred.id} ("${nextRecKind}" cannot supersede "${nextPredKind}")`,
              {
                reason: "supersede_edge_incompatible",
                recordId: rec.id,
                neighborId: pred.id,
              },
            );
          }
        }

        const neighborIds = new Set<string>(
          this.db.listRecordSupersedeNeighborIds(org.id, rec.id),
        );
        if (rec.supersededById) {
          neighborIds.add(rec.supersededById);
        }
        for (const nId of neighborIds) {
          const neighbor = this.db.getRecord(nId);
          if (
            !neighbor ||
            neighbor.orgId !== org.id ||
            neighbor.redactedAt !== null ||
            neighbor.status === "retracted"
          ) {
            continue;
          }
          const neighborSupersedesRec =
            neighbor.supersedesIds.includes(rec.id) ||
            neighbor.supersedesId === rec.id ||
            rec.supersededById === neighbor.id;
          if (!neighborSupersedesRec) continue;
          const nextSuccKind = postKind(neighbor);
          const nextRecKind = postKind(rec);
          if (!isAllowedSupersedeKind(nextSuccKind, nextRecKind)) {
            throw new MindError(
              "CONFLICT",
              `Reclassifying "${rec.id}" (${rec.kind} -> ${item.targetKind}) breaks supersede edge ${neighbor.id} -> ${rec.id} ("${nextSuccKind}" cannot supersede "${nextRecKind}")`,
              {
                reason: "supersede_edge_incompatible",
                recordId: rec.id,
                neighborId: neighbor.id,
              },
            );
          }
        }
      }

      const now = new Date().toISOString();
      const changes: ReclassifyRecordChange[] = [];
      const undoManifest: ReclassifyManifestItem[] = [];

      for (const { item, rec, contentHash, nextAppliesWhen } of loaded) {
        if (!dryRun) {
          const ok = this.db.reclassifyRecordKind({
            id: rec.id,
            orgId: org.id,
            expectedKind: item.expectedKind,
            targetKind: item.targetKind,
            appliesWhen: nextAppliesWhen,
          });
          if (!ok) {
            throw new MindError(
              "CONFLICT",
              `Concurrent reclassify conflict on record "${rec.id}"`,
            );
          }
          this.db.appendChangeLog({
            orgId: org.id,
            realmId: rec.realmId,
            entityType: "record",
            entityId: rec.id,
            op: "reclassify",
            assetClass: "ledger",
            actorId: actor.id,
            createdAt: now,
          });
        }
        changes.push({
          id: rec.id,
          realmId: rec.realmId,
          fromKind: item.expectedKind,
          toKind: item.targetKind,
          contentHash,
          reason: item.reason,
          fromAppliesWhen: rec.appliesWhen ?? null,
          toAppliesWhen: nextAppliesWhen,
        });
        undoManifest.push({
          id: rec.id,
          expectedKind: item.targetKind,
          expectedContentHash: contentHash,
          targetKind: item.expectedKind,
          reason: `undo: ${item.reason}`,
          ...(item.expectedKind === "decision" && rec.appliesWhen
            ? { appliesWhen: rec.appliesWhen }
            : {}),
          undoBatchHash: manifestHash,
        });
      }

      const result: ReclassifyRecordsResult = {
        dryRun,
        totalRequested: normalizedItems.length,
        changedCount: dryRun ? 0 : changes.length,
        changes,
        undoManifest,
      };
      if (!dryRun) {
        this.db.saveReclassifyBatchReceipt(manifestHash, result);
      }
      return result;
    };

    return dryRun
      ? this.db.readTransaction(runBody)
      : this.db.transaction(runBody);
  }
}
