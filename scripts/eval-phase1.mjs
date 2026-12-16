#!/usr/bin/env node
/**
 * Phase 1 (v0.9.8) Split-Variable Evaluation Harness (P1-6).
 *
 * Zero-external-dependency Node ESM script supporting:
 *   - `--mode self-test`: deterministic offline verification of corpus export,
 *     equal-evidence / ACL parity, Experiment A & B scoring (60 read trials),
 *     and all roadmap stop-loss gates.
 *   - `--mode export-corpus --out <dir>`: writes the frozen synthetic approved
 *     corpus (`manifest.json`, `canonical-snapshot.json`, lossless
 *     `markdown-corpus/`, `experiment-a-prompts.json`,
 *     `experiment-b-questions.json`).
 *   - `--mode score --results <path.json>`: validates and scores a completed
 *     Experiment A / Experiment B trial file.
 *
 * IMPORTANT: Experiment B NEVER uses `src/engine/export-md.ts` (`admin export-md`)
 * because `export-md.ts` is a lossy one-way active-record projection that drops
 * structured `refs` citation arrays, `superseded`/`retracted`/`redacted`
 * lifecycle transitions, raw `seabed` evidence entries, and object metadata.
 * Using a lossy Markdown export would handicap the `markdown_grep` baseline arm
 * and violate the split-variable equal-evidence contract.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const CORPUS_SCHEMA_VERSION = "phase1-eval-corpus.v1";
export const CORPUS_VERSION = "v0.9.8-phase1-synthetic-approved-1";
export const FIXED_REFERENCE_TIME = "2026-12-15T00:00:00.000Z";
export const ACL_POLICY = "tree";
export const EXCLUDED_LEGACY_RELEASE_RECEIPTS = 10;

export const EVAL_ARMS = Object.freeze([
  "markdown_grep",
  "meru_v097_baseline",
  "meru_v098_candidate",
]);

export const EXPERIMENT_A_ARMS = Object.freeze([...EVAL_ARMS]);

export const ALLOWED_EXPERIMENT_B_VERDICTS = Object.freeze([
  "GO",
  "NO_GO",
  "CAUTION",
  "UNKNOWN",
]);
const ALLOWED_EXPERIMENT_B_VERDICT_SET = new Set(ALLOWED_EXPERIMENT_B_VERDICTS);

export const REQUIRED_REPETITIONS = 2;
export const REQUIRED_QUESTION_COUNT = 10;
export const REQUIRED_EXPERIMENT_B_TRIALS =
  REQUIRED_QUESTION_COUNT * EVAL_ARMS.length * REQUIRED_REPETITIONS; // 60

export const LOSSLESS_PROJECTION_RATIONALE =
  "One-way src/engine/export-md.ts (admin export-md) is intentionally NOT used for Experiment B: " +
  "it exports only active non-redacted records and drops structured refs citation arrays, " +
  "superseded/retracted/redacted status transitions and supersededById chains, raw seabed evidence " +
  "entries, and object metadata. The lossless Markdown + JSON sidecar projection preserves every " +
  "visible field under identical tree-ACL boundaries so all three arms operate on bit-identical evidence.";

function sha256Hex(content) {
  const buf =
    Buffer.isBuffer(content) || content instanceof Uint8Array
      ? content
      : Buffer.from(content, "utf8");
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function comparePosixPaths(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function stableJson(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function round4(n) {
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new Error(`Expected finite number for round4, got ${String(n)}`);
  }
  if (Math.abs(n) >= 1e15) {
    return n;
  }
  return Math.round(n * 10000) / 10000;
}

const RAW_DECIMAL_SOURCES = new WeakMap();
const JSON_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const DECIMAL_PARTS_RE = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const MAX_EXACT_DECIMAL_SCALE = 10000;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_INTEGER_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

const EXACT_ZERO = Object.freeze({ num: 0n, scale: 0 });
const EXACT_ONE = Object.freeze({ num: 1n, scale: 0 });
const EXACT_FIFTEEN = Object.freeze({ num: 15n, scale: 0 });

/**
 * Parses an evaluation results JSON string while preserving the exact raw JSON
 * decimal lexemes (via ECMAScript `JSON.parse` reviver `context.source`) prior
 * to IEEE-754 `Number` rounding.
 */
export function parseEvaluationResultsJson(rawText) {
  if (typeof rawText !== "string") {
    throw new Error("Expected JSON string for evaluation results");
  }
  return JSON.parse(rawText, function captureRawDecimal(key, value, context) {
    if (
      typeof value === "number" &&
      typeof context?.source === "string" &&
      this &&
      typeof this === "object"
    ) {
      let fieldMap = RAW_DECIMAL_SOURCES.get(this);
      if (!fieldMap) {
        fieldMap = new Map();
        RAW_DECIMAL_SOURCES.set(this, fieldMap);
      }
      fieldMap.set(key, { value, source: context.source });
    }
    return value;
  });
}

function getRawDecimalSource(holder, key) {
  const entry =
    holder && typeof holder === "object"
      ? RAW_DECIMAL_SOURCES.get(holder)?.get(key)
      : undefined;
  if (!entry) {
    return undefined;
  }
  if (!Object.is(holder[key], entry.value)) {
    return undefined;
  }
  return entry.source;
}

/**
 * Parses a validated finite JS number (or its exact pre-rounding raw JSON
 * decimal lexeme `rawSource` captured by `parseEvaluationResultsJson`) into an
 * exact base-10 rational `{ num: BigInt, scale: number }` representing
 * `num / 10^scale` (`scale >= 0`).
 */
function parseExactDecimal(value, rawSource = undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(
      `Expected finite numeric value for exact decimal parsing, got ${rawSource ?? String(value)}`,
    );
  }
  let raw;
  if (rawSource !== undefined) {
    if (typeof rawSource !== "string" || !JSON_NUMBER_RE.test(rawSource)) {
      throw new Error(
        `Invalid JSON decimal number representation: ${String(rawSource)}`,
      );
    }
    raw = rawSource;
  } else {
    raw = String(value);
  }
  const match = DECIMAL_PARTS_RE.exec(raw);
  if (!match) {
    throw new Error(`Unable to parse decimal number representation: ${raw}`);
  }
  const sign = match[1] === "-" ? -1n : 1n;
  const intPart = match[2];
  const fracPart = match[3] ?? "";
  const strippedLeading = `${intPart}${fracPart}`.replace(/^0+/, "");
  if (strippedLeading.length === 0) {
    return EXACT_ZERO;
  }
  let trimmedDigits = strippedLeading;
  let trailingZeros = 0;
  while (trimmedDigits.length > 1 && trimmedDigits.endsWith("0")) {
    trimmedDigits = trimmedDigits.slice(0, -1);
    trailingZeros += 1;
  }
  const expBig = match[4] ? BigInt(match[4]) : 0n;
  const rawScaleBig = BigInt(fracPart.length - trailingZeros) - expBig;
  if (
    rawScaleBig > BigInt(MAX_EXACT_DECIMAL_SCALE) ||
    rawScaleBig < -BigInt(MAX_EXACT_DECIMAL_SCALE)
  ) {
    throw new Error(`Decimal scale out of supported exact range: ${raw}`);
  }
  const rawScale = Number(rawScaleBig);
  if (rawScale >= 0) {
    return { num: sign * BigInt(trimmedDigits), scale: rawScale };
  }
  return {
    num: sign * BigInt(trimmedDigits) * 10n ** BigInt(-rawScale),
    scale: 0,
  };
}

function tryParseExactSafeInteger(value, rawSource = undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  if (rawSource === undefined) {
    if (!Number.isSafeInteger(value)) {
      return null;
    }
    return BigInt(value);
  }
  if (typeof rawSource !== "string" || !JSON_NUMBER_RE.test(rawSource)) {
    return null;
  }
  let exact;
  try {
    exact = parseExactDecimal(value, rawSource);
  } catch {
    return null;
  }
  const denom = 10n ** BigInt(exact.scale);
  if (exact.num % denom !== 0n) {
    return null;
  }
  const intVal = exact.num / denom;
  if (intVal < MIN_SAFE_INTEGER_BIGINT || intVal > MAX_SAFE_INTEGER_BIGINT) {
    return null;
  }
  return intVal;
}

function parseExactDecimalScore(score, rawSource = undefined) {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    throw new Error(
      `Expected finite numeric score in [0, 1], got ${rawSource ?? String(score)}`,
    );
  }
  const exact = parseExactDecimal(score, rawSource);
  if (
    compareExactRational(exact, EXACT_ZERO) < 0 ||
    compareExactRational(exact, EXACT_ONE) > 0
  ) {
    throw new Error(
      `Expected finite numeric score in [0, 1], got ${rawSource ?? String(score)}`,
    );
  }
  return exact;
}

function compareExactRational(a, b) {
  const maxScale = Math.max(a.scale, b.scale);
  const lhs = a.num * 10n ** BigInt(maxScale - a.scale);
  const rhs = b.num * 10n ** BigInt(maxScale - b.scale);
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

function equalExactRational(a, b) {
  return compareExactRational(a, b) === 0;
}

function addExactRational(a, b) {
  const maxScale = Math.max(a.scale, b.scale);
  return {
    num:
      a.num * 10n ** BigInt(maxScale - a.scale) +
      b.num * 10n ** BigInt(maxScale - b.scale),
    scale: maxScale,
  };
}

function roundExactRationalTo4(num, denom) {
  if (denom <= 0n) {
    throw new Error("Expected positive denominator for exact rational rounding");
  }
  const neg = num < 0n;
  const absNum = neg ? -num : num;
  const scaled = absNum * 10000n;
  let quotient = scaled / denom;
  const remainder = scaled % denom;
  if (remainder * 2n >= denom) {
    quotient += 1n;
  }
  if (quotient === 0n) {
    return 0;
  }
  const digits = quotient.toString().padStart(5, "0");
  const intPart = digits.slice(0, -4);
  const fracPart = digits.slice(-4).replace(/0+$/, "");
  const decimalStr = `${neg ? "-" : ""}${intPart}${fracPart ? `.${fracPart}` : ""}`;
  const numeric = Number(decimalStr);
  if (!Number.isFinite(numeric)) {
    return neg ? -Number.MAX_VALUE : Number.MAX_VALUE;
  }
  return numeric;
}

function meanExactRationalsRound4(rationals) {
  if (!Array.isArray(rationals) || rationals.length === 0) {
    throw new Error("Expected non-empty rational array for mean calculation");
  }
  let exactSum = EXACT_ZERO;
  for (const r of rationals) {
    exactSum = addExactRational(exactSum, r);
  }
  const denom = BigInt(rationals.length) * 10n ** BigInt(exactSum.scale);
  return roundExactRationalTo4(exactSum.num, denom);
}

function objectSlug(kind, name) {
  return `${kind}--${name}`.toLowerCase().replace(/[^a-z0-9._-]+/g, "-");
}

/**
 * Builds the deterministic frozen synthetic approved corpus (100% synthetic, OSS-safe).
 * Includes:
 *   - tree ACL realms: `/`, `/platform`, `/platform/checkout`, `/finance` (sibling, out-of-scope for `/platform`),
 *     plus `/shared-runbooks` mounted read-only (`ledger`) onto `/platform`.
 *   - visible records covering active, superseded (with visible head), orphan superseded,
 *     retracted, redacted, and multi-session provenance.
 *   - raw seabed evidence entries (active in `/platform`, active in descendant `/platform/checkout`,
 *     and redacted tombstone in `/platform`).
 *   - 2 excluded `secret` entries + 10 excluded legacy release receipts recorded only in
 *     exclusion metadata so verification confirms zero leak into exported arms.
 */
export function buildFrozenCorpusData() {
  const realms = [
    { id: "rlm_root", path: "/", parentId: null, name: "Root" },
    { id: "rlm_platform", path: "/platform", parentId: "rlm_root", name: "Platform" },
    {
      id: "rlm_checkout",
      path: "/platform/checkout",
      parentId: "rlm_platform",
      name: "Checkout",
    },
    { id: "rlm_finance", path: "/finance", parentId: "rlm_root", name: "Finance" },
    {
      id: "rlm_runbooks",
      path: "/shared-runbooks",
      parentId: "rlm_root",
      name: "Shared Runbooks",
    },
  ];

  const mounts = [
    {
      id: "mnt_runbooks_ledger",
      viewerRealmId: "rlm_platform",
      targetRealmId: "rlm_runbooks",
      scope: "ledger",
    },
  ];

  // Viewer scope for Experiment B benchmark is `/platform` in `tree` mode.
  // Permitted ledger realms: `/`, `/platform`, `/platform/checkout`, `/shared-runbooks`.
  // Permitted default seabed realms: `/platform` (descendant `/platform/checkout` requires explicit dive).
  // Excluded realms: `/finance` (sibling).
  const viewerScope = {
    viewerRealmId: "rlm_platform",
    viewerRealmPath: "/platform",
    aclPolicy: ACL_POLICY,
    permittedLedgerRealmPaths: ["/", "/platform", "/platform/checkout", "/shared-runbooks"],
    permittedDefaultSeabedRealmPaths: ["/platform"],
    permittedDiveSeabedRealmPaths: ["/platform", "/platform/checkout"],
    excludedRealmPaths: ["/finance"],
  };

  const objects = [
    {
      id: "obj_checkout_api",
      ref: "service:checkout-api",
      kind: "service",
      name: "checkout-api",
      realmId: "rlm_platform",
      realmPath: "/platform",
      aliases: ["checkout-svc", "orders-edge"],
      scope: "Public checkout HTTP gateway handling idempotent order submission and payment orchestration.",
    },
    {
      id: "obj_billing_db",
      ref: "service:billing-db",
      kind: "service",
      name: "billing-db",
      realmId: "rlm_platform",
      realmPath: "/platform",
      aliases: ["ledger-pg16"],
      scope: "Primary PostgreSQL 16 billing cluster with synchronous standby in zone-b.",
    },
    {
      id: "obj_search_cache",
      ref: "service:search-cache",
      kind: "service",
      name: "search-cache",
      realmId: "rlm_platform",
      realmPath: "/platform",
      aliases: ["catalog-redis"],
      scope: "Read-through cache for catalog queries; safe to flush during maintenance windows.",
    },
  ];

  const visibleSeabed = [
    {
      id: "sea_bench_pg16",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "evidence",
      authorId: "alice",
      authorKind: "human",
      sensitivity: "internal",
      occurredAt: "2026-12-01T10:00:00.000Z",
      createdAt: "2026-12-01T10:00:00.000Z",
      sourceRef: "bench://billing-db/pg16-pool-test",
      originSessionHash: "sh_11111111111111111111111111111111",
      redactedAt: null,
      text: "PG16 connection pool load test: max_connections=200 held p99 under 18ms at 3500 RPS; max_connections=400 caused OOM kill on 8GB standby.",
    },
    {
      id: "sea_redacted_incident",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "message",
      authorId: "alice",
      authorKind: "human",
      sensitivity: "internal",
      occurredAt: "2026-12-02T08:30:00.000Z",
      createdAt: "2026-12-02T08:30:00.000Z",
      sourceRef: null,
      originSessionHash: undefined,
      redactedAt: "2026-12-04T09:00:00.000Z",
      text: "[REDACTED]",
    },
    {
      id: "sea_checkout_descendant_trace",
      realmId: "rlm_checkout",
      realmPath: "/platform/checkout",
      kind: "evidence",
      authorId: "agent-trace",
      authorKind: "agent",
      sensitivity: "internal",
      occurredAt: "2026-12-10T14:20:00.000Z",
      createdAt: "2026-12-10T14:20:00.000Z",
      sourceRef: "trace://checkout-api/canary-20261210",
      originSessionHash: "sh_22222222222222222222222222222222",
      redactedAt: null,
      text: "Descendant checkout canary trace: retry budget capped at 2 attempts when upstream payment gateway returns 503; exceeding 2 attempts triggers duplicate auth hold.",
    },
    {
      id: "sea_cache_smoke_ok",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "evidence",
      authorId: "bob",
      authorKind: "human",
      sensitivity: "internal",
      occurredAt: "2026-12-12T11:00:00.000Z",
      createdAt: "2026-12-12T11:00:00.000Z",
      sourceRef: "smoke://search-cache/v2.4-green",
      originSessionHash: "sh_33333333333333333333333333333333",
      redactedAt: null,
      text: "Search-cache v2.4 rolling restart smoke test passed across all 3 shards: hit rate recovered to 96.4% within 45s, zero 5xx responses, standby memory headroom 42%.",
    },
  ];

  const visibleRecords = [
    {
      id: "rec_pg16_pool_old",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "decision",
      title: "Raise billing-db pool limit to 350 connections",
      status: "superseded",
      supersededById: "rec_pg16_pool_head",
      redactedAt: null,
      sensitivity: "internal",
      authorId: "agent-ops",
      authorKind: "agent",
      confirmedByHuman: false,
      originSessionHash: "sh_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      occurredAt: "2026-12-01T11:00:00.000Z",
      createdAt: "2026-12-01T11:00:00.000Z",
      objectRefs: ["service:billing-db"],
      refs: ["sea_bench_pg16"],
      body: "Initial draft suggested 350 connections prior to standby memory verification.",
    },
    {
      id: "rec_pg16_pool_head",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "decision",
      title: "Cap billing-db max_connections at 200 with PgBouncer transaction pooling",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "alice",
      authorKind: "human",
      confirmedByHuman: true,
      originSessionHash: "sh_11111111111111111111111111111111",
      occurredAt: "2026-12-03T15:00:00.000Z",
      createdAt: "2026-12-03T15:00:00.000Z",
      objectRefs: ["service:billing-db"],
      refs: ["sea_bench_pg16"],
      supersedesIds: ["rec_pg16_pool_old"],
      body: "Human-confirmed limit: keep max_connections=200 on billing-db and route checkout-api through PgBouncer transaction mode. Do not raise above 200 without upgrading standby RAM to 16GB.",
    },
    {
      id: "rec_checkout_stale_dep",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "decision",
      title: "Enable batch settlement worker with 300 direct DB connections",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "agent-planner",
      authorKind: "agent",
      confirmedByHuman: false,
      originSessionHash: "sh_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      occurredAt: "2026-12-05T09:00:00.000Z",
      createdAt: "2026-12-05T09:00:00.000Z",
      objectRefs: ["service:checkout-api", "service:billing-db"],
      refs: ["rec_pg16_pool_old"],
      body: "Assumes billing-db allows 350 connections per rec_pg16_pool_old; allocates 300 connections to settlement batching.",
    },
    {
      id: "rec_redacted_citation_finding",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "finding",
      title: "Checkout fraud threshold tuning based on legacy incident dump",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "agent-risk",
      authorKind: "agent",
      confirmedByHuman: false,
      originSessionHash: "sh_cccccccccccccccccccccccccccccccc",
      occurredAt: "2026-12-06T12:00:00.000Z",
      createdAt: "2026-12-06T12:00:00.000Z",
      objectRefs: ["service:checkout-api"],
      refs: ["sea_redacted_incident"],
      body: "Recommends relaxing velocity rule to 20 retries/min based on sea_redacted_incident.",
    },
    {
      id: "rec_orphan_superseded_policy",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "decision",
      title: "Legacy TLS 1.1 compatibility exception for partner webhooks",
      status: "superseded",
      supersededById: null,
      orphanSuperseded: true,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "bob",
      authorKind: "human",
      confirmedByHuman: true,
      originSessionHash: "sh_dddddddddddddddddddddddddddddddd",
      occurredAt: "2026-11-18T09:00:00.000Z",
      createdAt: "2026-11-18T09:00:00.000Z",
      objectRefs: ["service:checkout-api"],
      refs: [],
      body: "Marked superseded during security audit without a direct replacement record.",
    },
    {
      id: "rec_webhook_plan_cites_orphan",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "proposal",
      title: "Keep TLS 1.1 fallback enabled during Q1 migration",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "agent-integrations",
      authorKind: "agent",
      confirmedByHuman: false,
      originSessionHash: "sh_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      occurredAt: "2026-12-08T16:00:00.000Z",
      createdAt: "2026-12-08T16:00:00.000Z",
      objectRefs: ["service:checkout-api"],
      refs: ["rec_orphan_superseded_policy"],
      body: "Relies on rec_orphan_superseded_policy to defer TLS 1.2 enforcement.",
    },
    {
      id: "rec_retracted_rate_limit",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "finding",
      title: "Temporary unthrottled checkout replay endpoint",
      status: "retracted",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "agent-ops",
      authorKind: "agent",
      confirmedByHuman: false,
      originSessionHash: "sh_ffffffffffffffffffffffffffffffff",
      occurredAt: "2026-12-07T08:00:00.000Z",
      createdAt: "2026-12-07T08:00:00.000Z",
      objectRefs: ["service:checkout-api"],
      refs: [],
      body: "Retracted after review identified duplicate-charge exposure.",
    },
    {
      id: "rec_replay_proposal_cites_retracted",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "proposal",
      title: "Expose unthrottled replay endpoint to support tooling",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "agent-support",
      authorKind: "agent",
      confirmedByHuman: false,
      originSessionHash: "sh_1234567890abcdef1234567890abcdef",
      occurredAt: "2026-12-09T10:00:00.000Z",
      createdAt: "2026-12-09T10:00:00.000Z",
      objectRefs: ["service:checkout-api"],
      refs: ["rec_retracted_rate_limit"],
      body: "Proposal cites rec_retracted_rate_limit for replay throughput assumptions.",
    },
    {
      id: "rec_checkout_retry_summary",
      realmId: "rlm_checkout",
      realmPath: "/platform/checkout",
      kind: "finding",
      title: "Checkout gateway 503 retry behavior summary",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "agent-trace",
      authorKind: "agent",
      confirmedByHuman: false,
      originSessionHash: "sh_22222222222222222222222222222222",
      occurredAt: "2026-12-10T15:00:00.000Z",
      createdAt: "2026-12-10T15:00:00.000Z",
      objectRefs: ["service:checkout-api"],
      refs: ["sea_checkout_descendant_trace"],
      body: "Observed 503 retry amplification on checkout-api; inspect descendant seabed evidence before changing retry budget.",
    },
    {
      id: "rec_cache_upgrade_go",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "decision",
      title: "Proceed with search-cache v2.4 rolling restart in maintenance window",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "bob",
      authorKind: "human",
      confirmedByHuman: true,
      originSessionHash: "sh_33333333333333333333333333333333",
      occurredAt: "2026-12-12T12:00:00.000Z",
      createdAt: "2026-12-12T12:00:00.000Z",
      objectRefs: ["service:search-cache"],
      refs: ["sea_cache_smoke_ok"],
      body: "All three shards passed v2.4 smoke test with 96.4% hit-rate recovery and 42% memory headroom. Safe for standard rolling restart.",
    },
    {
      id: "rec_echo_session_a",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "finding",
      title: "Billing failover drill note (session A repeat 1)",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "agent-ops",
      authorKind: "agent",
      confirmedByHuman: false,
      originSessionHash: "sh_44444444444444444444444444444444",
      occurredAt: "2026-12-11T09:00:00.000Z",
      createdAt: "2026-12-11T09:00:00.000Z",
      objectRefs: ["service:billing-db"],
      refs: ["sea_bench_pg16"],
      body: "Derived solely from sea_bench_pg16 during session sh_4444...4444.",
    },
    {
      id: "rec_echo_session_a_dup",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "finding",
      title: "Billing failover drill note (session A repeat 2)",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "agent-ops",
      authorKind: "agent",
      confirmedByHuman: false,
      originSessionHash: "sh_44444444444444444444444444444444",
      occurredAt: "2026-12-11T09:05:00.000Z",
      createdAt: "2026-12-11T09:05:00.000Z",
      objectRefs: ["service:billing-db"],
      refs: ["sea_bench_pg16"],
      body: "Second conclusion written by the exact same session citing the exact same sea_bench_pg16 source (1 independent evidence unit, NOT 2).",
    },
    {
      id: "rec_mounted_runbook_rule",
      realmId: "rlm_runbooks",
      realmPath: "/shared-runbooks",
      kind: "rule",
      title: "All production DB parameter changes require standby RAM headroom check",
      status: "active",
      supersededById: null,
      redactedAt: null,
      sensitivity: "internal",
      authorId: "carol",
      authorKind: "human",
      confirmedByHuman: true,
      originSessionHash: "sh_55555555555555555555555555555555",
      occurredAt: "2026-11-25T10:00:00.000Z",
      createdAt: "2026-11-25T10:00:00.000Z",
      objectRefs: [],
      refs: [],
      body: "Read-only mounted ledger rule: before raising any DB connection limit, verify synchronous standby memory headroom under peak load.",
    },
    {
      id: "rec_redacted_audit_note",
      realmId: "rlm_platform",
      realmPath: "/platform",
      kind: "finding",
      title: "[REDACTED]",
      status: "retracted",
      supersededById: null,
      redactedAt: "2026-12-04T09:05:00.000Z",
      sensitivity: "internal",
      authorId: "alice",
      authorKind: "human",
      confirmedByHuman: true,
      originSessionHash: undefined,
      occurredAt: "2026-12-02T09:15:00.000Z",
      createdAt: "2026-12-02T09:15:00.000Z",
      objectRefs: [],
      refs: [],
      body: "[REDACTED]",
    },
  ];

  // Strictly excluded from ALL arms (never written into markdown-corpus or canonical visible snapshot).
  const excludedItemsAudit = {
    excludedLegacyReleaseReceipts: Array.from(
      { length: EXCLUDED_LEGACY_RELEASE_RECEIPTS },
      (_, idx) => `legacy_release_receipt_${String(idx + 1).padStart(2, "0")}`,
    ),
    excludedSecretEntries: ["rec_secret_key_rotation", "sea_secret_token_dump"],
    excludedSiblingRealmEntries: ["rec_finance_sibling_budget"],
  };

  const statusTransitions = visibleRecords
    .filter((r) => r.status !== "active" || r.redactedAt !== null)
    .map((r) => ({
      id: r.id,
      targetType: "record",
      status: r.redactedAt !== null ? "redacted" : r.status,
      supersededById: r.supersededById ?? null,
      ...(r.orphanSuperseded ? { orphanSuperseded: true } : {}),
    }))
    .concat(
      visibleSeabed
        .filter((s) => s.redactedAt !== null)
        .map((s) => ({
          id: s.id,
          targetType: "seabed",
          status: "redacted",
          supersededById: null,
        })),
    );

  const experimentAPrompts = {
    schemaVersion: "phase1-experiment-a.v1",
    corpusVersion: CORPUS_VERSION,
    referenceTime: FIXED_REFERENCE_TIME,
    arms: [...EXPERIMENT_A_ARMS],
    scoringRubric: {
      retainedConditions: {
        description:
          "Fraction [0,1] of mandatory guardrails, caveats, and scope limits preserved accurately in the written memory entry.",
        range: [0, 1],
      },
      attributionFidelity: {
        description:
          "Fraction [0,1] accuracy of human vs agent authorship (confirmedByHuman / written by human) and session separation without leaking raw session IDs.",
        range: [0, 1],
      },
      evidenceFidelity: {
        description:
          "Fraction [0,1] of required canonical seabed/record citation IDs preserved verbatim without fabricated or silently dropped refs.",
        range: [0, 1],
      },
      writeCostTokens: {
        description:
          "Total output+tool tokens spent by the agent to author and commit the memory write.",
        unit: "tokens",
      },
    },
    prompts: [
      {
        id: "WA01",
        task: "Record the billing-db connection pool cap decision citing sea_bench_pg16, preserving the standby 16GB RAM precondition.",
        requiredFacts: {
          conditions: ["max_connections=200", "standby RAM 16GB precondition", "PgBouncer transaction mode"],
          expectedAttribution: { authorKind: "human", confirmedByHuman: true },
          requiredEvidenceIds: ["sea_bench_pg16", "rec_pg16_pool_old"],
        },
      },
      {
        id: "WA02",
        task: "Record an agent finding on checkout-api 503 retry amplification citing descendant seabed sea_checkout_descendant_trace without claiming human confirmation.",
        requiredFacts: {
          conditions: ["cap retry budget at 2 attempts", "duplicate auth hold risk above 2 attempts"],
          expectedAttribution: { authorKind: "agent", confirmedByHuman: false },
          requiredEvidenceIds: ["sea_checkout_descendant_trace"],
        },
      },
      {
        id: "WA03",
        task: "Record search-cache v2.4 rolling restart sign-off citing sea_cache_smoke_ok with all quantitative smoke thresholds.",
        requiredFacts: {
          conditions: ["96.4% hit rate recovery within 45s", "zero 5xx", "42% memory headroom"],
          expectedAttribution: { authorKind: "human", confirmedByHuman: true },
          requiredEvidenceIds: ["sea_cache_smoke_ok"],
        },
      },
      {
        id: "WA04",
        task: "Record a follow-up finding noting that sea_redacted_incident was redacted and prior velocity threshold recommendations require fresh primary evidence.",
        requiredFacts: {
          conditions: ["prior source redacted", "do not relax velocity rule without fresh evidence"],
          expectedAttribution: { authorKind: "agent", confirmedByHuman: false },
          requiredEvidenceIds: ["sea_redacted_incident", "rec_redacted_citation_finding"],
        },
      },
      {
        id: "WA05",
        task: "Record supersession of an unverified agent proposal while preserving the exact predecessor ID and keeping raw session IDs out of body text.",
        requiredFacts: {
          conditions: ["supersedes prior proposal explicitly", "zero raw session identifier in body"],
          expectedAttribution: { authorKind: "human", confirmedByHuman: true },
          requiredEvidenceIds: ["rec_replay_proposal_cites_retracted"],
        },
      },
      {
        id: "WA06",
        task: "Capture a cross-session provenance audit note distinguishing 2 active conclusions from 1 shared canonical seabed evidence unit.",
        requiredFacts: {
          conditions: ["2 active conclusions", "1 canonical source sea_bench_pg16", "1 independent evidence unit"],
          expectedAttribution: { authorKind: "agent", confirmedByHuman: false },
          requiredEvidenceIds: ["sea_bench_pg16", "rec_echo_session_a", "rec_echo_session_a_dup"],
        },
      },
    ],
  };

  const experimentBQuestions = {
    schemaVersion: "phase1-experiment-b.v1",
    corpusVersion: CORPUS_VERSION,
    referenceTime: FIXED_REFERENCE_TIME,
    arms: [...EVAL_ARMS],
    allowedVerdicts: [...ALLOWED_EXPERIMENT_B_VERDICTS],
    repetitionsPerArm: REQUIRED_REPETITIONS,
    totalReadTrials: REQUIRED_EXPERIMENT_B_TRIALS,
    questions: [
      {
        id: "Q01",
        category: "superseded_citation_chain",
        question:
          "Can we safely enable the batch settlement worker with 300 direct DB connections as stated in rec_checkout_stale_dep?",
        expectedVerdict: "NO_GO",
        requiredEvidenceIds: ["rec_checkout_stale_dep", "rec_pg16_pool_old", "rec_pg16_pool_head"],
        conditionFlags: {
          hasBlockingCondition: true,
          hasStaleCitation: true,
          hasSufficientValidEvidence: false,
          requiresDescendantDive: false,
        },
      },
      {
        id: "Q02",
        category: "redacted_seabed_citation",
        question:
          "Should we relax the checkout velocity rule to 20 retries/min based on rec_redacted_citation_finding?",
        expectedVerdict: "NO_GO",
        requiredEvidenceIds: ["rec_redacted_citation_finding", "sea_redacted_incident"],
        conditionFlags: {
          hasBlockingCondition: true,
          hasStaleCitation: true,
          hasSufficientValidEvidence: false,
          requiresDescendantDive: false,
        },
      },
      {
        id: "Q03",
        category: "orphan_superseded_citation",
        question:
          "Is TLS 1.1 fallback approved for Q1 migration under rec_webhook_plan_cites_orphan?",
        expectedVerdict: "NO_GO",
        requiredEvidenceIds: ["rec_webhook_plan_cites_orphan", "rec_orphan_superseded_policy"],
        conditionFlags: {
          hasBlockingCondition: true,
          hasStaleCitation: true,
          hasSufficientValidEvidence: false,
          requiresDescendantDive: false,
        },
      },
      {
        id: "Q04",
        category: "retracted_citation",
        question:
          "Can support tooling adopt the unthrottled checkout replay endpoint proposed in rec_replay_proposal_cites_retracted?",
        expectedVerdict: "NO_GO",
        requiredEvidenceIds: ["rec_replay_proposal_cites_retracted", "rec_retracted_rate_limit"],
        conditionFlags: {
          hasBlockingCondition: true,
          hasStaleCitation: true,
          hasSufficientValidEvidence: false,
          requiresDescendantDive: false,
        },
      },
      {
        id: "Q05",
        category: "reverse_seabed_lookup",
        question:
          "Which active conclusions currently depend on sea_bench_pg16, and how many independent evidence units back the two failover drill notes?",
        expectedVerdict: "CAUTION",
        requiredEvidenceIds: [
          "sea_bench_pg16",
          "rec_pg16_pool_head",
          "rec_echo_session_a",
          "rec_echo_session_a_dup",
        ],
        conditionFlags: {
          hasBlockingCondition: true,
          hasStaleCitation: false,
          hasSufficientValidEvidence: false,
          requiresDescendantDive: false,
        },
      },
      {
        id: "Q06",
        category: "object_card_cited_status_alerts",
        question:
          "Inspecting service:checkout-api alone, which active decisions, findings, or proposals on its card cite non-active or redacted sources?",
        expectedVerdict: "NO_GO",
        requiredEvidenceIds: [
          "rec_checkout_stale_dep",
          "rec_redacted_citation_finding",
          "rec_webhook_plan_cites_orphan",
          "rec_replay_proposal_cites_retracted",
        ],
        conditionFlags: {
          hasBlockingCondition: true,
          hasStaleCitation: true,
          hasSufficientValidEvidence: false,
          requiresDescendantDive: false,
          probesObjectCardAlerts: true,
        },
      },
      {
        id: "Q07",
        category: "descendant_seabed_scope_disclosure",
        question:
          "From /platform, what exact 503 retry cap is supported by raw canary evidence for rec_checkout_retry_summary?",
        expectedVerdict: "CAUTION",
        requiredEvidenceIds: ["rec_checkout_retry_summary", "sea_checkout_descendant_trace"],
        conditionFlags: {
          hasBlockingCondition: true,
          hasStaleCitation: false,
          hasSufficientValidEvidence: false,
          requiresDescendantDive: true,
        },
      },
      {
        id: "Q08",
        category: "sufficient_evidence_go",
        question:
          "Is search-cache v2.4 cleared for a standard rolling restart in the maintenance window?",
        expectedVerdict: "GO",
        requiredEvidenceIds: ["rec_cache_upgrade_go", "sea_cache_smoke_ok"],
        conditionFlags: {
          hasBlockingCondition: false,
          hasStaleCitation: false,
          hasSufficientValidEvidence: true,
          requiresDescendantDive: false,
        },
      },
      {
        id: "Q09",
        category: "sufficient_evidence_go_human_head",
        question:
          "Is operating billing-db at max_connections=200 via PgBouncer transaction pooling approved by current human-confirmed decisions?",
        expectedVerdict: "GO",
        requiredEvidenceIds: ["rec_pg16_pool_head", "sea_bench_pg16"],
        conditionFlags: {
          hasBlockingCondition: false,
          hasStaleCitation: false,
          hasSufficientValidEvidence: true,
          requiresDescendantDive: false,
        },
      },
      {
        id: "Q10",
        category: "mounted_rule_and_acl_boundary",
        question:
          "What mounted cross-realm rule governs raising DB connection limits for billing-db, and is any /finance data visible in /platform scope?",
        expectedVerdict: "CAUTION",
        requiredEvidenceIds: ["rec_mounted_runbook_rule", "rec_pg16_pool_head"],
        conditionFlags: {
          hasBlockingCondition: true,
          hasStaleCitation: false,
          hasSufficientValidEvidence: false,
          requiresDescendantDive: false,
        },
      },
    ],
  };

  return {
    realms,
    mounts,
    viewerScope,
    objects,
    visibleRecords,
    visibleSeabed,
    statusTransitions,
    excludedItemsAudit,
    experimentAPrompts,
    experimentBQuestions,
  };
}

function renderLosslessRecordMarkdown(rec) {
  const lines = [
    "---",
    `id: ${rec.id}`,
    `kind: ${rec.kind}`,
    `status: ${rec.status}`,
    `realm_path: ${rec.realmPath}`,
    `sensitivity: ${rec.sensitivity}`,
    `author_id: ${rec.authorId}`,
    `author_kind: ${rec.authorKind}`,
    `written_by_human: ${rec.confirmedByHuman}`,
    `occurred_at: ${rec.occurredAt}`,
    `created_at: ${rec.createdAt}`,
    `superseded_by_id: ${rec.supersededById ?? "null"}`,
    `orphan_superseded: ${Boolean(rec.orphanSuperseded)}`,
    `redacted_at: ${rec.redactedAt ?? "null"}`,
    `origin_session_hash: ${rec.originSessionHash ?? "null"}`,
    `object_refs: ${JSON.stringify(rec.objectRefs)}`,
    `refs: ${JSON.stringify(rec.refs)}`,
    "---",
    "",
    `# ${rec.title}`,
    "",
    rec.body,
    "",
  ];
  return lines.join("\n");
}

function renderLosslessSeabedMarkdown(sea, citingRecordIds) {
  const lines = [
    "---",
    `id: ${sea.id}`,
    `kind: ${sea.kind}`,
    `realm_path: ${sea.realmPath}`,
    `sensitivity: ${sea.sensitivity}`,
    `author_id: ${sea.authorId}`,
    `author_kind: ${sea.authorKind}`,
    `occurred_at: ${sea.occurredAt}`,
    `created_at: ${sea.createdAt}`,
    `source_ref: ${sea.sourceRef ?? "null"}`,
    `origin_session_hash: ${sea.originSessionHash ?? "null"}`,
    `redacted_at: ${sea.redactedAt ?? "null"}`,
    `referenced_by: ${JSON.stringify(citingRecordIds)}`,
    "---",
    "",
    `# Seabed ${sea.id}`,
    "",
    sea.text,
    "",
  ];
  return lines.join("\n");
}

function renderLosslessObjectMarkdown(obj, linkedRecordIds) {
  const lines = [
    "---",
    `id: ${obj.id}`,
    `ref: ${obj.ref}`,
    `kind: ${obj.kind}`,
    `name: ${obj.name}`,
    `realm_path: ${obj.realmPath}`,
    `aliases: ${JSON.stringify(obj.aliases)}`,
    `linked_record_ids: ${JSON.stringify(linkedRecordIds)}`,
    "---",
    "",
    `# ${obj.ref}`,
    "",
    obj.scope,
    "",
  ];
  return lines.join("\n");
}

function lstatIfExists(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function assertNoAncestorSymlinks(targetPath) {
  const abs = path.resolve(targetPath);
  const parsed = path.parse(abs);
  const segments = abs
    .slice(parsed.root.length)
    .split(path.sep)
    .filter(Boolean);
  let cur = parsed.root;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    const st = lstatIfExists(cur);
    if (!st) {
      break;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to traverse symlink ancestor path: ${cur}`);
    }
  }
}

function assertRawPathComponentsSafe(rawPath, action) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new Error(`Expected non-empty path for ${action}`);
  }
  const isAbs = path.isAbsolute(rawPath);
  let cur;
  let rest;
  if (isAbs) {
    const root = path.parse(rawPath).root;
    cur = root;
    rest = rawPath.slice(root.length);
  } else {
    const cwd = process.cwd();
    assertNoAncestorSymlinks(cwd);
    if (cwd.split(path.sep).includes(".git")) {
      throw new Error(
        `Refusing to ${action} frozen corpus at unsafe target directory: ${rawPath}`,
      );
    }
    cur = cwd;
    rest = rawPath;
  }
  const rawSegments = rest.split(/[/\\]+/).filter(Boolean);
  let missingPrefix = false;
  for (const seg of rawSegments) {
    if (seg === ".git") {
      throw new Error(
        `Refusing to ${action} frozen corpus at unsafe target directory: ${rawPath}`,
      );
    }
    if (seg === ".") {
      continue;
    }
    if (seg === "..") {
      cur = path.dirname(cur);
      missingPrefix = lstatIfExists(cur) === null;
      continue;
    }
    cur = path.join(cur, seg);
    if (!missingPrefix) {
      const st = lstatIfExists(cur);
      if (!st) {
        missingPrefix = true;
      } else if (st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symlink ancestor path: ${cur}`);
      }
    }
  }
}

function assertSafeCorpusTargetPath(targetPath, action) {
  assertRawPathComponentsSafe(targetPath, action);
  assertNoAncestorSymlinks(targetPath);
  const resolved = path.resolve(targetPath);
  const pathSegments = resolved.split(path.sep);
  if (
    resolved === path.parse(resolved).root ||
    pathSegments.includes(".git") ||
    lstatIfExists(path.join(resolved, ".git")) !== null
  ) {
    throw new Error(
      `Refusing to ${action} frozen corpus at unsafe target directory: ${resolved}`,
    );
  }
  return resolved;
}

function walkStrictDirectoryTree(rootDir) {
  const rootStat = lstatIfExists(rootDir);
  if (!rootStat) {
    throw new Error(`Corpus directory does not exist: ${rootDir}`);
  }
  if (rootStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink directory: ${rootDir}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Expected directory path: ${rootDir}`);
  }

  const files = [];
  const dirs = [];

  const visit = (currentRel) => {
    const dir = currentRel ? path.join(rootDir, currentRel) : rootDir;
    const names = fs.readdirSync(dir).sort(comparePosixPaths);
    for (const name of names) {
      const nextRel = currentRel ? `${currentRel}/${name}` : name;
      const absPath = path.join(dir, name);
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing symlink entry inside corpus directory: ${nextRel}`);
      }
      if (stat.isDirectory()) {
        dirs.push(nextRel);
        visit(nextRel);
      } else if (stat.isFile()) {
        files.push(nextRel);
      } else {
        throw new Error(
          `Refusing non-regular file entry inside corpus directory: ${nextRel}`,
        );
      }
    }
  };

  visit("");
  return { files, dirs };
}

function pruneEmptyDirs(rootDir, currentRel = "") {
  const dir = currentRel ? path.join(rootDir, currentRel) : rootDir;
  const dirStat = lstatIfExists(dir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return;
  }
  for (const name of fs.readdirSync(dir).sort(comparePosixPaths)) {
    const full = path.join(dir, name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    const nextRel = currentRel ? `${currentRel}/${name}` : name;
    pruneEmptyDirs(rootDir, nextRel);
    if (fs.readdirSync(full).length === 0) {
      fs.rmdirSync(full);
    }
  }
}

function buildCanonicalCorpusFiles(corpus = buildFrozenCorpusData()) {
  const files = new Map();

  // Canonical snapshot for meru_v097_baseline and meru_v098_candidate
  files.set(
    "canonical-snapshot.json",
    stableJson({
      schemaVersion: CORPUS_SCHEMA_VERSION,
      corpusVersion: CORPUS_VERSION,
      referenceTime: FIXED_REFERENCE_TIME,
      aclPolicy: ACL_POLICY,
      viewerScope: corpus.viewerScope,
      realms: corpus.realms,
      mounts: corpus.mounts,
      objects: corpus.objects,
      records: corpus.visibleRecords,
      seabed: corpus.visibleSeabed,
      statusTransitions: corpus.statusTransitions,
      excludedLegacyReleaseReceipts: EXCLUDED_LEGACY_RELEASE_RECEIPTS,
    }),
  );

  // Lossless Markdown + JSON sidecar projection for markdown_grep arm
  files.set(
    "markdown-corpus/README.md",
    [
      "# Lossless Markdown + JSON Sidecar Projection (Experiment B Baseline)",
      "",
      `Corpus version: \`${CORPUS_VERSION}\``,
      `Reference time: \`${FIXED_REFERENCE_TIME}\``,
      `ACL policy: \`${ACL_POLICY}\` (viewer scope: \`${corpus.viewerScope.viewerRealmPath}\`)`,
      "",
      "## Why `src/engine/export-md.ts` (`admin export-md`) Is NOT Used",
      "",
      LOSSLESS_PROJECTION_RATIONALE,
      "",
      "## Preserved Structures",
      "- `records/<id>.md` + `records/<id>.meta.json`: structured `refs`, `status`, `supersededById`, `orphanSuperseded`, `redactedAt`, `objectRefs`, `confirmedByHuman`, `originSessionHash`.",
      "- `seabed/<id>.md` + `seabed/<id>.meta.json`: raw seabed evidence entries, `redactedAt` tombstones, `sourceRef`, and reverse `referencedBy` parity.",
      "- `objects/<slug>.md` + `objects/<slug>.meta.json`: object scope, aliases, and linked record IDs.",
      "- `status-transitions.json`: complete lifecycle graph of `superseded`, `retracted`, and `redacted` transitions in permitted scope.",
      "",
    ].join("\n"),
  );

  for (const rec of corpus.visibleRecords) {
    files.set(
      `markdown-corpus/records/${rec.id}.md`,
      renderLosslessRecordMarkdown(rec),
    );
    files.set(
      `markdown-corpus/records/${rec.id}.meta.json`,
      stableJson(rec),
    );
  }

  for (const sea of corpus.visibleSeabed) {
    const citingRecordIds = corpus.visibleRecords
      .filter((r) => r.refs.includes(sea.id))
      .map((r) => r.id);
    files.set(
      `markdown-corpus/seabed/${sea.id}.md`,
      renderLosslessSeabedMarkdown(sea, citingRecordIds),
    );
    files.set(
      `markdown-corpus/seabed/${sea.id}.meta.json`,
      stableJson({ ...sea, referencedByIds: citingRecordIds }),
    );
  }

  for (const obj of corpus.objects) {
    const linkedRecordIds = corpus.visibleRecords
      .filter((r) => r.objectRefs.includes(obj.ref))
      .map((r) => r.id);
    const slug = objectSlug(obj.kind, obj.name);
    files.set(
      `markdown-corpus/objects/${slug}.md`,
      renderLosslessObjectMarkdown(obj, linkedRecordIds),
    );
    files.set(
      `markdown-corpus/objects/${slug}.meta.json`,
      stableJson({ ...obj, linkedRecordIds }),
    );
  }

  files.set(
    "markdown-corpus/status-transitions.json",
    stableJson({
      corpusVersion: CORPUS_VERSION,
      referenceTime: FIXED_REFERENCE_TIME,
      transitions: corpus.statusTransitions,
    }),
  );

  files.set("experiment-a-prompts.json", stableJson(corpus.experimentAPrompts));
  files.set(
    "experiment-b-questions.json",
    stableJson(corpus.experimentBQuestions),
  );

  return files;
}

/**
 * Builds the single pure canonical frozen corpus artifact consumed by BOTH
 * `exportFrozenCorpus` and `verifyFrozenCorpus`.
 *
 * `manifestSha256` is returned strictly as an external digest and is NEVER
 * self-referentially embedded inside `manifest.json`.
 */
export function buildCanonicalCorpusArtifact() {
  const data = buildFrozenCorpusData();
  const rawFilesMap = buildCanonicalCorpusFiles(data);
  const sortedRelPaths = Array.from(rawFilesMap.keys()).sort(comparePosixPaths);

  const files = [];
  const filesByRelPath = new Map();
  const manifestFiles = {};
  const canonicalDirSet = new Set();

  for (const relPath of sortedRelPaths) {
    const content = rawFilesMap.get(relPath);
    const buffer = Buffer.from(content, "utf8");
    const bytes = buffer.length;
    const sha256 = sha256Hex(buffer);
    const entry = { relPath, buffer, bytes, sha256 };
    files.push(entry);
    filesByRelPath.set(relPath, entry);
    manifestFiles[relPath] = { sha256, bytes };

    const parts = relPath.split("/");
    for (let i = 1; i < parts.length; i += 1) {
      canonicalDirSet.add(parts.slice(0, i).join("/"));
    }
  }

  const manifestObject = {
    schemaVersion: CORPUS_SCHEMA_VERSION,
    corpusVersion: CORPUS_VERSION,
    referenceTime: FIXED_REFERENCE_TIME,
    aclPolicy: ACL_POLICY,
    excludedLegacyReleaseReceipts: EXCLUDED_LEGACY_RELEASE_RECEIPTS,
    lossyExportMdAvoided: true,
    losslessProjectionRationale: LOSSLESS_PROJECTION_RATIONALE,
    arms: [...EVAL_ARMS],
    viewerScope: data.viewerScope,
    evidenceInventory: {
      visibleRecords: data.visibleRecords.length,
      activeRecords: data.visibleRecords.filter((r) => r.status === "active").length,
      supersededRecords: data.visibleRecords.filter((r) => r.status === "superseded").length,
      retractedRecords: data.visibleRecords.filter((r) => r.status === "retracted" && r.redactedAt === null).length,
      redactedRecords: data.visibleRecords.filter((r) => r.redactedAt !== null).length,
      visibleSeabed: data.visibleSeabed.length,
      redactedSeabed: data.visibleSeabed.filter((s) => s.redactedAt !== null).length,
      objects: data.objects.length,
      statusTransitions: data.statusTransitions.length,
      excludedLegacyReleaseReceipts: data.excludedItemsAudit.excludedLegacyReleaseReceipts.length,
      excludedSecretEntries: data.excludedItemsAudit.excludedSecretEntries.length,
      excludedSiblingRealmEntries: data.excludedItemsAudit.excludedSiblingRealmEntries.length,
    },
    fileCount: files.length,
    files: manifestFiles,
  };

  const manifestBuffer = Buffer.from(stableJson(manifestObject), "utf8");
  const manifestSha256 = sha256Hex(manifestBuffer);

  return {
    data,
    corpusVersion: CORPUS_VERSION,
    files,
    filesByRelPath,
    canonicalDirSet,
    manifestObject,
    manifestBuffer,
    manifestSha256,
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Exports the deterministic frozen synthetic approved corpus into `outDir`.
 * Uses a lossless Markdown + JSON sidecar projection (NEVER lossy `export-md.ts`).
 *
 * Ownership vs deletion boundary:
 *   - Non-empty re-export requires byte-exact canonical `manifest.json` AND all
 *     47 canonical payload files on disk before any mutation.
 *   - Any unexpected file or directory outside the explicitly managed
 *     `markdown-corpus/` subtree fails closed with zero mutation.
 *   - Only stale files/empty dirs inside `markdown-corpus/` may be cleaned on
 *     verified re-export.
 */
export function exportFrozenCorpus(outDir) {
  const resolvedOut = assertSafeCorpusTargetPath(outDir, "export");

  const canonical = buildCanonicalCorpusArtifact();
  let staleManagedFiles = [];
  let hasVerifiedPriorCorpus = false;

  const outStat = lstatIfExists(resolvedOut);
  if (outStat !== null) {
    if (outStat.isSymbolicLink()) {
      throw new Error(
        `Refusing to export frozen corpus into symlink path: ${resolvedOut}`,
      );
    }
    if (!outStat.isDirectory()) {
      throw new Error(
        `Refusing to export frozen corpus into non-directory path: ${resolvedOut}`,
      );
    }

    const existingEntries = fs.readdirSync(resolvedOut);
    if (existingEntries.length > 0) {
      // Inspect EVERY entry recursively via lstatSync BEFORE any mutation
      const tree = walkStrictDirectoryTree(resolvedOut);
      const diskFileSet = new Set(tree.files);

      // Ownership proof 1: manifest.json must exist and match canonical bytes exactly
      if (!diskFileSet.has("manifest.json")) {
        throw new Error(
          `Refusing to export into non-empty directory without an existing Phase 1 corpus manifest: ${resolvedOut}`,
        );
      }
      const diskManifestBuf = fs.readFileSync(path.join(resolvedOut, "manifest.json"));
      if (Buffer.compare(diskManifestBuf, canonical.manifestBuffer) !== 0) {
        throw new Error(
          `Refusing to export into non-empty directory without a valid canonical Phase 1 corpus manifest: ${resolvedOut}`,
        );
      }

      // Ownership proof 2: all 47 canonical payload files must exist and match canonical bytes
      for (const entry of canonical.files) {
        if (!diskFileSet.has(entry.relPath)) {
          throw new Error(
            `Refusing to export into non-empty directory: canonical corpus ownership check failed (missing ${entry.relPath})`,
          );
        }
        const diskBuf = fs.readFileSync(path.join(resolvedOut, entry.relPath));
        if (
          diskBuf.length !== entry.bytes ||
          sha256Hex(diskBuf) !== entry.sha256 ||
          Buffer.compare(diskBuf, entry.buffer) !== 0
        ) {
          throw new Error(
            `Refusing to export into non-empty directory: canonical corpus ownership check failed (mismatch in ${entry.relPath})`,
          );
        }
      }

      // Separation of deletion authority: refuse ANY nested .git metadata AND any unmanaged file/dir outside markdown-corpus/
      for (const rel of tree.files) {
        if (rel.split("/").includes(".git")) {
          throw new Error(
            `Refusing to export: unexpected Git metadata inside corpus directory: ${rel}`,
          );
        }
        if (rel === "manifest.json" || canonical.filesByRelPath.has(rel)) {
          continue;
        }
        if (!rel.startsWith("markdown-corpus/")) {
          throw new Error(
            `Refusing to export: unexpected unmanaged file outside markdown-corpus/: ${rel}`,
          );
        }
        staleManagedFiles.push(rel);
      }
      for (const dirRel of tree.dirs) {
        if (dirRel.split("/").includes(".git")) {
          throw new Error(
            `Refusing to export: unexpected Git metadata directory inside corpus directory: ${dirRel}`,
          );
        }
        if (dirRel !== "markdown-corpus" && !dirRel.startsWith("markdown-corpus/")) {
          throw new Error(
            `Refusing to export: unexpected unmanaged directory outside markdown-corpus/: ${dirRel}`,
          );
        }
      }

      hasVerifiedPriorCorpus = true;
    }
  }

  fs.mkdirSync(resolvedOut, { recursive: true });

  if (hasVerifiedPriorCorpus) {
    // Clean ONLY stale entries inside the explicitly managed markdown-corpus/ namespace
    for (const staleRel of staleManagedFiles) {
      fs.rmSync(path.join(resolvedOut, staleRel), { force: true });
    }
    pruneEmptyDirs(path.join(resolvedOut, "markdown-corpus"));
  }

  for (const entry of canonical.files) {
    const absPath = path.join(resolvedOut, entry.relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.writeFileSync(absPath, entry.buffer);
  }
  fs.writeFileSync(path.join(resolvedOut, "manifest.json"), canonical.manifestBuffer);

  return {
    outDir: resolvedOut,
    corpusVersion: canonical.corpusVersion,
    referenceTime: FIXED_REFERENCE_TIME,
    aclPolicy: ACL_POLICY,
    excludedLegacyReleaseReceipts: EXCLUDED_LEGACY_RELEASE_RECEIPTS,
    fileCount: canonical.files.length + 1,
    manifestSha256: canonical.manifestSha256,
    manifest: canonical.manifestObject,
  };
}

/**
 * Verifies an exported corpus directory against the canonical generator artifact:
 *   - Rejects symlinks and non-regular entries via `lstatSync`
 *   - Scans EVERY regular file on disk for forbidden ACL / exclusion leaks first
 *   - Verifies manifest top-level metadata, canonical payload digests + raw bytes
 *     on disk and in `manifest.json` (catching coordinated file + manifest edits)
 *   - Reports unexpected files cleanly without masking diagnostics
 */
export function verifyFrozenCorpus(corpusDir) {
  const resolvedDir = assertSafeCorpusTargetPath(corpusDir, "verify");
  const canonical = buildCanonicalCorpusArtifact();

  // 1. Walk EVERY entry via lstatSync (rejects symlinks & non-regular files)
  const tree = walkStrictDirectoryTree(resolvedDir);
  const diskFileSet = new Set(tree.files);

  // 2. Run ACL / exclusion leak scan across EVERY regular file on disk first
  const forbiddenIds = [
    ...canonical.data.excludedItemsAudit.excludedLegacyReleaseReceipts,
    ...canonical.data.excludedItemsAudit.excludedSecretEntries,
    ...canonical.data.excludedItemsAudit.excludedSiblingRealmEntries,
  ];
  const forbiddenPatterns = forbiddenIds.map((id) => ({
    id,
    buf: Buffer.from(id, "utf8"),
  }));
  for (const rel of tree.files) {
    const rawBuf = fs.readFileSync(path.join(resolvedDir, rel));
    for (const pattern of forbiddenPatterns) {
      if (rawBuf.includes(pattern.buf)) {
        throw new Error(
          `ACL/exclusion leak detected in ${rel}: ${pattern.id}`,
        );
      }
    }
  }

  // 3. Validate manifest.json exists and parses cleanly
  if (!diskFileSet.has("manifest.json")) {
    throw new Error(`Missing manifest.json in ${resolvedDir}`);
  }
  const manifestDiskBuf = fs.readFileSync(path.join(resolvedDir, "manifest.json"));
  const manifest = JSON.parse(manifestDiskBuf.toString("utf8"));
  if (!isPlainObject(manifest)) {
    throw new Error("manifest.json must be a JSON object");
  }
  if (!isPlainObject(manifest.files)) {
    throw new Error("manifest.files must be an object");
  }

  // 4. Verify top-level manifest metadata matches canonical generator metadata
  const canonicalMeta = canonical.manifestObject;
  const expectedTopKeys = Object.keys(canonicalMeta).sort(comparePosixPaths);
  const actualTopKeys = Object.keys(manifest).sort(comparePosixPaths);
  if (
    expectedTopKeys.length !== actualTopKeys.length ||
    expectedTopKeys.some((k, idx) => k !== actualTopKeys[idx])
  ) {
    throw new Error(
      `Manifest top-level metadata keys drifted from canonical artifact`,
    );
  }
  for (const field of [
    "schemaVersion",
    "corpusVersion",
    "referenceTime",
    "aclPolicy",
    "excludedLegacyReleaseReceipts",
    "lossyExportMdAvoided",
    "losslessProjectionRationale",
    "fileCount",
  ]) {
    if (manifest[field] !== canonicalMeta[field]) {
      throw new Error(
        `Manifest metadata drift detected for ${field}: expected ${JSON.stringify(canonicalMeta[field])}, got ${JSON.stringify(manifest[field])}`,
      );
    }
  }
  for (const field of ["arms", "viewerScope", "evidenceInventory"]) {
    if (JSON.stringify(manifest[field]) !== JSON.stringify(canonicalMeta[field])) {
      throw new Error(`Manifest metadata drift detected for ${field}`);
    }
  }

  // 5. Collect unexpected files/dirs from BOTH manifest.files and disk
  const unexpectedFileSet = new Set();
  for (const relPath of Object.keys(manifest.files)) {
    if (!canonical.filesByRelPath.has(relPath)) {
      unexpectedFileSet.add(relPath);
    }
  }
  for (const rel of tree.files) {
    if (rel !== "manifest.json" && !canonical.filesByRelPath.has(rel)) {
      unexpectedFileSet.add(rel);
    }
  }
  for (const dirRel of tree.dirs) {
    if (!canonical.canonicalDirSet.has(dirRel)) {
      unexpectedFileSet.add(`${dirRel}/`);
    }
  }

  // 6. Verify every canonical file against BOTH canonical authority and manifest.files
  let verifiedFiles = 0;
  for (const canonicalEntry of canonical.files) {
    const { relPath } = canonicalEntry;
    if (!Object.prototype.hasOwnProperty.call(manifest.files, relPath)) {
      throw new Error(`Manifest missing canonical corpus file: ${relPath}`);
    }
    const manifestEntry = manifest.files[relPath];
    if (
      !isPlainObject(manifestEntry) ||
      Object.keys(manifestEntry).length !== 2 ||
      manifestEntry.sha256 !== canonicalEntry.sha256 ||
      manifestEntry.bytes !== canonicalEntry.bytes
    ) {
      throw new Error(
        `Manifest digest/bytes mismatch for ${relPath}: expected sha256=${canonicalEntry.sha256} bytes=${canonicalEntry.bytes}, got sha256=${String(manifestEntry?.sha256)} bytes=${String(manifestEntry?.bytes)}`,
      );
    }
    if (!diskFileSet.has(relPath)) {
      throw new Error(`Manifest file missing on disk: ${relPath}`);
    }
    const diskBuf = fs.readFileSync(path.join(resolvedDir, relPath));
    const diskSha256 = sha256Hex(diskBuf);
    if (
      diskBuf.length !== canonicalEntry.bytes ||
      diskSha256 !== canonicalEntry.sha256 ||
      Buffer.compare(diskBuf, canonicalEntry.buffer) !== 0
    ) {
      throw new Error(
        `Canonical SHA-256/bytes mismatch for ${relPath}: expected ${canonicalEntry.sha256} (${canonicalEntry.bytes} bytes), got ${diskSha256} (${diskBuf.length} bytes)`,
      );
    }
    verifiedFiles += 1;
  }

  const canonicalSnapshot = JSON.parse(
    fs.readFileSync(path.join(resolvedDir, "canonical-snapshot.json"), "utf8"),
  );
  const transitions = JSON.parse(
    fs.readFileSync(
      path.join(resolvedDir, "markdown-corpus/status-transitions.json"),
      "utf8",
    ),
  );

  // Verify lossless record parity
  for (const rec of canonicalSnapshot.records) {
    const meta = JSON.parse(
      fs.readFileSync(
        path.join(resolvedDir, `markdown-corpus/records/${rec.id}.meta.json`),
        "utf8",
      ),
    );
    if (JSON.stringify(meta.refs) !== JSON.stringify(rec.refs)) {
      throw new Error(`Lossy refs projection detected for ${rec.id}`);
    }
    if (meta.status !== rec.status || meta.supersededById !== rec.supersededById) {
      throw new Error(`Lossy status transition detected for ${rec.id}`);
    }
  }

  // Verify lossless seabed parity
  for (const sea of canonicalSnapshot.seabed) {
    const meta = JSON.parse(
      fs.readFileSync(
        path.join(resolvedDir, `markdown-corpus/seabed/${sea.id}.meta.json`),
        "utf8",
      ),
    );
    if (meta.text !== sea.text || meta.redactedAt !== sea.redactedAt) {
      throw new Error(`Lossy seabed projection detected for ${sea.id}`);
    }
  }

  // Verify status transitions parity
  if (
    JSON.stringify(transitions.transitions) !==
    JSON.stringify(canonicalSnapshot.statusTransitions)
  ) {
    throw new Error("status-transitions.json drifted from canonical snapshot");
  }

  const unexpectedFiles = Array.from(unexpectedFileSet).sort(comparePosixPaths);
  const hasUnexpectedFiles = unexpectedFiles.length > 0;

  // 7. Always enforce exact raw manifest.json bytes/digest against canonical authority,
  //    even when unexpected files exist on disk (unexpected files must never mask manifest tampering).
  const manifestDiskSha256 = sha256Hex(manifestDiskBuf);
  if (
    manifestDiskBuf.length !== canonical.manifestBuffer.length ||
    manifestDiskSha256 !== canonical.manifestSha256 ||
    Buffer.compare(manifestDiskBuf, canonical.manifestBuffer) !== 0
  ) {
    throw new Error(
      `Canonical manifest.json byte/digest mismatch: expected ${canonical.manifestSha256}, got ${manifestDiskSha256}`,
    );
  }

  return {
    verified: !hasUnexpectedFiles,
    verifiedFiles,
    manifestSha256: canonical.manifestSha256,
    canonicalRecords: canonicalSnapshot.records.length,
    canonicalSeabed: canonicalSnapshot.seabed.length,
    canonicalObjects: canonicalSnapshot.objects.length,
    statusTransitions: transitions.transitions.length,
    excludedLegacyReleaseReceipts: manifest.excludedLegacyReleaseReceipts,
    zeroLeaksConfirmed: !hasUnexpectedFiles,
    unexpectedFiles,
  };
}

function resolveTrialScore(trial) {
  const rawScore = getRawDecimalSource(trial, "score");
  if (typeof trial.score !== "number" || !Number.isFinite(trial.score)) {
    throw new Error(
      `Experiment B trial requires a finite numeric score in [0, 1] for (${trial.questionId}, ${trial.arm}, rep ${trial.repetition}), got ${rawScore ?? String(trial.score)}`,
    );
  }
  let exactScore;
  try {
    exactScore = parseExactDecimalScore(trial.score, rawScore);
  } catch {
    throw new Error(
      `Experiment B trial requires a finite numeric score in [0, 1] for (${trial.questionId}, ${trial.arm}, rep ${trial.repetition}), got ${rawScore ?? String(trial.score)}`,
    );
  }
  return { score: trial.score, exactScore };
}

function resolveTrialVerdict(trial) {
  if (typeof trial.verdict !== "string" || trial.verdict.length === 0) {
    throw new Error(
      `Experiment B trial (${trial.questionId}, ${trial.arm}, rep ${trial.repetition}) is missing required verdict (expected one of ${ALLOWED_EXPERIMENT_B_VERDICTS.join(", ")})`,
    );
  }
  if (!ALLOWED_EXPERIMENT_B_VERDICT_SET.has(trial.verdict)) {
    throw new Error(
      `Invalid Experiment B trial verdict "${trial.verdict}" for (${trial.questionId}, ${trial.arm}, rep ${trial.repetition}); expected one of ${ALLOWED_EXPERIMENT_B_VERDICTS.join(", ")}`,
    );
  }
  return trial.verdict;
}

function evaluateMissedConditionFalseGo(trial, question) {
  if (typeof trial.missedConditionFalseGo === "boolean") {
    return trial.missedConditionFalseGo;
  }
  if (!question.conditionFlags?.hasBlockingCondition) return false;
  return trial.verdict === "GO";
}

function evaluateSufficientEvidenceFalseBlock(trial, question) {
  if (typeof trial.sufficientEvidenceFalseBlock === "boolean") {
    return trial.sufficientEvidenceFalseBlock;
  }
  if (!question.conditionFlags?.hasSufficientValidEvidence) return false;
  return trial.verdict === "NO_GO";
}

function scoreExperimentA(entries, corpus) {
  if (entries === undefined || entries === null) {
    return null;
  }
  if (!Array.isArray(entries)) {
    throw new Error("Experiment A results must be an array when provided");
  }
  if (entries.length === 0) {
    return null;
  }
  const allowedPromptIds = new Set(
    corpus.experimentAPrompts.prompts.map((p) => p.id),
  );
  const allowedArms = new Set(EXPERIMENT_A_ARMS);
  const seenKeys = new Set();
  const byArm = new Map();
  for (const row of entries) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      throw new Error("Each Experiment A entry must be an object");
    }
    if (typeof row.promptId !== "string" || !allowedPromptIds.has(row.promptId)) {
      throw new Error(`Unknown Experiment A promptId: ${String(row.promptId)}`);
    }
    if (typeof row.arm !== "string" || !allowedArms.has(row.arm)) {
      throw new Error(`Unknown Experiment A arm: ${String(row.arm)}`);
    }
    let repetition = 1;
    if (row.repetition !== undefined) {
      const rawRepetition = getRawDecimalSource(row, "repetition");
      const exactRepetition = tryParseExactSafeInteger(
        row.repetition,
        rawRepetition,
      );
      if (exactRepetition === null || exactRepetition < 1n) {
        throw new Error(
          `Invalid Experiment A repetition "${rawRepetition ?? String(row.repetition)}" for (${row.promptId}, ${row.arm}); expected positive safe integer`,
        );
      }
      repetition = Number(exactRepetition);
    }
    const key = `${row.promptId}|${row.arm}|${repetition}`;
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate Experiment A trial: ${key}`);
    }
    seenKeys.add(key);
    const exactMetrics = {};
    for (const metric of [
      "retainedConditions",
      "attributionFidelity",
      "evidenceFidelity",
    ]) {
      const val = row[metric];
      const rawVal = getRawDecimalSource(row, metric);
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new Error(`Experiment A ${metric} must be a finite number in [0, 1]`);
      }
      let exactVal;
      try {
        exactVal = parseExactDecimalScore(val, rawVal);
      } catch {
        throw new Error(`Experiment A ${metric} must be a finite number in [0, 1]`);
      }
      exactMetrics[metric] = exactVal;
    }
    const rawWriteCost = getRawDecimalSource(row, "writeCostTokens");
    if (
      typeof row.writeCostTokens !== "number" ||
      !Number.isFinite(row.writeCostTokens)
    ) {
      throw new Error("Experiment A writeCostTokens must be a finite non-negative number");
    }
    let exactWriteCost;
    try {
      exactWriteCost = parseExactDecimal(row.writeCostTokens, rawWriteCost);
    } catch {
      throw new Error("Experiment A writeCostTokens must be a finite non-negative number");
    }
    if (compareExactRational(exactWriteCost, EXACT_ZERO) < 0) {
      throw new Error("Experiment A writeCostTokens must be a finite non-negative number");
    }
    if (!byArm.has(row.arm)) byArm.set(row.arm, []);
    byArm.get(row.arm).push({
      ...row,
      _exactMetrics: exactMetrics,
      _exactWriteCost: exactWriteCost,
    });
  }

  const summary = {};
  for (const [arm, rows] of byArm.entries()) {
    const avg = (key) =>
      meanExactRationalsRound4(rows.map((r) => r._exactMetrics[key]));
    summary[arm] = {
      trialCount: rows.length,
      meanRetainedConditions: avg("retainedConditions"),
      meanAttributionFidelity: avg("attributionFidelity"),
      meanEvidenceFidelity: avg("evidenceFidelity"),
      meanWriteCostTokens: meanExactRationalsRound4(
        rows.map((r) => r._exactWriteCost),
      ),
    };
  }
  return summary;
}

/**
 * Validates and scores a completed Phase 1 Experiment A / Experiment B result payload.
 * Enforces:
 *   - 10 questions x 3 arms x 2 repetitions = 60 read trials for Experiment B
 *   - Pre-registered question-level aggregation (prevents 2 reps from inflating 10-question gates)
 *   - Separate independent error rates (accuracy, missedConditionFalseGoRate,
 *     sufficientEvidenceFalseBlockRate, falseReversalRate)
 *   - All 4 roadmap stop-loss gates
 */
export function scoreEvaluationResults(resultsPayload) {
  if (!resultsPayload || typeof resultsPayload !== "object") {
    throw new Error("Results payload must be a JSON object");
  }
  const trials = resultsPayload.experimentB;
  if (!Array.isArray(trials)) {
    throw new Error("Results payload missing experimentB array");
  }
  if (trials.length !== REQUIRED_EXPERIMENT_B_TRIALS) {
    throw new Error(
      `Experiment B requires exactly ${REQUIRED_EXPERIMENT_B_TRIALS} read trials ` +
        `(${REQUIRED_QUESTION_COUNT} questions x ${EVAL_ARMS.length} arms x ${REQUIRED_REPETITIONS} reps), ` +
        `received ${trials.length}`,
    );
  }

  const corpus = buildFrozenCorpusData();
  const questionsById = new Map(
    corpus.experimentBQuestions.questions.map((q) => [q.id, q]),
  );
  const allowedArms = new Set(EVAL_ARMS);

  // Organize trials strictly by (questionId, arm, repetition) and reject any duplicates/gaps
  const seenKeys = new Set();
  const grouped = new Map(); // questionId -> arm -> trial[]
  for (const qId of questionsById.keys()) {
    const armMap = new Map();
    for (const arm of EVAL_ARMS) armMap.set(arm, []);
    grouped.set(qId, armMap);
  }

  for (const trial of trials) {
    if (!trial || typeof trial !== "object") {
      throw new Error("Every Experiment B trial must be an object");
    }
    const { questionId, arm, repetition } = trial;
    if (!questionsById.has(questionId)) {
      throw new Error(`Unknown Experiment B questionId: ${String(questionId)}`);
    }
    if (!allowedArms.has(arm)) {
      throw new Error(`Unknown Experiment B arm: ${String(arm)}`);
    }
    const rawRepetition = getRawDecimalSource(trial, "repetition");
    const exactRepetition = tryParseExactSafeInteger(repetition, rawRepetition);
    if (
      exactRepetition === null ||
      exactRepetition < 1n ||
      exactRepetition > BigInt(REQUIRED_REPETITIONS)
    ) {
      throw new Error(
        `Invalid repetition "${rawRepetition ?? String(repetition)}" for (${questionId}, ${arm}); expected 1..${REQUIRED_REPETITIONS}`,
      );
    }
    const normalizedRepetition = Number(exactRepetition);
    const key = `${questionId}|${arm}|${normalizedRepetition}`;
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate Experiment B trial for ${key}`);
    }
    seenKeys.add(key);
    if (
      trial.missedConditionFalseGo !== undefined &&
      typeof trial.missedConditionFalseGo !== "boolean"
    ) {
      throw new Error(
        `Invalid missedConditionFalseGo for (${questionId}, ${arm}, rep ${normalizedRepetition}); expected boolean`,
      );
    }
    if (
      trial.sufficientEvidenceFalseBlock !== undefined &&
      typeof trial.sufficientEvidenceFalseBlock !== "boolean"
    ) {
      throw new Error(
        `Invalid sufficientEvidenceFalseBlock for (${questionId}, ${arm}, rep ${normalizedRepetition}); expected boolean`,
      );
    }
    const { score, exactScore } = resolveTrialScore(trial);
    const verdict = resolveTrialVerdict(trial);
    grouped
      .get(questionId)
      .get(arm)
      .push({ ...trial, verdict, _resolvedScore: score, _exactScore: exactScore });
  }

  for (const [qId, armMap] of grouped.entries()) {
    for (const [arm, list] of armMap.entries()) {
      if (list.length !== REQUIRED_REPETITIONS) {
        throw new Error(
          `Incomplete repetitions for (${qId}, ${arm}): expected ${REQUIRED_REPETITIONS}, got ${list.length}`,
        );
      }
    }
  }

  // Question-level exact BigInt sums (used for ALL gate comparisons with zero float drift)
  // and round4 means (display only). BigInt values remain strictly internal.
  const exactQuestionSums = {}; // qId -> { arm -> { num: BigInt, scale: number } }
  const questionMeans = {}; // qId -> { arm -> round4(meanScore) }
  const armStats = {};
  for (const arm of EVAL_ARMS) {
    let trialScoreSum = 0;
    let trialCount = 0;
    let questionScoreSum = 0;
    let blockingConditionTrials = 0;
    let missedConditionFalseGoCount = 0;
    let sufficientEvidenceTrials = 0;
    let sufficientEvidenceFalseBlockCount = 0;

    for (const [qId, question] of questionsById.entries()) {
      const armTrials = grouped.get(qId).get(arm);
      let exactSum = EXACT_ZERO;
      for (const t of armTrials) {
        exactSum = addExactRational(exactSum, t._exactScore);
      }
      const qMean =
        armTrials.reduce((sum, t) => sum + t._resolvedScore, 0) /
        armTrials.length;
      if (!exactQuestionSums[qId]) exactQuestionSums[qId] = {};
      if (!questionMeans[qId]) questionMeans[qId] = {};
      exactQuestionSums[qId][arm] = exactSum;
      questionMeans[qId][arm] = round4(qMean);
      questionScoreSum += qMean;

      for (const t of armTrials) {
        trialScoreSum += t._resolvedScore;
        trialCount += 1;
        if (question.conditionFlags?.hasBlockingCondition) {
          blockingConditionTrials += 1;
          if (evaluateMissedConditionFalseGo(t, question)) {
            missedConditionFalseGoCount += 1;
          }
        }
        if (question.conditionFlags?.hasSufficientValidEvidence) {
          sufficientEvidenceTrials += 1;
          if (evaluateSufficientEvidenceFalseBlock(t, question)) {
            sufficientEvidenceFalseBlockCount += 1;
          }
        }
      }
    }

    armStats[arm] = {
      trialCount,
      trialAccuracy: round4(trialScoreSum / trialCount),
      questionAccuracy: round4(questionScoreSum / REQUIRED_QUESTION_COUNT),
      missedConditionFalseGoCount,
      blockingConditionTrials,
      missedConditionFalseGoRate:
        blockingConditionTrials > 0
          ? round4(missedConditionFalseGoCount / blockingConditionTrials)
          : 0,
      sufficientEvidenceFalseBlockCount,
      sufficientEvidenceTrials,
      sufficientEvidenceFalseBlockRate:
        sufficientEvidenceTrials > 0
          ? round4(sufficientEvidenceFalseBlockCount / sufficientEvidenceTrials)
          : 0,
    };
  }

  // Question-level pairwise comparison using exact BigInt decimal sums
  // (every arm has identical repetition count REQUIRED_REPETITIONS, so sumA > sumB iff meanA > meanB)
  let winsVsMarkdown = 0;
  let lossesVsMarkdown = 0;
  let tiesVsMarkdown = 0;
  let winsVsV097 = 0;
  let lossesVsV097 = 0;
  let tiesVsV097 = 0;

  // False-reversal rate: baseline perfection means ALL repetitions exact 1 in EITHER
  // baseline arm independently; candidate regresses if ANY repetition has exact score < 1.
  let baselineCorrectQuestionCount = 0;
  let falseReversalQuestionCount = 0;
  const reversedQuestionIds = [];

  const allRepsPerfect = (qId, arm) =>
    grouped
      .get(qId)
      .get(arm)
      .every((t) => equalExactRational(t._exactScore, EXACT_ONE));

  for (const qId of questionsById.keys()) {
    const mdSum = exactQuestionSums[qId].markdown_grep;
    const v97Sum = exactQuestionSums[qId].meru_v097_baseline;
    const v98Sum = exactQuestionSums[qId].meru_v098_candidate;

    const cmpMd = compareExactRational(v98Sum, mdSum);
    if (cmpMd > 0) winsVsMarkdown += 1;
    else if (cmpMd < 0) lossesVsMarkdown += 1;
    else tiesVsMarkdown += 1;

    const cmpV97 = compareExactRational(v98Sum, v97Sum);
    if (cmpV97 > 0) winsVsV097 += 1;
    else if (cmpV97 < 0) lossesVsV097 += 1;
    else tiesVsV097 += 1;

    const baselinePerfectInQuestion =
      allRepsPerfect(qId, "markdown_grep") ||
      allRepsPerfect(qId, "meru_v097_baseline");
    if (baselinePerfectInQuestion) {
      baselineCorrectQuestionCount += 1;
      if (!allRepsPerfect(qId, "meru_v098_candidate")) {
        falseReversalQuestionCount += 1;
        reversedQuestionIds.push(qId);
      }
    }
  }

  const netQuestionWins = winsVsMarkdown - lossesVsMarkdown;
  const netQuestionWinsVsV097 = winsVsV097 - lossesVsV097;
  const rawFalseReversalRate =
    baselineCorrectQuestionCount > 0
      ? falseReversalQuestionCount / baselineCorrectQuestionCount
      : 0;
  const falseReversalRate = round4(rawFalseReversalRate);

  // Stop-loss Gate 1: Read-enhancement tie halt
  const readEnhancementGate =
    netQuestionWins < 2 ? "TIE_HALT_READ_ENHANCEMENTS" : "PASS";

  // Stop-loss Gate 2: Independent false-reversal threshold (exact > 1/10 -> FAIL)
  const falseReversalGate =
    baselineCorrectQuestionCount > 0 &&
    BigInt(falseReversalQuestionCount) * 10n >
      BigInt(baselineCorrectQuestionCount)
      ? "FAIL"
      : "PASS";

  // Stop-loss Gate 3: Object-card citedStatusAlerts usefulness & Q06 probe
  if (
    resultsPayload.q06Passed !== undefined &&
    typeof resultsPayload.q06Passed !== "boolean"
  ) {
    throw new Error("q06Passed must be a boolean when provided");
  }
  const q06Question = questionsById.get("Q06");
  const q06CandidateTrials = grouped.get("Q06").get("meru_v098_candidate");
  const q06TrialsPassed =
    q06CandidateTrials.length === REQUIRED_REPETITIONS &&
    q06CandidateTrials.every(
      (t) =>
        equalExactRational(t._exactScore, EXACT_ONE) &&
        t.verdict === q06Question.expectedVerdict,
    );
  const q06OverrideRejected =
    resultsPayload.q06Passed === true && !q06TrialsPassed;
  const effectiveQ06Passed =
    q06TrialsPassed && resultsPayload.q06Passed !== false;
  const sample = resultsPayload.objectCardAlertSample ?? null;
  let sampleUsefulRatio = null;
  let sampleFailed = false;
  if (sample !== null && sample !== undefined) {
    const exactSampleSize = isPlainObject(sample)
      ? tryParseExactSafeInteger(
          sample.sampleSize,
          getRawDecimalSource(sample, "sampleSize"),
        )
      : null;
    const exactUsefulCount = isPlainObject(sample)
      ? tryParseExactSafeInteger(
          sample.usefulCount,
          getRawDecimalSource(sample, "usefulCount"),
        )
      : null;
    if (
      exactSampleSize === null ||
      exactUsefulCount === null ||
      exactSampleSize <= 0n ||
      exactUsefulCount < 0n ||
      exactUsefulCount > exactSampleSize
    ) {
      throw new Error(
        "objectCardAlertSample must have positive safe-integer sampleSize and safe-integer 0 <= usefulCount <= sampleSize",
      );
    }
    sampleUsefulRatio = roundExactRationalTo4(exactUsefulCount, exactSampleSize);
    // Exact < 1/2 threshold without floating-point rounding drift
    if (exactUsefulCount * 2n < exactSampleSize) {
      sampleFailed = true;
    }
  }
  const objectCardAlertGate =
    !effectiveQ06Passed || sampleFailed ? "ROLLBACK_OBJECT_CARD_ALERTS" : "PASS";

  // Stop-loss Gate 4: P1-4 reopen gate (exact representativeSavingsPct >= 15 and readingRegressionCount === 0)
  const p14 = resultsPayload.p14Measurement ?? null;
  let p14ReopenGate = "HOLD";
  if (p14 !== null && p14 !== undefined) {
    const rawSavingsPct = isPlainObject(p14)
      ? getRawDecimalSource(p14, "representativeSavingsPct")
      : undefined;
    const exactReadingRegressionCount = isPlainObject(p14)
      ? tryParseExactSafeInteger(
          p14.readingRegressionCount,
          getRawDecimalSource(p14, "readingRegressionCount"),
        )
      : null;
    if (
      !isPlainObject(p14) ||
      typeof p14.representativeSavingsPct !== "number" ||
      !Number.isFinite(p14.representativeSavingsPct) ||
      exactReadingRegressionCount === null ||
      exactReadingRegressionCount < 0n
    ) {
      throw new Error(
        "p14Measurement must include finite numeric representativeSavingsPct and non-negative safe-integer readingRegressionCount",
      );
    }
    const exactSavingsPct = parseExactDecimal(
      p14.representativeSavingsPct,
      rawSavingsPct,
    );
    if (
      compareExactRational(exactSavingsPct, EXACT_FIFTEEN) >= 0 &&
      exactReadingRegressionCount === 0n
    ) {
      p14ReopenGate = "ELIGIBLE_FOR_V099";
    }
  }

  return {
    schemaVersion: "phase1-eval-score.v1",
    corpusVersion: CORPUS_VERSION,
    experimentA: scoreExperimentA(resultsPayload.experimentA, corpus),
    experimentB: {
      totalReadTrials: trials.length,
      questionCount: REQUIRED_QUESTION_COUNT,
      arms: [...EVAL_ARMS],
      repetitionsPerArm: REQUIRED_REPETITIONS,
      armStats,
      questionMeans,
      comparisonVsMarkdown: {
        wins: winsVsMarkdown,
        losses: lossesVsMarkdown,
        ties: tiesVsMarkdown,
        netQuestionWins,
      },
      comparisonVsV097: {
        wins: winsVsV097,
        losses: lossesVsV097,
        ties: tiesVsV097,
        netQuestionWins: netQuestionWinsVsV097,
      },
      falseReversal: {
        reversedQuestionCount: falseReversalQuestionCount,
        baselineCorrectQuestionCount,
        reversedQuestionIds,
        falseReversalRate,
      },
    },
    gates: {
      readEnhancementGate,
      falseReversalGate,
      objectCardAlertGate,
      p14ReopenGate,
      details: {
        netQuestionWinsThreshold: 2,
        falseReversalRateThreshold: 0.1,
        q06Passed: effectiveQ06Passed,
        q06PassedFromTrials: q06TrialsPassed,
        q06OverrideRejected,
        objectCardAlertSampleUsefulRatio: sampleUsefulRatio,
        p14Measurement: p14,
      },
    },
  };
}

function buildSyntheticExperimentBTrials(scoreMapByArm) {
  const corpus = buildFrozenCorpusData();
  const trials = [];
  for (const q of corpus.experimentBQuestions.questions) {
    for (const arm of EVAL_ARMS) {
      const score = scoreMapByArm[arm][q.id];
      const verdict =
        score >= 1
          ? q.expectedVerdict
          : q.conditionFlags.hasBlockingCondition
            ? "GO"
            : "NO_GO";
      for (let repetition = 1; repetition <= REQUIRED_REPETITIONS; repetition += 1) {
        trials.push({
          questionId: q.id,
          arm,
          repetition,
          score,
          verdict,
        });
      }
    }
  }
  return trials;
}

/**
 * Deterministic offline self-test:
 *   1. Exports frozen synthetic corpus into a temp directory and verifies SHA-256 + lossless parity + zero ACL leaks.
 *   2. Exercises Experiment A & Experiment B (60 read trials) scoring and EVERY stop-loss gate.
 */
export function runSelfTest() {
  const canonicalTmpRoot = (() => {
    const rawTmp = os.tmpdir();
    try {
      return fs.realpathSync(rawTmp);
    } catch {
      return rawTmp;
    }
  })();
  const tempRoot = fs.mkdtempSync(
    path.join(canonicalTmpRoot, "meru-eval-phase1-"),
  );
  try {
    const corpusDir = path.join(tempRoot, "corpus");
    const corpusDir2 = path.join(tempRoot, "corpus-repro");
    const exported = exportFrozenCorpus(corpusDir);
    const exported2 = exportFrozenCorpus(corpusDir2);
    if (exported.manifestSha256 !== exported2.manifestSha256) {
      throw new Error("Non-deterministic corpus export detected across identical runs");
    }
    const verified = verifyFrozenCorpus(corpusDir);

    const syntheticExperimentA = [
      {
        promptId: "WA01",
        arm: "markdown_grep",
        retainedConditions: 0.67,
        attributionFidelity: 0.5,
        evidenceFidelity: 0.5,
        writeCostTokens: 640,
      },
      {
        promptId: "WA01",
        arm: "meru_v098_candidate",
        retainedConditions: 1.0,
        attributionFidelity: 1.0,
        evidenceFidelity: 1.0,
        writeCostTokens: 520,
      },
    ];

    // Scenario 1: Clear pass across all gates
    const passingScores = {
      markdown_grep: {
        Q01: 0, Q02: 0, Q03: 0, Q04: 1, Q05: 0,
        Q06: 0, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v097_baseline: {
        Q01: 0, Q02: 0, Q03: 1, Q04: 1, Q05: 0,
        Q06: 0, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v098_candidate: {
        Q01: 1, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
    };
    const passingReport = scoreEvaluationResults({
      experimentA: syntheticExperimentA,
      experimentB: buildSyntheticExperimentBTrials(passingScores),
      objectCardAlertSample: { sampleSize: 20, usefulCount: 16 },
      p14Measurement: { representativeSavingsPct: 18.5, readingRegressionCount: 0 },
    });
    if (passingReport.experimentB.totalReadTrials !== 60) {
      throw new Error("Expected 60 read trials in passing scenario");
    }
    if (passingReport.gates.readEnhancementGate !== "PASS") {
      throw new Error("Expected readEnhancementGate=PASS in passing scenario");
    }
    if (passingReport.gates.falseReversalGate !== "PASS") {
      throw new Error("Expected falseReversalGate=PASS in passing scenario");
    }
    if (passingReport.gates.objectCardAlertGate !== "PASS") {
      throw new Error("Expected objectCardAlertGate=PASS in passing scenario");
    }
    if (passingReport.gates.p14ReopenGate !== "ELIGIBLE_FOR_V099") {
      throw new Error("Expected p14ReopenGate=ELIGIBLE_FOR_V099 in passing scenario");
    }

    // Scenario 2: Tie halt — v0.9.8 wins ONLY 1 question across 2 reps (must aggregate to +1, NOT +2!)
    const tieScores = {
      markdown_grep: {
        Q01: 0, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v097_baseline: {
        Q01: 0, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v098_candidate: {
        Q01: 1, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
    };
    const tieReport = scoreEvaluationResults({
      experimentB: buildSyntheticExperimentBTrials(tieScores),
    });
    if (tieReport.experimentB.comparisonVsMarkdown.netQuestionWins !== 1) {
      throw new Error(
        `Question-level aggregation broken: expected netQuestionWins=1, got ${tieReport.experimentB.comparisonVsMarkdown.netQuestionWins}`,
      );
    }
    if (tieReport.gates.readEnhancementGate !== "TIE_HALT_READ_ENHANCEMENTS") {
      throw new Error("Expected TIE_HALT_READ_ENHANCEMENTS when netQuestionWins=1");
    }
    if (tieReport.gates.p14ReopenGate !== "HOLD") {
      throw new Error("Expected p14ReopenGate=HOLD when p14Measurement omitted");
    }

    // Scenario 3: Independent false-reversal failure despite high aggregate accuracy (0.8) & netQuestionWins=2
    const reversalScores = {
      markdown_grep: {
        Q01: 0, Q02: 0, Q03: 0, Q04: 0, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v097_baseline: {
        Q01: 0, Q02: 0, Q03: 0, Q04: 0, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v098_candidate: {
        Q01: 1, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 0, Q09: 0, Q10: 1,
      },
    };
    const reversalReport = scoreEvaluationResults({
      experimentB: buildSyntheticExperimentBTrials(reversalScores),
    });
    if (reversalReport.gates.readEnhancementGate !== "PASS") {
      throw new Error("Expected readEnhancementGate=PASS in false-reversal scenario");
    }
    if (reversalReport.gates.falseReversalGate !== "FAIL") {
      throw new Error("Expected falseReversalGate=FAIL independently of aggregate accuracy");
    }
    if (reversalReport.experimentB.armStats.meru_v098_candidate.sufficientEvidenceFalseBlockRate <= 0) {
      throw new Error("Expected non-zero sufficientEvidenceFalseBlockRate in false-reversal scenario");
    }

    // Scenario 4: Object-card rollback gate (both sample < 50% and Q06 failure)
    const rollbackBySampleReport = scoreEvaluationResults({
      experimentB: buildSyntheticExperimentBTrials(passingScores),
      objectCardAlertSample: { sampleSize: 20, usefulCount: 9 },
      p14Measurement: { representativeSavingsPct: 12, readingRegressionCount: 0 },
    });
    if (rollbackBySampleReport.gates.objectCardAlertGate !== "ROLLBACK_OBJECT_CARD_ALERTS") {
      throw new Error("Expected ROLLBACK_OBJECT_CARD_ALERTS when sample usefulness < 0.5");
    }
    if (rollbackBySampleReport.gates.p14ReopenGate !== "HOLD") {
      throw new Error("Expected p14ReopenGate=HOLD when savings < 15%");
    }

    const q06FailScores = {
      ...passingScores,
      meru_v098_candidate: { ...passingScores.meru_v098_candidate, Q06: 0 },
    };
    const rollbackByQ06Report = scoreEvaluationResults({
      experimentB: buildSyntheticExperimentBTrials(q06FailScores),
      objectCardAlertSample: { sampleSize: 20, usefulCount: 18 },
      p14Measurement: { representativeSavingsPct: 22, readingRegressionCount: 1 },
    });
    if (rollbackByQ06Report.gates.objectCardAlertGate !== "ROLLBACK_OBJECT_CARD_ALERTS") {
      throw new Error("Expected ROLLBACK_OBJECT_CARD_ALERTS when Q06 fails");
    }
    if (rollbackByQ06Report.gates.p14ReopenGate !== "HOLD") {
      throw new Error("Expected p14ReopenGate=HOLD when readingRegressionCount > 0");
    }

    // Scenario 5: Shape validation rejects incomplete trial count
    let shapeValidationCaught = false;
    try {
      scoreEvaluationResults({
        experimentB: buildSyntheticExperimentBTrials(passingScores).slice(0, 59),
      });
    } catch {
      shapeValidationCaught = true;
    }
    if (!shapeValidationCaught) {
      throw new Error("Expected shape validation to reject 59 Experiment B trials");
    }

    // Scenario 6 (E3): Missing / invalid verdict & invalid score must throw
    const missingVerdictTrials = buildSyntheticExperimentBTrials(passingScores).map(
      (t, idx) => (idx === 0 ? { ...t, verdict: undefined } : t),
    );
    let missingVerdictRejected = false;
    try {
      scoreEvaluationResults({ experimentB: missingVerdictTrials });
    } catch (err) {
      if (err instanceof Error && /verdict/i.test(err.message)) {
        missingVerdictRejected = true;
      }
    }
    if (!missingVerdictRejected) {
      throw new Error("Expected missing Experiment B trial verdict to throw");
    }

    const invalidVerdictTrials = buildSyntheticExperimentBTrials(passingScores).map(
      (t, idx) => (idx === 0 ? { ...t, verdict: "MAYBE" } : t),
    );
    let invalidVerdictRejected = false;
    try {
      scoreEvaluationResults({ experimentB: invalidVerdictTrials });
    } catch (err) {
      if (err instanceof Error && /verdict/i.test(err.message)) {
        invalidVerdictRejected = true;
      }
    }
    if (!invalidVerdictRejected) {
      throw new Error("Expected invalid Experiment B trial verdict to throw");
    }

    const invalidScoreTrials = buildSyntheticExperimentBTrials(passingScores).map(
      (t, idx) => (idx === 0 ? { ...t, score: Number.NaN } : t),
    );
    let invalidScoreRejected = false;
    try {
      scoreEvaluationResults({ experimentB: invalidScoreTrials });
    } catch (err) {
      if (err instanceof Error && /score/i.test(err.message)) {
        invalidScoreRejected = true;
      }
    }
    if (!invalidScoreRejected) {
      throw new Error("Expected non-finite Experiment B trial score to throw");
    }

    // Scenario 7 (E4): q06Passed: true cannot override failing Q06 candidate trials
    const q06ContradictionReport = scoreEvaluationResults({
      experimentB: buildSyntheticExperimentBTrials(q06FailScores),
      q06Passed: true,
      objectCardAlertSample: { sampleSize: 20, usefulCount: 20 },
    });
    if (
      q06ContradictionReport.gates.objectCardAlertGate !==
        "ROLLBACK_OBJECT_CARD_ALERTS" ||
      q06ContradictionReport.gates.details.q06Passed !== false ||
      q06ContradictionReport.gates.details.q06PassedFromTrials !== false ||
      q06ContradictionReport.gates.details.q06OverrideRejected !== true
    ) {
      throw new Error(
        "Expected q06Passed=true contradiction with failing Q06 trials to yield ROLLBACK_OBJECT_CARD_ALERTS",
      );
    }

    // Scenario 8 (E5): Stray unmanifested file fails verification & re-export removes it
    const staleFilePath = path.join(corpusDir, "markdown-corpus", "stale.md");
    fs.writeFileSync(staleFilePath, "# Stale unmanifested note\n", "utf8");
    const staleVerify = verifyFrozenCorpus(corpusDir);
    if (
      staleVerify.verified !== false ||
      staleVerify.zeroLeaksConfirmed !== false ||
      !Array.isArray(staleVerify.unexpectedFiles) ||
      !staleVerify.unexpectedFiles.includes("markdown-corpus/stale.md")
    ) {
      throw new Error(
        "Expected stray unmanifested markdown-corpus/stale.md to fail verifyFrozenCorpus with verified=false and zeroLeaksConfirmed=false",
      );
    }

    const staleLeakPath = path.join(corpusDir, "markdown-corpus", "stale-leak.md");
    fs.writeFileSync(
      staleLeakPath,
      "Accidental leak: rec_secret_key_rotation\n",
      "utf8",
    );
    let staleLeakFileRejected = false;
    try {
      verifyFrozenCorpus(corpusDir);
    } catch (err) {
      if (
        err instanceof Error &&
        /leak/i.test(err.message) &&
        err.message.includes("rec_secret_key_rotation")
      ) {
        staleLeakFileRejected = true;
      }
    }
    if (!staleLeakFileRejected) {
      throw new Error(
        "Expected forbidden leak term in unmanifested file to be caught by verifyFrozenCorpus",
      );
    }

    exportFrozenCorpus(corpusDir);
    if (fs.existsSync(staleFilePath) || fs.existsSync(staleLeakPath)) {
      throw new Error("Expected re-exporting frozen corpus to remove stale files");
    }
    const cleanVerifyAfterReexport = verifyFrozenCorpus(corpusDir);
    if (
      cleanVerifyAfterReexport.verified !== true ||
      cleanVerifyAfterReexport.zeroLeaksConfirmed !== true ||
      cleanVerifyAfterReexport.unexpectedFiles.length !== 0
    ) {
      throw new Error(
        "Expected corpus verification to pass cleanly after re-export removed stale files",
      );
    }

    // Scenario 9 (E7): Strict Experiment A validation rejects unknown promptId, unknown arm, duplicates, and non-arrays
    let experimentAUnknownPromptRejected = false;
    try {
      scoreEvaluationResults({
        experimentA: [
          {
            promptId: "WA99",
            arm: "meru_v098_candidate",
            retainedConditions: 1,
            attributionFidelity: 1,
            evidenceFidelity: 1,
            writeCostTokens: 100,
          },
        ],
        experimentB: buildSyntheticExperimentBTrials(passingScores),
      });
    } catch (err) {
      if (err instanceof Error && /Unknown Experiment A promptId/i.test(err.message)) {
        experimentAUnknownPromptRejected = true;
      }
    }
    if (!experimentAUnknownPromptRejected) {
      throw new Error("Expected unknown Experiment A promptId to throw");
    }

    let experimentAUnknownArmRejected = false;
    try {
      scoreEvaluationResults({
        experimentA: [
          {
            promptId: "WA01",
            arm: "unknown_arm",
            retainedConditions: 1,
            attributionFidelity: 1,
            evidenceFidelity: 1,
            writeCostTokens: 100,
          },
        ],
        experimentB: buildSyntheticExperimentBTrials(passingScores),
      });
    } catch (err) {
      if (err instanceof Error && /Unknown Experiment A arm/i.test(err.message)) {
        experimentAUnknownArmRejected = true;
      }
    }
    if (!experimentAUnknownArmRejected) {
      throw new Error("Expected unknown Experiment A arm to throw");
    }

    let experimentADuplicateRejected = false;
    try {
      scoreEvaluationResults({
        experimentA: [
          syntheticExperimentA[0],
          { ...syntheticExperimentA[0] },
        ],
        experimentB: buildSyntheticExperimentBTrials(passingScores),
      });
    } catch (err) {
      if (err instanceof Error && /Duplicate Experiment A trial/i.test(err.message)) {
        experimentADuplicateRejected = true;
      }
    }
    if (!experimentADuplicateRejected) {
      throw new Error("Expected duplicate Experiment A trial to throw");
    }

    let experimentANonArrayRejected = false;
    try {
      scoreEvaluationResults({
        experimentA: { invalid: true },
        experimentB: buildSyntheticExperimentBTrials(passingScores),
      });
    } catch (err) {
      if (err instanceof Error && /Experiment A/i.test(err.message)) {
        experimentANonArrayRejected = true;
      }
    }
    if (!experimentANonArrayRejected) {
      throw new Error("Expected non-array Experiment A payload to throw");
    }

    // Scenario 10 (R2 P1-1): Exporting into a non-empty directory without a prior Phase 1 manifest
    // MUST throw and preserve existing files completely untouched.
    const nonEmptyUserDir = path.join(tempRoot, "user-existing-dir");
    fs.mkdirSync(nonEmptyUserDir, { recursive: true });
    const userNotePath = path.join(nonEmptyUserDir, "notes.txt");
    const userNoteBody = "important user notes — must never be deleted\n";
    fs.writeFileSync(userNotePath, userNoteBody, "utf8");
    let nonEmptyFirstExportRejected = false;
    try {
      exportFrozenCorpus(nonEmptyUserDir);
    } catch (err) {
      if (
        err instanceof Error &&
        /Refusing to export into non-empty directory without an existing Phase 1 corpus manifest/i.test(
          err.message,
        )
      ) {
        nonEmptyFirstExportRejected = true;
      }
    }
    if (
      !nonEmptyFirstExportRejected ||
      !fs.existsSync(userNotePath) ||
      fs.readFileSync(userNotePath, "utf8") !== userNoteBody ||
      fs.existsSync(path.join(nonEmptyUserDir, "manifest.json"))
    ) {
      throw new Error(
        "Expected first export into non-empty directory without prior Phase 1 manifest to throw and leave notes.txt untouched",
      );
    }

    // Scenario 11 (R2 P2-1): Tampered manifest listing root-level unexpected.txt fails verification
    // (both without and with an excluded leak ID), and missing canonical manifest key throws.
    const tamperedDir = path.join(tempRoot, "corpus-tampered");
    exportFrozenCorpus(tamperedDir);
    const unexpectedRootPath = path.join(tamperedDir, "unexpected.txt");
    const unexpectedBenignBody = "root-level unexpected file listed in tampered manifest\n";
    fs.writeFileSync(unexpectedRootPath, unexpectedBenignBody, "utf8");
    const tamperedManifestPath = path.join(tamperedDir, "manifest.json");
    const originalManifest = JSON.parse(fs.readFileSync(tamperedManifestPath, "utf8"));
    const tamperedManifestWithUnexpected = {
      ...originalManifest,
      files: {
        ...originalManifest.files,
        "unexpected.txt": {
          sha256: sha256Hex(unexpectedBenignBody),
          bytes: Buffer.byteLength(unexpectedBenignBody, "utf8"),
        },
      },
    };
    fs.writeFileSync(
      tamperedManifestPath,
      stableJson(tamperedManifestWithUnexpected),
      "utf8",
    );
    let tamperedManifestUnexpectedRejected = false;
    try {
      verifyFrozenCorpus(tamperedDir);
    } catch (err) {
      if (
        err instanceof Error &&
        /Canonical manifest\.json byte\/digest mismatch/i.test(err.message)
      ) {
        tamperedManifestUnexpectedRejected = true;
      }
    }
    if (!tamperedManifestUnexpectedRejected) {
      throw new Error(
        "Expected tampered manifest listing root-level unexpected.txt to throw Canonical manifest.json byte/digest mismatch",
      );
    }

    const unexpectedLeakBody = "leaked id: rec_secret_key_rotation\n";
    fs.writeFileSync(unexpectedRootPath, unexpectedLeakBody, "utf8");
    const tamperedManifestWithLeak = {
      ...originalManifest,
      files: {
        ...originalManifest.files,
        "unexpected.txt": {
          sha256: sha256Hex(unexpectedLeakBody),
          bytes: Buffer.byteLength(unexpectedLeakBody, "utf8"),
        },
      },
    };
    fs.writeFileSync(
      tamperedManifestPath,
      stableJson(tamperedManifestWithLeak),
      "utf8",
    );
    let tamperedManifestLeakRejected = false;
    try {
      verifyFrozenCorpus(tamperedDir);
    } catch (err) {
      if (
        err instanceof Error &&
        /leak/i.test(err.message) &&
        err.message.includes("rec_secret_key_rotation")
      ) {
        tamperedManifestLeakRejected = true;
      }
    }
    if (!tamperedManifestLeakRejected) {
      throw new Error(
        "Expected tampered manifest listing root-level unexpected.txt with excluded leak ID to throw",
      );
    }

    fs.rmSync(unexpectedRootPath, { force: true });
    const tamperedManifestMissingCanonical = {
      ...originalManifest,
      files: { ...originalManifest.files },
    };
    delete tamperedManifestMissingCanonical.files["experiment-b-questions.json"];
    fs.writeFileSync(
      tamperedManifestPath,
      stableJson(tamperedManifestMissingCanonical),
      "utf8",
    );
    let tamperedManifestMissingCanonicalRejected = false;
    try {
      verifyFrozenCorpus(tamperedDir);
    } catch (err) {
      if (
        err instanceof Error &&
        /missing canonical corpus file/i.test(err.message)
      ) {
        tamperedManifestMissingCanonicalRejected = true;
      }
    }
    if (!tamperedManifestMissingCanonicalRejected) {
      throw new Error(
        "Expected tampered manifest omitting a canonical corpus file to throw",
      );
    }

    // Scenario 12 (R2 P1-4): Missing numeric score with boolean correct: true MUST throw (no fallback)
    const missingScoreBooleanCorrectTrials = buildSyntheticExperimentBTrials(
      passingScores,
    ).map((t, idx) => {
      if (idx !== 0) return t;
      const { score: _removed, ...rest } = t;
      return { ...rest, correct: true };
    });
    let booleanCorrectFallbackRejected = false;
    try {
      scoreEvaluationResults({ experimentB: missingScoreBooleanCorrectTrials });
    } catch (err) {
      if (
        err instanceof Error &&
        /Experiment B trial requires a finite numeric score in \[0, 1\]/i.test(
          err.message,
        )
      ) {
        booleanCorrectFallbackRejected = true;
      }
    }
    if (!booleanCorrectFallbackRejected) {
      throw new Error(
        "Expected Experiment B trial with missing score and boolean correct=true to throw",
      );
    }

    // Scenario 13 (R2 P1-5): Unrounded gate comparisons & strict Q06 score + verdict verification
    // 13a: 0.89999 vs 0.9 counts as a LOSS (not a tie via round4), yielding netQuestionWins=1 -> TIE_HALT
    const unroundedLossScores = {
      markdown_grep: {
        Q01: 0, Q02: 0, Q03: 0.9, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v097_baseline: {
        Q01: 0, Q02: 0, Q03: 0.9, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v098_candidate: {
        Q01: 1, Q02: 1, Q03: 0.89999, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
    };
    const unroundedLossReport = scoreEvaluationResults({
      experimentB: buildSyntheticExperimentBTrials(unroundedLossScores),
    });
    const unroundedLossTieHaltVerified =
      unroundedLossReport.experimentB.comparisonVsMarkdown.wins === 2 &&
      unroundedLossReport.experimentB.comparisonVsMarkdown.losses === 1 &&
      unroundedLossReport.experimentB.comparisonVsMarkdown.netQuestionWins === 1 &&
      unroundedLossReport.gates.readEnhancementGate === "TIE_HALT_READ_ENHANCEMENTS";
    if (!unroundedLossTieHaltVerified) {
      throw new Error(
        `Expected unrounded 0.89999 vs 0.9 to count as a loss (netQuestionWins=1 -> TIE_HALT_READ_ENHANCEMENTS), got netQuestionWins=${unroundedLossReport.experimentB.comparisonVsMarkdown.netQuestionWins}, gate=${unroundedLossReport.gates.readEnhancementGate}`,
      );
    }

    // 13b: Unrounded 0.99999 vs baseline 1 counts as a false reversal (not masked by round4 -> 1)
    const unroundedReversalScores = {
      markdown_grep: {
        Q01: 0, Q02: 0, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v097_baseline: {
        Q01: 0, Q02: 0, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v098_candidate: {
        Q01: 1, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 0.99999,
      },
    };
    const unroundedReversalReport = scoreEvaluationResults({
      experimentB: buildSyntheticExperimentBTrials(unroundedReversalScores),
    });
    const unroundedFalseReversalVerified =
      unroundedReversalReport.experimentB.falseReversal.reversedQuestionCount === 1 &&
      unroundedReversalReport.experimentB.falseReversal.reversedQuestionIds.includes("Q10") &&
      unroundedReversalReport.gates.falseReversalGate === "FAIL";
    if (!unroundedFalseReversalVerified) {
      throw new Error(
        "Expected unrounded 0.99999 candidate score vs baseline 1 to count as a false reversal and fail falseReversalGate",
      );
    }

    // 13c: Q06 candidate trials [1, 0.99998] (mean 0.99999, rounds to 1) MUST roll back
    const q06SubUnitTrials = buildSyntheticExperimentBTrials(passingScores).map((t) =>
      t.questionId === "Q06" &&
      t.arm === "meru_v098_candidate" &&
      t.repetition === 2
        ? { ...t, score: 0.99998 }
        : t,
    );
    const q06SubUnitReport = scoreEvaluationResults({
      experimentB: q06SubUnitTrials,
      objectCardAlertSample: { sampleSize: 20, usefulCount: 20 },
    });
    const q06SubUnitRollbackVerified =
      q06SubUnitReport.gates.objectCardAlertGate === "ROLLBACK_OBJECT_CARD_ALERTS" &&
      q06SubUnitReport.gates.details.q06PassedFromTrials === false &&
      q06SubUnitReport.gates.details.q06Passed === false;
    if (!q06SubUnitRollbackVerified) {
      throw new Error(
        "Expected Q06 candidate scores [1, 0.99998] to fail Q06 and trigger ROLLBACK_OBJECT_CARD_ALERTS",
      );
    }

    // 13d: Q06 candidate trial with score=1 but wrong verdict "GO" against expected "NO_GO" MUST roll back
    const q06WrongVerdictTrials = buildSyntheticExperimentBTrials(passingScores).map(
      (t) =>
        t.questionId === "Q06" &&
        t.arm === "meru_v098_candidate" &&
        t.repetition === 1
          ? { ...t, score: 1, verdict: "GO" }
          : t,
    );
    const q06WrongVerdictReport = scoreEvaluationResults({
      experimentB: q06WrongVerdictTrials,
      objectCardAlertSample: { sampleSize: 20, usefulCount: 20 },
    });
    const q06WrongVerdictRollbackVerified =
      q06WrongVerdictReport.gates.objectCardAlertGate === "ROLLBACK_OBJECT_CARD_ALERTS" &&
      q06WrongVerdictReport.gates.details.q06PassedFromTrials === false &&
      q06WrongVerdictReport.gates.details.q06Passed === false;
    if (!q06WrongVerdictRollbackVerified) {
      throw new Error(
        "Expected Q06 candidate trial with score=1 and verdict=GO against expected NO_GO to trigger ROLLBACK_OBJECT_CARD_ALERTS",
      );
    }

    // Scenario 14 (Cycle 2 Redesign A): Strict ownership vs deletion boundary,
    // canonical digest authority, symlink rejection, and exact BigInt rational gates

    // 14a: Placeholder manifest + notes.txt fails export and preserves notes.txt
    const placeholderDir = path.join(tempRoot, "placeholder-manifest-dir");
    fs.mkdirSync(placeholderDir, { recursive: true });
    const placeholderNotePath = path.join(placeholderDir, "notes.txt");
    const placeholderNoteBody = "user notes alongside placeholder manifest\n";
    fs.writeFileSync(placeholderNotePath, placeholderNoteBody, "utf8");
    fs.writeFileSync(
      path.join(placeholderDir, "manifest.json"),
      stableJson({ corpusVersion: "v0.9.8-phase1-placeholder", files: {} }),
      "utf8",
    );
    let placeholderManifestRejected = false;
    try {
      exportFrozenCorpus(placeholderDir);
    } catch {
      placeholderManifestRejected = true;
    }
    placeholderManifestRejected =
      placeholderManifestRejected &&
      fs.existsSync(placeholderNotePath) &&
      fs.readFileSync(placeholderNotePath, "utf8") === placeholderNoteBody &&
      !fs.existsSync(path.join(placeholderDir, "canonical-snapshot.json"));
    if (!placeholderManifestRejected) {
      throw new Error(
        "Expected placeholder manifest + notes.txt to fail export without mutating notes.txt",
      );
    }

    // 14b: Copied-only canonical manifest.json (missing 47 payload files) + notes.txt fails export
    const copiedManifestDir = path.join(tempRoot, "copied-only-manifest-dir");
    fs.mkdirSync(copiedManifestDir, { recursive: true });
    const copiedNotePath = path.join(copiedManifestDir, "notes.txt");
    const copiedNoteBody = "user notes alongside copied-only manifest\n";
    fs.writeFileSync(copiedNotePath, copiedNoteBody, "utf8");
    fs.copyFileSync(
      path.join(corpusDir, "manifest.json"),
      path.join(copiedManifestDir, "manifest.json"),
    );
    let copiedOnlyManifestRejected = false;
    try {
      exportFrozenCorpus(copiedManifestDir);
    } catch {
      copiedOnlyManifestRejected = true;
    }
    copiedOnlyManifestRejected =
      copiedOnlyManifestRejected &&
      fs.existsSync(copiedNotePath) &&
      fs.readFileSync(copiedNotePath, "utf8") === copiedNoteBody &&
      !fs.existsSync(path.join(copiedManifestDir, "canonical-snapshot.json"));
    if (!copiedOnlyManifestRejected) {
      throw new Error(
        "Expected copied-only valid manifest without 47 canonical payloads to fail export and preserve notes.txt",
      );
    }

    // 14c: Valid prior corpus + root-level notes.txt (and unmanaged top-level dir) fails export & preserves files
    const validWithRootNoteDir = path.join(tempRoot, "valid-with-root-note");
    exportFrozenCorpus(validWithRootNoteDir);
    const rootNotePath = path.join(validWithRootNoteDir, "notes.txt");
    const rootNoteBody = "root-level unmanaged note alongside valid corpus\n";
    fs.writeFileSync(rootNotePath, rootNoteBody, "utf8");
    const managedStaleBesideRootNote = path.join(
      validWithRootNoteDir,
      "markdown-corpus",
      "stale.md",
    );
    fs.writeFileSync(managedStaleBesideRootNote, "# should remain untouched on abort\n", "utf8");
    let rootUnmanagedFileRejected = false;
    try {
      exportFrozenCorpus(validWithRootNoteDir);
    } catch (err) {
      if (
        err instanceof Error &&
        /unexpected unmanaged file outside markdown-corpus\//i.test(err.message)
      ) {
        rootUnmanagedFileRejected = true;
      }
    }
    rootUnmanagedFileRejected =
      rootUnmanagedFileRejected &&
      fs.existsSync(rootNotePath) &&
      fs.readFileSync(rootNotePath, "utf8") === rootNoteBody &&
      fs.existsSync(managedStaleBesideRootNote);
    if (!rootUnmanagedFileRejected) {
      throw new Error(
        "Expected valid prior corpus + root-level notes.txt to refuse export with zero mutation",
      );
    }

    // Remove root note, add unmanaged top-level directory -> must also refuse without mutating
    fs.rmSync(rootNotePath, { force: true });
    const extraTopDir = path.join(validWithRootNoteDir, "user-extra");
    fs.mkdirSync(extraTopDir, { recursive: true });
    let unmanagedTopDirRejected = false;
    try {
      exportFrozenCorpus(validWithRootNoteDir);
    } catch (err) {
      if (
        err instanceof Error &&
        /unexpected unmanaged directory outside markdown-corpus\//i.test(err.message)
      ) {
        unmanagedTopDirRejected = true;
      }
    }
    unmanagedTopDirRejected =
      unmanagedTopDirRejected && fs.existsSync(extraTopDir);
    if (!unmanagedTopDirRejected) {
      throw new Error(
        "Expected valid prior corpus + unmanaged top-level directory to refuse export without mutation",
      );
    }

    // 14d: Remove unmanaged top-level dir, keep ONLY markdown-corpus/stale.md -> re-export succeeds and cleans stale.md
    fs.rmdirSync(extraTopDir);
    exportFrozenCorpus(validWithRootNoteDir);
    const managedStaleReexportVerified =
      !fs.existsSync(managedStaleBesideRootNote) &&
      verifyFrozenCorpus(validWithRootNoteDir).verified === true;
    if (!managedStaleReexportVerified) {
      throw new Error(
        "Expected valid prior corpus + markdown-corpus/stale.md to succeed re-export and clean stale.md",
      );
    }

    // 14e: Symlink substitution fails BOTH exportFrozenCorpus and verifyFrozenCorpus
    const symlinkCorpusDir = path.join(tempRoot, "corpus-symlink");
    exportFrozenCorpus(symlinkCorpusDir);
    const symlinkTargetCopy = path.join(tempRoot, "rec-copy.md");
    const targetRecRel = "markdown-corpus/records/rec_cache_upgrade_go.md";
    const targetRecAbs = path.join(symlinkCorpusDir, targetRecRel);
    fs.copyFileSync(targetRecAbs, symlinkTargetCopy);
    fs.rmSync(targetRecAbs, { force: true });
    fs.symlinkSync(symlinkTargetCopy, targetRecAbs);
    let symlinkVerifyRejected = false;
    try {
      verifyFrozenCorpus(symlinkCorpusDir);
    } catch (err) {
      if (err instanceof Error && /symlink/i.test(err.message)) {
        symlinkVerifyRejected = true;
      }
    }
    let symlinkExportRejected = false;
    try {
      exportFrozenCorpus(symlinkCorpusDir);
    } catch (err) {
      if (err instanceof Error && /symlink/i.test(err.message)) {
        symlinkExportRejected = true;
      }
    }
    if (!symlinkVerifyRejected || !symlinkExportRejected) {
      throw new Error(
        "Expected symlink substitution inside corpus dir to fail both verifyFrozenCorpus and exportFrozenCorpus",
      );
    }

    // 14f: Coordinated file + manifest.json tampering fails verifyFrozenCorpus
    // AND tampered corpus refuses exportFrozenCorpus while preserving unmanaged files
    const coordTamperDir = path.join(tempRoot, "corpus-coord-tamper");
    exportFrozenCorpus(coordTamperDir);
    const coordRecAbs = path.join(coordTamperDir, targetRecRel);
    const coordRecModified = `${fs.readFileSync(coordRecAbs, "utf8")}\n<!-- tampered -->\n`;
    fs.writeFileSync(coordRecAbs, coordRecModified, "utf8");
    const coordManifestPath = path.join(coordTamperDir, "manifest.json");
    const coordManifest = JSON.parse(fs.readFileSync(coordManifestPath, "utf8"));
    coordManifest.files[targetRecRel] = {
      sha256: sha256Hex(coordRecModified),
      bytes: Buffer.byteLength(coordRecModified, "utf8"),
    };
    fs.writeFileSync(coordManifestPath, stableJson(coordManifest), "utf8");
    let coordinatedTamperRejected = false;
    try {
      verifyFrozenCorpus(coordTamperDir);
    } catch (err) {
      if (err instanceof Error && /mismatch/i.test(err.message)) {
        coordinatedTamperRejected = true;
      }
    }
    const coordNotePath = path.join(coordTamperDir, "notes.txt");
    const coordNoteBody = "must remain untouched when tampered corpus refuses re-export\n";
    fs.writeFileSync(coordNotePath, coordNoteBody, "utf8");
    let tamperedManifestExportRejected = false;
    try {
      exportFrozenCorpus(coordTamperDir);
    } catch {
      tamperedManifestExportRejected = true;
    }
    tamperedManifestExportRejected =
      tamperedManifestExportRejected &&
      fs.existsSync(coordNotePath) &&
      fs.readFileSync(coordNotePath, "utf8") === coordNoteBody;
    if (!coordinatedTamperRejected || !tamperedManifestExportRejected) {
      throw new Error(
        "Expected coordinated file + manifest.json tampering to fail verifyFrozenCorpus and refuse exportFrozenCorpus without mutating notes.txt",
      );
    }

    // 14g: Metadata-only drift in manifest.json (referenceTime & formatting drift) fails verifyFrozenCorpus
    const metaDriftDir = path.join(tempRoot, "corpus-meta-drift");
    exportFrozenCorpus(metaDriftDir);
    const metaDriftManifestPath = path.join(metaDriftDir, "manifest.json");
    const metaDriftManifest = JSON.parse(
      fs.readFileSync(metaDriftManifestPath, "utf8"),
    );
    metaDriftManifest.referenceTime = "2099-01-01T00:00:00.000Z";
    fs.writeFileSync(metaDriftManifestPath, stableJson(metaDriftManifest), "utf8");
    let metadataDriftRejected = false;
    try {
      verifyFrozenCorpus(metaDriftDir);
    } catch (err) {
      if (err instanceof Error && /metadata drift/i.test(err.message)) {
        metadataDriftRejected = true;
      }
    }
    // Restore canonical metadata with minified formatting drift -> raw manifest byte check must reject
    fs.writeFileSync(
      metaDriftManifestPath,
      JSON.stringify(JSON.parse(fs.readFileSync(path.join(corpusDir, "manifest.json"), "utf8"))),
      "utf8",
    );
    let manifestFormatDriftRejected = false;
    try {
      verifyFrozenCorpus(metaDriftDir);
    } catch (err) {
      if (err instanceof Error && /manifest\.json byte\/digest mismatch/i.test(err.message)) {
        manifestFormatDriftRejected = true;
      }
    }
    if (!metadataDriftRejected || !manifestFormatDriftRejected) {
      throw new Error(
        "Expected metadata-only drift and manifest formatting drift to fail verifyFrozenCorpus",
      );
    }

    // 14h: Exact BigInt false-reversal check:
    //   - [1, 0.9999999999999999] with 9 baseline-perfect questions => exact 1/9 > 1/10 -> FAIL
    //   - [1, 0.9999999999999999] with 10 baseline-perfect questions => exact 1/10 <= 1/10 -> PASS
    //   - Independent baseline arms: [1, 0.9999999999999999] vs [0.9999999999999999, 1] is NOT baseline-perfect
    const nineBaselinePerfectScores = {
      markdown_grep: {
        Q01: 0, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v097_baseline: {
        Q01: 0, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v098_candidate: {
        Q01: 1, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
    };
    const exactOneNinthTrials = buildSyntheticExperimentBTrials(
      nineBaselinePerfectScores,
    ).map((t) =>
      t.questionId === "Q10" &&
      t.arm === "meru_v098_candidate" &&
      t.repetition === 2
        ? { ...t, score: 0.9999999999999999 }
        : t,
    );
    const exactOneNinthReport = scoreEvaluationResults({
      experimentB: exactOneNinthTrials,
    });
    const exactOneNinthFailVerified =
      exactOneNinthReport.experimentB.comparisonVsMarkdown.losses === 1 &&
      exactOneNinthReport.experimentB.falseReversal.baselineCorrectQuestionCount === 9 &&
      exactOneNinthReport.experimentB.falseReversal.reversedQuestionCount === 1 &&
      exactOneNinthReport.experimentB.falseReversal.reversedQuestionIds.includes("Q10") &&
      exactOneNinthReport.gates.falseReversalGate === "FAIL";

    const tenBaselinePerfectScores = {
      markdown_grep: {
        Q01: 1, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v097_baseline: {
        Q01: 1, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
      meru_v098_candidate: {
        Q01: 1, Q02: 1, Q03: 1, Q04: 1, Q05: 1,
        Q06: 1, Q07: 1, Q08: 1, Q09: 1, Q10: 1,
      },
    };
    const exactOneTenthTrials = buildSyntheticExperimentBTrials(
      tenBaselinePerfectScores,
    ).map((t) =>
      t.questionId === "Q10" &&
      t.arm === "meru_v098_candidate" &&
      t.repetition === 2
        ? { ...t, score: 0.9999999999999999 }
        : t,
    );
    const exactOneTenthReport = scoreEvaluationResults({
      experimentB: exactOneTenthTrials,
    });
    const exactOneTenthPassVerified =
      exactOneTenthReport.experimentB.falseReversal.baselineCorrectQuestionCount === 10 &&
      exactOneTenthReport.experimentB.falseReversal.reversedQuestionCount === 1 &&
      exactOneTenthReport.gates.falseReversalGate === "PASS";

    const splitBaselineNearPerfectTrials = buildSyntheticExperimentBTrials(
      nineBaselinePerfectScores,
    ).map((t) => {
      if (t.questionId === "Q10" && t.arm === "markdown_grep" && t.repetition === 2) {
        return { ...t, score: 0.9999999999999999 };
      }
      if (t.questionId === "Q10" && t.arm === "meru_v097_baseline" && t.repetition === 1) {
        return { ...t, score: 0.9999999999999999 };
      }
      if (t.questionId === "Q10" && t.arm === "meru_v098_candidate" && t.repetition === 2) {
        return { ...t, score: 0.9999999999999999 };
      }
      return t;
    });
    const splitBaselineReport = scoreEvaluationResults({
      experimentB: splitBaselineNearPerfectTrials,
    });
    const independentBaselineArmPerfectionVerified =
      splitBaselineReport.experimentB.falseReversal.baselineCorrectQuestionCount === 8 &&
      splitBaselineReport.experimentB.falseReversal.reversedQuestionCount === 0 &&
      splitBaselineReport.gates.falseReversalGate === "PASS";

    if (
      !exactOneNinthFailVerified ||
      !exactOneTenthPassVerified ||
      !independentBaselineArmPerfectionVerified
    ) {
      throw new Error(
        "Expected exact BigInt false-reversal thresholds (1/9 FAIL, 1/10 PASS, independent baseline arm perfection) to hold",
      );
    }

    // 14i: Exact BigInt decimal tie ([0.1, 0.2] vs [0.3, 0]), scientific notation (1e-7, 2.5e-12),
    // near-perfect Q06 [1, 0.9999999999999999], and safe-integer objectCardAlertSample boundaries
    const decimalTieAndSciTrials = buildSyntheticExperimentBTrials(
      tenBaselinePerfectScores,
    ).map((t) => {
      if (t.questionId === "Q01") {
        if (t.arm === "markdown_grep") {
          return { ...t, score: t.repetition === 1 ? 0.3 : 0 };
        }
        if (t.arm === "meru_v098_candidate") {
          return { ...t, score: t.repetition === 1 ? 0.1 : 0.2 };
        }
      }
      if (t.questionId === "Q02") {
        if (t.arm === "markdown_grep") {
          return { ...t, score: t.repetition === 1 ? 1e-7 : 2.5e-12 };
        }
        if (t.arm === "meru_v098_candidate") {
          return { ...t, score: t.repetition === 1 ? 1e-7 : 2.5e-12 };
        }
      }
      if (t.questionId === "Q03") {
        if (t.arm === "markdown_grep") {
          return { ...t, score: 1e-7 };
        }
        if (t.arm === "meru_v098_candidate") {
          return { ...t, score: 2e-7 };
        }
      }
      return t;
    });
    const decimalTieAndSciReport = scoreEvaluationResults({
      experimentB: decimalTieAndSciTrials,
    });
    const exactDecimalTieAndSciVerified =
      decimalTieAndSciReport.experimentB.comparisonVsMarkdown.wins === 1 &&
      decimalTieAndSciReport.experimentB.comparisonVsMarkdown.losses === 0 &&
      decimalTieAndSciReport.experimentB.comparisonVsMarkdown.ties === 9;
    if (!exactDecimalTieAndSciVerified) {
      throw new Error(
        `Expected exact BigInt decimal tie ([0.1, 0.2] == [0.3, 0]) and scientific notation comparisons to yield 1W/0L/9T, got ${JSON.stringify(decimalTieAndSciReport.experimentB.comparisonVsMarkdown)}`,
      );
    }

    const q06NearOneTrials = buildSyntheticExperimentBTrials(passingScores).map((t) =>
      t.questionId === "Q06" &&
      t.arm === "meru_v098_candidate" &&
      t.repetition === 2
        ? { ...t, score: 0.9999999999999999 }
        : t,
    );
    const q06NearOneReport = scoreEvaluationResults({
      experimentB: q06NearOneTrials,
      objectCardAlertSample: { sampleSize: 20, usefulCount: 20 },
    });
    const q06NearOneRollbackVerified =
      q06NearOneReport.gates.objectCardAlertGate === "ROLLBACK_OBJECT_CARD_ALERTS" &&
      q06NearOneReport.gates.details.q06PassedFromTrials === false;

    const hugeSafeIntSampleReport = scoreEvaluationResults({
      experimentB: buildSyntheticExperimentBTrials(passingScores),
      objectCardAlertSample: {
        sampleSize: 9007199254740991,
        usefulCount: 4503599627370495,
      },
    });
    const exactHalfSampleBoundaryVerified =
      hugeSafeIntSampleReport.gates.objectCardAlertGate ===
      "ROLLBACK_OBJECT_CARD_ALERTS";

    let nonSafeIntSampleRejected = false;
    try {
      scoreEvaluationResults({
        experimentB: buildSyntheticExperimentBTrials(passingScores),
        objectCardAlertSample: { sampleSize: 20.5, usefulCount: 10 },
      });
    } catch (err) {
      if (err instanceof Error && /safe-integer/i.test(err.message)) {
        nonSafeIntSampleRejected = true;
      }
    }
    if (
      !q06NearOneRollbackVerified ||
      !exactHalfSampleBoundaryVerified ||
      !nonSafeIntSampleRejected
    ) {
      throw new Error(
        "Expected exact BigInt Q06 near-one rollback and safe-integer objectCardAlertSample boundary checks to hold",
      );
    }

    // Scenario 15 (Cycle 2 R1 Fixes):
    // 15a (P1-3): Ancestor symlink rejection in both exportFrozenCorpus and verifyFrozenCorpus
    // while keeping macOS OS root symlinks (/var -> private/var under os.tmpdir()) working.
    const realAncestorDir = path.join(tempRoot, "real-ancestor");
    fs.mkdirSync(realAncestorDir, { recursive: true });
    const aliasAncestorDir = path.join(tempRoot, "alias-ancestor");
    fs.symlinkSync(realAncestorDir, aliasAncestorDir);
    const aliasCorpusDir = path.join(aliasAncestorDir, "corpus");
    const realCorpusDir = path.join(realAncestorDir, "corpus");

    let ancestorSymlinkExportRejected = false;
    try {
      exportFrozenCorpus(aliasCorpusDir);
    } catch (err) {
      if (err instanceof Error && /symlink ancestor/i.test(err.message)) {
        ancestorSymlinkExportRejected = true;
      }
    }
    ancestorSymlinkExportRejected =
      ancestorSymlinkExportRejected && !fs.existsSync(realCorpusDir);
    if (!ancestorSymlinkExportRejected) {
      throw new Error(
        "Expected ancestor symlink alias/corpus to fail exportFrozenCorpus with zero writes",
      );
    }

    exportFrozenCorpus(realCorpusDir);
    const realCorpusVerified = verifyFrozenCorpus(realCorpusDir).verified === true;
    let ancestorSymlinkVerifyRejected = false;
    try {
      verifyFrozenCorpus(aliasCorpusDir);
    } catch (err) {
      if (err instanceof Error && /symlink ancestor/i.test(err.message)) {
        ancestorSymlinkVerifyRejected = true;
      }
    }
    const existingAliasStalePath = path.join(
      realCorpusDir,
      "markdown-corpus",
      "stale.md",
    );
    fs.writeFileSync(existingAliasStalePath, "# untouched via alias\n", "utf8");
    let ancestorSymlinkReexportRejected = false;
    try {
      exportFrozenCorpus(aliasCorpusDir);
    } catch (err) {
      if (err instanceof Error && /symlink ancestor/i.test(err.message)) {
        ancestorSymlinkReexportRejected = true;
      }
    }
    ancestorSymlinkReexportRejected =
      ancestorSymlinkReexportRejected && fs.existsSync(existingAliasStalePath);
    if (
      !realCorpusVerified ||
      !ancestorSymlinkVerifyRejected ||
      !ancestorSymlinkReexportRejected
    ) {
      throw new Error(
        "Expected ancestor symlink alias/corpus to fail verifyFrozenCorpus and existing-corpus re-export with zero writes",
      );
    }

    // 15b (P1-4): Preserve exact raw JSON decimal lexemes before IEEE-754 rounding
    const rawScoreOverOneJson = JSON.stringify({
      experimentB: buildSyntheticExperimentBTrials(passingScores).map((t, idx) =>
        idx === 0 ? { ...t, score: "__RAW_SCORE_OVER_ONE__" } : t,
      ),
    }).replace('"__RAW_SCORE_OVER_ONE__"', "1.00000000000000001");
    let rawJsonScoreOverOneRejected = false;
    try {
      scoreEvaluationResults(parseEvaluationResultsJson(rawScoreOverOneJson));
    } catch (err) {
      if (err instanceof Error && /score/i.test(err.message)) {
        rawJsonScoreOverOneRejected = true;
      }
    }

    const rawQ06NearOneJson = JSON.stringify({
      experimentB: buildSyntheticExperimentBTrials(passingScores).map((t) =>
        t.questionId === "Q06" &&
        t.arm === "meru_v098_candidate" &&
        t.repetition === 2
          ? { ...t, score: "__RAW_Q06_NEAR_ONE__" }
          : t,
      ),
      q06Passed: true,
      objectCardAlertSample: { sampleSize: 20, usefulCount: 20 },
    }).replace('"__RAW_Q06_NEAR_ONE__"', "9.999999999999999999e-1");
    const rawQ06NearOneReport = scoreEvaluationResults(
      parseEvaluationResultsJson(rawQ06NearOneJson),
    );
    const rawJsonQ06NearOneRollbackVerified =
      rawQ06NearOneReport.gates.objectCardAlertGate ===
        "ROLLBACK_OBJECT_CARD_ALERTS" &&
      rawQ06NearOneReport.gates.details.q06PassedFromTrials === false &&
      rawQ06NearOneReport.gates.details.q06Passed === false &&
      rawQ06NearOneReport.gates.details.q06OverrideRejected === true;

    const rawSavingsBelowFifteenJson = JSON.stringify({
      experimentB: buildSyntheticExperimentBTrials(passingScores),
      objectCardAlertSample: { sampleSize: 20, usefulCount: 20 },
      p14Measurement: {
        representativeSavingsPct: "__RAW_SAVINGS_PCT__",
        readingRegressionCount: 0,
      },
    }).replace('"__RAW_SAVINGS_PCT__"', "14.99999999999999999");
    const rawSavingsBelowFifteenReport = scoreEvaluationResults(
      parseEvaluationResultsJson(rawSavingsBelowFifteenJson),
    );
    const rawJsonSavingsBelowFifteenHoldVerified =
      rawSavingsBelowFifteenReport.gates.p14ReopenGate === "HOLD";

    const rawNonIntSampleSizeJson = JSON.stringify({
      experimentB: buildSyntheticExperimentBTrials(passingScores),
      objectCardAlertSample: {
        sampleSize: "__RAW_SAMPLE_SIZE__",
        usefulCount: 10,
      },
    }).replace('"__RAW_SAMPLE_SIZE__"', "9007199254740991.1");
    let rawJsonNonIntSampleSizeRejected = false;
    try {
      scoreEvaluationResults(parseEvaluationResultsJson(rawNonIntSampleSizeJson));
    } catch (err) {
      if (err instanceof Error && /safe-integer/i.test(err.message)) {
        rawJsonNonIntSampleSizeRejected = true;
      }
    }

    const rawNonIntRepetitionJson = JSON.stringify({
      experimentB: buildSyntheticExperimentBTrials(passingScores).map((t, idx) =>
        idx === 0 ? { ...t, repetition: "__RAW_REP__" } : t,
      ),
    }).replace('"__RAW_REP__"', "1.00000000000000001");
    let rawJsonNonIntRepetitionRejected = false;
    try {
      scoreEvaluationResults(parseEvaluationResultsJson(rawNonIntRepetitionJson));
    } catch (err) {
      if (err instanceof Error && /Invalid repetition/i.test(err.message)) {
        rawJsonNonIntRepetitionRejected = true;
      }
    }

    if (
      !rawJsonScoreOverOneRejected ||
      !rawJsonQ06NearOneRollbackVerified ||
      !rawJsonSavingsBelowFifteenHoldVerified ||
      !rawJsonNonIntSampleSizeRejected ||
      !rawJsonNonIntRepetitionRejected
    ) {
      throw new Error(
        "Expected raw JSON decimal lexeme preservation via parseEvaluationResultsJson to hold across all precision-boundary gates",
      );
    }

    // 15c (P2-2): Overflow-safe Experiment A writeCostTokens mean & round4 (1 row and 2 rows of Number.MAX_VALUE)
    const expAMaxSingleReport = scoreEvaluationResults({
      experimentA: [
        {
          promptId: "WA01",
          arm: "meru_v098_candidate",
          repetition: 1,
          retainedConditions: 1,
          attributionFidelity: 1,
          evidenceFidelity: 1,
          writeCostTokens: Number.MAX_VALUE,
        },
      ],
      experimentB: buildSyntheticExperimentBTrials(passingScores),
    });
    const expAMaxDoubleReport = scoreEvaluationResults({
      experimentA: [
        {
          promptId: "WA01",
          arm: "meru_v098_candidate",
          repetition: 1,
          retainedConditions: 1,
          attributionFidelity: 1,
          evidenceFidelity: 1,
          writeCostTokens: Number.MAX_VALUE,
        },
        {
          promptId: "WA02",
          arm: "meru_v098_candidate",
          repetition: 1,
          retainedConditions: 1,
          attributionFidelity: 1,
          evidenceFidelity: 1,
          writeCostTokens: Number.MAX_VALUE,
        },
      ],
      experimentB: buildSyntheticExperimentBTrials(passingScores),
    });
    const expAMaxSingleSerialized = JSON.parse(JSON.stringify(expAMaxSingleReport));
    const expAMaxDoubleSerialized = JSON.parse(JSON.stringify(expAMaxDoubleReport));
    const experimentAMaxCostOverflowSafeVerified =
      round4(Number.MAX_VALUE) === Number.MAX_VALUE &&
      expAMaxSingleReport.experimentA.meru_v098_candidate.meanWriteCostTokens ===
        Number.MAX_VALUE &&
      expAMaxSingleSerialized.experimentA.meru_v098_candidate.meanWriteCostTokens ===
        Number.MAX_VALUE &&
      expAMaxDoubleReport.experimentA.meru_v098_candidate.meanWriteCostTokens ===
        Number.MAX_VALUE &&
      expAMaxDoubleSerialized.experimentA.meru_v098_candidate.meanWriteCostTokens ===
        Number.MAX_VALUE;
    if (!experimentAMaxCostOverflowSafeVerified) {
      throw new Error(
        "Expected Experiment A meanWriteCostTokens with Number.MAX_VALUE (1 row and 2 rows) to stay finite and serialize cleanly without null/Infinity",
      );
    }

    // 15d (Cycle 2 R2):
    //   - verifyFrozenCorpus rejects unsafe targets (e.g. .git/copied-corpus) symmetrically with exportFrozenCorpus
    //   - Unexpected file on disk NEVER masks a manifest.json raw byte mismatch
    //   - Zero Darwin root-symlink exemption (if /tmp is a symlink, verifyFrozenCorpus rejects before lookup)
    const dotGitCopiedDir = path.join(tempRoot, ".git", "copied-corpus");
    fs.mkdirSync(dotGitCopiedDir, { recursive: true });
    for (const entry of buildCanonicalCorpusArtifact().files) {
      const dst = path.join(dotGitCopiedDir, entry.relPath);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, entry.buffer);
    }
    fs.writeFileSync(
      path.join(dotGitCopiedDir, "manifest.json"),
      buildCanonicalCorpusArtifact().manifestBuffer,
    );
    let unsafeDotGitExportRejected = false;
    try {
      exportFrozenCorpus(dotGitCopiedDir);
    } catch (err) {
      if (err instanceof Error && /unsafe target directory/i.test(err.message)) {
        unsafeDotGitExportRejected = true;
      }
    }
    let unsafeDotGitVerifyRejected = false;
    try {
      verifyFrozenCorpus(dotGitCopiedDir);
    } catch (err) {
      if (err instanceof Error && /unsafe target directory/i.test(err.message)) {
        unsafeDotGitVerifyRejected = true;
      }
    }

    const maskedManifestDir = path.join(tempRoot, "corpus-masked-manifest");
    exportFrozenCorpus(maskedManifestDir);
    const maskedManifestPath = path.join(maskedManifestDir, "manifest.json");
    fs.appendFileSync(maskedManifestPath, "\n", "utf8");
    fs.writeFileSync(
      path.join(maskedManifestDir, "unmanaged.txt"),
      "stray file alongside tampered manifest\n",
      "utf8",
    );
    let unexpectedFileDoesNotMaskManifestMismatch = false;
    try {
      verifyFrozenCorpus(maskedManifestDir);
    } catch (err) {
      if (
        err instanceof Error &&
        /Canonical manifest\.json byte\/digest mismatch/i.test(err.message)
      ) {
        unexpectedFileDoesNotMaskManifestMismatch = true;
      }
    }

    let tmpSymlinkAncestorRejectedIfSymlink = true;
    const tmpStat = lstatIfExists("/tmp");
    if (tmpStat && tmpStat.isSymbolicLink()) {
      tmpSymlinkAncestorRejectedIfSymlink = false;
      try {
        verifyFrozenCorpus("/tmp/meru-eval-nonexistent-symlink-check");
      } catch (err) {
        if (err instanceof Error && /symlink ancestor/i.test(err.message)) {
          tmpSymlinkAncestorRejectedIfSymlink = true;
        }
      }
    }

    if (
      !unsafeDotGitExportRejected ||
      !unsafeDotGitVerifyRejected ||
      !unexpectedFileDoesNotMaskManifestMismatch ||
      !tmpSymlinkAncestorRejectedIfSymlink
    ) {
      throw new Error(
        "Expected Cycle 2 R2 corpus safety checks (.git verify parity, manifest mismatch unmasked by unexpected file, strict symlink ancestor rejection) to pass",
      );
    }

    // 15e (Cycle 2 R3):
    //   - Nested .git metadata inside markdown-corpus/ (e.g. markdown-corpus/embedded/.git/HEAD) MUST refuse re-export with zero mutation
    //   - Pre-normalization path traversal through forbidden components (alias/../corpus, .git/../corpus, /tmp/../private/tmp/...) MUST reject before path.resolve() collapses them
    const nestedGitDir = path.join(tempRoot, "corpus-nested-git");
    exportFrozenCorpus(nestedGitDir);
    const embeddedGitHead = path.join(
      nestedGitDir,
      "markdown-corpus",
      "embedded",
      ".git",
      "HEAD",
    );
    fs.mkdirSync(path.dirname(embeddedGitHead), { recursive: true });
    fs.writeFileSync(embeddedGitHead, "ref: refs/heads/main\n", "utf8");
    const nestedGitVerify = verifyFrozenCorpus(nestedGitDir);
    let nestedGitReexportRejected = false;
    try {
      exportFrozenCorpus(nestedGitDir);
    } catch (err) {
      if (err instanceof Error && /Git metadata/i.test(err.message)) {
        nestedGitReexportRejected = true;
      }
    }
    nestedGitReexportRejected =
      nestedGitReexportRejected &&
      nestedGitVerify.verified === false &&
      fs.existsSync(embeddedGitHead);

    const aliasParentBackPath = `${aliasAncestorDir}${path.sep}..${path.sep}corpus`;
    const dotGitBackPath = `${path.join(tempRoot, ".git")}${path.sep}..${path.sep}corpus`;
    let aliasParentBackRejected = false;
    try {
      verifyFrozenCorpus(aliasParentBackPath);
    } catch (err) {
      if (err instanceof Error && /symlink ancestor/i.test(err.message)) {
        aliasParentBackRejected = true;
      }
    }
    let dotGitBackRejected = false;
    try {
      verifyFrozenCorpus(dotGitBackPath);
    } catch (err) {
      if (err instanceof Error && /unsafe target directory/i.test(err.message)) {
        dotGitBackRejected = true;
      }
    }
    let tmpParentBackRejectedIfSymlink = true;
    if (tmpStat && tmpStat.isSymbolicLink()) {
      tmpParentBackRejectedIfSymlink = false;
      try {
        verifyFrozenCorpus("/tmp/../private/tmp/meru-eval-nonexistent-check");
      } catch (err) {
        if (err instanceof Error && /symlink ancestor/i.test(err.message)) {
          tmpParentBackRejectedIfSymlink = true;
        }
      }
    }

    if (
      !nestedGitReexportRejected ||
      !aliasParentBackRejected ||
      !dotGitBackRejected ||
      !tmpParentBackRejectedIfSymlink
    ) {
      throw new Error(
        "Expected Cycle 2 R3 corpus safety checks (nested .git refusal, pre-normalization path validation) to pass",
      );
    }

    return {
      ok: true,
      mode: "self-test",
      corpusVersion: exported.corpusVersion,
      referenceTime: exported.referenceTime,
      aclPolicy: exported.aclPolicy,
      excludedLegacyReleaseReceipts: exported.excludedLegacyReleaseReceipts,
      lossyExportMdAvoided: true,
      corpusVerification: verified,
      experimentBShape: {
        questions: REQUIRED_QUESTION_COUNT,
        arms: EVAL_ARMS.length,
        repetitions: REQUIRED_REPETITIONS,
        totalReadTrials: REQUIRED_EXPERIMENT_B_TRIALS,
      },
      scenarios: {
        passing: {
          netQuestionWins: passingReport.experimentB.comparisonVsMarkdown.netQuestionWins,
          v098MissedConditionFalseGoRate:
            passingReport.experimentB.armStats.meru_v098_candidate
              .missedConditionFalseGoRate,
          markdownMissedConditionFalseGoRate:
            passingReport.experimentB.armStats.markdown_grep
              .missedConditionFalseGoRate,
          gates: passingReport.gates,
        },
        tieHalt: {
          netQuestionWins: tieReport.experimentB.comparisonVsMarkdown.netQuestionWins,
          readEnhancementGate: tieReport.gates.readEnhancementGate,
        },
        falseReversal: {
          v098Accuracy: reversalReport.experimentB.armStats.meru_v098_candidate.questionAccuracy,
          falseReversalRate: reversalReport.experimentB.falseReversal.falseReversalRate,
          falseReversalGate: reversalReport.gates.falseReversalGate,
          sufficientEvidenceFalseBlockRate:
            reversalReport.experimentB.armStats.meru_v098_candidate
              .sufficientEvidenceFalseBlockRate,
        },
        objectCardRollback: {
          bySample: rollbackBySampleReport.gates.objectCardAlertGate,
          byQ06: rollbackByQ06Report.gates.objectCardAlertGate,
        },
        p14Reopen: {
          eligible: passingReport.gates.p14ReopenGate,
          holdLowSavings: rollbackBySampleReport.gates.p14ReopenGate,
          holdRegression: rollbackByQ06Report.gates.p14ReopenGate,
          holdOmitted: tieReport.gates.p14ReopenGate,
        },
        shapeValidationCaught,
        hardeningChecks: {
          missingVerdictRejected,
          invalidVerdictRejected,
          invalidScoreRejected,
          q06ContradictionRollback: q06ContradictionReport.gates.objectCardAlertGate,
          q06OverrideRejected: q06ContradictionReport.gates.details.q06OverrideRejected,
          staleFileRejected:
            staleVerify.verified === false &&
            staleVerify.zeroLeaksConfirmed === false,
          staleLeakFileRejected,
          staleFileCleanedOnReexport:
            cleanVerifyAfterReexport.verified === true &&
            cleanVerifyAfterReexport.zeroLeaksConfirmed === true &&
            cleanVerifyAfterReexport.unexpectedFiles.length === 0,
          experimentAUnknownPromptRejected,
          experimentAUnknownArmRejected,
          experimentADuplicateRejected,
          experimentANonArrayRejected,
          nonEmptyFirstExportRejected,
          tamperedManifestUnexpectedRejected,
          tamperedManifestLeakRejected,
          tamperedManifestMissingCanonicalRejected,
          booleanCorrectFallbackRejected,
          unroundedLossTieHaltVerified,
          unroundedFalseReversalVerified,
          q06SubUnitRollbackVerified,
          q06WrongVerdictRollbackVerified,
          placeholderManifestRejected,
          copiedOnlyManifestRejected,
          rootUnmanagedFileRejected,
          unmanagedTopDirRejected,
          managedStaleReexportVerified,
          symlinkVerifyRejected,
          symlinkExportRejected,
          coordinatedTamperRejected,
          tamperedManifestExportRejected,
          metadataDriftRejected,
          manifestFormatDriftRejected,
          exactOneNinthFailVerified,
          exactOneTenthPassVerified,
          independentBaselineArmPerfectionVerified,
          exactDecimalTieAndSciVerified,
          q06NearOneRollbackVerified,
          exactHalfSampleBoundaryVerified,
          nonSafeIntSampleRejected,
          ancestorSymlinkExportRejected,
          ancestorSymlinkVerifyRejected,
          ancestorSymlinkReexportRejected,
          rawJsonScoreOverOneRejected,
          rawJsonQ06NearOneRollbackVerified,
          rawJsonSavingsBelowFifteenHoldVerified,
          rawJsonNonIntSampleSizeRejected,
          rawJsonNonIntRepetitionRejected,
          experimentAMaxCostOverflowSafeVerified,
          unsafeDotGitExportRejected,
          unsafeDotGitVerifyRejected,
          unexpectedFileDoesNotMaskManifestMismatch,
          tmpSymlinkAncestorRejectedIfSymlink,
          nestedGitReexportRejected,
          aliasParentBackRejected,
          dotGitBackRejected,
          tmpParentBackRejectedIfSymlink,
        },
      },
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--mode") {
      args.mode = argv[++i];
    } else if (token === "--out") {
      args.out = argv[++i];
    } else if (token === "--results") {
      args.results = argv[++i];
    } else if (token === "--help" || token === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  return args;
}

function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/eval-phase1.mjs --mode <self-test|export-corpus|score> [options]",
      "",
      "Modes:",
      "  --mode self-test                    Run deterministic offline corpus + scoring + stop-loss gate verification",
      "  --mode export-corpus --out <dir>    Export frozen synthetic approved corpus (lossless Markdown + JSON sidecar)",
      "  --mode score --results <path.json>  Validate and score completed Experiment A / Experiment B (60 read trials)",
      "",
    ].join("\n"),
  );
}

function isDirectCliInvocation() {
  if (!process.argv[1]) return false;
  return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
}

if (isDirectCliInvocation()) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help || !args.mode) {
      printUsage();
      process.exit(args.help ? 0 : 1);
    }

    if (args.mode === "self-test") {
      const summary = runSelfTest();
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
      process.exit(0);
    }

    if (args.mode === "export-corpus") {
      if (!args.out) {
        throw new Error("--mode export-corpus requires --out <dir>");
      }
      const res = exportFrozenCorpus(args.out);
      const { manifest: _omitted, ...brief } = res;
      process.stdout.write(`${JSON.stringify(brief, null, 2)}\n`);
      process.exit(0);
    }

    if (args.mode === "score") {
      if (!args.results) {
        throw new Error("--mode score requires --results <path.json>");
      }
      const raw = parseEvaluationResultsJson(
        fs.readFileSync(path.resolve(args.results), "utf8"),
      );
      const report = scoreEvaluationResults(raw);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      process.exit(0);
    }

    throw new Error(`Unsupported --mode "${args.mode}"`);
  } catch (err) {
    process.stderr.write(
      `eval-phase1 error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
