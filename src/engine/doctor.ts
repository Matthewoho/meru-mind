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
import type {
  AccessScope,
  Actor,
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
  | "methodology_untriggerable";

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
  findings: DoctorFinding[];
}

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
 * stats and shared rule governance inventory.
 */
export function runRealmDoctor(
  tree: TreeResult,
  storageStats?: StorageBloatStats,
  governance?: DoctorGovernanceInput,
): DoctorReport {
  const findings: DoctorFinding[] = [];
  let visibleActiveRealms = 0;
  let totalDirectConclusions = 0;
  let totalDirectRules = 0;

  const visit = (node: RealmTreeNode): void => {
    if (node.effectivelyArchived) return;
    visibleActiveRealms += 1;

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
    findings,
  };
}
