import type { DbPort } from "../ports.js";
import {
  BINDING_RULE_BODY_MAX_CHARS,
  BINDING_RULE_TITLE_MAX_CHARS,
  countUnicodeCodePoints,
  getRuleGuidanceKind,
  isBindingRule,
  isMethodologyRule,
  isMethodologyTitleTriggerable,
  METHODOLOGY_BODY_ADVISORY_CHARS,
  METHODOLOGY_TITLE_MAX_CHARS,
  normalizeRuleText,
  ROOT_UNBOUND_RULE_ADVISORY_LIMIT,
  RULE_EFFECTIVE_BUDGET_LIMIT,
  RULE_REALM_OWN_LIMIT,
  RULE_TITLE_CODE_POINTS_LIMIT,
  type RuleGuidanceKind,
} from "../rule-semantics.js";
import {
  isObjectInactive,
  type AccessScope,
  type Actor,
  GovernanceInventorySummary,
  LedgerRecord,
  MindObject,
  ObjectBriefRule,
  ObjectTreeNode,
  OrgPolicy,
  Realm,
  RealmMount,
  RealmTreeNode,
  StorageBloatStats,
  TreeResult,
} from "../types.js";
import { isIndexableAttachmentCandidate } from "./attachments.js";
import {
  collectObjectScopedRules,
  collectWallRules,
  computeGoverningRealmIds,
  computeGovernanceInventoryForObject,
  computeGovernanceInventoryForRealm,
  extractRuleBodyText,
  fetchActiveRuleAssetsInRealms,
} from "./object-rules.js";
import {
  computeDuplicateObjectKeys,
  formatCanonicalObjectRef,
  formatShellSafeArg,
} from "./refs.js";
import {
  parseStrictSqlCompatibleIsoMs,
  RECENT_PROPOSAL_WINDOW_DAYS,
  resolveProposalTimestampMs,
} from "./proposals.js";
import { createVisibilityHelpers } from "./visibility.js";

export type DoctorSeverity = "warn" | "info";

export type DoctorFindingCode =
  | "root_direct_bloat"
  | "parent_realm_bloat"
  | "inbox_backlog"
  | "missing_scope"
  | "zero_rules_org"
  | "type_bucket_suspect"
  | "oversized_leaf_realm"
  | "storage_duplicate_body"
  | "rule_wall_over_budget"
  | "rule_text_over_budget"
  | "stale_proposals"
  | "methodology_untriggerable"
  | "decision_stale_citations"
  | "decision_on_inactive_object"
  | "decision_missing_applies_when"
  | "partial_supersede_suspects"
  | "index_coverage_gaps"
  | "backup_freshness";

export interface DoctorPartialSupersedeSuspectItem {
  successorId: string;
  supersededId: string;
  suspectId: string;
  realmId: string;
  realmPath: string;
  suspectTitle: string;
  objectIds: string[];
  deltaMinutes: number;
}

export interface DoctorPartialSupersedeSuspectsSummary {
  totalCount: number;
  items: DoctorPartialSupersedeSuspectItem[];
}

export interface DoctorStaleCitationItem {
  decisionId: string;
  decisionTitle: string;
  realmPath: string;
  citedId: string;
  citedStatus: "superseded" | "retired" | "retracted";
}

export interface DoctorDecisionOnInactiveObjectItem {
  decisionId: string;
  decisionTitle: string;
  realmPath: string;
  inactiveObjectRefs: string[];
}

export interface DoctorMissingAppliesWhenRealmRow {
  realmPath: string;
  totalCount: number;
  topDecisions: Array<{
    id: string;
    title: string;
    refCount: number;
  }>;
}

export interface DoctorIndexCoverageGaps {
  attachmentsMissingBodyText: number;
  recordsMissingFts: number;
  vectorPending: number;
  vectorUnindexed: number;
  vectorEligible: number;
  vectorIndexed: number;
  embedderConfigured: boolean;
}

export interface DoctorBackupFreshness {
  lastBackupAt: string | null;
  lastBackupAgeHours: number | null;
  backupStale: boolean;
  lastRestoreVerifiedAt: string | null;
  lastRestoreVerifiedAgeDays: number | null;
  restoreVerifyStale: boolean;
}

export interface DoctorSensingSignals {
  decisionStaleCitations: DoctorStaleCitationItem[];
  decisionOnInactiveObject: DoctorDecisionOnInactiveObjectItem[];
  decisionMissingAppliesWhen: DoctorMissingAppliesWhenRealmRow[];
  partialSupersedeSuspects: DoctorPartialSupersedeSuspectsSummary;
  indexCoverageGaps: DoctorIndexCoverageGaps;
  backupFreshness?: DoctorBackupFreshness;
}

export interface DoctorSensingOptions {
  db?: DbPort;
  visibleRealmIds?: string[];
  visibleSeabedRealmIds?: string[];
  realms?: Realm[];
  mounts?: RealmMount[];
  actor?: Actor;
  viewerRealmId?: string;
  scope?: AccessScope;
  embedderConfigured?: boolean;
  embedderModel?: string;
  embedderDimensions?: number;
  includeBackupFreshness?: boolean;
  nowMs?: number;
}

export interface DoctorFinding {
  code: DoctorFindingCode;
  severity: DoctorSeverity;
  realmPath: string;
  summary: string;
  metrics: Record<string, number | string>;
  try: string;
}

export interface DoctorGovernanceRealmRow {
  realmId: string;
  realmPath: string;
  inventory: GovernanceInventorySummary;
  oldestStaleProposalAt?: string | null;
  staleProposalIds?: string[];
}

export interface DoctorRuleTextViolation {
  id: string;
  realmPath: string;
  guidanceKind: RuleGuidanceKind;
  titleCodePoints: number;
  titleLimit: number;
  bodyCodePoints: number;
  bodyLimit: number;
}

export interface DoctorUntriggerableMethodology {
  id: string;
  realmPath: string;
  title: string;
}

export interface DoctorOverBudgetObjectRow {
  objectId: string;
  objectRef: string;
  realmId: string;
  realmPath: string;
  inventory: GovernanceInventorySummary;
}

export interface DoctorGovernanceInput {
  realms: DoctorGovernanceRealmRow[];
  overBudgetObjects?: DoctorOverBudgetObjectRow[];
  textOverBudgetRules: DoctorRuleTextViolation[];
  untriggerableMethodologies: DoctorUntriggerableMethodology[];
}

export interface DoctorReport {
  orgId: string;
  orgName: string;
  orgPolicy: OrgPolicy;
  healthy: boolean;
  summary: {
    visibleActiveRealms: number;
    totalDirectConclusions: number;
    totalDirectRules: number;
    warnCount: number;
    infoCount: number;
  };
  governanceInventory?: DoctorGovernanceRealmRow[];
  sensing?: DoctorSensingSignals;
  findings: DoctorFinding[];
}

const BACKUP_STALE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const RESTORE_VERIFY_STALE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

function flattenObjectNodes(
  nodes: ObjectTreeNode[],
  out: MindObject[] = [],
): MindObject[] {
  for (const n of nodes) {
    out.push(n.object);
    if (n.children.length > 0) {
      flattenObjectNodes(n.children, out);
    }
  }
  return out;
}

/**
 * Collects visibility-scoped governance inventory & rule quality checks across all visible
 * active realms in `tree` using the shared `computeGovernanceInventoryForRealm` helper.
 *
 * Strictly bounded to `scope.readableLedgerIds` — never leaks hidden sibling realms or objects.
 */
export function collectDoctorGovernanceContext(params: {
  db: DbPort;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  orgId: string;
  tree: TreeResult;
  scope: AccessScope;
  nowMs?: number;
}): DoctorGovernanceInput {
  const { db, realms, mounts, actor, viewerRealmId, orgId, tree, scope } =
    params;
  const nowMs = params.nowMs ?? Date.now();
  const readableLedgerSet = new Set(scope.readableLedgerIds);

  const activeRealmNodes: RealmTreeNode[] = [];
  const collectActive = (nodes: RealmTreeNode[]): void => {
    for (const node of nodes) {
      if (node.effectivelyArchived) continue;
      if (readableLedgerSet.has(node.realm.id)) {
        activeRealmNodes.push(node);
      }
      if (node.children.length > 0) {
        collectActive(node.children);
      }
    }
  };
  collectActive(tree.realmTree);

  if (activeRealmNodes.length === 0) {
    return {
      realms: [],
      overBudgetObjects: [],
      textOverBudgetRules: [],
      untriggerableMethodologies: [],
    };
  }

  const vis = createVisibilityHelpers({
    db,
    realms,
    mounts,
    actor,
    viewerRealmId,
    scope,
  });

  const sanitizedVisibleObjects = vis.sanitizeObjects(
    db.listObjects({
      orgId,
      realmIds: scope.readableLedgerIds,
    }),
  );

  // Union of governing realm IDs across all visible active realms for 1 batched asset fetch
  const govByRealmId = new Map<string, Set<string>>();
  const unionGovRealmIds = new Set<string>();
  for (const node of activeRealmNodes) {
    const gov = computeGoverningRealmIds({
      realms,
      orgId,
      targetRealmId: node.realm.id,
      scope,
    });
    govByRealmId.set(node.realm.id, gov);
    for (const gid of gov) unionGovRealmIds.add(gid);
  }

  const allAssets = fetchActiveRuleAssetsInRealms({
    db,
    orgId,
    realmIds: Array.from(unionGovRealmIds),
    vis,
  });
  const allAssetIds = allAssets.map((r) => r.id);
  const rawObjIdsByEntry =
    allAssetIds.length > 0
      ? db.listObjectIdsByEntryIds(orgId, allAssetIds)
      : new Map<string, string[]>();
  const rawTagsByEntry =
    allAssetIds.length > 0
      ? db.listResourceTagsByEntryIds(orgId, allAssetIds)
      : new Map<string, string[]>();

  const allBinding = allAssets.filter((r) => isBindingRule(r));
  const allMethodologies = allAssets.filter((r) => isMethodologyRule(r));

  const realmRows: DoctorGovernanceRealmRow[] = [];
  const textOverBudgetRules: DoctorRuleTextViolation[] = [];
  const untriggerableMethodologies: DoctorUntriggerableMethodology[] = [];

  for (const node of activeRealmNodes) {
    const realmId = node.realm.id;
    const realmPath = node.realm.path;
    const gov = govByRealmId.get(realmId) ?? new Set<string>();

    const bindingInGov = allBinding.filter((r) => gov.has(r.realmId));
    const methInGov = allMethodologies.filter((r) => gov.has(r.realmId));

    const pendingRes = db.listPendingHumanQuestions({
      realmIds: [realmId],
      excludeSensitivities: ["secret"],
      limit: 1,
      nowMs,
      windowDays: RECENT_PROPOSAL_WINDOW_DAYS,
    });

    const inventory = computeGovernanceInventoryForRealm({
      db,
      realms,
      orgId,
      targetRealmId: realmId,
      scope,
      vis,
      sanitizedVisibleObjects,
      nowMs,
      preloaded: {
        bindingAssetsInGoverning: bindingInGov,
        methodologyAssetsInGoverning: methInGov,
        rawObjIdsByEntry,
        rawTagsByEntry,
        recentProposalsCount: pendingRes.total,
        staleProposalsCount: pendingRes.olderCount,
      },
    });

    let oldestStaleProposalAt: string | null | undefined;
    let staleProposalIds: string[] | undefined;
    if (pendingRes.olderCount > 0) {
      const staleProposals = db
        .listStalePendingHumanQuestions({
          realmIds: [realmId],
          excludeSensitivities: ["secret"],
          limit: 50,
          nowMs,
          windowDays: RECENT_PROPOSAL_WINDOW_DAYS,
        })
        .items.filter(
          (p) =>
            p.status === "active" &&
            p.supersededById === null &&
            p.redactedAt === null &&
            p.sensitivity !== "secret" &&
            vis.canSeeRecord(p),
        );
      staleProposalIds = staleProposals.map((p) => p.id);
      if (staleProposals.length > 0) {
        const oldest = staleProposals[0]!;
        const oldestMs = resolveProposalTimestampMs(oldest);
        oldestStaleProposalAt =
          oldestMs !== null
            ? new Date(oldestMs).toISOString().slice(0, 10)
            : oldest.createdAt.slice(0, 10);
      }
    }

    realmRows.push({
      realmId,
      realmPath,
      inventory,
      ...(oldestStaleProposalAt !== undefined ? { oldestStaleProposalAt } : {}),
      ...(staleProposalIds && staleProposalIds.length > 0
        ? { staleProposalIds }
        : {}),
    });

    // Check own active binding rules & methodologies in `realmId` for text budget and trigger morphology
    const ownAssets: LedgerRecord[] = [
      ...allBinding.filter((r) => r.realmId === realmId),
      ...allMethodologies.filter((r) => r.realmId === realmId),
    ];
    for (const r of ownAssets) {
      const titleCp = countUnicodeCodePoints(normalizeRuleText(r.title));
      const bodyCp = countUnicodeCodePoints(
        normalizeRuleText(extractRuleBodyText(r)),
      );
      const gKind = getRuleGuidanceKind(r) ?? "binding";
      if (isBindingRule(r)) {
        if (
          titleCp > BINDING_RULE_TITLE_MAX_CHARS ||
          bodyCp > BINDING_RULE_BODY_MAX_CHARS
        ) {
          textOverBudgetRules.push({
            id: r.id,
            realmPath,
            guidanceKind: gKind,
            titleCodePoints: titleCp,
            titleLimit: BINDING_RULE_TITLE_MAX_CHARS,
            bodyCodePoints: bodyCp,
            bodyLimit: BINDING_RULE_BODY_MAX_CHARS,
          });
        }
      } else if (isMethodologyRule(r)) {
        if (
          titleCp > METHODOLOGY_TITLE_MAX_CHARS ||
          bodyCp > METHODOLOGY_BODY_ADVISORY_CHARS
        ) {
          textOverBudgetRules.push({
            id: r.id,
            realmPath,
            guidanceKind: gKind,
            titleCodePoints: titleCp,
            titleLimit: METHODOLOGY_TITLE_MAX_CHARS,
            bodyCodePoints: bodyCp,
            bodyLimit: METHODOLOGY_BODY_ADVISORY_CHARS,
          });
        }
        if (!isMethodologyTitleTriggerable(r.title)) {
          untriggerableMethodologies.push({
            id: r.id,
            realmPath,
            title: r.title,
          });
        }
      }
    }
  }

  const overBudgetObjects: DoctorOverBudgetObjectRow[] = [];
  const activeRealmIdSet = new Set(activeRealmNodes.map((n) => n.realm.id));
  const dupKeys = computeDuplicateObjectKeys(sanitizedVisibleObjects);
  const wallRulesByRealmCache = new Map<string, ObjectBriefRule[]>();
  const getWallRulesForRealm = (rid: string): ObjectBriefRule[] => {
    const cached = wallRulesByRealmCache.get(rid);
    if (cached) return cached;
    const computed = collectWallRules({
      db,
      realms,
      orgId,
      targetRealmId: rid,
      scope,
      vis,
      sanitizedVisibleObjects,
    });
    wallRulesByRealmCache.set(rid, computed);
    return computed;
  };

  for (const obj of sanitizedVisibleObjects) {
    if (!activeRealmIdSet.has(obj.realmId)) continue;
    const objScopedRules = collectObjectScopedRules({
      db,
      realms,
      orgId,
      object: obj,
      objectKind: obj.kind,
      objectName: obj.name,
      scopedRealmId: obj.realmId,
      scope,
      vis,
      sanitizedVisibleObjects,
      scopeSource: "object",
    });
    const wallRules = getWallRulesForRealm(obj.realmId);
    const seenIds = new Set<string>();
    const mergedBindingRules: ObjectBriefRule[] = [];
    for (const r of [...wallRules, ...objScopedRules]) {
      if (seenIds.has(r.id)) continue;
      seenIds.add(r.id);
      mergedBindingRules.push(r);
    }
    const objRealmPath = vis.getSanitizedRealmPath(obj.realmId);
    const objectRef = formatCanonicalObjectRef(obj, objRealmPath, dupKeys);
    const objInv = computeGovernanceInventoryForObject({
      objectRef,
      objectRealmId: obj.realmId,
      mergedBindingRules,
      methodologies: [],
      recentProposalsCount: 0,
      staleProposalsCount: 0,
    });
    if (objInv.overBudget) {
      overBudgetObjects.push({
        objectId: obj.id,
        objectRef,
        realmId: obj.realmId,
        realmPath: objRealmPath,
        inventory: objInv,
      });
    }
  }
  overBudgetObjects.sort((a, b) => a.objectRef.localeCompare(b.objectRef));

  return {
    realms: realmRows,
    overBudgetObjects,
    textOverBudgetRules,
    untriggerableMethodologies,
  };
}

/**
 * Pure structural realm hygiene diagnostics computed strictly from a visibility-scoped
 * `TreeResult` (`tree --depth all --objects`), optionally enriched with storage bloat
 * stats, shared rule governance inventory, and deterministic sensing signals.
 */
export function runRealmDoctor(
  tree: TreeResult,
  storageStats?: StorageBloatStats,
  governance?: DoctorGovernanceInput,
  sensingOptions?: DoctorSensingOptions,
): DoctorReport {
  const findings: DoctorFinding[] = [];
  let visibleActiveRealms = 0;
  let totalDirectConclusions = 0;
  let totalDirectRules = 0;
  const activeRealmPathById = new Map<string, string>();

  const visit = (node: RealmTreeNode): void => {
    if (node.effectivelyArchived) return;
    visibleActiveRealms += 1;
    activeRealmPathById.set(node.realm.id, node.realm.path);

    const { realm, counts, children } = node;
    const directConclusions = counts.directConclusions ?? 0;
    const directRules = counts.directRules ?? 0;
    totalDirectConclusions += directConclusions;
    totalDirectRules += directRules;

    const isRoot = realm.path === "/";
    const isInbox = realm.path === "/inbox";

    // 1. Root direct non-rule bloat
    if (isRoot && directConclusions > 20) {
      findings.push({
        code: "root_direct_bloat",
        severity: "warn",
        realmPath: "/",
        summary: `Root "/" holds ${directConclusions} direct non-rule entries. Reserve "/" for org-wide rules and top-level decisions.`,
        metrics: {
          directConclusions,
          directRules,
        },
        try: 'meru-mind ls / --only entries --json | node -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\'));for(const i of d.items)console.log(i.id)" | meru-mind entry move --ids-file - --from / --to <target-realm> --dry-run --as-human',
      });
    }

    // 2. Non-leaf parent realm acting as catch-all bucket
    if (!isRoot && !isInbox && children.length > 0 && directConclusions > 50) {
      findings.push({
        code: "parent_realm_bloat",
        severity: "warn",
        realmPath: realm.path,
        summary: `Non-leaf realm "${realm.path}" holds ${directConclusions} direct entries despite having ${children.length} child realm(s). Keep parent realms for subtree-wide rules and decisions.`,
        metrics: {
          directConclusions,
          childRealmsCount: children.length,
        },
        try: `meru-mind ls ${realm.path} --only entries --limit 25`,
      });
    }

    // 3. /inbox triage backlog
    if (isInbox && directConclusions > 10) {
      findings.push({
        code: "inbox_backlog",
        severity: "warn",
        realmPath: "/inbox",
        summary: `Inbox "/inbox" has ${directConclusions} entries waiting for triage.`,
        metrics: {
          directConclusions,
        },
        try: "meru-mind ls /inbox --only entries --limit 25",
      });
    }

    // 4. Missing scope contract
    if (!isInbox && !(realm.scope && realm.scope.trim())) {
      findings.push({
        code: "missing_scope",
        severity: "warn",
        realmPath: realm.path,
        summary: `Realm "${realm.path}" has no scope contract. Add an "Include: ... Exclude: ..." scope so agents can route accurately.`,
        metrics: {
          directConclusions,
        },
        try: `meru-mind realm set ${realm.path} --scope "Include: <what belongs here>. Exclude: <what belongs elsewhere>." --as-human`,
      });
    }

    // 5. Structural type-bucket signal (object-kind homogeneity >= 90% with >= 5 owned objects)
    if (!isRoot && !isInbox) {
      const ownedObjects = flattenObjectNodes(node.objects ?? []);
      if (ownedObjects.length >= 5) {
        const byKind = new Map<string, number>();
        for (const obj of ownedObjects) {
          const k = obj.kind.trim().toLowerCase() || "unknown";
          byKind.set(k, (byKind.get(k) ?? 0) + 1);
        }
        let dominantKind = "";
        let dominantCount = 0;
        for (const [k, cnt] of byKind.entries()) {
          if (cnt > dominantCount) {
            dominantKind = k;
            dominantCount = cnt;
          }
        }
        const share = dominantCount / ownedObjects.length;
        if (share >= 0.9) {
          findings.push({
            code: "type_bucket_suspect",
            severity: "info",
            realmPath: realm.path,
            summary: `Realm "${realm.path}" owns ${ownedObjects.length} objects and ${Math.round(share * 100)}% share kind "${dominantKind}" (${dominantCount}/${ownedObjects.length}) — possible type bucket. Verify it passes the Brief Test, or anchor cross-cutting "${dominantKind}:*" objects on "/" or their owning domain realm.`,
            metrics: {
              ownedObjects: ownedObjects.length,
              dominantKind,
              dominantCount,
              dominantSharePct: Math.round(share * 100),
            },
            try: `meru-mind show ${realm.path}`,
          });
        }
      }
    }

    // 6. Oversized leaf realm
    if (!isRoot && !isInbox && children.length === 0 && directConclusions > 500) {
      findings.push({
        code: "oversized_leaf_realm",
        severity: "info",
        realmPath: realm.path,
        summary: `Leaf realm "${realm.path}" holds ${directConclusions} direct entries; consider splitting if sub-areas have distinct rules, owners, or lifecycles.`,
        metrics: {
          directConclusions,
        },
        try: `meru-mind show ${realm.path}`,
      });
    }

    for (const child of children) {
      visit(child);
    }
  };

  for (const rootNode of tree.realmTree) {
    visit(rootNode);
  }

  // 7. Org-level zero binding rules notice (single concise signal)
  if (totalDirectConclusions >= 20 && totalDirectRules === 0) {
    findings.push({
      code: "zero_rules_org",
      severity: "info",
      realmPath: "/",
      summary: `Visible scope has ${totalDirectConclusions} conclusions but 0 binding rules. Distill recurring constraints into rules so agents inherit them automatically on \`show\`.`,
      metrics: {
        totalDirectConclusions,
        totalDirectRules: 0,
      },
      try: 'meru-mind rule add --in / --title "<binding constraint>" --body "<rationale and rule>" --as-human',
    });
  }

  // 8. Storage duplicate-body guard (local DB diagnostic when storageStats provided)
  if (storageStats && storageStats.vecPendingTextBytes > 1_048_576) {
    const mb = +(storageStats.vecPendingTextBytes / 1_048_576).toFixed(2);
    findings.push({
      code: "storage_duplicate_body",
      severity: "warn",
      realmPath: "/",
      summary: `Secondary queue table "vec_pending" holds ${mb} MB of duplicated body text across ${storageStats.vecPendingCount} rows (canonical records payload is ${(storageStats.recordsPayloadBytes / 1_048_576).toFixed(2)} MB). Upgrade/re-open the database to run migration v11 and reclaim space.`,
      metrics: {
        vecPendingTextBytes: storageStats.vecPendingTextBytes,
        vecPendingCount: storageStats.vecPendingCount,
        recordsPayloadBytes: storageStats.recordsPayloadBytes,
      },
      try: "meru-mind admin rebuild",
    });
  }

  // 9. Rule governance findings (v0.9.5: wall budgets, text budgets, stale proposals, methodology triggerability)
  if (governance) {
    // 9a. rule_wall_over_budget
    for (const row of governance.realms) {
      const inv = row.inventory;
      const isRoot = row.realmPath === "/";
      const rootOverHard =
        isRoot &&
        inv.rootUnboundOwn !== undefined &&
        inv.rootUnboundOwn > RULE_REALM_OWN_LIMIT;
      const rootOverAdvisory =
        isRoot &&
        inv.rootUnboundOwn !== undefined &&
        inv.rootUnboundOwn > ROOT_UNBOUND_RULE_ADVISORY_LIMIT &&
        inv.rootUnboundOwn <= RULE_REALM_OWN_LIMIT;
      const realmOverHard =
        rootOverHard ||
        inv.ownBindingCount > RULE_REALM_OWN_LIMIT ||
        inv.bindingCount >= RULE_EFFECTIVE_BUDGET_LIMIT ||
        inv.titleCodePoints > RULE_TITLE_CODE_POINTS_LIMIT;

      if (realmOverHard) {
        const reasons: string[] = [];
        if (rootOverHard) {
          reasons.push(
            `root unbound ${inv.rootUnboundOwn} > ${RULE_REALM_OWN_LIMIT}`,
          );
        }
        if (inv.ownBindingCount > RULE_REALM_OWN_LIMIT) {
          reasons.push(
            `own wall ${inv.ownBindingCount} > ${RULE_REALM_OWN_LIMIT}`,
          );
        }
        if (inv.bindingCount >= RULE_EFFECTIVE_BUDGET_LIMIT) {
          reasons.push(
            `effective ${inv.bindingCount} >= ${RULE_EFFECTIVE_BUDGET_LIMIT}`,
          );
        }
        if (inv.titleCodePoints > RULE_TITLE_CODE_POINTS_LIMIT) {
          reasons.push(
            `title chars ${inv.titleCodePoints} > ${RULE_TITLE_CODE_POINTS_LIMIT}`,
          );
        }
        findings.push({
          code: "rule_wall_over_budget",
          severity: "warn",
          realmPath: row.realmPath,
          summary: `Realm "${row.realmPath}" binding-rule wall exceeds budget (${reasons.join("; ")}). Scope service-specific constraints with --about or demote procedures to --methodology.`,
          metrics: {
            bindingCount: inv.bindingCount,
            ownBindingCount: inv.ownBindingCount,
            inheritedBindingCount: inv.inheritedBindingCount,
            objectScopedBindingCount: inv.objectScopedBindingCount,
            titleCodePoints: inv.titleCodePoints,
            ...(inv.rootUnboundOwn !== undefined
              ? { rootUnboundOwn: inv.rootUnboundOwn }
              : {}),
          },
          try: `meru-mind show ${row.realmPath}`,
        });
      } else if (rootOverAdvisory) {
        findings.push({
          code: "rule_wall_over_budget",
          severity: "info",
          realmPath: "/",
          summary: `Root "/" has ${inv.rootUnboundOwn} unbound active binding rules (advisory > ${ROOT_UNBOUND_RULE_ADVISORY_LIMIT}, warn > ${RULE_REALM_OWN_LIMIT}). Keep "/" strictly for org-wide invariants.`,
          metrics: {
            rootUnboundOwn: inv.rootUnboundOwn!,
            bindingCount: inv.bindingCount,
            ownBindingCount: inv.ownBindingCount,
            titleCodePoints: inv.titleCodePoints,
          },
          try: "meru-mind show /",
        });
      }
    }

    for (const objRow of governance.overBudgetObjects ?? []) {
      const inv = objRow.inventory;
      const reasons: string[] = [];
      if (inv.bindingCount >= RULE_EFFECTIVE_BUDGET_LIMIT) {
        reasons.push(
          `effective ${inv.bindingCount} >= ${RULE_EFFECTIVE_BUDGET_LIMIT}`,
        );
      }
      if (inv.titleCodePoints > RULE_TITLE_CODE_POINTS_LIMIT) {
        reasons.push(
          `title chars ${inv.titleCodePoints} > ${RULE_TITLE_CODE_POINTS_LIMIT}`,
        );
      }
      if (reasons.length === 0) continue;
      findings.push({
        code: "rule_wall_over_budget",
        severity: "warn",
        realmPath: objRow.realmPath,
        summary: `Object "${objRow.objectRef}" binding rules exceed budget (${reasons.join("; ")}). Consolidate object rules or demote procedures to --methodology.`,
        metrics: {
          objectRef: objRow.objectRef,
          bindingCount: inv.bindingCount,
          ownBindingCount: inv.ownBindingCount,
          inheritedBindingCount: inv.inheritedBindingCount,
          objectScopedBindingCount: inv.objectScopedBindingCount,
          titleCodePoints: inv.titleCodePoints,
        },
        try: `meru-mind show ${formatShellSafeArg(objRow.objectRef)}`,
      });
    }

    // 9b. rule_text_over_budget (grouped per realm with exact rec_... IDs)
    const textByRealm = new Map<string, DoctorRuleTextViolation[]>();
    for (const v of governance.textOverBudgetRules) {
      let list = textByRealm.get(v.realmPath);
      if (!list) {
        list = [];
        textByRealm.set(v.realmPath, list);
      }
      list.push(v);
    }
    for (const [realmPath, items] of textByRealm.entries()) {
      const ids = items.map((i) => i.id);
      const detailParts = items.map(
        (i) =>
          `${i.id} (${i.guidanceKind}: title ${i.titleCodePoints}/${i.titleLimit}, body ${i.bodyCodePoints}/${i.bodyLimit})`,
      );
      findings.push({
        code: "rule_text_over_budget",
        severity: "warn",
        realmPath,
        summary: `Realm "${realmPath}" has ${items.length} active rule(s) over text budget: ${detailParts.join("; ")}.`,
        metrics: {
          count: items.length,
          ruleIds: ids.join(","),
        },
        try: `meru-mind show ${ids[0]!}`,
      });
    }

    // 9c. stale_proposals (active unresolved proposals past 30-day window)
    for (const row of governance.realms) {
      const inv = row.inventory;
      if (inv.staleProposalsCount > 0) {
        const oldest = row.oldestStaleProposalAt ?? "unknown";
        const ids = row.staleProposalIds ?? [];
        const idSuffix =
          ids.length > 0 ? ` (${ids.slice(0, 5).join(", ")}${ids.length > 5 ? ", ..." : ""})` : "";
        findings.push({
          code: "stale_proposals",
          severity: "warn",
          realmPath: row.realmPath,
          summary: `Realm "${row.realmPath}" has ${inv.staleProposalsCount} stale unresolved proposal(s) older than ${RECENT_PROPOSAL_WINDOW_DAYS}d (oldest: ${oldest})${idSuffix}.`,
          metrics: {
            staleProposalsCount: inv.staleProposalsCount,
            pendingProposalsCount: inv.pendingProposalsCount,
            oldestStaleProposalAt: oldest,
            ...(ids.length > 0 ? { proposalIds: ids.slice(0, 10).join(",") } : {}),
          },
          try: `meru-mind ls ${row.realmPath} --kind proposal`,
        });
      }
    }

    // 9d. methodology_untriggerable (grouped per realm with exact rec_... IDs)
    const untrigByRealm = new Map<string, DoctorUntriggerableMethodology[]>();
    for (const m of governance.untriggerableMethodologies) {
      let list = untrigByRealm.get(m.realmPath);
      if (!list) {
        list = [];
        untrigByRealm.set(m.realmPath, list);
      }
      list.push(m);
    }
    for (const [realmPath, items] of untrigByRealm.entries()) {
      const ids = items.map((i) => i.id);
      findings.push({
        code: "methodology_untriggerable",
        severity: "warn",
        realmPath,
        summary: `Realm "${realmPath}" has ${items.length} active methodology rule(s) whose title lacks trigger morphology ("当... → ..." / "When ... -> ..."): ${ids.join(", ")}.`,
        metrics: {
          count: items.length,
          ruleIds: ids.join(","),
        },
        try: `meru-mind show ${ids[0]!}`,
      });
    }
  }

  // 10. Deterministic Sensing Signals (v0.10.0) when DB context is supplied
  let sensing: DoctorSensingSignals | undefined;
  if (sensingOptions?.db) {
    const db = sensingOptions.db;
    const orgId = tree.org.id;
    const nowMs = sensingOptions.nowMs ?? Date.now();
    const visibleRealmIds = Array.from(
      new Set(
        sensingOptions.visibleRealmIds ??
          sensingOptions.scope?.readableLedgerIds ??
          Array.from(activeRealmPathById.keys()),
      ),
    );
    const visibleRealmSet = new Set(visibleRealmIds);
    const visibleSeabedRealmIds = Array.from(
      new Set(
        sensingOptions.visibleSeabedRealmIds ??
          sensingOptions.scope?.readableSeabedIds ??
          visibleRealmIds,
      ),
    );
    const vis =
      sensingOptions.realms &&
      sensingOptions.mounts &&
      sensingOptions.actor &&
      sensingOptions.viewerRealmId &&
      sensingOptions.scope
        ? createVisibilityHelpers({
            db,
            realms: sensingOptions.realms,
            mounts: sensingOptions.mounts,
            actor: sensingOptions.actor,
            viewerRealmId: sensingOptions.viewerRealmId,
            scope: sensingOptions.scope,
          })
        : null;
    const resolveRealmPath = (realmId: string): string =>
      vis
        ? vis.getSanitizedRealmPath(realmId)
        : (activeRealmPathById.get(realmId) ?? db.getRealm(realmId)?.path ?? "/");

    const rawActiveDecisions =
      visibleRealmIds.length > 0
        ? db.listRecords({
            realmIds: visibleRealmIds,
            kinds: ["decision"],
            includeSuperseded: false,
            excludeSensitivities: ["secret"],
            limit: null,
          }).items
        : [];
    const activeDecisions = rawActiveDecisions.filter(
      (d) =>
        d.orgId === orgId &&
        d.status === "active" &&
        d.redactedAt === null &&
        d.sensitivity !== "secret" &&
        visibleRealmSet.has(d.realmId) &&
        (vis ? vis.canSeeRecord(d) : true),
    );

    // 10a. decisionStaleCitations
    const decisionStaleCitations: DoctorStaleCitationItem[] = [];
    const allCitedRecordIds = Array.from(
      new Set(
        activeDecisions.flatMap((d) =>
          d.refs.filter((refId) => refId.startsWith("rec_")),
        ),
      ),
    );
    const citedById = new Map<string, LedgerRecord>();
    if (allCitedRecordIds.length > 0) {
      for (const rec of db.getRecordsByIds(allCitedRecordIds)) {
        citedById.set(rec.id, rec);
      }
    }
    for (const d of activeDecisions) {
      const realmPath = resolveRealmPath(d.realmId);
      const seenRefs = new Set<string>();
      for (const refId of d.refs) {
        if (!refId.startsWith("rec_") || seenRefs.has(refId)) continue;
        seenRefs.add(refId);
        const target = citedById.get(refId);
        if (!target) continue;
        if (
          target.orgId !== orgId ||
          target.sensitivity === "secret" ||
          !visibleRealmSet.has(target.realmId) ||
          (vis && !vis.canSeeRecord(target))
        ) {
          continue;
        }
        const citedStatus: "superseded" | "retired" | "retracted" | null =
          target.redactedAt !== null || target.status === "retracted"
            ? "retracted"
            : target.status === "superseded"
              ? "superseded"
              : target.status === "retired"
                ? "retired"
                : null;
        if (citedStatus) {
          decisionStaleCitations.push({
            decisionId: d.id,
            decisionTitle: d.title,
            realmPath,
            citedId: target.id,
            citedStatus,
          });
        }
      }
    }
    decisionStaleCitations.sort(
      (a, b) =>
        a.realmPath.localeCompare(b.realmPath) ||
        a.decisionId.localeCompare(b.decisionId) ||
        a.citedId.localeCompare(b.citedId),
    );
    if (decisionStaleCitations.length > 0) {
      const sample = decisionStaleCitations
        .slice(0, 5)
        .map((c) => `${c.decisionId} -> ${c.citedId} (${c.citedStatus})`)
        .join("; ");
      findings.push({
        code: "decision_stale_citations",
        severity: "warn",
        realmPath: decisionStaleCitations[0]!.realmPath,
        summary: `${decisionStaleCitations.length} active decision citation(s) point to superseded, retired, or retracted records: ${sample}${decisionStaleCitations.length > 5 ? "; ..." : ""}.`,
        metrics: {
          count: decisionStaleCitations.length,
          decisionIds: Array.from(
            new Set(decisionStaleCitations.map((c) => c.decisionId)),
          )
            .slice(0, 10)
            .join(","),
        },
        try: `meru-mind show ${decisionStaleCitations[0]!.decisionId}`,
      });
    }

    // 10b. decisionOnInactiveObject
    const decisionOnInactiveObject: DoctorDecisionOnInactiveObjectItem[] = [];
    const activeDecisionIds = activeDecisions.map((d) => d.id);
    const visibleObjectsRaw =
      visibleRealmIds.length > 0
        ? db.listObjects({ orgId, realmIds: visibleRealmIds })
        : [];
    const visibleObjects = vis
      ? vis.sanitizeObjects(visibleObjectsRaw)
      : visibleObjectsRaw;
    const visibleObjectsById = new Map(visibleObjects.map((o) => [o.id, o]));
    const dupObjKeys = computeDuplicateObjectKeys(visibleObjects);
    const objIdsByDecision =
      activeDecisionIds.length > 0
        ? db.listObjectIdsByEntryIds(orgId, activeDecisionIds)
        : new Map<string, string[]>();
    for (const d of activeDecisions) {
      const uniqueLinkedIds = Array.from(
        new Set(objIdsByDecision.get(d.id) ?? []),
      );
      if (uniqueLinkedIds.length === 0) continue;
      const linkedVisibleObjs = uniqueLinkedIds
        .map((oid) => visibleObjectsById.get(oid))
        .filter((o): o is MindObject => Boolean(o));
      if (
        linkedVisibleObjs.length > 0 &&
        linkedVisibleObjs.every((o) => isObjectInactive(o))
      ) {
        const inactiveObjectRefs = linkedVisibleObjs
          .map((o) =>
            formatCanonicalObjectRef(o, resolveRealmPath(o.realmId), dupObjKeys),
          )
          .sort();
        decisionOnInactiveObject.push({
          decisionId: d.id,
          decisionTitle: d.title,
          realmPath: resolveRealmPath(d.realmId),
          inactiveObjectRefs,
        });
      }
    }
    decisionOnInactiveObject.sort(
      (a, b) =>
        a.realmPath.localeCompare(b.realmPath) ||
        a.decisionId.localeCompare(b.decisionId),
    );
    if (decisionOnInactiveObject.length > 0) {
      const sample = decisionOnInactiveObject
        .slice(0, 5)
        .map(
          (item) =>
            `${item.decisionId} (${item.inactiveObjectRefs.join(", ")})`,
        )
        .join("; ");
      findings.push({
        code: "decision_on_inactive_object",
        severity: "warn",
        realmPath: decisionOnInactiveObject[0]!.realmPath,
        summary: `${decisionOnInactiveObject.length} active decision(s) are linked solely to inactive visible object(s): ${sample}${decisionOnInactiveObject.length > 5 ? "; ..." : ""}.`,
        metrics: {
          count: decisionOnInactiveObject.length,
          decisionIds: decisionOnInactiveObject
            .slice(0, 10)
            .map((i) => i.decisionId)
            .join(","),
        },
        try: `meru-mind show ${decisionOnInactiveObject[0]!.decisionId}`,
      });
    }

    // 10c. decisionMissingAppliesWhen
    const missingWhenDecisions = activeDecisions.filter(
      (d) => !(d.appliesWhen && d.appliesWhen.trim()),
    );
    const refCountsByDecision =
      missingWhenDecisions.length > 0
        ? db.countActiveReferencingRecordsByTargetIds({
            orgId,
            targetIds: missingWhenDecisions.map((d) => d.id),
            ledgerRealmIds: visibleRealmIds,
            excludeSensitivities: ["secret"],
          })
        : new Map<string, number>();
    const missingByRealm = new Map<string, LedgerRecord[]>();
    for (const d of missingWhenDecisions) {
      const rp = resolveRealmPath(d.realmId);
      const list = missingByRealm.get(rp);
      if (list) list.push(d);
      else missingByRealm.set(rp, [d]);
    }
    const decisionMissingAppliesWhen: DoctorMissingAppliesWhenRealmRow[] = [];
    for (const [realmPath, items] of Array.from(missingByRealm.entries()).sort(
      ([a], [b]) => a.localeCompare(b),
    )) {
      const ranked = [...items]
        .map((d) => ({
          id: d.id,
          title: d.title,
          refCount: refCountsByDecision.get(d.id) ?? 0,
          sortTime: d.occurredAt ?? d.createdAt,
        }))
        .sort(
          (a, b) =>
            b.refCount - a.refCount ||
            b.sortTime.localeCompare(a.sortTime) ||
            a.id.localeCompare(b.id),
        );
      decisionMissingAppliesWhen.push({
        realmPath,
        totalCount: items.length,
        topDecisions: ranked.slice(0, 5).map(({ id, title, refCount }) => ({
          id,
          title,
          refCount,
        })),
      });
      findings.push({
        code: "decision_missing_applies_when",
        severity: "info",
        realmPath,
        summary: `Realm "${realmPath}" has ${items.length} active decision(s) without appliesWhen (--when); top referenced: ${ranked
          .slice(0, 5)
          .map((x) => `${x.id} (refs:${x.refCount})`)
          .join(", ")}.`,
        metrics: {
          count: items.length,
          topDecisionIds: ranked
            .slice(0, 5)
            .map((x) => x.id)
            .join(","),
        },
        try: `meru-mind show ${ranked[0]!.id}`,
      });
    }

    // 10c-2. partialSupersedeSuspects (advisory "info" ONLY — never "warn" or "error")
    const PARTIAL_SUPERSEDE_WINDOW_MS = 24 * 60 * 60 * 1000;
    const PARTIAL_SUPERSEDE_MAX_OBJECT_BUCKET = 250;
    const PARTIAL_SUPERSEDE_OVERLAP_GATE_BUCKET = 20;
    const PARTIAL_SUPERSEDE_TITLE_STOP = new Set<string>([
      "cst",
      "utc",
      "prod",
      "stage",
      "test",
      "done",
      "pass",
      "fail",
      "ok",
      "vip",
      "say",
      "ask",
      "更新",
      "确认",
      "完成",
      "核验",
      "复核",
      "补齐",
      "同步",
      "推进",
      "收口",
      "结论",
      "记录",
      "问题",
      "处理",
      "修复",
      "方案",
      "定案",
      "拍板",
      "发版",
      "发布",
      "上线",
      "生产",
      "测试",
      "国内",
      "海外",
      "中国",
      "今天",
      "本周",
    ]);
    const extractPartialSuspectTitleTokens = (title: string): Set<string> => {
      const cleaned = title
        .replace(/\b20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}\b/g, " ")
        .replace(/\b\d{1,2}:\d{2}(:\d{2})?\b/g, " ")
        .toLowerCase();
      const out = new Set<string>();
      for (const m of cleaned.matchAll(
        /[a-z][a-z0-9_.-]{2,}|\d+[a-z][a-z0-9_.-]*|[a-z]+\d+[a-z0-9_.-]*/g,
      )) {
        if (!PARTIAL_SUPERSEDE_TITLE_STOP.has(m[0])) {
          out.add(m[0]);
        }
      }
      for (const m of cleaned.matchAll(/[\p{Script=Han}]{2,}/gu)) {
        const s = m[0];
        for (let i = 0; i < s.length - 1; i++) {
          const bg = s.slice(i, i + 2);
          if (!PARTIAL_SUPERSEDE_TITLE_STOP.has(bg)) {
            out.add(bg);
          }
        }
      }
      return out;
    };
    const rawActiveConclusions =
      visibleRealmIds.length > 0
        ? db.listRecords({
            realmIds: visibleRealmIds,
            kinds: ["finding", "decision", "proposal", "verdict", "claim"],
            includeSuperseded: false,
            excludeSensitivities: ["secret"],
            limit: null,
          }).items
        : [];
    const activeConclusions = rawActiveConclusions.filter(
      (r) =>
        r.orgId === orgId &&
        r.status === "active" &&
        r.supersededById === null &&
        r.retiredById == null &&
        r.redactedAt === null &&
        r.sensitivity !== "secret" &&
        visibleRealmSet.has(r.realmId) &&
        (vis ? vis.canSeeRecord(r) : true),
    );
    const activeFindingsAndDecisions = activeConclusions.filter(
      (r) => r.kind === "finding" || r.kind === "decision",
    );
    const activeSuccessors = activeConclusions.filter(
      (r) => r.supersedesIds.length > 0,
    );

    const partialSuspectsAll: DoctorPartialSupersedeSuspectItem[] = [];
    if (
      activeSuccessors.length > 0 &&
      activeFindingsAndDecisions.length > 0 &&
      visibleObjectsById.size > 0
    ) {
      const allSupersededIds = Array.from(
        new Set(activeSuccessors.flatMap((b) => b.supersedesIds)),
      );
      const visibleSupersededById = new Map<string, LedgerRecord>();
      if (allSupersededIds.length > 0) {
        for (const rec of db.getRecordsByIds(allSupersededIds)) {
          if (
            rec.orgId === orgId &&
            rec.redactedAt === null &&
            rec.sensitivity !== "secret" &&
            visibleRealmSet.has(rec.realmId) &&
            (vis ? vis.canSeeRecord(rec) : true)
          ) {
            visibleSupersededById.set(rec.id, rec);
          }
        }
      }

      const objFetchEntryIds = Array.from(
        new Set<string>([
          ...activeSuccessors.map((b) => b.id),
          ...visibleSupersededById.keys(),
          ...activeFindingsAndDecisions.map((a) => a.id),
        ]),
      );
      const rawObjsForPartial =
        objFetchEntryIds.length > 0
          ? db.listObjectIdsByEntryIds(orgId, objFetchEntryIds)
          : new Map<string, string[]>();
      const visibleObjsByEntryId = new Map<string, string[]>();
      for (const [eid, oids] of rawObjsForPartial.entries()) {
        const filtered = Array.from(
          new Set(oids.filter((oid) => visibleObjectsById.has(oid))),
        ).sort();
        if (filtered.length > 0) {
          visibleObjsByEntryId.set(eid, filtered);
        }
      }

      // Index active findings/decisions by (realmId, visibleObjectId) for O(N) lookup
      const activeByRealmAndObj = new Map<string, LedgerRecord[]>();
      for (const a of activeFindingsAndDecisions) {
        const aObjs = visibleObjsByEntryId.get(a.id);
        if (!aObjs || aObjs.length === 0) continue;
        for (const oid of aObjs) {
          const bucketKey = `${a.realmId}\0${oid}`;
          const list = activeByRealmAndObj.get(bucketKey);
          if (list) list.push(a);
          else activeByRealmAndObj.set(bucketKey, [a]);
        }
      }

      const titleTokenCache = new Map<string, Set<string>>();
      const getTitleTokens = (rec: LedgerRecord): Set<string> => {
        let cached = titleTokenCache.get(rec.id);
        if (!cached) {
          cached = extractPartialSuspectTitleTokens(rec.title);
          titleTokenCache.set(rec.id, cached);
        }
        return cached;
      };

      const bestByPair = new Map<
        string,
        { item: DoctorPartialSupersedeSuspectItem; overlapRatio: number }
      >();
      for (const b of activeSuccessors) {
        const bMs = Date.parse(b.createdAt);
        if (!Number.isFinite(bMs)) continue;
        const bObjs = visibleObjsByEntryId.get(b.id) ?? [];
        const baseExcludedIds = new Set<string>([
          b.id,
          ...b.supersedesIds,
          ...b.refs,
        ]);

        for (const xId of b.supersedesIds) {
          const x = visibleSupersededById.get(xId);
          if (!x) continue;
          const xMs = Date.parse(x.createdAt);
          const xObjs = visibleObjsByEntryId.get(x.id) ?? [];
          const sharedPool = new Set<string>([...bObjs, ...xObjs]);
          if (sharedPool.size === 0) continue;

          // Skip catch-all hub objects (>250 active records in the same realm) to avoid O(N^2) noise.
          const qualifyingBuckets: Array<{
            oid: string;
            bucket: LedgerRecord[];
          }> = [];
          for (const oid of sharedPool) {
            const bucket = activeByRealmAndObj.get(`${b.realmId}\0${oid}`);
            if (
              bucket &&
              bucket.length <= PARTIAL_SUPERSEDE_MAX_OBJECT_BUCKET
            ) {
              qualifyingBuckets.push({ oid, bucket });
            }
          }
          if (qualifyingBuckets.length === 0) continue;
          // Evaluate smallest (most specific) object buckets first
          qualifyingBuckets.sort((u, v) => u.bucket.length - v.bucket.length);

          let refToks: Set<string> | null = null;
          const seenCandidates = new Set<string>();
          for (const { bucket } of qualifyingBuckets) {
            const needsOverlapGate =
              bucket.length > PARTIAL_SUPERSEDE_OVERLAP_GATE_BUCKET;
            for (const a of bucket) {
              if (seenCandidates.has(a.id)) continue;
              if (
                a.id === b.id ||
                a.id === x.id ||
                baseExcludedIds.has(a.id)
              ) {
                continue;
              }
              const aMs = Date.parse(a.createdAt);
              if (!Number.isFinite(aMs) || aMs >= bMs) continue;
              const deltaFromX = Number.isFinite(xMs)
                ? Math.abs(aMs - xMs)
                : Number.POSITIVE_INFINITY;
              const deltaFromB = Math.abs(aMs - bMs);
              if (
                deltaFromX > PARTIAL_SUPERSEDE_WINDOW_MS &&
                deltaFromB > PARTIAL_SUPERSEDE_WINDOW_MS
              ) {
                continue;
              }
              if (!refToks) {
                refToks = new Set<string>([
                  ...getTitleTokens(b),
                  ...getTitleTokens(x),
                ]);
              }
              const aToks = getTitleTokens(a);
              let overlap = 0;
              for (const tk of aToks) {
                if (refToks.has(tk)) overlap += 1;
              }
              const denom = Math.min(aToks.size, refToks.size);
              const overlapRatio = denom > 0 ? overlap / denom : 0;
              if (needsOverlapGate && (overlap < 2 || overlapRatio < 0.2)) {
                continue;
              }
              seenCandidates.add(a.id);

              const aObjs = visibleObjsByEntryId.get(a.id) ?? [];
              const sharedObjIds = aObjs.filter((id) => sharedPool.has(id));
              if (sharedObjIds.length === 0) continue;

              const deltaMinutes = Math.round(
                Math.min(deltaFromX, deltaFromB) / 60_000,
              );
              const pairKey = `${b.id}\0${a.id}`;
              const candidateItem: DoctorPartialSupersedeSuspectItem = {
                successorId: b.id,
                supersededId: x.id,
                suspectId: a.id,
                realmId: b.realmId,
                realmPath: resolveRealmPath(b.realmId),
                suspectTitle: a.title,
                objectIds: sharedObjIds,
                deltaMinutes,
              };
              const prev = bestByPair.get(pairKey);
              if (
                !prev ||
                overlapRatio > prev.overlapRatio ||
                (overlapRatio === prev.overlapRatio &&
                  candidateItem.deltaMinutes < prev.item.deltaMinutes) ||
                (overlapRatio === prev.overlapRatio &&
                  candidateItem.deltaMinutes === prev.item.deltaMinutes &&
                  candidateItem.supersededId.localeCompare(
                    prev.item.supersededId,
                  ) < 0)
              ) {
                bestByPair.set(pairKey, { item: candidateItem, overlapRatio });
              }
            }
          }
        }
      }

      const rankedSuspects = Array.from(bestByPair.values());
      rankedSuspects.sort(
        (u, v) =>
          v.overlapRatio - u.overlapRatio ||
          u.item.deltaMinutes - v.item.deltaMinutes ||
          u.item.realmPath.localeCompare(v.item.realmPath) ||
          u.item.successorId.localeCompare(v.item.successorId) ||
          u.item.suspectId.localeCompare(v.item.suspectId),
      );
      for (const entry of rankedSuspects) {
        partialSuspectsAll.push(entry.item);
      }
    }

    const partialSupersedeSuspectsTop = partialSuspectsAll.slice(0, 20);
    const partialSupersedeSuspects: DoctorPartialSupersedeSuspectsSummary = {
      totalCount: partialSuspectsAll.length,
      items: partialSupersedeSuspectsTop,
    };
    if (partialSuspectsAll.length > 0) {
      const sample = partialSupersedeSuspectsTop
        .slice(0, 5)
        .map(
          (item) =>
            `${item.suspectId} (sibling of ${item.supersededId} -> ${item.successorId}, Δ${item.deltaMinutes}m)`,
        )
        .join("; ");
      findings.push({
        code: "partial_supersede_suspects",
        severity: "info",
        realmPath: partialSupersedeSuspectsTop[0]!.realmPath,
        summary: `${partialSuspectsAll.length} active finding/decision sibling(s) share visible object(s) within 24h of a supersede without being superseded/retired/cited: ${sample}${partialSuspectsAll.length > 5 ? "; ..." : ""}.`,
        metrics: {
          totalCount: partialSuspectsAll.length,
          sampleCount: partialSupersedeSuspectsTop.length,
          suspectIds: partialSupersedeSuspectsTop
            .map((s) => s.suspectId)
            .join(","),
          successorIds: Array.from(
            new Set(partialSupersedeSuspectsTop.map((s) => s.successorId)),
          ).join(","),
        },
        try: `meru-mind show ${partialSupersedeSuspectsTop[0]!.suspectId}`,
      });
    }

    // 10d. indexCoverageGaps
    const missingBodyBlobs = db.listVisibleEntryBlobsMissingBodyText({
      orgId,
      ledgerRealmIds: visibleRealmIds,
      seabedRealmIds: visibleSeabedRealmIds,
      excludeSensitivities: ["secret"],
    });
    const attachmentsMissingBodyText = missingBodyBlobs.filter((b) =>
      isIndexableAttachmentCandidate(b.filename, b.mime),
    ).length;
    const recordsMissingFts = db.countActiveRecordsMissingFts({
      orgId,
      ledgerRealmIds: visibleRealmIds,
      excludeSensitivities: ["secret"],
    });
    const effectiveDimensions =
      typeof sensingOptions.embedderDimensions === "number" &&
      Number.isInteger(sensingOptions.embedderDimensions) &&
      sensingOptions.embedderDimensions > 0
        ? sensingOptions.embedderDimensions
        : undefined;
    const vecStats = db.getVectorCoverageStats({
      orgId,
      visibleRealmIds,
      visibleSeabedRealmIds,
      model: sensingOptions.embedderModel,
      ...(effectiveDimensions !== undefined
        ? { dimensions: effectiveDimensions }
        : {}),
      includeHistorical: false,
    });
    const embedderConfigured = Boolean(sensingOptions.embedderConfigured);
    const vectorUnindexed = Math.max(0, vecStats.eligible - vecStats.indexed);
    const indexCoverageGaps: DoctorIndexCoverageGaps = {
      attachmentsMissingBodyText,
      recordsMissingFts,
      vectorPending: vecStats.pending,
      vectorUnindexed,
      vectorEligible: vecStats.eligible,
      vectorIndexed: vecStats.indexed,
      embedderConfigured,
    };
    const hasVectorGap =
      embedderConfigured && (vecStats.pending > 0 || vectorUnindexed > 0);
    if (attachmentsMissingBodyText > 0 || recordsMissingFts > 0 || hasVectorGap) {
      const gapParts: string[] = [];
      if (attachmentsMissingBodyText > 0) {
        gapParts.push(
          `${attachmentsMissingBodyText} .md/.txt attachment(s) missing body_text`,
        );
      }
      if (recordsMissingFts > 0) {
        gapParts.push(
          `${recordsMissingFts} active record(s) missing FTS index row`,
        );
      }
      if (hasVectorGap) {
        gapParts.push(
          `vector backlog: ${vecStats.pending} pending, ${vectorUnindexed} unindexed (${vecStats.indexed}/${vecStats.eligible})`,
        );
      }
      findings.push({
        code: "index_coverage_gaps",
        severity: "warn",
        realmPath: "/",
        summary: `Index coverage gaps detected: ${gapParts.join("; ")}.`,
        metrics: {
          attachmentsMissingBodyText,
          recordsMissingFts,
          vectorPending: vecStats.pending,
          vectorUnindexed,
          vectorEligible: vecStats.eligible,
          vectorIndexed: vecStats.indexed,
        },
        try:
          attachmentsMissingBodyText > 0 || recordsMissingFts > 0
            ? "meru-mind admin rebuild"
            : "meru-mind admin sync-embeddings",
      });
    }

    // 10e. backupFreshness
    let backupFreshness: DoctorBackupFreshness | undefined;
    if (sensingOptions.includeBackupFreshness !== false) {
      const lastBackupAt = db.getMeta("last_backup_at");
      const lastRestoreVerifiedAt = db.getMeta("last_restore_verified_at");
      const backupMs = parseStrictSqlCompatibleIsoMs(lastBackupAt);
      const restoreMs = parseStrictSqlCompatibleIsoMs(lastRestoreVerifiedAt);
      const lastBackupAgeHours =
        backupMs !== null
          ? Math.max(0, +((nowMs - backupMs) / 3_600_000).toFixed(2))
          : null;
      const lastRestoreVerifiedAgeDays =
        restoreMs !== null
          ? Math.max(0, +((nowMs - restoreMs) / 86_400_000).toFixed(2))
          : null;
      const backupStale =
        backupMs === null || nowMs - backupMs > BACKUP_STALE_MAX_AGE_MS;
      const restoreVerifyStale =
        restoreMs === null ||
        nowMs - restoreMs > RESTORE_VERIFY_STALE_MAX_AGE_MS;
      backupFreshness = {
        lastBackupAt,
        lastBackupAgeHours,
        backupStale,
        lastRestoreVerifiedAt,
        lastRestoreVerifiedAgeDays,
        restoreVerifyStale,
      };
      if (backupStale || restoreVerifyStale) {
        const parts: string[] = [];
        if (backupStale) {
          parts.push(
            lastBackupAt
              ? `last backup ${lastBackupAgeHours}h ago (>24h, at ${lastBackupAt})`
              : "no backup recorded (meta.last_backup_at is null)",
          );
        }
        if (restoreVerifyStale) {
          parts.push(
            lastRestoreVerifiedAt
              ? `last restore-verify ${lastRestoreVerifiedAgeDays}d ago (>30d, at ${lastRestoreVerifiedAt})`
              : "no restore-verify recorded (meta.last_restore_verified_at is null)",
          );
        }
        findings.push({
          code: "backup_freshness",
          severity: "warn",
          realmPath: "/",
          summary: `Backup freshness warning: ${parts.join("; ")}.`,
          metrics: {
            lastBackupAt: lastBackupAt ?? "none",
            ...(lastBackupAgeHours !== null ? { lastBackupAgeHours } : {}),
            lastRestoreVerifiedAt: lastRestoreVerifiedAt ?? "none",
            ...(lastRestoreVerifiedAgeDays !== null
              ? { lastRestoreVerifiedAgeDays }
              : {}),
          },
          try: backupStale
            ? "meru-mind admin backup --out ./backups/mind.mmb --bundle"
            : "meru-mind admin restore-verify --bundle ./backups/mind.mmb --home <store_dir> (offline) or MERU_MIND_URL=<url> MERU_MIND_TOKEN=<token> meru-mind admin restore-verify --bundle ./backups/mind.mmb (online)",
        });
      }
    }

    sensing = {
      decisionStaleCitations,
      decisionOnInactiveObject,
      decisionMissingAppliesWhen,
      partialSupersedeSuspects,
      indexCoverageGaps,
      ...(backupFreshness ? { backupFreshness } : {}),
    };
  }

  const warnCount = findings.filter((f) => f.severity === "warn").length;
  const infoCount = findings.filter((f) => f.severity === "info").length;

  return {
    orgId: tree.org.id,
    orgName: tree.org.name,
    orgPolicy: tree.org.policy,
    healthy: warnCount === 0,
    summary: {
      visibleActiveRealms,
      totalDirectConclusions,
      totalDirectRules,
      warnCount,
      infoCount,
    },
    ...(governance && governance.realms.length > 0
      ? { governanceInventory: governance.realms }
      : {}),
    ...(sensing ? { sensing } : {}),
    findings,
  };
}
