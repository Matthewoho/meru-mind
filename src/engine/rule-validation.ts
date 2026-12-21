import {
  parseRuleSubtypeValue,
  validateRuleWriteContentPure,
  type RuleGuidanceKind,
  type RuleSubtype,
} from "../rule-semantics.js";
import {
  MindError,
  type AuthKind,
  type RuleBindingMode,
  type Sensitivity,
} from "../types.js";
import { computePayloadHash } from "./content-hash.js";

export const REVIEW_SHA_PREFIX_RE = /^[0-9a-f]{12,64}$/i;

export function assertNoNulByte(value: string, fieldName: string): void {
  if (value.includes("\u0000")) {
    throw new MindError(
      "INVALID_INPUT",
      `${fieldName} cannot contain NUL (\\u0000) bytes`,
      { reason: "nul_byte_disallowed", field: fieldName },
    );
  }
}

export function parseOptionalRuleSubtype(raw: unknown): RuleSubtype | undefined {
  const res = parseRuleSubtypeValue(raw);
  if (!res.ok) {
    throw new MindError("INVALID_INPUT", res.message, {
      try: 'Omit "subtype" for a binding rule, or pass "subtype": "methodology"',
    });
  }
  return res.subtype;
}

export interface ValidatedRuleWriteContent {
  title: string;
  body: string;
  titleCodePoints: number;
  bodyCodePoints: number;
  warnings: string[];
}

export function assertValidRuleWriteContent(params: {
  title: string;
  body: string;
  subtype?: RuleSubtype;
  sensitivity?: Sensitivity;
}): ValidatedRuleWriteContent {
  assertNoNulByte(params.title, "title");
  assertNoNulByte(params.body, "body");
  const res = validateRuleWriteContentPure({
    title: params.title,
    body: params.body,
    subtype: params.subtype,
    sensitivity: params.sensitivity,
  });
  if (!res.ok) {
    throw new MindError("INVALID_INPUT", res.message, {
      reason: res.reason,
      ...(res.tryHint ? { try: res.tryHint } : {}),
    });
  }
  return {
    title: res.title,
    body: res.body,
    titleCodePoints: res.titleCodePoints,
    bodyCodePoints: res.bodyCodePoints,
    warnings: res.warnings,
  };
}

export interface RuleHeadBindingDigest {
  id: string;
  objectIds: string[];
  resourceTags: string[];
  thingId: string | null;
}

export interface RuleApprovalReviewShaInput {
  orgId: string;
  proposalId: string;
  proposalRealmId: string;
  proposalContentHash: string;
  proposalTitle: string;
  proposalObjectIds: string[];
  proposalResourceTags: string[];
  proposalThingId: string | null;
  targetRealmId: string;
  subtype: RuleGuidanceKind;
  title: string;
  body: string;
  sensitivity: Sensitivity;
  supersedesIds: string[];
  oldHeadHashes: Array<{ id: string; contentHash: string }>;
  reclassify: boolean;
  reviewedAttachments: Array<{ id: string; sha256: string }>;
  verdictBody?: string;
  /** v0.9.11 optional binding-mode override & old-head binding integrity fields */
  bindingMode?: RuleBindingMode;
  effectiveObjectIds?: string[];
  effectiveResourceTags?: string[];
  effectiveThingId?: string | null;
  oldHeadBindings?: RuleHeadBindingDigest[];
  expectedHead?: string | null;
}

function normalizeOldHeadBindings(
  bindings: RuleHeadBindingDigest[],
): RuleHeadBindingDigest[] {
  return [...bindings]
    .map((b) => ({
      id: b.id,
      objectIds: Array.from(new Set(b.objectIds)).sort(),
      resourceTags: Array.from(new Set(b.resourceTags)).sort(),
      thingId: b.thingId ?? null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function buildRuleApprovalReviewShaBasePayload(
  input: Omit<RuleApprovalReviewShaInput, "verdictBody">,
) {
  return {
    orgId: input.orgId,
    proposalId: input.proposalId,
    proposalRealmId: input.proposalRealmId,
    proposalContentHash: input.proposalContentHash,
    proposalTitle: input.proposalTitle,
    proposalObjectIds: Array.from(new Set(input.proposalObjectIds)).sort(),
    proposalResourceTags: Array.from(new Set(input.proposalResourceTags)).sort(),
    proposalThingId: input.proposalThingId,
    targetRealmId: input.targetRealmId,
    subtype: input.subtype,
    title: input.title,
    body: input.body,
    sensitivity: input.sensitivity,
    supersedesIds: Array.from(new Set(input.supersedesIds)).sort(),
    oldHeadHashes: [...input.oldHeadHashes]
      .map((h) => ({ id: h.id, contentHash: h.contentHash }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    reclassify: Boolean(input.reclassify),
    reviewedAttachments: [...input.reviewedAttachments]
      .map((a) => ({ id: a.id, sha256: a.sha256 }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  };
}

/**
 * Legacy v1 approval review SHA (HEAD~2 / pre-verdictBody signing, retained strictly for
 * backward-compatible idempotent replay of already-committed v1 approvals).
 */
export function computeRuleApprovalReviewShaV1(
  input: Omit<RuleApprovalReviewShaInput, "verdictBody">,
): string {
  return computePayloadHash({
    v: 1,
    ...buildRuleApprovalReviewShaBasePayload(input),
  });
}

/**
 * Legacy v1+verdictBody approval review SHA (HEAD^ / R2 format that included `verdictBody`
 * under `v: 1`, retained strictly for backward-compatible idempotent replay of already-committed
 * approvals from that format).
 */
export function computeRuleApprovalReviewShaV1WithVerdictBody(
  input: RuleApprovalReviewShaInput,
): string {
  return computePayloadHash({
    v: 1,
    ...buildRuleApprovalReviewShaBasePayload(input),
    verdictBody: input.verdictBody ?? "",
  });
}

/**
 * Legacy v2 approval review SHA (v0.9.5-v0.9.10 format signing `verdictBody` without
 * v0.9.11 `bindingMode`/`oldHeadBindings`/`expectedHead` extensions).
 * Retained for backward-compatible idempotent replay of pre-v0.9.11 committed approvals
 * and used directly whenever none of the v0.9.11 extensions alter the approval intent.
 */
export function computeRuleApprovalReviewShaV2(
  input: RuleApprovalReviewShaInput,
): string {
  return computePayloadHash({
    v: 2,
    ...buildRuleApprovalReviewShaBasePayload(input),
    verdictBody: input.verdictBody ?? "",
  });
}

export function computeRuleApprovalReviewSha(
  input: RuleApprovalReviewShaInput,
): string {
  const hasBindingOverride =
    input.bindingMode !== undefined && input.bindingMode !== "preserve";
  const hasOldHeadBindings =
    Array.isArray(input.oldHeadBindings) && input.oldHeadBindings.length > 0;
  const hasExpectedHead = input.expectedHead !== undefined;

  if (!hasBindingOverride && !hasOldHeadBindings && !hasExpectedHead) {
    return computeRuleApprovalReviewShaV2(input);
  }

  return computePayloadHash({
    v: 3,
    ...buildRuleApprovalReviewShaBasePayload(input),
    verdictBody: input.verdictBody ?? "",
    bindingMode: input.bindingMode ?? "preserve",
    effectiveObjectIds: Array.from(
      new Set(input.effectiveObjectIds ?? input.proposalObjectIds),
    ).sort(),
    effectiveResourceTags: Array.from(
      new Set(input.effectiveResourceTags ?? input.proposalResourceTags),
    ).sort(),
    effectiveThingId:
      input.effectiveThingId !== undefined
        ? input.effectiveThingId
        : input.proposalThingId,
    oldHeadBindings: normalizeOldHeadBindings(input.oldHeadBindings ?? []),
    ...(input.expectedHead !== undefined
      ? { expectedHead: input.expectedHead }
      : {}),
  });
}

export interface RuleAddReviewShaInput {
  orgId: string;
  targetRealmId: string;
  subtype: RuleGuidanceKind;
  title: string;
  body: string;
  sensitivity: Sensitivity;
  bindingMode: RuleBindingMode;
  effectiveObjectIds: string[];
  effectiveResourceTags: string[];
  effectiveThingId: string | null;
  refs: string[];
  supersedesIds: string[];
  oldHeadHashes: Array<{ id: string; contentHash: string }>;
  oldHeadBindings: RuleHeadBindingDigest[];
  reclassify: boolean;
  expectedHead: string | null;
  occurredAt?: string | null;
}

export function computeRuleAddReviewSha(input: RuleAddReviewShaInput): string {
  const occurredAtKey =
    input.occurredAt === undefined
      ? "omitted"
      : input.occurredAt === null
        ? "null"
        : `iso:${input.occurredAt}`;
  return computePayloadHash({
    v: 1,
    op: "rule_add",
    orgId: input.orgId,
    targetRealmId: input.targetRealmId,
    subtype: input.subtype,
    title: input.title,
    body: input.body,
    sensitivity: input.sensitivity,
    bindingMode: input.bindingMode,
    effectiveObjectIds: Array.from(new Set(input.effectiveObjectIds)).sort(),
    effectiveResourceTags: Array.from(
      new Set(input.effectiveResourceTags),
    ).sort(),
    effectiveThingId: input.effectiveThingId ?? null,
    refs: Array.from(new Set(input.refs)).sort(),
    supersedesIds: Array.from(new Set(input.supersedesIds)).sort(),
    oldHeadHashes: [...input.oldHeadHashes]
      .map((h) => ({ id: h.id, contentHash: h.contentHash }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    oldHeadBindings: normalizeOldHeadBindings(input.oldHeadBindings),
    reclassify: Boolean(input.reclassify),
    expectedHead: input.expectedHead ?? null,
    occurredAtKey,
  });
}

export interface RuleRejectReviewShaInput {
  orgId: string;
  proposalId: string;
  proposalRealmId: string;
  proposalContentHash: string;
  proposalTitle: string;
  proposalObjectIds: string[];
  proposalResourceTags: string[];
  proposalThingId: string | null;
  reason: string;
}

export function computeRuleRejectReviewSha(
  input: RuleRejectReviewShaInput,
): string {
  return computePayloadHash({
    v: 1,
    op: "rule_reject",
    orgId: input.orgId,
    proposalId: input.proposalId,
    proposalRealmId: input.proposalRealmId,
    proposalContentHash: input.proposalContentHash,
    proposalTitle: input.proposalTitle,
    proposalObjectIds: Array.from(new Set(input.proposalObjectIds)).sort(),
    proposalResourceTags: Array.from(new Set(input.proposalResourceTags)).sort(),
    proposalThingId: input.proposalThingId ?? null,
    reason: input.reason,
  });
}

export function deriveRuleGovernanceIdempotencyKey(
  op: "rule_add" | "rule_approve" | "rule_reject",
  reviewSha: string,
): string {
  return `${op}:${reviewSha.slice(0, 32).toLowerCase()}`;
}

export function normalizeReviewShaPrefix(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!REVIEW_SHA_PREFIX_RE.test(trimmed)) return null;
  return trimmed;
}

/**
 * Shared Browser Studio Cookie preview -> commit guard enforced across ALL 3
 * rule-governance endpoints (`add`, `approve`, `reject`) at both HTTP and
 * `LocalMindSurface` boundaries BEFORE any target/proposal resolution.
 */
export function assertCookieRulePreviewCommitGuard(params: {
  authKind: AuthKind;
  mode: unknown;
  reviewSha: unknown;
  cliHint?: string;
}): void {
  if (params.authKind !== "cookie") return;
  const details = {
    reason: "rule_preview_required",
    ...(params.cliHint ? { try: params.cliHint } : {}),
  };
  if (params.mode !== "preview" && params.mode !== "commit") {
    throw new MindError(
      "INVALID_INPUT",
      "Browser Studio rule mutations require explicit preview -> commit mode.",
      details,
    );
  }
  if (
    params.mode === "commit" &&
    normalizeReviewShaPrefix(params.reviewSha) === null
  ) {
    throw new MindError(
      "INVALID_INPUT",
      "Browser Studio rule commit requires a valid reviewSha from preview.",
      details,
    );
  }
}
