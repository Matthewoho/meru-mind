import type { MindEngine } from "../index.js";
import { MindError, type Actor, type Realm } from "../types.js";

/**
 * Fixed organization ID marker for `meru-mind serve --demo`.
 * Prevents `--demo` from ever mutating a real user organization (zero schema migration).
 */
export const DEMO_ORG_ID = "org_meru_demo_showcase";

const ADVERSARIAL_RULE_COUNT = 12;
const ADVERSARIAL_XSS_KEY = "demo-xss-entry";
const ADVERSARIAL_UNKNOWN_KIND_KEY = "demo-unknown-kind";
const ADVERSARIAL_REDACT_KEY = "demo-redact-src";

/**
 * Single source of truth for idempotency keys written by `seedAdversarialFixtures()`.
 * Used both when seeding `--demo --fixtures` and when refusing plain `--demo` against
 * a store that already contains adversarial UI fixtures.
 */
export const ADVERSARIAL_FIXTURE_KEYS: readonly string[] = [
  ...Array.from(
    { length: ADVERSARIAL_RULE_COUNT },
    (_, i) => `demo-rule-${i + 1}`,
  ),
  ADVERSARIAL_XSS_KEY,
  ADVERSARIAL_REDACT_KEY,
  ADVERSARIAL_UNKNOWN_KIND_KEY,
];

export interface AdversarialFixturesSummary {
  ruleTailSentinelId: string;
  xssEntryId: string;
  redactedEntryId: string;
  unknownKindEntryId: string;
}

export interface DemoSeedSummary {
  orgId: string;
  chainHeadId: string;
  inboxEntryId: string;
  supersededDecisionId?: string;
  paymentsObjectId?: string;
  gatewayObjectId?: string;
  ruleTailSentinelId?: string;
  xssEntryId?: string;
  redactedEntryId?: string;
  unknownKindEntryId?: string;
}

function ensureRealm(
  engine: MindEngine,
  orgId: string,
  parent: Realm,
  slug: string,
  name: string,
  scope: string,
  actor: Actor,
): Realm {
  const targetPath = parent.path === "/" ? `/${slug}` : `${parent.path}/${slug}`;
  const existing = engine.db.getRealmByPath(orgId, targetPath);
  if (existing) return existing;
  return engine.ledger.createRealm({
    orgId,
    parentId: parent.id,
    slug,
    name,
    scope,
    actor,
  });
}

/**
 * Overlays adversarial UI test fixtures onto an existing demo organization:
 * - 12 binding rules on `/` ending with `RULE-TAIL-SENTINEL` (verifies zero silent rule truncation)
 * - Stored-XSS test entry (`<img src=x onerror="window.__xss=1">`)
 * - Redacted tombstone entry (`[REDACTED]`)
 * - Unknown custom `extKind` entry (verifies graceful neutral rendering)
 */
export async function seedAdversarialFixtures(
  engine: MindEngine,
  orgId: string,
): Promise<AdversarialFixturesSummary> {
  const human: Actor = { id: "demo-lead", kind: "human" };
  const agent: Actor = { id: "demo-agent", kind: "agent", family: "claude" };

  const root = engine.db.getRealmByPath(orgId, "/")!;
  const ops = ensureRealm(
    engine,
    orgId,
    root,
    "ops",
    "Operations",
    "Production releases, rollbacks, and reliability",
    human,
  );
  const eng = ensureRealm(
    engine,
    orgId,
    root,
    "engineering",
    "Engineering",
    "Architecture decisions and API contracts",
    human,
  );

  // 12 rules ending with RULE-TAIL-SENTINEL (tests untruncated L1 rules rendering)
  let tailRuleId = "";
  for (let i = 1; i <= ADVERSARIAL_RULE_COUNT; i += 1) {
    const isTail = i === ADVERSARIAL_RULE_COUNT;
    const rec = await engine.ledger.appendRecord({
      actor: human,
      viewerRealmId: root.id,
      targetRealmId: root.id,
      kind: "rule",
      title: isTail
        ? "RULE-TAIL-SENTINEL: Never silently truncate governance rules in L1 brief"
        : `Governance Rule #${i}: Document rollback steps before production promotion`,
      payload: {
        body: isTail
          ? "Sentinel rule #12 verifying that both built-in and custom UIs display every binding rule."
          : `Standard reliability guardrail #${i}.`,
      },
      idempotencyKey: ADVERSARIAL_FIXTURE_KEYS[i - 1],
    });
    tailRuleId = rec.id;
  }

  // Stored-XSS test finding (must render harmlessly as literal text inside <meru-entry>)
  const xssEntry = await engine.ledger.appendRecord({
    actor: agent,
    viewerRealmId: root.id,
    targetRealmId: ops.id,
    kind: "finding",
    title: 'XSS probe: <img src=x onerror="window.__xss=1">',
    payload: {
      body: 'Untrusted input check: <script>window.__xss=2</script><img src=x onerror="window.__xss=3">',
    },
    idempotencyKey: ADVERSARIAL_XSS_KEY,
  });

  // Unknown extKind record (tests graceful neutral fallback rendering)
  const unknownEntry = await engine.ledger.appendRecord({
    actor: agent,
    viewerRealmId: root.id,
    targetRealmId: eng.id,
    kind: "finding",
    extKind: "future_telemetry_probe",
    title: "Edge latency baseline check",
    payload: {
      body: "Custom extKind verifies UI handles unknown record types cleanly.",
    },
    idempotencyKey: ADVERSARIAL_UNKNOWN_KIND_KEY,
  });

  // Redacted tombstone entry
  const toRedact = await engine.ledger.appendRecord({
    actor: agent,
    viewerRealmId: root.id,
    targetRealmId: ops.id,
    kind: "finding",
    title: "Temporary sensitive note for redaction demo",
    payload: { body: "To be redacted in demo seed." },
    idempotencyKey: ADVERSARIAL_REDACT_KEY,
  });
  if (!toRedact.redactedAt) {
    engine.ledger.redact({
      actor: human,
      entryId: toRedact.id,
      reason: "demo-redaction-tombstone",
      viewerRealmId: root.id,
    });
  }

  return {
    ruleTailSentinelId: tailRuleId,
    xssEntryId: xssEntry.id,
    redactedEntryId: toRedact.id,
    unknownKindEntryId: unknownEntry.id,
  };
}

/**
 * Seeds the clean, realistic **Northstar** showcase dataset for `meru-mind serve --demo`:
 * - Hierarchical realms: `/`, `/engineering`, `/engineering/api`, `/ops`, `/product`, `/inbox`
 * - 5 distinct human governance rules across `/`, `/engineering`, `/engineering/api`, `/ops`
 * - 2 scoped service objects (`service:payments-api`, `service:edge-gateway`) in `/engineering/api`
 * - Real `decision -> decision` supersede chain on `service:payments-api` plus active decision,
 *   finding, and proposal
 * - Active `/ops` decision and 1 pending `/inbox` item ready for CAS triage
 *
 * Pass `{ fixtures: true }` (or `serve --demo --fixtures`) to additionally overlay adversarial
 * custom-UI regression fixtures via `seedAdversarialFixtures()`.
 */
export async function seedDemoOrg(
  engine: MindEngine,
  orgId: string,
  opts?: { fixtures?: boolean },
): Promise<DemoSeedSummary> {
  if (!opts?.fixtures) {
    const existingFixtureKeys = ADVERSARIAL_FIXTURE_KEYS.filter(
      (key) => engine.db.getIdempotencyKey(orgId, key) !== null,
    );
    if (existingFixtureKeys.length > 0) {
      throw new MindError(
        "CONFLICT",
        "Existing demo store already contains adversarial fixtures; pass --fixtures or use a fresh directory.",
        {
          reason: "demo_has_adversarial_fixtures",
          existingFixtureKeys,
          try: 'meru-mind serve --demo --fixtures  # or MERU_MIND_HOME="$(mktemp -d)" meru-mind serve --demo',
        },
      );
    }
  }

  const human: Actor = { id: "demo-lead", kind: "human" };
  const agent: Actor = { id: "coding-agent", kind: "agent", family: "claude" };

  const root = engine.db.getRealmByPath(orgId, "/")!;
  const eng = ensureRealm(
    engine,
    orgId,
    root,
    "engineering",
    "Engineering",
    "Include: architecture decisions, schema migrations, and shared engineering standards. Exclude: customer tickets.",
    human,
  );
  const api = ensureRealm(
    engine,
    orgId,
    eng,
    "api",
    "API & Gateway",
    "Include: payments API, edge gateway, timeouts, idempotency, and retry policies. Exclude: frontend styling.",
    human,
  );
  const ops = ensureRealm(
    engine,
    orgId,
    root,
    "ops",
    "Operations",
    "Include: production releases, on-call rotations, and freeze windows. Exclude: product specs.",
    human,
  );
  ensureRealm(
    engine,
    orgId,
    root,
    "product",
    "Product",
    "Include: roadmap trade-offs, launch milestones, and customer requirements. Exclude: infra runbooks.",
    human,
  );
  const inbox = engine.ledger.ensureInboxRealm(orgId);

  // Distinct human governance rules inherited downward through the realm tree
  await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: root.id,
    kind: "rule",
    title: "Require idempotency keys on all mutating APIs",
    payload: {
      body: "Every POST, PUT, and PATCH endpoint must accept an Idempotency-Key header and deduplicate retries for at least 24 hours.",
    },
    idempotencyKey: "showcase-rule-root-idempotency",
  });

  await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: root.id,
    kind: "rule",
    title: "Never write raw credentials into ledger entries or logs",
    payload: {
      body: "Keep secrets in environment variables or a secret manager; reference them by variable name only.",
    },
    idempotencyKey: "showcase-rule-root-credentials",
  });

  await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: eng.id,
    kind: "rule",
    title: "Ship schema migrations backward-compatible before code rollout",
    payload: {
      body: "Deploy expand-and-contract DDL changes one release ahead of application code so instant rollbacks remain safe.",
    },
    idempotencyKey: "showcase-rule-eng-migrations",
  });

  await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: api.id,
    kind: "rule",
    title: "Keep p99 upstream timeout at or below 15s on public edge routes",
    payload: {
      body: "Bound every public edge upstream read timeout to <= 15s so slow backends cannot exhaust ingress worker pools.",
    },
    idempotencyKey: "showcase-rule-api-timeout",
  });

  await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: ops.id,
    kind: "rule",
    title: "Freeze production schema drops during Friday 16:00-20:00 UTC",
    payload: {
      body: "Defer destructive column or table drops until Monday morning UTC when full on-call coverage is online.",
    },
    idempotencyKey: "showcase-rule-ops-freeze",
  });

  // Two structured service objects in /engineering/api with explicit scopes
  const paymentsCreated = engine.objects.createObjectWithStatus({
    actor: human,
    viewerRealmId: root.id,
    targetRealmRef: api.path,
    kind: "service",
    name: "payments-api",
    ifNotExists: true,
  });
  const paymentsObj = paymentsCreated.object;
  if (paymentsCreated.created || !paymentsObj.scope) {
    engine.objects.setObjectScope({
      actor: human,
      viewerRealmId: root.id,
      objectId: paymentsObj.id,
      scope: "Checkout and webhook billing API handling idempotent payment retries.",
      orgAdmin: true,
    });
  }

  const gatewayCreated = engine.objects.createObjectWithStatus({
    actor: human,
    viewerRealmId: root.id,
    targetRealmRef: api.path,
    kind: "service",
    name: "edge-gateway",
    ifNotExists: true,
  });
  const gatewayObj = gatewayCreated.object;
  if (gatewayCreated.created || !gatewayObj.scope) {
    engine.objects.setObjectScope({
      actor: human,
      viewerRealmId: root.id,
      objectId: gatewayObj.id,
      scope: "Public HTTPS ingress, rate limits, and upstream timeout enforcement.",
      orgAdmin: true,
    });
  }

  // Real decision -> decision supersede chain on service:payments-api (preserves active proposal)
  const oldRetryDec = await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: api.id,
    kind: "decision",
    appliesWhen: "When configuring initial webhook dispatcher retries",
    objectIds: [paymentsObj.id],
    title: "Use 3-attempt linear retry with 500ms delay for webhook delivery",
    payload: {
      body: "Initial webhook dispatcher policy: retry failed 5xx deliveries 3 times with a fixed 500ms delay between attempts.",
    },
    idempotencyKey: "showcase-dec-retry-v1",
  });

  const newRetryDec = await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: api.id,
    kind: "decision",
    appliesWhen: "When configuring merchant webhook delivery retries on 5xx or timeout",
    objectIds: [paymentsObj.id],
    supersedesIds: [oldRetryDec.id],
    title: "Raise webhook retry ceiling to 5 attempts with exponential backoff and jitter",
    payload: {
      body: "Supersedes the 3-attempt linear retry policy after settlement spikes caused synchronized retry storms. Cap at 5 attempts with full jitter.",
    },
    idempotencyKey: "showcase-dec-retry-v2",
  });

  // Additional active records in /engineering/api
  await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: api.id,
    kind: "decision",
    appliesWhen: "When handling mutating charge requests on POST /v1/charges",
    objectIds: [paymentsObj.id],
    title: "Enforce Idempotency-Key header with 24h replay window on POST /v1/charges",
    payload: {
      body: "Reject mutating charge requests missing Idempotency-Key with HTTP 400 and cache response digests by tenant and key for 24 hours.",
    },
    idempotencyKey: "showcase-dec-idempotency",
  });

  await engine.ledger.appendRecord({
    actor: agent,
    viewerRealmId: root.id,
    targetRealmId: api.id,
    kind: "finding",
    objectIds: [paymentsObj.id],
    title: "Webhook timeout spikes correlate with 02:00 UTC settlement batch",
    payload: {
      body: "Observed p99 webhook delivery latency rising from 420ms to 11.8s between 02:00 and 02:18 UTC while settlement batch jobs saturate outbound connection pools.",
    },
    idempotencyKey: "showcase-find-settlement",
  });

  await engine.ledger.appendRecord({
    actor: agent,
    viewerRealmId: root.id,
    targetRealmId: api.id,
    kind: "proposal",
    objectIds: [paymentsObj.id],
    title: "Add circuit breaker when downstream failure rate exceeds 20% over 60s",
    payload: {
      body: "Trip a 30s half-open circuit breaker per merchant webhook endpoint whenever 5xx or timeout rates exceed 20% over a rolling 60-second window.",
    },
    idempotencyKey: "showcase-prop-breaker",
  });

  await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: api.id,
    kind: "decision",
    appliesWhen: "When configuring public edge upstream timeouts and request limits",
    objectIds: [gatewayObj.id],
    title: "Set default upstream read timeout to 15s and cap request body at 2 MB",
    payload: {
      body: "Apply a 15s upstream read timeout and 2 MB body size cap across public edge routes, matching the API gateway governance rule.",
    },
    idempotencyKey: "showcase-dec-gateway-timeout",
  });

  // Active decision in /ops
  await engine.ledger.appendRecord({
    actor: human,
    viewerRealmId: root.id,
    targetRealmId: ops.id,
    kind: "decision",
    appliesWhen: "When rotating weekly primary and secondary on-call schedules",
    title: "Rotate on-call pager escalation every Monday at 09:00 UTC",
    payload: {
      body: "Hand off primary and secondary rotations at 09:00 UTC Mondays with a 10-minute active-incident review.",
    },
    idempotencyKey: "showcase-dec-oncall",
  });

  // Pending item in /inbox ready for CAS triage
  const inboxEntry = await engine.ledger.appendRecord({
    actor: agent,
    viewerRealmId: root.id,
    targetRealmId: inbox.id,
    kind: "finding",
    title: "Evaluate HTTP/3 keepalive tuning for mobile SDK reconnects",
    payload: {
      body: "Mobile SDK telemetry shows extra TLS handshakes after 45s idle on cellular networks; triage to /engineering/api or /ops for follow-up.",
    },
    idempotencyKey: "showcase-inbox-triage",
  });

  const fixtures = opts?.fixtures
    ? await seedAdversarialFixtures(engine, orgId)
    : undefined;

  return {
    orgId,
    chainHeadId: newRetryDec.id,
    inboxEntryId: inboxEntry.id,
    supersededDecisionId: oldRetryDec.id,
    paymentsObjectId: paymentsObj.id,
    gatewayObjectId: gatewayObj.id,
    ...(fixtures ?? {}),
  };
}
