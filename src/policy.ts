import {
  MindError,
  type AccessLevel,
  type AccessScope,
  type Actor,
  type AssetKind,
  type OrgPolicy,
  type Principal,
  type Realm,
  type RealmMount,
  type TokenWriteScope,
  type VisibleScope,
  type WriteCategory,
} from "./types.js";

/**
 * Walks raw (unsanitized) realm ancestry from `realmId` up to root and returns
 * the nearest realm (self or ancestor) with `archivedAt !== null`, or `null` if active.
 * Always pass raw `db.listRealms()` — NEVER sanitized realms (whose mounted `parentId` is null).
 */
export function findEffectiveArchivedRealm(
  realms: Realm[],
  realmId: string,
): Realm | null {
  const byId = new Map(realms.map((r) => [r.id, r]));
  const visited = new Set<string>();
  let current = byId.get(realmId);
  while (current) {
    if (visited.has(current.id)) {
      throw new MindError(
        "INVALID_INPUT",
        `Cycle detected in realm ancestry at ${current.id}`,
      );
    }
    visited.add(current.id);
    if (current.archivedAt !== null) {
      return current;
    }
    if (!current.parentId) {
      break;
    }
    current = byId.get(current.parentId);
  }
  return null;
}

export function isRealmEffectivelyArchived(
  realms: Realm[],
  realmId: string,
): boolean {
  return findEffectiveArchivedRealm(realms, realmId) !== null;
}

/**
 * Computes the strict ancestor chain of a realm from root down to parent (excluding self).
 */
export function getAncestorIds(
  realmsById: Map<string, Realm>,
  realmId: string,
): string[] {
  const result: string[] = [];
  const visited = new Set<string>([realmId]);
  let current = realmsById.get(realmId);
  while (current && current.parentId) {
    if (visited.has(current.parentId)) {
      throw new MindError(
        "INVALID_INPUT",
        `Cycle detected in realm ancestry at ${current.parentId}`,
      );
    }
    visited.add(current.parentId);
    const parent = realmsById.get(current.parentId);
    if (!parent) {
      break;
    }
    result.unshift(parent.id);
    current = parent;
  }
  return result;
}

/**
 * Computes all strict descendant realm IDs within the same organization.
 */
export function getDescendantIds(
  realms: Realm[],
  realmId: string,
): string[] {
  const childrenByParent = new Map<string, string[]>();
  for (const realm of realms) {
    if (!realm.parentId) continue;
    const list = childrenByParent.get(realm.parentId) ?? [];
    list.push(realm.id);
    childrenByParent.set(realm.parentId, list);
  }

  const descendants: string[] = [];
  const queue = [...(childrenByParent.get(realmId) ?? [])];
  const visited = new Set<string>([realmId]);

  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id)) continue;
    visited.add(id);
    descendants.push(id);
    const kids = childrenByParent.get(id);
    if (kids) {
      queue.push(...kids);
    }
  }
  return descendants;
}

/**
 * The single authoritative MindRealm visibility rule.
 * Every entrypoint (CLI, MCP, SDK, slice export, FTS5, sqlite-vec) MUST pass through here.
 *
 * Visibility matrix (for tree A -> B1 -> C1, A -> B2 -> C2):
 * - Cross-organization: always "none"
 * - Self (C2 -> C2):
 *     - rule: "write" for human, "read" for agent/system
 *     - ledger / drive / seabed: "write"
 * - Ancestor (C2 -> A, B2): "read" for all asset kinds
 * - Descendant (B2 -> C2):
 *     - rule / ledger / drive: "read" by default
 *     - seabed: "read" only when explicitDescendantDive=true, else "none"
 * - Explicit @mount (C2 mounts C1): "read" for mounted scopes (never "write")
 * - Sibling / unrelated (C2 -> B1, C1): "none" (completely invisible)
 */
export function resolveAccess(params: {
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  assetKind: AssetKind;
  explicitDescendantDive?: boolean;
  orgPolicy?: OrgPolicy;
}): AccessLevel {
  const {
    realms,
    mounts,
    actor,
    viewerRealmId,
    targetRealmId,
    assetKind,
    explicitDescendantDive = false,
    orgPolicy = "tree",
  } = params;

  const realmsById = new Map(realms.map((r) => [r.id, r]));
  const viewer = realmsById.get(viewerRealmId);
  const target = realmsById.get(targetRealmId);

  if (!viewer || !target) {
    return "none";
  }

  // Organization is a hard boundary; realms and agents never cross orgs (in both open and tree modes).
  if (viewer.orgId !== target.orgId) {
    return "none";
  }

  // In "open" org policy, all realms within the same organization are readable & writable
  // (rules still strictly require human actors; cross-org remains "none").
  if (orgPolicy === "open") {
    if (assetKind === "rule") {
      return actor.kind === "human" ? "write" : "read";
    }
    return "write";
  }

  // 1. Self
  if (viewerRealmId === targetRealmId) {
    if (assetKind === "rule") {
      return actor.kind === "human" ? "write" : "read";
    }
    return "write";
  }

  // 2. Ancestor (inherited read-only)
  const ancestors = getAncestorIds(realmsById, viewerRealmId);
  if (ancestors.includes(targetRealmId)) {
    return "read";
  }

  // 3. Descendant (parent sees ledger/rules/drive by default; seabed only on explicit dive)
  const targetAncestors = getAncestorIds(realmsById, targetRealmId);
  if (targetAncestors.includes(viewerRealmId)) {
    if (assetKind === "seabed") {
      return explicitDescendantDive ? "read" : "none";
    }
    return "read";
  }

  // 4. Explicit read-only @mount
  for (const mount of mounts) {
    if (
      mount.viewerRealmId === viewerRealmId &&
      mount.targetRealmId === targetRealmId
    ) {
      if (mount.scope === "all") {
        return "read";
      }
      if (
        mount.scope === "ledger" &&
        (assetKind === "ledger" || assetKind === "rule")
      ) {
        return "read";
      }
      if (mount.scope === "drive" && assetKind === "drive") {
        return "read";
      }
    }
  }

  // 5. Sibling or unrelated branch: strictly invisible
  return "none";
}

/**
 * Pre-computes all visible realm IDs from a viewer realm for safe SQL/FTS/vector pre-filtering.
 */
export function computeVisibleScope(params: {
  realms: Realm[];
  mounts: RealmMount[];
  viewerRealmId: string;
  includeDescendantSeabed?: boolean;
}): VisibleScope {
  const {
    realms,
    mounts,
    viewerRealmId,
    includeDescendantSeabed = false,
  } = params;
  const realmsById = new Map(realms.map((r) => [r.id, r]));
  const viewer = realmsById.get(viewerRealmId);
  if (!viewer) {
    throw new MindError("NOT_FOUND", `Realm not found: ${viewerRealmId}`);
  }

  const orgRealms = realms.filter((r) => r.orgId === viewer.orgId);
  const orgRealmsById = new Map(orgRealms.map((r) => [r.id, r]));

  const ancestorIds = getAncestorIds(orgRealmsById, viewerRealmId);
  const descendantIds = getDescendantIds(orgRealms, viewerRealmId);

  const mountedLedgerIds: string[] = [];
  const mountedDriveIds: string[] = [];
  const mountedSeabedIds: string[] = [];

  for (const mount of mounts) {
    if (mount.viewerRealmId !== viewerRealmId) continue;
    const target = orgRealmsById.get(mount.targetRealmId);
    if (!target) continue;
    if (mount.scope === "all" || mount.scope === "ledger") {
      mountedLedgerIds.push(target.id);
    }
    if (mount.scope === "all" || mount.scope === "drive") {
      mountedDriveIds.push(target.id);
    }
    if (mount.scope === "all") {
      mountedSeabedIds.push(target.id);
    }
  }

  const dedup = (ids: string[]) => Array.from(new Set(ids));

  const readableLedgerIds = dedup([
    viewerRealmId,
    ...ancestorIds,
    ...descendantIds,
    ...mountedLedgerIds,
  ]);

  const readableDriveIds = dedup([
    viewerRealmId,
    ...ancestorIds,
    ...descendantIds,
    ...mountedDriveIds,
  ]);

  const descendantSet = new Set(descendantIds);
  const readableSeabedIds = dedup([
    viewerRealmId,
    ...ancestorIds,
    ...(includeDescendantSeabed ? descendantIds : []),
    ...(includeDescendantSeabed
      ? mountedSeabedIds
      : mountedSeabedIds.filter((id) => !descendantSet.has(id))),
  ]);

  return {
    orgId: viewer.orgId,
    viewerRealmId,
    ancestorIds,
    descendantIds,
    mountedLedgerIds: dedup(mountedLedgerIds),
    mountedDriveIds: dedup(mountedDriveIds),
    mountedSeabedIds: dedup(mountedSeabedIds),
    readableLedgerIds,
    readableDriveIds,
    readableSeabedIds,
  };
}

/**
 * Policy-aware access scope resolution:
 * - "tree": strict V0.1 hard wall from computeVisibleScope()
 * - "open": all realms within the SAME organization are readable (cross-org stays strictly isolated);
 *           computeVisibleScope() is preserved as focusRealmIds for open-mode ranking boost.
 */
export function resolveAccessScope(params: {
  realms: Realm[];
  mounts: RealmMount[];
  viewerRealmId: string;
  orgPolicy?: OrgPolicy;
  includeDescendantSeabed?: boolean;
}): AccessScope {
  const policy = params.orgPolicy ?? "tree";
  const treeScope = computeVisibleScope({
    realms: params.realms,
    mounts: params.mounts,
    viewerRealmId: params.viewerRealmId,
    includeDescendantSeabed: params.includeDescendantSeabed ?? false,
  });

  if (policy === "tree") {
    return {
      ...treeScope,
      policy: "tree",
      focusRealmIds: [...treeScope.readableLedgerIds],
    };
  }

  const orgRealmIds = params.realms
    .filter((r) => r.orgId === treeScope.orgId)
    .map((r) => r.id);

  return {
    ...treeScope,
    policy: "open",
    readableLedgerIds: orgRealmIds,
    readableDriveIds: orgRealmIds,
    readableSeabedIds: orgRealmIds,
    focusRealmIds: [...treeScope.readableLedgerIds],
  };
}

/**
 * Intersects two AccessScopes so narrowing a viewer (e.g. MCP bound viewer -> child realm)
 * can NEVER widen readable ledger, drive, or seabed sets (blocking child @mounts and child seabed bypasses).
 */
export function intersectAccessScopes(
  requested: AccessScope,
  ceiling: AccessScope,
): AccessScope {
  if (requested.orgId !== ceiling.orgId) {
    return {
      ...requested,
      ancestorIds: [],
      descendantIds: [],
      mountedLedgerIds: [],
      mountedDriveIds: [],
      mountedSeabedIds: [],
      readableLedgerIds: [],
      readableDriveIds: [],
      readableSeabedIds: [],
      focusRealmIds: [],
    };
  }
  const ceilLedger = new Set(ceiling.readableLedgerIds);
  const ceilDrive = new Set(ceiling.readableDriveIds);
  const ceilSeabed = new Set(ceiling.readableSeabedIds);

  const filterBy = (ids: string[], allowed: Set<string>) =>
    ids.filter((id) => allowed.has(id));

  return {
    ...requested,
    policy: ceiling.policy,
    ancestorIds: filterBy(requested.ancestorIds, ceilLedger),
    descendantIds: filterBy(requested.descendantIds, ceilLedger),
    mountedLedgerIds: filterBy(requested.mountedLedgerIds, ceilLedger),
    mountedDriveIds: filterBy(requested.mountedDriveIds, ceilDrive),
    mountedSeabedIds: filterBy(requested.mountedSeabedIds, ceilSeabed),
    readableLedgerIds: filterBy(requested.readableLedgerIds, ceilLedger),
    readableDriveIds: filterBy(requested.readableDriveIds, ceilDrive),
    readableSeabedIds: filterBy(requested.readableSeabedIds, ceilSeabed),
    focusRealmIds: filterBy(requested.focusRealmIds, ceilLedger),
  };
}

export function assertAccess(params: {
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  assetKind: AssetKind;
  required: "read" | "write";
  explicitDescendantDive?: boolean;
  orgPolicy?: OrgPolicy;
}): void {
  const actual = resolveAccess(params);
  if (params.required === "write") {
    if (actual !== "write") {
      if (params.assetKind === "rule" && params.actor.kind !== "human") {
        throw new MindError(
          "RULE_REQUIRES_HUMAN",
          `Only human actors can create or modify rules (actor "${params.actor.id}" is "${params.actor.kind}").`,
          {
            actorId: params.actor.id,
            actorKind: params.actor.kind,
            targetRealmId: params.targetRealmId,
          },
        );
      }
      throw new MindError(
        "ACCESS_DENIED",
        `Write access denied for ${params.assetKind} in realm "${params.targetRealmId}" from viewer "${params.viewerRealmId}".`,
        {
          viewerRealmId: params.viewerRealmId,
          targetRealmId: params.targetRealmId,
          assetKind: params.assetKind,
          actual,
        },
      );
    }
    // Single choke-point write freeze for effectively archived realms (self or ancestor).
    // Checked strictly AFTER visibility & write-permission checks so invisible realms never leak archive state.
    const archivedSource = findEffectiveArchivedRealm(
      params.realms,
      params.targetRealmId,
    );
    if (archivedSource) {
      const realmsById = new Map(params.realms.map((r) => [r.id, r]));
      const viewerAncestors = getAncestorIds(realmsById, params.viewerRealmId);
      const canShowArchivePath =
        params.orgPolicy === "open" ||
        archivedSource.id === params.targetRealmId ||
        archivedSource.id === params.viewerRealmId ||
        viewerAncestors.includes(archivedSource.id);
      const tryHint = canShowArchivePath
        ? `meru-mind realm unarchive ${archivedSource.path} --as-human`
        : "meru-mind realm unarchive <realm> --as-human";
      throw new MindError(
        "CONFLICT",
        canShowArchivePath
          ? `Realm "${archivedSource.path}" is archived and frozen for writes.`
          : `Target realm is archived and frozen for writes.`,
        {
          reason: "realm_archived",
          targetRealmId: params.targetRealmId,
          archivedRealmId: archivedSource.id,
          try: tryHint,
        },
      );
    }
    return;
  }

  if (actual === "none") {
    throw new MindError(
      "ACCESS_DENIED",
      `Read access denied for ${params.assetKind} in realm "${params.targetRealmId}" from viewer "${params.viewerRealmId}".`,
      {
        viewerRealmId: params.viewerRealmId,
        targetRealmId: params.targetRealmId,
        assetKind: params.assetKind,
      },
    );
  }
}

/**
 * Normalizes a token writeScope strictly to "self" | "subtree" (fail-closed to "self").
 */
export function normalizeWriteScope(
  raw?: TokenWriteScope | string | null,
): TokenWriteScope {
  return raw === "subtree" ? "subtree" : "self";
}

/**
 * Single authoritative write-scope resolver for any authenticated principal.
 * Browser Cookie sessions are ALWAYS downgraded to "self" (fail-closed),
 * even if the underlying token carried `writeScope: "subtree"`.
 */
export function effectiveWriteScope(
  principal: Pick<Principal, "authKind" | "writeScope">,
): TokenWriteScope {
  if (principal.authKind === "cookie") {
    return "self";
  }
  return normalizeWriteScope(principal.writeScope);
}

/**
 * Computes all realm IDs writable for `category: "content"` writes from `viewerRealmId`,
 * unified with `scopeCeiling` (if provided) and archive-freeze filtering (`excludeArchived`, default true).
 * Defense-in-depth: in `tree` mode, root realm `/` is NEVER granted subtree write scope.
 */
export function getWritableRealmIds(params: {
  realms: Realm[];
  viewerRealmId: string;
  orgPolicy?: OrgPolicy;
  writeScope?: TokenWriteScope;
  scopeCeiling?: AccessScope;
  assetKind?: AssetKind;
  excludeArchived?: boolean;
}): string[] {
  const viewer = params.realms.find((r) => r.id === params.viewerRealmId);
  if (!viewer) return [];
  const orgRealms = params.realms.filter((r) => r.orgId === viewer.orgId);
  const policy = params.orgPolicy ?? "tree";
  let candidates: string[];
  if (policy === "open") {
    candidates = orgRealms.map((r) => r.id);
  } else {
    const scope = normalizeWriteScope(params.writeScope);
    candidates =
      scope === "subtree" && viewer.parentId !== null
        ? [viewer.id, ...getDescendantIds(orgRealms, viewer.id)]
        : [viewer.id];
  }
  if (params.scopeCeiling) {
    const allowedLedger = new Set(params.scopeCeiling.readableLedgerIds);
    const allowedSeabed = new Set(params.scopeCeiling.readableSeabedIds);
    candidates = candidates.filter((id) =>
      params.assetKind === "seabed"
        ? allowedLedger.has(id) && allowedSeabed.has(id)
        : allowedLedger.has(id),
    );
  }
  if (params.excludeArchived !== false) {
    candidates = candidates.filter(
      (id) => !isRealmEffectivelyArchived(orgRealms, id),
    );
  }
  return candidates;
}

/**
 * Dedicated authoritative write-access policy (strictly separate from `resolveAccess()` reads).
 * - `category` ("content" | "admin") is REQUIRED with no default so callers must classify every write.
 * - Cross-org or missing viewer/target -> always "none".
 * - `orgPolicy === "open"`: rules require human actor; all other asset kinds -> "write".
 * - `orgPolicy === "tree"`:
 *     - Self: rules require human actor; all other asset kinds -> "write".
 *     - Strict descendant (verified via `getAncestorIds`, NEVER string prefix, NEVER `@mount`):
 *       1. `category === "content"` AND `writeScope === "subtree"` AND `assetKind !== "rule"`
 *          AND `viewer.parentId !== null` (root `/` is never granted subtree content write in tree mode).
 *       2. `category === "admin"` AND `assetKind !== "rule"` AND `actor.kind === "human"`
 *          AND `viewer.parentId === null` AND `orgAdmin === true` (default `false`; Cookie always `false`).
 *       3. `category === "admin"` AND `assetKind === "rule"` AND `actor.kind === "human"`
 *          AND `viewer.parentId === null` AND `orgRuleAdmin === true` (default `false`; orthogonal to `orgAdmin`).
 *     - Ancestors, siblings, `@mount`, unrelated -> always "none".
 */
export function resolveWriteAccess(params: {
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  assetKind: AssetKind;
  orgPolicy?: OrgPolicy;
  writeScope?: TokenWriteScope;
  category: WriteCategory;
  /** Explicit opt-in for verified org-root human admin (`role === "admin"`, non-Cookie). Defaults strictly to `false`. */
  orgAdmin?: boolean;
  /** Explicit opt-in for verified org-root human rule governance admin (`role === "admin"`). Orthogonal to `orgAdmin`; defaults strictly to `false`. */
  orgRuleAdmin?: boolean;
}): "none" | "write" {
  const {
    realms,
    actor,
    viewerRealmId,
    targetRealmId,
    assetKind,
    orgPolicy = "tree",
    writeScope = "self",
    category,
    orgAdmin = false,
    orgRuleAdmin = false,
  } = params;

  const realmsById = new Map(realms.map((r) => [r.id, r]));
  const viewer = realmsById.get(viewerRealmId);
  const target = realmsById.get(targetRealmId);

  if (!viewer || !target) {
    return "none";
  }

  // Organization is an absolute boundary in both open and tree modes.
  if (viewer.orgId !== target.orgId) {
    return "none";
  }

  if (orgPolicy === "open") {
    if (assetKind === "rule") {
      return actor.kind === "human" ? "write" : "none";
    }
    return "write";
  }

  // 1. Self
  if (viewerRealmId === targetRealmId) {
    if (assetKind === "rule") {
      return actor.kind === "human" ? "write" : "none";
    }
    return "write";
  }

  // 2. Strict descendant (verified via parent_id ancestry chain — never string prefix, never @mount)
  const targetAncestors = getAncestorIds(realmsById, targetRealmId);
  if (targetAncestors.includes(viewerRealmId)) {
    if (
      category === "content" &&
      normalizeWriteScope(writeScope) === "subtree" &&
      assetKind !== "rule" &&
      viewer.parentId !== null
    ) {
      return "write";
    }
    if (
      category === "admin" &&
      assetKind !== "rule" &&
      actor.kind === "human" &&
      viewer.parentId === null &&
      orgAdmin === true
    ) {
      return "write";
    }
    if (
      category === "admin" &&
      assetKind === "rule" &&
      actor.kind === "human" &&
      viewer.parentId === null &&
      orgRuleAdmin === true
    ) {
      return "write";
    }
    return "none";
  }

  // 3. Ancestors, siblings, @mount, unrelated -> strictly denied
  return "none";
}

/**
 * Permission-only write assertion (WITHOUT archive-freeze enforcement).
 * Used for pre-routing explicit `--in` validation so unwritable realms (e.g. read-only `@mount`)
 * fail immediately with `ACCESS_DENIED` while keeping archived-realm idempotent replay intact.
 */
export function assertWritePermission(params: {
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  assetKind: AssetKind;
  orgPolicy?: OrgPolicy;
  writeScope?: TokenWriteScope;
  category: WriteCategory;
  /** Explicit opt-in for verified org-root human admin (`role === "admin"`, non-Cookie). Defaults strictly to `false`. */
  orgAdmin?: boolean;
  /** Explicit opt-in for verified org-root human rule governance admin (`role === "admin"`). Defaults strictly to `false`. */
  orgRuleAdmin?: boolean;
  /** Optional effective visibility scope (after `scopeCeiling` intersection) to prevent masked realm ID leaks. */
  scope?: AccessScope;
}): void {
  const actual = resolveWriteAccess(params);
  if (actual !== "write") {
    const canShowTargetId =
      params.scope === undefined ||
      params.scope.readableLedgerIds.includes(params.targetRealmId);
    if (params.assetKind === "rule" && params.actor.kind !== "human") {
      throw new MindError(
        "RULE_REQUIRES_HUMAN",
        `Only human actors can create or modify rules (actor "${params.actor.id}" is "${params.actor.kind}").`,
        {
          actorId: params.actor.id,
          actorKind: params.actor.kind,
          ...(canShowTargetId ? { targetRealmId: params.targetRealmId } : {}),
        },
      );
    }
    const canShowViewerId =
      params.scope === undefined ||
      params.scope.readableLedgerIds.includes(params.viewerRealmId);
    const targetPhrase = canShowTargetId
      ? ` in realm "${params.targetRealmId}"`
      : "";
    const viewerPhrase = canShowViewerId
      ? ` from viewer "${params.viewerRealmId}"`
      : "";
    throw new MindError(
      "ACCESS_DENIED",
      `Write access denied for ${params.assetKind} (${params.category})${targetPhrase}${viewerPhrase}.`,
      {
        ...(canShowViewerId ? { viewerRealmId: params.viewerRealmId } : {}),
        ...(canShowTargetId ? { targetRealmId: params.targetRealmId } : {}),
        assetKind: params.assetKind,
        category: params.category,
        writeScope: normalizeWriteScope(params.writeScope),
        actual,
      },
    );
  }
}

/**
 * Single choke-point write assertion combining `assertWritePermission()` and archive-freeze enforcement.
 * Checks visibility/write permissions strictly BEFORE archive state so invisible realms never leak archive state.
 */
export function assertWriteAccess(params: {
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  assetKind: AssetKind;
  orgPolicy?: OrgPolicy;
  writeScope?: TokenWriteScope;
  category: WriteCategory;
  /** Explicit opt-in for verified org-root human admin (`role === "admin"`, non-Cookie). Defaults strictly to `false`. */
  orgAdmin?: boolean;
  /** Explicit opt-in for verified org-root human rule governance admin (`role === "admin"`). Defaults strictly to `false`. */
  orgRuleAdmin?: boolean;
  /** Optional effective visibility scope (after `scopeCeiling` intersection) to prevent masked-ancestor path leaks. */
  scope?: AccessScope;
}): void {
  assertWritePermission(params);

  const archivedSource = findEffectiveArchivedRealm(
    params.realms,
    params.targetRealmId,
  );
  if (archivedSource) {
    const realmsById = new Map(params.realms.map((r) => [r.id, r]));
    const viewerAncestors = getAncestorIds(realmsById, params.viewerRealmId);
    const archivedAncestors = getAncestorIds(realmsById, archivedSource.id);
    const hasHiddenArchiveLineage =
      params.scope !== undefined &&
      (!params.scope.readableLedgerIds.includes(archivedSource.id) ||
        archivedAncestors.some(
          (ancId) => !params.scope!.readableLedgerIds.includes(ancId),
        ));
    const canShowArchivePath =
      !hasHiddenArchiveLineage &&
      (params.orgPolicy === "open" ||
        archivedSource.id === params.targetRealmId ||
        archivedSource.id === params.viewerRealmId ||
        viewerAncestors.includes(archivedSource.id) ||
        archivedAncestors.includes(params.viewerRealmId));
    const canShowTargetId =
      params.scope === undefined ||
      params.scope.readableLedgerIds.includes(params.targetRealmId);
    const canShowArchiveId =
      params.scope === undefined ||
      params.scope.readableLedgerIds.includes(archivedSource.id);
    const tryHint = canShowArchivePath
      ? `meru-mind realm unarchive ${archivedSource.path} --as-human`
      : "meru-mind realm unarchive <realm> --as-human";
    throw new MindError(
      "CONFLICT",
      canShowArchivePath
        ? `Realm "${archivedSource.path}" is archived and frozen for writes.`
        : `Target realm is archived and frozen for writes.`,
      {
        reason: "realm_archived",
        ...(canShowTargetId ? { targetRealmId: params.targetRealmId } : {}),
        ...(canShowArchiveId ? { archivedRealmId: archivedSource.id } : {}),
        try: tryHint,
      },
    );
  }
}

/**
 * Shared write-access check for mutations that permit EITHER normal `content` write
 * OR a verified org-root human admin (`category: "admin"` with `orgAdmin: true`).
 *
 * - Checks `resolveWriteAccess({ ..., category: "content" })`.
 * - If `"write"` or `actor.kind !== "human"`, delegates to `assertWriteAccess({ ..., category: "content" })`
 *   (preserving archive freeze and keeping agents strictly on `content`).
 * - Otherwise (human actor lacking content write), delegates to `assertWriteAccess({ ..., category: "admin", orgAdmin })`
 *   (enabling verified org-root human Bearer admins on descendant realms while keeping Cookie sessions
 *   and non-admin humans strictly denied, and preserving archive freeze + rule exclusion).
 */
export function assertContentOrOrgAdminWrite(params: {
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  assetKind: AssetKind;
  orgPolicy?: OrgPolicy;
  writeScope?: TokenWriteScope;
  orgAdmin?: boolean;
}): void {
  const contentAccess = resolveWriteAccess({
    realms: params.realms,
    mounts: params.mounts,
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.targetRealmId,
    assetKind: params.assetKind,
    orgPolicy: params.orgPolicy,
    writeScope: params.writeScope,
    category: "content",
  });
  if (contentAccess === "write" || params.actor.kind !== "human") {
    assertWriteAccess({
      realms: params.realms,
      mounts: params.mounts,
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId: params.targetRealmId,
      assetKind: params.assetKind,
      orgPolicy: params.orgPolicy,
      writeScope: params.writeScope,
      category: "content",
    });
  } else {
    assertWriteAccess({
      realms: params.realms,
      mounts: params.mounts,
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      targetRealmId: params.targetRealmId,
      assetKind: params.assetKind,
      orgPolicy: params.orgPolicy,
      writeScope: params.writeScope,
      category: "admin",
      orgAdmin: params.orgAdmin,
    });
  }
}

export interface RuleGovernanceWriteParams {
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  orgPolicy?: OrgPolicy;
  writeScope?: TokenWriteScope;
  /** Explicit opt-in for verified org-root human rule governance admin (`role === "admin"`). Orthogonal to `orgAdmin`; defaults strictly to `false`. */
  orgRuleAdmin?: boolean;
  /** Optional effective visibility scope (after `scopeCeiling` intersection) to prevent masked realm ID leaks. */
  scope?: AccessScope;
}

/**
 * Single authoritative rule-governance write access resolver (`assetKind: "rule"`, `category: "admin"`).
 * Orthogonal to `orgAdmin`: never grants non-rule ledger/object/content write permissions.
 */
export function resolveRuleGovernanceWriteAccess(
  params: Omit<RuleGovernanceWriteParams, "scope">,
): "none" | "write" {
  return resolveWriteAccess({
    realms: params.realms,
    mounts: params.mounts,
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.targetRealmId,
    assetKind: "rule",
    orgPolicy: params.orgPolicy,
    writeScope: params.writeScope,
    category: "admin",
    orgRuleAdmin: params.orgRuleAdmin === true,
  });
}

/**
 * Single authoritative rule-governance permission check WITHOUT archive-freeze enforcement
 * (used for pre-routing validation and idempotent replay authorization checks).
 */
export function assertRuleGovernancePermission(
  params: RuleGovernanceWriteParams,
): void {
  assertWritePermission({
    realms: params.realms,
    mounts: params.mounts,
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.targetRealmId,
    assetKind: "rule",
    orgPolicy: params.orgPolicy,
    writeScope: params.writeScope,
    category: "admin",
    orgRuleAdmin: params.orgRuleAdmin === true,
    scope: params.scope,
  });
}

/**
 * Single authoritative rule-governance write assertion combining permission check
 * and archive-freeze enforcement (`assetKind: "rule"`, `category: "admin"`).
 */
export function assertRuleGovernanceWrite(
  params: RuleGovernanceWriteParams,
): void {
  assertWriteAccess({
    realms: params.realms,
    mounts: params.mounts,
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.targetRealmId,
    assetKind: "rule",
    orgPolicy: params.orgPolicy,
    writeScope: params.writeScope,
    category: "admin",
    orgRuleAdmin: params.orgRuleAdmin === true,
    scope: params.scope,
  });
}

/**
 * Lists direct child realms of `targetRealm` that are visible in `scope`, not effectively
 * archived, and not the automatic `open`-policy `/inbox` triage realm.
 *
 * Intentionally ignores mount edges (mounts are read-only) and caller writability
 * (so `tree`-mode `/` and `self`-scoped parent tokens still see visible children and require
 * explicit intent rather than silently treating parent scopes as leaves), while remaining
 * strictly zero-oracle with respect to hidden realms outside `scope.readableLedgerIds`.
 */
export function listVisibleActiveNonInboxChildRealms(params: {
  realms: Realm[];
  targetRealm: Realm;
  scope: AccessScope;
  orgPolicy?: OrgPolicy;
}): Realm[] {
  return params.realms.filter(
    (r) =>
      r.orgId === params.targetRealm.orgId &&
      r.parentId === params.targetRealm.id &&
      params.scope.readableLedgerIds.includes(r.id) &&
      !findEffectiveArchivedRealm(params.realms, r.id) &&
      !(params.orgPolicy === "open" && r.path === "/inbox"),
  );
}
