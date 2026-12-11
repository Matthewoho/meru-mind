import {
  parseRuleSubtypeValue,
  validateRuleWriteContentPure,
  type RuleGuidanceKind,
  type RuleSubtype,
} from "../rule-semantics.js";
import { MindError, type Sensitivity } from "../types.js";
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

export function computeRuleApprovalReviewSha(
  input: RuleApprovalReviewShaInput,
): string {
  return computePayloadHash({
    v: 2,
    ...buildRuleApprovalReviewShaBasePayload(input),
    verdictBody: input.verdictBody ?? "",
  });
}

export function normalizeReviewShaPrefix(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!REVIEW_SHA_PREFIX_RE.test(trimmed)) return null;
  return trimmed;
}
