import {
  assertWriteAccess,
  findEffectiveArchivedRealm,
  getAncestorIds,
  isRealmEffectivelyArchived,
} from "../policy.js";
import {
  compileAliasMatcher,
  isAliasRowMentionEligible,
  matchesCompiledAlias,
  normalizeAlias,
} from "../format/inactive-badges.js";
import { extractReadableText } from "../format/snippet.js";
import {
  extractUnlinkedBodyMentions,
  validateAppliesWhen,
  validateStrictOccurredAt,
} from "../query/params.js";
import type { DbPort } from "../ports.js";
import {
  EVERYDAY_WRITABLE_RECORD_KINDS,
  isObjectInactive,
  isRuleAsset,
  MindError,
  RECORD_STATUS_META,
  type AccessScope,
  type Actor,
  type ApplicableGuidance,
  type AttachmentInput,
  type LedgerRecord,
  type MindObject,
  type ObjectAlias,
  type OrgPolicy,
  type Realm,
  type RealmMount,
  type RecordKind,
  type Sensitivity,
  type TokenWriteScope,
  type UnlinkedBodyMentions,
  type WriteRouteSource,
} from "../types.js";
import {
  buildWriteRecordPayload,
  computePayloadHash,
  REDACTED_CONTENT_BLOCKED_MSG,
  REDACTED_CONTENT_TRY_HINT,
} from "./content-hash.js";
import {
  assertValidIdempotencyKeyChars,
  isAllowedSupersedeKind,
  type LedgerEngine,
} from "./ledger.js";
import {
  validateAttachmentInputs,
} from "./attachments.js";
import {
  resolveRealmByPath,
  resolveVisibleRealm,
} from "./objects.js";
import {
  collectApplicableGuidance,
  resolveRecordGovernanceScopes,
  shouldAttachApplicableGuidance,
} from "./object-rules.js";
import {
  buildRepairedAboutArgs,
  computeDuplicateObjectKeys,
  formatAboutCommandTryHint,
  formatCanonicalObjectRef,
  formatCreateObjectHint,
  formatLocalRetryFlagParts,
  formatShellSafeArg,
  formatShellSafeObjectRef,
  formatUnknownAboutTryHint,
  parseRefSyntax,
  resolveAboutRefsForWrite,
  type AboutAliasResolutionItem,
  type AboutUnresolvedRefItem,
  type AboutWriteCommand,
  type ExplicitInRealm,
  type LocalActorRetryFlags,
  type ResolveAboutRefsForWriteResult,
  type WriteRetryContext,
} from "./refs.js";

export { formatCreateObjectHint };
import type { SeaEngine } from "./sea.js";
import { assertNoAccidentalSecret } from "./secret-guard.js";
import {
  buildLiteralKindNameRegex,
  buildVisibleObjectLookup,
  isRecordUnfiledRelativeToVisibleObjects,
  MENTIONS_BODY_SCAN_MAX_CHARS,
  UNFILED_RECORD_KINDS_SET,
} from "./unfiled.js";
import { createVisibilityHelpers, type VisibilityHelpers } from "./visibility.js";
import {
  isValidDefaultAboutRef,
  MAX_DEFAULT_ABOUT_REFS,
  type DefaultAboutHint,
  type DefaultAboutSource,
} from "./workspace-marker.js";

export interface RelatedActiveEcho {
  id: string;
  kind: RecordKind;
  realmPath: string;
  title: string;
  occurredAt: string | null;
  retireCommand?: string;
}

export interface BoundRuleEcho {
  id: string;
  title: string;
  realmPath: string;
  scopeSource: "realm" | "object";
  sourceRef: string;
}

export type WriteAboutSource =
  | "explicit"
  | "explicit_none"
  | "env"
  | "workspace_marker"
  | "none";

export interface IgnoredDefaultAboutEntry {
  source: DefaultAboutSource;
  reason: "unresolved" | "ambiguous";
}

export interface WriteTextObjectSuggestion {
  ref: string;
  id: string;
  kind: string;
  name: string;
  matchedBy: "literal" | "title" | "alias";
}

export interface SuggestedObjectEcho {
  ref: string;
  id: string;
  kind: string;
  name: string;
  matchedBy: "literal" | "title" | "alias" | "cross_kind" | "ambiguous_alias";
  linkCommand: string;
}

export interface OpenProposalOnObjectItem {
  id: string;
  title: string;
  occurredAt: string | null;
  realmPath: string;
}

export interface OpenProposalsOnObjectEcho {
  items: OpenProposalOnObjectItem[];
  totalCount: number;
}

export interface WriteEchoResult {
  relatedActive?: RelatedActiveEcho[];
  proposalHint?: string;
  openProposalsOnObject?: OpenProposalsOnObjectEcho;
  boundRules?: BoundRuleEcho[];
  applicableGuidance?: ApplicableGuidance;
  guidanceDigest?: string | null;
  resolvedViaAlias?: AboutAliasResolutionItem[];
  unfiled?: boolean;
  suggestedObjects?: SuggestedObjectEcho[];
  suggestionsSkipped?: boolean;
  createObjectHint?: string;
  unlinkedBodyMentions?: UnlinkedBodyMentions;
}

export const MAX_WRITE_ECHO_VISIBLE_ALIASES = 5000;
export const MAX_WRITE_ECHO_SUGGESTIONS = 3;

/**
 * Parses `MERU_MIND_STRICT_ABOUT` (truthy: `"1"`, `"true"`, `"yes"`, case-insensitive).
 * MUST ONLY be read at CLI / remote-client entrypoints, never inside `LocalMindSurface` or `meru-mind serve`.
 */
export function parseStrictAboutEnv(
  raw: string | undefined = process.env.MERU_MIND_STRICT_ABOUT,
): boolean {
  if (typeof raw !== "string") return false;
  const norm = raw.trim().toLowerCase();
  return norm === "1" || norm === "true" || norm === "yes";
}

/**
 * Shared CLI parser for `--occurred-at` across local (`src/cli.ts`) and remote (`src/cli-remote.ts`) CLIs.
 * - Omitted (`undefined`) -> `undefined` (ledger defaults to current timestamp)
 * - Empty/whitespace, `"none"`, or `"null"` (trimmed, case-insensitive) -> `null` (explicitly undated)
 * - Any other non-empty value -> trimmed string (validated downstream as ISO timestamp)
 */
export function parseOccurredAtFlag(
  raw: string | undefined,
): string | null | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.toLowerCase() === "none" ||
    trimmed.toLowerCase() === "null"
  ) {
    return null;
  }
  return validateStrictOccurredAt(trimmed);
}

/**
 * Pre-routing zero-side-effect strict `--about` validator (v0.8.2 C7 / v0.8.13).
 * MUST be invoked strictly BEFORE `resolveWriteTargetRealm` (so `open`-mode Tier 4 never lazily
 * creates `/inbox`), BEFORE idempotency checks, and BEFORE any DB write!
 *
 * - No-op when `strictAbout !== true` or `about.length === 0` (explicit `--about none` / `about: []` succeeds).
 * - Ambiguous visible same-kind alias (>= 2 visible matches) -> throws `AMBIGUOUS_REF` listing strictly visible candidates.
 * - Unresolved ref (missed exact, `thing`, and unique visible alias/normalized name) -> throws `NOT_FOUND`
 *   with visible cross-kind + same-kind near-name candidates (if any), non-mutating `try`, and `createObjectHint`
 *   in details, strictly byte-for-byte identical whether a hidden object exists or no object exists at all (zero existence oracle).
 */
export function assertStrictAboutResolved(params: {
  db: DbPort;
  realms: Realm[];
  mounts: RealmMount[];
  scope: AccessScope;
  orgId: string;
  actor: Actor;
  viewerRealmId: string;
  about: string[];
  allowAliasResolution?: boolean;
  strictAbout?: boolean;
  /** Optional explicit `--in <realm>` resolved by caller (NEVER populated from bound/fallback realm). */
  explicitInRealm?: ExplicitInRealm | null;
  /** Originating write surface command (`"write"`, `"rule"`, or `"raw"`). */
  command?: AboutWriteCommand;
  /** Full write request intent preserved in repair retry hints (`kind`, `sensitivity`, `supersedes`, `because`, `occurredAt`, `about`). */
  retryContext?: WriteRetryContext;
}): ResolveAboutRefsForWriteResult | null {
  if (params.strictAbout !== true || params.about.length === 0) {
    return null;
  }
  const command: AboutWriteCommand =
    params.retryContext?.command ?? params.command ?? "write";
  const retryContext: WriteRetryContext = {
    ...params.retryContext,
    command,
    about: params.retryContext?.about ?? params.about,
  };

  const vis = createVisibilityHelpers({
    db: params.db,
    realms: params.realms,
    mounts: params.mounts,
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    scope: params.scope,
    includeDescendantSeabed: false,
  });

  const resolved = resolveAboutRefsForWrite({
    db: params.db,
    realms: params.realms,
    orgId: params.orgId,
    about: params.about,
    scope: params.scope,
    vis,
    allowAliasResolution: params.allowAliasResolution,
    explicitInRealm: params.explicitInRealm,
    command,
    retryContext,
  });

  if (resolved.ambiguousAliases.length > 0) {
    const firstAmb = resolved.ambiguousAliases[0]!;
    const candidates = firstAmb.candidates.map((c) => c.ref);
    const explicitMatches = params.explicitInRealm
      ? firstAmb.candidates.filter(
          (c) => c.realmId === params.explicitInRealm!.id,
        )
      : [];
    const hasUniqueExplicitMatch = explicitMatches.length === 1;
    const inArg = params.explicitInRealm
      ? formatShellSafeArg(params.explicitInRealm.path)
      : "<realm>";
    const aboutArg = hasUniqueExplicitMatch
      ? formatShellSafeObjectRef(
          explicitMatches[0]!.ref,
          explicitMatches[0]!.id,
        )
      : "<candidate>";
    const firstAmbLower = firstAmb.input.toLowerCase();
    const failedInputs = new Set(
      resolved.ambiguousAliases
        .filter(
          (a) =>
            a.input.toLowerCase() === firstAmbLower &&
            !resolved.resolvedRawInputs?.has(a.input),
        )
        .map((a) => a.input),
    );
    const repairedAboutArgs = buildRepairedAboutArgs({
      originalAbout: retryContext.about,
      failedInput: firstAmb.input,
      failedInputs,
      resolvedRawInputs: resolved.resolvedRawInputs,
      resolvedObjectIdsByRaw: resolved.resolvedObjectIdsByRaw,
      replacementRawRef: hasUniqueExplicitMatch
        ? explicitMatches[0]!.ref
        : undefined,
      replacementObjectId: hasUniqueExplicitMatch
        ? explicitMatches[0]!.id
        : undefined,
      replacementSafeArg: aboutArg,
    });
    throw new MindError(
      "AMBIGUOUS_REF",
      `Object alias "${firstAmb.input}" matched ${candidates.length} visible "${firstAmb.objectKind}" objects`,
      {
        candidates,
        try: formatAboutCommandTryHint(
          command,
          inArg,
          repairedAboutArgs,
          retryContext,
        ),
      },
    );
  }

  if (resolved.unresolvedRefs.length > 0) {
    const firstMissing = resolved.unresolvedRefs[0]!;
    const allVisibleObjects = vis.sanitizeObjects(
      params.db.listObjects({
        orgId: params.orgId,
        realmIds: params.scope.readableLedgerIds,
      }),
    );
    const aliasesByObject = new Map<string, ObjectAlias[]>();
    if (allVisibleObjects.length > 0) {
      const rows = params.db.listObjectAliases(
        allVisibleObjects.map((o) => o.id),
      );
      for (const row of rows) {
        const list = aliasesByObject.get(row.objectId);
        if (list) list.push(row);
        else aliasesByObject.set(row.objectId, [row]);
      }
    }
    const dupKeys = computeDuplicateObjectKeys(allVisibleObjects);
    const crossMatches = findCrossKindVisibleObjectsForUnresolvedAbout({
      unresolved: firstMissing,
      allVisibleObjects,
      aliasesByObject,
      vis,
      dupKeys,
    });
    const sameKindNearMatches = findSameKindNearNameVisibleObjects({
      unresolved: firstMissing,
      allVisibleObjects,
      aliasesByObject,
      vis,
      dupKeys,
    });

    interface MergedUnresolvedCandidate {
      obj: MindObject;
      ref: string;
      /** 0 = cross-kind exact, 1 = cross-kind norm/alias, 2 = same-kind token subset, 3 = same-kind substring */
      tier: number;
    }
    const mergedById = new Map<string, MergedUnresolvedCandidate>();
    const addCandidate = (cand: MergedUnresolvedCandidate) => {
      const prev = mergedById.get(cand.obj.id);
      if (!prev || cand.tier < prev.tier) {
        mergedById.set(cand.obj.id, cand);
      }
    };
    for (const m of crossMatches) {
      addCandidate({
        obj: m.obj,
        ref: m.ref,
        tier: m.isExactName ? 0 : 1,
      });
    }
    for (const m of sameKindNearMatches) {
      addCandidate({
        obj: m.obj,
        ref: m.ref,
        tier: m.matchMode === "token_subset" ? 2 : 3,
      });
    }

    const explicitRealmId = params.explicitInRealm?.id ?? null;
    const rankedCandidates = Array.from(mergedById.values())
      .sort((a, b) => {
        if (a.tier !== b.tier) return a.tier - b.tier;
        const aActive = !isObjectInactive(a.obj);
        const bActive = !isObjectInactive(b.obj);
        if (aActive !== bActive) return aActive ? -1 : 1;
        if (explicitRealmId) {
          const aInExplicit = a.obj.realmId === explicitRealmId;
          const bInExplicit = b.obj.realmId === explicitRealmId;
          if (aInExplicit !== bInExplicit) return aInExplicit ? -1 : 1;
        }
        return a.ref.localeCompare(b.ref) || a.obj.id.localeCompare(b.obj.id);
      })
      .slice(0, MAX_WRITE_ECHO_SUGGESTIONS);

    const candidates = rankedCandidates.map((m) => m.ref);
    const createObjectHint = formatCreateObjectHint(
      firstMissing.objectKind,
      firstMissing.objectName,
    );
    const realmHintArg = params.explicitInRealm
      ? formatShellSafeArg(params.explicitInRealm.path)
      : "<realm>";
    const firstMissingLower = firstMissing.input.toLowerCase();
    const failedMissingInputs = new Set(
      resolved.unresolvedRefs
        .filter(
          (u) =>
            u.input.toLowerCase() === firstMissingLower &&
            !resolved.resolvedRawInputs?.has(u.input),
        )
        .map((u) => u.input),
    );
    const tryHint =
      rankedCandidates.length > 0
        ? formatAboutCommandTryHint(
            command,
            realmHintArg,
            buildRepairedAboutArgs({
              originalAbout: retryContext.about,
              failedInput: firstMissing.input,
              failedInputs: failedMissingInputs,
              resolvedRawInputs: resolved.resolvedRawInputs,
              resolvedObjectIdsByRaw: resolved.resolvedObjectIdsByRaw,
              replacementRawRef: rankedCandidates[0]!.ref,
              replacementObjectId: rankedCandidates[0]!.obj.id,
              replacementSafeArg: formatShellSafeObjectRef(
                rankedCandidates[0]!.ref,
                rankedCandidates[0]!.obj.id,
              ),
            }),
            retryContext,
          )
        : formatUnknownAboutTryHint({
            realmHintArg,
            kind: firstMissing.objectKind,
            name: firstMissing.objectName,
          });

    throw new MindError(
      "NOT_FOUND",
      `Object "${firstMissing.normalizedTag}" was not found in visible scope`,
      {
        ...(candidates.length > 0 ? { candidates } : {}),
        createObjectHint,
        try: tryHint,
      },
    );
  }

  return resolved;
}

/**
 * Pre-routing zero-side-effect `require_about` validator (v0.8.9).
 * MUST be invoked strictly BEFORE `resolveWriteTargetRealm` (so `open`-mode Tier 4 never lazily
 * creates `/inbox`), BEFORE idempotency checks, and BEFORE any DB or change_log write.
 *
 * - Only triggers when `requireAbout === true`, `kind` is an everyday unfiled-eligible kind
 *   (`decision`, `finding`, `claim`, `proposal`, `verdict`), and `aboutSource === "none"`
 *   (omitted `--about`, `about: []`, or unresolved `.meru-mind-about`).
 * - Explicit `--about none` (`aboutSource === "explicit_none"`) and resolved default hints
 *   (`aboutSource === "env"` / `"workspace_marker"`) satisfy the gate.
 * - Never echoes `title` or `body` in the error message; computes visible-only `suggestedObjects`
 *   via the shared bounded text scanner (omitted when `sensitivity === "secret"`).
 */
export function assertRequireAboutDeclared(params: {
  db: DbPort;
  realms: Realm[];
  mounts: RealmMount[];
  scope: AccessScope;
  orgId: string;
  actor: Actor;
  viewerRealmId: string;
  kind?: string;
  aboutSource: WriteAboutSource;
  requireAbout?: boolean;
  title?: string;
  body?: string;
  sensitivity?: Sensitivity;
  preferredRealmId?: string;
  explicitInRealm?: ExplicitInRealm | null;
  retryContext?: WriteRetryContext;
}): void {
  if (params.requireAbout !== true) return;
  const rawKind = (params.kind ?? "finding").trim().toLowerCase();
  if (!UNFILED_RECORD_KINDS_SET.has(rawKind)) return;
  if (params.aboutSource !== "none") return;

  let suggestedObjects: WriteTextObjectSuggestion[] = [];
  if (params.sensitivity !== "secret") {
    try {
      const scan = suggestVisibleObjectsForWriteText({
        db: params.db,
        realms: params.realms,
        mounts: params.mounts,
        actor: params.actor,
        viewerRealmId: params.viewerRealmId,
        scope: params.scope,
        orgId: params.orgId,
        title: typeof params.title === "string" ? params.title : "",
        bodyOrPayload: typeof params.body === "string" ? params.body : "",
        preferredRealmId: params.preferredRealmId ?? params.viewerRealmId,
      });
      suggestedObjects = scan.suggestions;
    } catch {
      suggestedObjects = [];
    }
  }

  const top = suggestedObjects[0];
  const realmHintArg = params.explicitInRealm
    ? formatShellSafeArg(params.explicitInRealm.path)
    : "<realm>";
  const aboutPlaceholder = top
    ? formatShellSafeObjectRef(top.ref, top.id)
    : "<kind>:<name>";
  const tryHint = `${formatAboutCommandTryHint(
    "write",
    realmHintArg,
    aboutPlaceholder,
    {
      ...params.retryContext,
      command: "write",
      kind: params.kind ?? params.retryContext?.kind,
      sensitivity: params.sensitivity ?? params.retryContext?.sensitivity,
    },
  )} (or --about none)`;

  throw new MindError(
    "INVALID_INPUT",
    "This token requires an explicit --about declaration on write (pass --about <kind>:<name> or --about none)",
    {
      reason: "ABOUT_REQUIRED",
      ...(suggestedObjects.length > 0 ? { suggestedObjects } : {}),
      try: tryHint,
    },
  );
}

export interface ResolveWriteTargetParams {
  db: DbPort;
  ledger: LedgerEngine;
  realms: Realm[];
  mounts: RealmMount[];
  scope: AccessScope;
  orgId: string;
  orgPolicy: OrgPolicy;
  actor: Actor;
  viewerRealmId: string;
  /** True when viewerRealmId came from an explicit binding (MERU_MIND_VIEWER_REALM_ID or explicit option), NOT implicit open-default:/ */
  isExplicitlyBound: boolean;
  /** Explicit --in / MCP `in` parameter, if supplied */
  explicitIn?: string | null;
  /** Optional validated workspace marker ref (open mode only, discovered strictly at process entry) */
  workspaceMarkerRef?: string | null;
  /** Optional --about references used for Tier-3 unanimous non-root object-owner voting */
  about?: string[];
  /** Default true; must be false when `about` originated from default-about configs (.meru-mind-about / MERU_MIND_DEFAULT_ABOUT). */
  allowAliasResolution?: boolean;
  /** Optional write request intent preserved in Tier-3 AMBIGUOUS_REF retry hints. */
  retryContext?: WriteRetryContext;
  /**
   * When true, defers the Tier-2b workspace-marker archive freeze check to the ledger
   * write path (`assertWriteAccess` AFTER idempotency replay resolution), so valid
   * replays through an archived workspace-marker realm succeed while non-replay writes
   * still fail with `CONFLICT (reason: "realm_archived")`.
   */
  deferArchiveCheck?: boolean;
}

export interface ResolvedWriteTarget {
  realm: Realm;
  routedBy: WriteRouteSource;
  /** Refreshed realm list (updated if Tier-4 lazily created /inbox) */
  realms: Realm[];
}

/**
 * Deterministic 4-tier write target routing shared by CLI `write`, CLI `raw add`, and MCP `mind_write`:
 * 1. Explicit `--in` / MCP `in` (strict resolution; never silently falls back).
 * 2. Explicitly bound realm (`MERU_MIND_VIEWER_REALM_ID` / explicit option), OR in `open` mode a validated
 *    workspace marker (`.meru-mind-realm`). Implicit `open-default:/` is NEVER treated as a write binding.
 * 3. Unanimous `--about` existing-object owner vote (ignoring objects owned by `/` or archived realms).
 * 4. Lazy `/inbox` fallback in `open` mode via `ledger.ensureInboxRealm()`.
 */
export function resolveWriteTargetRealm(
  params: ResolveWriteTargetParams,
): ResolvedWriteTarget {
  const orgRealms = params.realms.filter((r) => r.orgId === params.orgId);

  // Tier 1: Explicit --in / MCP in
  const explicitIn = params.explicitIn?.trim();
  if (explicitIn) {
    const realm = resolveVisibleRealm({
      realms: params.realms,
      orgId: params.orgId,
      ref: explicitIn,
      scope: params.scope,
    });
    return { realm, routedBy: "explicit", realms: params.realms };
  }

  // Tier 2a: Explicitly bound realm (always set in tree mode; opt-in in open mode)
  if (params.isExplicitlyBound) {
    const bound = orgRealms.find((r) => r.id === params.viewerRealmId);
    if (!bound) {
      throw new MindError("NOT_FOUND", "Bound realm not found in visible scope");
    }
    return { realm: bound, routedBy: "bound", realms: params.realms };
  }

  // Tier 2b: Hardened workspace marker (.meru-mind-realm), open mode ONLY
  const markerRef = params.workspaceMarkerRef?.trim();
  if (params.orgPolicy === "open" && markerRef) {
    const markerRealm = markerRef.startsWith("/")
      ? resolveRealmByPath(orgRealms, markerRef)
      : (orgRealms.find((r) => r.id === markerRef) ?? null);
    if (!markerRealm) {
      throw new MindError(
        "NOT_FOUND",
        `Workspace marker realm "${markerRef}" not found in organization "${params.orgId}"`,
        { try: "meru-mind tree /" },
      );
    }
    if (!params.deferArchiveCheck) {
      const archivedBy = findEffectiveArchivedRealm(orgRealms, markerRealm.id);
      if (archivedBy) {
        throw new MindError(
          "CONFLICT",
          `Workspace marker realm "${markerRealm.path}" is archived (via "${archivedBy.path}") and frozen for writes.`,
          {
            reason: "realm_archived",
            targetRealmId: markerRealm.id,
            archivedRealmId: archivedBy.id,
            try: `meru-mind realm unarchive ${archivedBy.path} --as-human`,
          },
        );
      }
    }
    return {
      realm: markerRealm,
      routedBy: "workspace_marker",
      realms: params.realms,
    };
  }

  // Tier 3: Unanimous --about object-owner vote (ignoring "/" and effectively archived realms)
  if (params.about && params.about.length > 0) {
    const vis = createVisibilityHelpers({
      db: params.db,
      realms: params.realms,
      mounts: params.mounts,
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      scope: params.scope,
    });
    const resolvedAbout = resolveAboutRefsForWrite({
      db: params.db,
      realms: params.realms,
      orgId: params.orgId,
      about: params.about,
      scope: params.scope,
      vis,
      allowAliasResolution: params.allowAliasResolution,
      retryContext: params.retryContext,
    });
    if (resolvedAbout.objectIds.length > 0) {
      const objs = params.db.getObjectsByIds(resolvedAbout.objectIds);
      const candidateRealms = new Map<string, Realm>();
      for (const obj of objs) {
        const owner = orgRealms.find((r) => r.id === obj.realmId);
        if (!owner) continue;
        if (owner.path === "/") continue;
        if (isRealmEffectivelyArchived(orgRealms, owner.id)) continue;
        candidateRealms.set(owner.id, owner);
      }
      if (candidateRealms.size === 1) {
        const [onlyRealm] = candidateRealms.values();
        return { realm: onlyRealm!, routedBy: "about", realms: params.realms };
      }
    }
  }

  // Tier 4: Lazy /inbox fallback in open mode
  if (params.orgPolicy === "open") {
    const inbox = params.ledger.ensureInboxRealm(params.orgId);
    const refreshedRealms = params.db.listRealms();
    return { realm: inbox, routedBy: "inbox", realms: refreshedRealms };
  }

  throw new MindError(
    "NOT_BOUND",
    "Target realm could not be determined; pass --in <realm> or bind MERU_MIND_VIEWER_REALM_ID.",
    { try: "MERU_MIND_VIEWER_REALM_ID=/team/project meru-mind whoami" },
  );
}

export const EVERYDAY_WRITE_KINDS = new Set<string>(
  EVERYDAY_WRITABLE_RECORD_KINDS,
);

const VALID_SENSITIVITIES = new Set<string>([
  "public",
  "internal",
  "confidential",
  "secret",
]);

export interface SurfaceWriteParams {
  db: DbPort;
  ledger: LedgerEngine;
  realms: Realm[];
  mounts: RealmMount[];
  scope: AccessScope;
  actor: Actor;
  viewerRealmId: string;
  targetRealmId: string;
  title: string;
  body: string;
  kind?: string;
  extKind?: string | null;
  about?: string[];
  /** Default true; must be false when `about` originated from default-about configs (.meru-mind-about / MERU_MIND_DEFAULT_ABOUT). */
  allowAliasResolution?: boolean;
  /** Optional strict mode (v0.8.2 C7): reject unresolved or ambiguous `--about` refs with zero DB side effects. */
  strictAbout?: boolean;
  /** True when caller explicitly opted into `--strict-about` (preserved in CLI repair retries). */
  retryStrictAbout?: boolean;
  /** Local CLI explicit actor flags (`--as-human`, `--actor`, `--actor-kind`, `--family`). */
  retryLocalActor?: LocalActorRetryFlags;
  /** Optional explicit `--in <realm>` resolved by caller (NEVER populated from bound/fallback realm). */
  explicitInRealm?: ExplicitInRealm | null;
  /** True when the caller explicitly passed `--about none` / `about: ["none"]` (persists `records.about_explicit_none = 1`). */
  aboutExplicitNone?: boolean;
  supersedes?: string[];
  retires?: string[];
  appliesWhen?: string | null;
  because?: string[];
  occurredAt?: string | null;
  /** Optional private origin session identifier (HMAC-hashed lazily inside committed insert only). */
  originSessionId?: string | null;
  sensitivity?: Sensitivity;
  explicitIdempotencyKey?: string;
  writeScope?: TokenWriteScope;
  /** Optional pre-uploaded immutable attachments (`uploadId` + required `caption`) */
  attachments?: AttachmentInput[];
  /** Human-only CLI override; NEVER exposed in MCP */
  allowRedactedReingest?: boolean;
  /** Optional clock override for deterministic bucket tests */
  now?: Date;
}

/**
 * Shared everyday conclusion write path for CLI `write` and MCP `mind_write`.
 * Enforces:
 * - Rejects `kind: "rule"` with `RULE_REQUIRES_HUMAN` (wire `forbidden`)
 * - Single canonical payload shape via `buildWriteRecordPayload()`
 * - Unified `--about` resolution (`objects` / `thing` / `resourceTags` / `AMBIGUOUS_REF`)
 * - Full-field auto-idempotency with 1-minute UTC bucket when `occurredAt` is omitted
 * - `superseded` hit derives `:after:<headOrId>` for clean `A -> B -> A` rollback
 * - `retracted` hit immediately throws `ACCESS_DENIED` (wire `forbidden`), NEVER derives `:after:`
 */
export async function writeEverydayConclusion(
  params: SurfaceWriteParams,
): Promise<LedgerRecord> {
  const rawKind = (params.kind ?? "finding").trim().toLowerCase();
  if (rawKind === "rule") {
    throw new MindError(
      "RULE_REQUIRES_HUMAN",
      'Rules cannot be written via everyday write; rules are human-only.',
      {
        try: 'meru-mind rule add --in / --title "<title>" --body "<body>" --as-human',
      },
    );
  }
  assertValidIdempotencyKeyChars(params.explicitIdempotencyKey);
  if (!EVERYDAY_WRITE_KINDS.has(rawKind)) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid write kind "${params.kind}". Allowed kinds: ${EVERYDAY_WRITABLE_RECORD_KINDS.join(", ")}`,
      {
        try: 'meru-mind write --in /ops --kind finding --title "<title>" --body "<body>"',
      },
    );
  }
  const kind = rawKind as RecordKind;

  const sensitivity: Sensitivity = params.sensitivity ?? "internal";
  if (!VALID_SENSITIVITIES.has(sensitivity)) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid sensitivity "${String(sensitivity)}". Allowed: public, internal, confidential, secret`,
    );
  }

  const title = params.title.trim();
  if (!title) {
    throw new MindError("INVALID_INPUT", "Record title cannot be empty");
  }
  const body = params.body.trim();
  if (!body) {
    throw new MindError("INVALID_INPUT", "Record body cannot be empty");
  }
  const supersedesIds = Array.from(
    new Set((params.supersedes ?? []).map((s) => s.trim()).filter(Boolean)),
  ).sort();
  const retiresIds = Array.from(
    new Set((params.retires ?? []).map((s) => s.trim()).filter(Boolean)),
  ).sort();
  const becauseRefs = Array.from(
    new Set((params.because ?? []).map((s) => s.trim()).filter(Boolean)),
  ).sort();

  let validatedAppliesWhen: string | null = null;
  if (kind === "decision") {
    validatedAppliesWhen = validateAppliesWhen(params.appliesWhen, title, {
      becauseRef: becauseRefs[0],
    });
  } else if (params.appliesWhen !== undefined && params.appliesWhen !== null) {
    throw new MindError(
      "INVALID_INPUT",
      "Only kind=decision accepts --when / appliesWhen",
    );
  }
  const validatedOccurredAt = validateStrictOccurredAt(params.occurredAt);

  const normalizedAttachments = validateAttachmentInputs(params.attachments);
  if (normalizedAttachments.length > 0 && sensitivity === "secret") {
    throw new MindError(
      "INVALID_INPUT",
      "Secret entries cannot accept file attachments",
    );
  }

  const ownedAttachmentFilenames: string[] = [];
  const targetRealmForSecretCheck = params.realms.find(
    (r) => r.id === params.targetRealmId,
  );
  if (normalizedAttachments.length > 0 && targetRealmForSecretCheck) {
    for (const att of normalizedAttachments) {
      const pending = params.db.getPendingUpload(att.uploadId);
      if (
        pending &&
        pending.orgId === targetRealmForSecretCheck.orgId &&
        pending.actorId === params.actor.id &&
        pending.boundRealmId === params.viewerRealmId &&
        pending.consumedAt === null
      ) {
        ownedAttachmentFilenames.push(pending.filename);
      }
    }
  }

  assertNoAccidentalSecret({
    texts: [
      title,
      body,
      ...(validatedAppliesWhen !== null ? [validatedAppliesWhen] : []),
      ...normalizedAttachments.map((a) => a.caption),
      ...ownedAttachmentFilenames,
    ],
    sensitivity,
    surfaceHint:
      'Remove the credential value or re-run with --sensitivity secret',
  });

  const targetRealm = params.realms.find((r) => r.id === params.targetRealmId);
  if (!targetRealm) {
    throw new MindError("NOT_FOUND", "Realm not found in visible scope");
  }

  const vis = createVisibilityHelpers({
    db: params.db,
    realms: params.realms,
    mounts: params.mounts,
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    scope: params.scope,
    includeDescendantSeabed: false,
  });

  const explicitIdemKey = params.explicitIdempotencyKey?.trim() || undefined;
  const writeRetryContext: WriteRetryContext = {
    command: "write",
    kind,
    sensitivity,
    supersedes: supersedesIds,
    retires: retiresIds,
    appliesWhen: validatedAppliesWhen,
    because: becauseRefs,
    occurredAt: validatedOccurredAt,
    idempotencyKey: explicitIdemKey,
    strictAbout: params.retryStrictAbout,
    localActor: params.retryLocalActor,
    about: params.about,
  };

  const resolvedAbout =
    params.strictAbout === true && (params.about?.length ?? 0) > 0
      ? assertStrictAboutResolved({
          db: params.db,
          realms: params.realms,
          mounts: params.mounts,
          scope: params.scope,
          orgId: targetRealm.orgId,
          actor: params.actor,
          viewerRealmId: params.viewerRealmId,
          about: params.about ?? [],
          allowAliasResolution: params.allowAliasResolution,
          strictAbout: true,
          explicitInRealm: params.explicitInRealm,
          retryContext: writeRetryContext,
        })!
      : resolveAboutRefsForWrite({
          db: params.db,
          realms: params.realms,
          orgId: targetRealm.orgId,
          about: params.about ?? [],
          scope: params.scope,
          vis,
          allowAliasResolution: params.allowAliasResolution,
          explicitInRealm: params.explicitInRealm,
          retryContext: writeRetryContext,
        });

  if (kind === "receipt") {
    const hasBecauseAnchor = becauseRefs.length > 0;
    const hasAboutAnchor =
      resolvedAbout.objectIds.length > 0 ||
      resolvedAbout.resourceTags.length > 0 ||
      Boolean(resolvedAbout.thingId);
    if (!hasBecauseAnchor && !hasAboutAnchor) {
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

  // Single canonical payload construction (Rule 2)
  const payload = buildWriteRecordPayload(body);

  const allowHumanOverride =
    params.allowRedactedReingest === true && params.actor.kind === "human";

  let idempotencyKey = params.explicitIdempotencyKey?.trim() || undefined;
  if (!idempotencyKey) {
    const nowIso = (params.now ?? new Date()).toISOString();
    const timeSlot =
      validatedOccurredAt === undefined
        ? normalizedAttachments.length > 0
          ? "attachments-stable"
          : `bucket:${nowIso.slice(0, 16)}`
        : validatedOccurredAt === null
          ? "null"
          : validatedOccurredAt;

    const baseHash = computePayloadHash({
      orgId: targetRealm.orgId,
      targetRealmId: params.targetRealmId,
      kind,
      extKind: params.extKind?.trim() || null,
      title,
      payload,
      objectIds: resolvedAbout.objectIds,
      resourceTags: resolvedAbout.resourceTags,
      ...(params.aboutExplicitNone ? { aboutExplicitNone: true } : {}),
      thingId: resolvedAbout.thingId ?? null,
      supersedesIds,
      ...(retiresIds.length > 0 ? { retiresIds } : {}),
      ...(validatedAppliesWhen !== null
        ? { appliesWhen: validatedAppliesWhen }
        : {}),
      refs: becauseRefs,
      ...(normalizedAttachments.length > 0
        ? {
            attachments: {
              actorId: params.actor.id,
              items: normalizedAttachments.map((a) => ({
                uploadId: a.uploadId,
                caption: a.caption,
              })),
            },
          }
        : {}),
      sensitivity,
      timeSlot,
    });

    let candidateKey = `auto:v1:${baseHash}`;
    const visitedKeys = new Set<string>();

    while (!visitedKeys.has(candidateKey)) {
      visitedKeys.add(candidateKey);
      const existing = params.db.getIdempotencyKey(
        targetRealm.orgId,
        candidateKey,
      );
      if (!existing) {
        break;
      }
      if (existing.targetTable !== "records") {
        break;
      }
      const existingRec = params.db.getRecord(existing.targetId);
      if (!existingRec) {
        break;
      }
      if (existingRec.status === "retracted" || existingRec.redactedAt !== null) {
        if (allowHumanOverride) {
          candidateKey = `auto:v1:${baseHash}:human-override:${existingRec.id}`;
          continue;
        }
        throw new MindError("ACCESS_DENIED", REDACTED_CONTENT_BLOCKED_MSG, {
          reason: "redacted_blocklist",
          try: REDACTED_CONTENT_TRY_HINT,
        });
      }
      if (!RECORD_STATUS_META[existingRec.status].allowedInIdempotentAutoReuse) {
        // Attachment writes bind single-use uploadIds into the auto key; exact replay must stay
        // bound to the original committed record even after a later record supersedes or retires it.
        if (normalizedAttachments.length > 0) {
          break;
        }
        if (existingRec.status === "superseded") {
          // Walk forward along superseded_by_id to find the current chain head (or existingRec.id)
          let cur = existingRec;
          const visitedIds = new Set<string>([cur.id]);
          while (cur.supersededById && !visitedIds.has(cur.supersededById)) {
            visitedIds.add(cur.supersededById);
            const next = params.db.getRecord(cur.supersededById);
            if (!next) break;
            cur = next;
          }
          candidateKey = `auto:v1:${baseHash}:after:${cur.id}`;
          continue;
        }
        candidateKey = `auto:v1:${baseHash}:after:${existingRec.id}`;
        continue;
      }
      // Active record: reuse candidateKey so appendRecord returns it idempotently
      break;
    }

    idempotencyKey = candidateKey;
  }

  const retryAboutRefs = params.aboutExplicitNone
    ? ["none"]
    : Array.from(
        new Set((params.about ?? []).map((a) => a.trim()).filter(Boolean)),
      );

  return params.ledger.appendRecord({
    actor: params.actor,
    viewerRealmId: params.viewerRealmId,
    targetRealmId: params.targetRealmId,
    thingId: resolvedAbout.thingId,
    kind,
    extKind: params.extKind,
    title,
    payload,
    refs: becauseRefs,
    objectIds: resolvedAbout.objectIds,
    resourceTags: resolvedAbout.resourceTags,
    aboutExplicitNone: params.aboutExplicitNone,
    retryAboutRefs: retryAboutRefs.length > 0 ? retryAboutRefs : undefined,
    retryStrictAbout: params.retryStrictAbout,
    retryIdempotencyKey: explicitIdemKey,
    retryLocalActor: params.retryLocalActor,
    supersedesIds: supersedesIds.length > 0 ? supersedesIds : undefined,
    retiresIds: retiresIds.length > 0 ? retiresIds : undefined,
    ...(validatedAppliesWhen !== null
      ? { appliesWhen: validatedAppliesWhen }
      : {}),
    occurredAt: validatedOccurredAt,
    originSessionId: params.originSessionId,
    sensitivity,
    idempotencyKey,
    writeScope: params.writeScope,
    allowRedactedReingest: allowHumanOverride,
    ...(normalizedAttachments.length > 0
      ? { attachments: normalizedAttachments }
      : {}),
  });
}

const WRITE_ECHO_OBJECT_SIBLING_KINDS = new Set<RecordKind>([
  "finding",
  "decision",
  "proposal",
  "verdict",
]);

/**
 * Neutral write-time echo: surfaces up to 3 potentially related active entries for context
 * (zero LLM, non-blocking, never fires on secrets, rules, or receipts).
 *
 * - Runs on BOTH fresh writes and `--supersedes` writes (eliminating the partial-supersede blindspot!).
 * - For active conclusion writes (`finding` / `decision` / `proposal` / `verdict`):
 *   - Computes the union of visible object IDs across `newRecord` and all visible records in `supersedesIds`.
 *   - When that union is non-empty, surfaces same-realm active `finding`/`decision` siblings linked to any
 *     of those visible objects within 24h of `newRecord.createdAt` or any superseded target's `createdAt`
 *     (excluding self, `supersedesIds`, `retiresIds`, and `refs`), sorted same session/author first then `createdAt` DESC.
 *   - When that union is empty (or to fill remaining slots on non-supersede writes so related active proposals still surface),
 *     runs a fast lexical title recall (`minCoverageTier: 2`) excluding self, `supersedesIds`, `retiresIds`, and `refs`.
 */
export async function findRelatedActiveForEcho(params: {
  sea: SeaEngine;
  actor: Actor;
  viewerRealmId: string;
  newRecord: LedgerRecord;
  retiredIds?: readonly string[];
  scopeCeiling?: AccessScope;
  limit?: number;
}): Promise<RelatedActiveEcho[]> {
  if (
    params.newRecord.sensitivity === "secret" ||
    isRuleAsset(params.newRecord) ||
    params.newRecord.kind === "receipt" ||
    !params.newRecord.title.trim()
  ) {
    return [];
  }
  const maxItems = Math.max(1, Math.min(params.limit ?? 3, 5));
  const excludedIds = new Set<string>([
    params.newRecord.id,
    ...params.newRecord.supersedesIds,
    ...(params.retiredIds ?? []),
    ...params.newRecord.refs,
  ]);
  try {
    const out: RelatedActiveEcho[] = [];
    const seenIds = new Set<string>();
    let hasVisibleObjects = false;

    if (WRITE_ECHO_OBJECT_SIBLING_KINDS.has(params.newRecord.kind)) {
      const siblingRes = params.sea.findObjectSiblingCandidatesForWrite({
        actor: params.actor,
        viewerRealmId: params.viewerRealmId,
        newRecord: params.newRecord,
        retiredIds: params.retiredIds,
        scopeCeiling: params.scopeCeiling,
        limit: maxItems,
      });
      hasVisibleObjects = siblingRes.hasVisibleObjects;
      for (const item of siblingRes.items) {
        if (excludedIds.has(item.id) || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        out.push(item);
        if (out.length >= maxItems) return out;
      }
    }

    // Fall back to lexical title recall when no visible objects are attached to this write or its
    // superseded targets, OR on non-supersede writes when object-sibling slots remain open.
    const shouldRunLexicalFallback =
      !hasVisibleObjects ||
      (params.newRecord.supersedesIds.length === 0 && out.length < maxItems);
    if (!shouldRunLexicalFallback) {
      return out;
    }

    const res = await params.sea.recall({
      actor: params.actor,
      viewerRealmId: params.viewerRealmId,
      query: params.newRecord.title,
      scopeCeiling: params.scopeCeiling,
      includeSuperseded: false,
      retrievalMode: "lexical",
      minCoverageTier: 2,
      limit: maxItems + excludedIds.size + 6,
    });
    for (const item of res.items) {
      if (item.sourceType !== "record") continue;
      if (excludedIds.has(item.id) || seenIds.has(item.id)) continue;
      if (item.status !== "active") continue;
      if (item.kind === "receipt") continue;
      if (isRuleAsset(item) && !isRuleAsset(params.newRecord)) continue;
      seenIds.add(item.id);
      out.push({
        id: item.id,
        kind: item.kind as RecordKind,
        realmPath: item.realmPath ?? "/",
        title: item.title,
        occurredAt: item.occurredAt,
      });
      if (out.length >= maxItems) break;
    }
    return out;
  } catch {
    // Non-blocking best-effort echo: never fail a committed write
    return [];
  }
}

/**
 * Shared post-write applicable guidance & legacy `boundRules` echo collector.
 * Uses the unified `collectApplicableGuidance` kernel (NEVER swallows errors silently).
 * For `sensitivity === "secret"` writes, returns explicit `status: "withheld"` with `digest: null`
 * and empty `boundRules` (zero disclosure of rules/bindings).
 */
export function collectWriteApplicableGuidance(params: {
  db: DbPort;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  scope: AccessScope;
  newRecord: LedgerRecord;
  about?: string[];
}): {
  applicableGuidance: ApplicableGuidance;
  boundRules: BoundRuleEcho[];
} {
  const { db, realms, mounts, actor, viewerRealmId, scope, newRecord } = params;
  const orgId = newRecord.orgId;
  const vis = createVisibilityHelpers({
    db,
    realms,
    mounts,
    actor,
    viewerRealmId,
    scope,
  });
  const realmPath = vis.getSanitizedRealmPath(newRecord.realmId);

  if (newRecord.sensitivity === "secret") {
    return {
      applicableGuidance: {
        version: 1,
        status: "withheld",
        digest: null,
        scopeLabel: realmPath,
        binding: [],
        bindingCount: 0,
        methodologies: [],
        methodologyCount: 0,
      },
      boundRules: [],
    };
  }

  const allVisibleObjects = vis.sanitizeObjects(
    db.listObjects({
      orgId,
      realmIds: scope.readableLedgerIds,
    }),
  );
  const {
    scopes: recordScopes,
    preloadedObjIdsByEntry,
    preloadedTagsByEntry,
  } = resolveRecordGovernanceScopes({
    db,
    orgId,
    scope,
    vis,
    entries: [
      {
        sourceType: "record",
        id: newRecord.id,
        record: newRecord,
        realmId: newRecord.realmId,
        realmPath,
        thingId: newRecord.thingId,
      },
    ],
  });
  const primaryScope = recordScopes[0] ?? {
    realmId: newRecord.realmId,
    realmPath,
    objectIds: [],
    resourceTags: [],
    thingId: newRecord.thingId,
  };
  const linkedObjIds = primaryScope.objectIds ?? [];

  const visibleObjectsById = new Map(allVisibleObjects.map((o) => [o.id, o]));
  const dupKeys = computeDuplicateObjectKeys(allVisibleObjects);
  const visibleObjectRefs = linkedObjIds
    .map((oid) => visibleObjectsById.get(oid))
    .filter((o): o is MindObject => Boolean(o))
    .map((o) =>
      formatCanonicalObjectRef(o, vis.getSanitizedRealmPath(o.realmId), dupKeys),
    );
  const scopeLabel =
    visibleObjectRefs.length > 0
      ? `${realmPath} · ${visibleObjectRefs.join(", ")}`
      : realmPath;

  const applicableGuidance = collectApplicableGuidance({
    db,
    realms,
    orgId,
    scope,
    vis,
    sanitizedVisibleObjects: allVisibleObjects,
    primaryScope,
    scopeLabel,
    excludeRecordId: newRecord.id,
    preloadedObjIdsByEntry,
    preloadedTagsByEntry,
  });

  const boundRules: BoundRuleEcho[] = applicableGuidance.binding.map((r) => ({
    id: r.id,
    title: r.title,
    realmPath: r.realmPath,
    scopeSource: r.source === "realm" ? "realm" : "object",
    sourceRef: r.sourceRef,
  }));

  return { applicableGuidance, boundRules };
}

/**
 * I3 write-time bound-rules echo (backward-compatible projection of `collectWriteApplicableGuidance`;
 * never swallows exceptions silently).
 */
export function findBoundRulesForEcho(params: {
  db: DbPort;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  scope: AccessScope;
  newRecord: LedgerRecord;
  about?: string[];
}): BoundRuleEcho[] {
  return collectWriteApplicableGuidance(params).boundRules;
}

/**
 * Validates the shape of `defaultAboutHint` received over HTTP `/v1/write` or `SurfaceWriteInput` (`S18`).
 */
export function validateDefaultAboutHint(
  raw: unknown,
): DefaultAboutHint | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new MindError(
      "INVALID_INPUT",
      'Field "defaultAboutHint" must be an object with { source, refs }',
    );
  }
  const obj = raw as Record<string, unknown>;
  const source = obj.source;
  if (source !== "env" && source !== "workspace_marker") {
    throw new MindError(
      "INVALID_INPUT",
      'Field "defaultAboutHint.source" must be "env" or "workspace_marker"',
    );
  }
  const refs = obj.refs;
  if (
    !Array.isArray(refs) ||
    refs.length === 0 ||
    refs.length > MAX_DEFAULT_ABOUT_REFS ||
    !refs.every((r) => typeof r === "string" && isValidDefaultAboutRef(r))
  ) {
    throw new MindError(
      "INVALID_INPUT",
      `Field "defaultAboutHint.refs" must be 1..${MAX_DEFAULT_ABOUT_REFS} valid <kind>:<name> or /<realm>/<kind>:<name> strings (obj_ IDs are not allowed)`,
    );
  }
  return {
    source,
    refs: Array.from(new Set(refs)),
  };
}

/**
 * Resolves a single default-about ref strictly by EXACT `(kind, name)` against EXISTING visible
 * `MindObject` rows in `scope.readableLedgerIds`.
 * STRICT INVARIANT (v0.8.2 C6): `.meru-mind-about` and `MERU_MIND_DEFAULT_ABOUT` NEVER resolve
 * via explicit alias or normalized name so alias edits never silently redirect future default writes.
 * Never creates tags; hidden and nonexistent objects both yield `"unresolved"` (zero hidden-object oracle, T1 #13).
 */
function resolveSingleExistingVisibleObjectForDefaultAbout(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  ref: string;
  scope: AccessScope;
}):
  | { status: "ok"; object: MindObject }
  | { status: "unresolved" }
  | { status: "ambiguous" } {
  const { db, realms, orgId, ref, scope } = params;
  if (!isValidDefaultAboutRef(ref)) {
    return { status: "unresolved" };
  }
  const parsed = parseRefSyntax(ref);
  if (
    parsed.kind !== "object" ||
    parsed.objectId ||
    !parsed.objectKind ||
    !parsed.objectName
  ) {
    return { status: "unresolved" };
  }
  let targetRealmIds = scope.readableLedgerIds;
  if (parsed.realmRef) {
    try {
      const realm = resolveVisibleRealm({
        realms,
        orgId,
        ref: parsed.realmRef,
        scope,
      });
      // Strictly intersect with ledger-readable realms (drive-only / seabed-only mounts
      // MUST NOT leak existence of hidden objects in non-ledger-readable realms).
      targetRealmIds = scope.readableLedgerIds.includes(realm.id)
        ? [realm.id]
        : [];
    } catch {
      return { status: "unresolved" };
    }
  }
  if (targetRealmIds.length === 0) {
    return { status: "unresolved" };
  }
  const matches = db.findObjectsByKindName(
    orgId,
    parsed.objectKind,
    parsed.objectName,
    targetRealmIds,
  );
  if (matches.length === 0) {
    return { status: "unresolved" };
  }
  if (matches.length >= 2) {
    const distinctRealms = new Set(matches.map((m) => m.realmId));
    if (distinctRealms.size === 1) {
      const exact = matches.find((m) => m.name === parsed.objectName);
      if (exact) {
        return { status: "ok", object: exact };
      }
    }
    return { status: "ambiguous" };
  }
  return { status: "ok", object: matches[0]! };
}

export interface EffectiveWriteAboutResolution {
  effectiveAbout: string[];
  aboutSource: WriteAboutSource;
  ignoredDefaultAbout: IgnoredDefaultAboutEntry[];
}

export interface ExplicitWriteAboutValidation {
  effectiveAbout: string[];
  aboutSource: "explicit" | "explicit_none" | "none";
}

/**
 * Validates raw caller-supplied `about` / `--about` values BEFORE any trimming or filtering:
 * - `[]`: valid explicit opt-out of default hints (`aboutSource: "none"`; rejected under `require_about`).
 * - Any empty / whitespace-only element (e.g. `[""]`, `["  "]`, `["none", ""]`): `INVALID_INPUT`.
 * - Any case-insensitive `"none"` combined with other values: `INVALID_INPUT`.
 * - Non-literal `"none"` (e.g. `["NONE"]`, `[" none "]`): `INVALID_INPUT`.
 * - Exact literal singleton `["none"]`: `aboutSource: "explicit_none"`.
 * - Otherwise: trimmed refs with `aboutSource: "explicit"`.
 */
export function validateExplicitWriteAbout(
  explicitAbout: string[],
): ExplicitWriteAboutValidation {
  if (explicitAbout.length === 0) {
    return {
      effectiveAbout: [],
      aboutSource: "none",
    };
  }
  if (explicitAbout.some((s) => s.trim().length === 0)) {
    throw new MindError(
      "INVALID_INPUT",
      "--about values must not be empty",
      { try: 'Use either "--about none" or "--about <kind>:<name>"' },
    );
  }
  const hasNone = explicitAbout.some((s) => s.trim().toLowerCase() === "none");
  if (hasNone) {
    if (explicitAbout.length > 1) {
      throw new MindError(
        "INVALID_INPUT",
        'Cannot combine "--about none" with other --about references',
        { try: 'Use either "--about none" or "--about <kind>:<name>"' },
      );
    }
    if (explicitAbout[0] !== "none") {
      throw new MindError(
        "INVALID_INPUT",
        'Explicit no-object declaration must be the exact literal "none"',
        { try: 'Use "--about none" or about: ["none"]' },
      );
    }
    return {
      effectiveAbout: [],
      aboutSource: "explicit_none",
    };
  }
  return {
    effectiveAbout: explicitAbout.map((s) => s.trim()),
    aboutSource: "explicit",
  };
}

/**
 * Applies strict precedence for everyday `write` ONLY (`S3`, `S4`, `T1 #12-#16`):
 * 1. Explicit `about: []` -> `aboutSource: "none"` (suppresses defaults; rejected under `require_about`).
 *    Exact literal `about: ["none"]` / `--about none` -> `aboutSource: "explicit_none"`.
 *    Malformed values (`[""]`, `["  "]`, `["none", ""]`, `["NONE"]`, `["none", "service:a"]`) throw `INVALID_INPUT`.
 * 2. Non-empty explicit `about` -> `aboutSource: "explicit"`, NEVER merge defaults.
 * 3. `MERU_MIND_DEFAULT_ABOUT` (`source: "env"`) -> every ref must resolve to 1 existing visible
 *    object row; failure throws naming `MERU_MIND_DEFAULT_ABOUT`.
 * 4. `.meru-mind-about` (`source: "workspace_marker"`) -> each ref must resolve to 1 existing
 *    visible object row; unresolved/ambiguous refs are ignored (zero tags!) and recorded in
 *    `ignoredDefaultAbout` with identical `"unresolved"` for hidden and nonexistent objects.
 */
export function resolveEffectiveWriteAbout(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  scope: AccessScope;
  explicitAbout?: string[];
  defaultAboutHint?: DefaultAboutHint | null;
  defaultAboutEnvError?: unknown;
}): EffectiveWriteAboutResolution {
  if (params.explicitAbout !== undefined) {
    const validated = validateExplicitWriteAbout(params.explicitAbout);
    return {
      effectiveAbout: validated.effectiveAbout,
      aboutSource: validated.aboutSource,
      ignoredDefaultAbout: [],
    };
  }

  if (params.defaultAboutEnvError) {
    throw params.defaultAboutEnvError;
  }

  const hint = params.defaultAboutHint;
  if (!hint || hint.refs.length === 0) {
    return {
      effectiveAbout: [],
      aboutSource: "none",
      ignoredDefaultAbout: [],
    };
  }

  if (hint.source === "env") {
    const accepted: string[] = [];
    const seenObjIds = new Set<string>();
    for (const ref of hint.refs) {
      const res = resolveSingleExistingVisibleObjectForDefaultAbout({
        db: params.db,
        realms: params.realms,
        orgId: params.orgId,
        ref,
        scope: params.scope,
      });
      if (res.status === "unresolved") {
        throw new MindError(
          "NOT_FOUND",
          "Object reference in MERU_MIND_DEFAULT_ABOUT was not found in visible scope",
          {
            try: "Update or unset MERU_MIND_DEFAULT_ABOUT, or pass --about <kind>:<name> / --about none",
          },
        );
      }
      if (res.status === "ambiguous") {
        throw new MindError(
          "AMBIGUOUS_REF",
          "Object reference in MERU_MIND_DEFAULT_ABOUT matched multiple visible objects; qualify with /<realm>/<kind>:<name>",
          {
            try: "Qualify the reference in MERU_MIND_DEFAULT_ABOUT as /<realm>/<kind>:<name>",
          },
        );
      }
      if (!seenObjIds.has(res.object.id)) {
        seenObjIds.add(res.object.id);
        // Single-pass resolution: forward the resolved obj_... ID directly so downstream
        // resolveAboutRefsForWrite never re-parses the raw ref or falls through to resource tags.
        accepted.push(res.object.id);
      }
    }
    return {
      effectiveAbout: accepted,
      aboutSource: "env",
      ignoredDefaultAbout: [],
    };
  }

  // source === "workspace_marker": best-effort against existing visible objects ONLY (zero tags!)
  const accepted: string[] = [];
  const seenObjIds = new Set<string>();
  const ignoredDefaultAbout: IgnoredDefaultAboutEntry[] = [];
  for (const ref of hint.refs) {
    const res = resolveSingleExistingVisibleObjectForDefaultAbout({
      db: params.db,
      realms: params.realms,
      orgId: params.orgId,
      ref,
      scope: params.scope,
    });
    if (res.status !== "ok") {
      ignoredDefaultAbout.push({
        source: "workspace_marker",
        reason: res.status,
      });
      continue;
    }
    if (!seenObjIds.has(res.object.id)) {
      seenObjIds.add(res.object.id);
      // Single-pass resolution: forward the resolved obj_... ID directly (zero resource tag fallthrough).
      accepted.push(res.object.id);
    }
  }
  return {
    effectiveAbout: accepted,
    aboutSource: accepted.length > 0 ? "workspace_marker" : "none",
    ignoredDefaultAbout,
  };
}

export interface CrossKindObjectMatch {
  obj: MindObject;
  ref: string;
  isExactName: boolean;
}

/**
 * Finds visible objects of a DIFFERENT kind matching an unresolved `--about` ref's name
 * (via exact name, normalized own name, or explicit non-path alias).
 * Strictly operates over `allVisibleObjects` (zero hidden-object oracle) and NEVER matches
 * `/`-prefixed V8 path aliases.
 */
export function findCrossKindVisibleObjectsForUnresolvedAbout(params: {
  unresolved: AboutUnresolvedRefItem;
  allVisibleObjects: MindObject[];
  aliasesByObject: Map<string, ObjectAlias[]>;
  vis: VisibilityHelpers;
  dupKeys: Set<string>;
}): CrossKindObjectMatch[] {
  const { unresolved, allVisibleObjects, aliasesByObject, vis, dupKeys } = params;
  const targetKindLower = unresolved.objectKind.toLowerCase();
  const targetNameLower = unresolved.objectName.toLowerCase();
  const allowNorm = !unresolved.objectName.startsWith("/");
  const normTarget = allowNorm ? normalizeAlias(unresolved.objectName) : "";

  const hits: CrossKindObjectMatch[] = [];
  for (const obj of allVisibleObjects) {
    if (unresolved.scopedRealmId && obj.realmId !== unresolved.scopedRealmId) {
      continue;
    }
    if (obj.kind.toLowerCase() === targetKindLower) {
      continue;
    }
    const isExactName = obj.name.toLowerCase() === targetNameLower;
    const isNormalizedName =
      !isExactName &&
      allowNorm &&
      normTarget.length > 0 &&
      !obj.name.startsWith("/") &&
      normalizeAlias(obj.name) === normTarget;
    const isExplicitAlias =
      !isExactName &&
      !isNormalizedName &&
      allowNorm &&
      normTarget.length > 0 &&
      (aliasesByObject.get(obj.id) ?? []).some(
        (a) =>
          a.isExplicit &&
          !a.alias.trim().startsWith("/") &&
          !a.aliasNorm.startsWith("/") &&
          a.aliasNorm === normTarget,
      );
    if (isExactName || isNormalizedName || isExplicitAlias) {
      hits.push({
        obj,
        ref: formatCanonicalObjectRef(
          obj,
          vis.getSanitizedRealmPath(obj.realmId),
          dupKeys,
        ),
        isExactName,
      });
    }
  }

  hits.sort((a, b) => {
    if (a.isExactName !== b.isExactName) return a.isExactName ? -1 : 1;
    const aActive = !isObjectInactive(a.obj);
    const bActive = !isObjectInactive(b.obj);
    if (aActive !== bActive) return aActive ? -1 : 1;
    return a.ref.localeCompare(b.ref) || a.obj.id.localeCompare(b.obj.id);
  });
  return hits;
}

export interface SameKindNearNameMatch {
  obj: MindObject;
  ref: string;
  matchMode: "token_subset" | "substring";
}

const CJK_TOKEN_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const CJK_TOKEN_GLOBAL_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

function extractNearNameTokens(normalized: string): string[] {
  const parts = normalized
    .split(/[^\p{L}\p{N}]+/u)
    .filter(
      (t) =>
        t.length >= 3 ||
        (/^\p{Nd}+$/u.test(t) && t.length >= 2) ||
        (CJK_TOKEN_RE.test(t) && t.length >= 2),
    );
  return Array.from(new Set(parts));
}

function extractNumericRuns(normalized: string): string[] {
  return normalized.match(/\p{Nd}+/gu) ?? [];
}

function hasConflictingNumericRuns(aNorm: string, bNorm: string): boolean {
  const aNums = extractNumericRuns(aNorm);
  const bNums = extractNumericRuns(bNorm);
  if (aNums.length === 0 || bNums.length === 0) return false;
  if (aNums.length !== bNums.length) return true;
  for (let i = 0; i < aNums.length; i++) {
    if (aNums[i] !== bNums[i]) return true;
  }
  return false;
}

function isTokenSubset(smaller: string[], largerSet: Set<string>): boolean {
  if (smaller.length === 0) return false;
  for (const tok of smaller) {
    if (!largerSet.has(tok)) return false;
  }
  return true;
}

function evaluateNearNameCandidateText(
  targetNorm: string,
  targetTokens: string[],
  targetTokenSet: Set<string>,
  targetCompact: string,
  candidateRaw: string,
): "token_subset" | "substring" | null {
  if (candidateRaw.trim().startsWith("/")) return null;
  const candNorm = normalizeAlias(candidateRaw);
  if (!candNorm) return null;
  if (hasConflictingNumericRuns(targetNorm, candNorm)) return null;

  const candTokens = extractNearNameTokens(candNorm);
  if (candTokens.length > 0) {
    const candTokenSet = new Set(candTokens);
    if (
      isTokenSubset(targetTokens, candTokenSet) ||
      isTokenSubset(candTokens, targetTokenSet)
    ) {
      return "token_subset";
    }
  }

  const candCompact = candNorm.replace(/\s+/g, "");
  const targetCpLen = Array.from(targetCompact).length;
  const candCpLen = Array.from(candCompact).length;
  const shorterCompact = targetCpLen <= candCpLen ? targetCompact : candCompact;
  const shorterCpLen = Math.min(targetCpLen, candCpLen);
  const shorterCjkCount = (shorterCompact.match(CJK_TOKEN_GLOBAL_RE) ?? []).length;
  const meetsSubstringMin =
    shorterCpLen >= 4 || shorterCjkCount >= 2;
  if (
    meetsSubstringMin &&
    (targetCompact.includes(candCompact) || candCompact.includes(targetCompact))
  ) {
    return "substring";
  }
  return null;
}

/**
 * Finds visible objects of the SAME kind with near-name lexical overlap (token subset or
 * spaceless substring >= 4 chars; no edit distance and rejects conflicting numeric IDs so
 * e.g. `OPS-55` never suggests `OPS-56` or `OPS-5`).
 * Strictly operates over `allVisibleObjects` (zero hidden-object oracle) and skips `/`-prefixed
 * path aliases and names.
 */
export function findSameKindNearNameVisibleObjects(params: {
  unresolved: AboutUnresolvedRefItem;
  allVisibleObjects: MindObject[];
  aliasesByObject: Map<string, ObjectAlias[]>;
  vis: VisibilityHelpers;
  dupKeys: Set<string>;
}): SameKindNearNameMatch[] {
  const { unresolved, allVisibleObjects, aliasesByObject, vis, dupKeys } =
    params;
  if (unresolved.objectName.startsWith("/")) return [];
  const targetNorm = normalizeAlias(unresolved.objectName);
  if (!targetNorm) return [];
  const targetTokens = extractNearNameTokens(targetNorm);
  const targetCompact = targetNorm.replace(/\s+/g, "");
  const targetCjkCount = (targetCompact.match(CJK_TOKEN_GLOBAL_RE) ?? []).length;
  const targetMeetsSubstringMin =
    Array.from(targetCompact).length >= 4 || targetCjkCount >= 2;
  if (targetTokens.length === 0 && !targetMeetsSubstringMin) return [];
  const targetTokenSet = new Set(targetTokens);
  const targetKindLower = unresolved.objectKind.toLowerCase();

  const hits: SameKindNearNameMatch[] = [];
  for (const obj of allVisibleObjects) {
    if (unresolved.scopedRealmId && obj.realmId !== unresolved.scopedRealmId) {
      continue;
    }
    if (obj.kind.toLowerCase() !== targetKindLower) {
      continue;
    }
    if (obj.name.startsWith("/")) {
      continue;
    }
    const objNameNorm = normalizeAlias(obj.name);
    if (objNameNorm && hasConflictingNumericRuns(targetNorm, objNameNorm)) {
      continue;
    }

    let bestMode = evaluateNearNameCandidateText(
      targetNorm,
      targetTokens,
      targetTokenSet,
      targetCompact,
      obj.name,
    );

    if (bestMode !== "token_subset") {
      for (const a of aliasesByObject.get(obj.id) ?? []) {
        if (
          !a.isExplicit ||
          a.alias.trim().startsWith("/") ||
          a.aliasNorm.startsWith("/")
        ) {
          continue;
        }
        const mode = evaluateNearNameCandidateText(
          targetNorm,
          targetTokens,
          targetTokenSet,
          targetCompact,
          a.alias,
        );
        if (mode === "token_subset") {
          bestMode = "token_subset";
          break;
        }
        if (mode === "substring" && !bestMode) {
          bestMode = "substring";
        }
      }
    }

    if (bestMode) {
      hits.push({
        obj,
        ref: formatCanonicalObjectRef(
          obj,
          vis.getSanitizedRealmPath(obj.realmId),
          dupKeys,
        ),
        matchMode: bestMode,
      });
    }
  }

  hits.sort((a, b) => {
    if (a.matchMode !== b.matchMode) {
      return a.matchMode === "token_subset" ? -1 : 1;
    }
    const aActive = !isObjectInactive(a.obj);
    const bActive = !isObjectInactive(b.obj);
    if (aActive !== bActive) return aActive ? -1 : 1;
    return a.ref.localeCompare(b.ref) || a.obj.id.localeCompare(b.obj.id);
  });
  return hits;
}

interface CandidateSuggestionRank {
  suggestion: SuggestedObjectEcho;
  /** 2 = ambiguous same-kind --about alias, 1 = cross-kind --about match, 0 = title/body text scan */
  aboutPriority: number;
  isLiteral: boolean;
  inTitle: boolean;
  isExplicitAlias: boolean;
  aliasLen: number;
  inTargetOrAncestor: boolean;
}

function compareSuggestionRanks(
  a: CandidateSuggestionRank,
  b: CandidateSuggestionRank,
): number {
  if (a.aboutPriority !== b.aboutPriority) {
    return b.aboutPriority - a.aboutPriority;
  }
  if (a.isLiteral !== b.isLiteral) return a.isLiteral ? -1 : 1;
  if (a.inTitle !== b.inTitle) return a.inTitle ? -1 : 1;
  if (a.isExplicitAlias !== b.isExplicitAlias) {
    return a.isExplicitAlias ? -1 : 1;
  }
  if (a.aliasLen !== b.aliasLen) return b.aliasLen - a.aliasLen;
  if (a.inTargetOrAncestor !== b.inTargetOrAncestor) {
    return a.inTargetOrAncestor ? -1 : 1;
  }
  return a.suggestion.ref.localeCompare(b.suggestion.ref);
}

/**
 * Shared bounded title/body text scanner for visible active object suggestions (v0.8.9).
 * Reused identically by BOTH pre-write `assertRequireAboutDeclared` (no `newRecord`) and
 * post-write `buildWriteEcho` (zero duplication, 4,000-char body cap, `readableLedgerIds`
 * visibility only, 5,000-alias circuit breaker, >=2 owner duplicate-alias skip).
 */
export function suggestVisibleObjectsForWriteText(params: {
  db: DbPort;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  scope: AccessScope;
  orgId: string;
  title: string;
  bodyOrPayload: string | Record<string, unknown>;
  preferredRealmId?: string;
  excludeObjectIds?: Set<string>;
  entryIdForLinkCommand?: string;
  preloaded?: {
    vis: VisibilityHelpers;
    allVisibleObjects: MindObject[];
    aliasesByObject: Map<string, ObjectAlias[]>;
    ownerIdsByNorm: Map<string, Set<string>>;
    dupKeys: Set<string>;
    exceededAliasBreaker: boolean;
  };
}): {
  ranks: CandidateSuggestionRank[];
  suggestions: WriteTextObjectSuggestion[];
  suggestionsSkipped: boolean;
} {
  const {
    db,
    realms,
    mounts,
    actor,
    viewerRealmId,
    scope,
    orgId,
    title,
    bodyOrPayload,
    excludeObjectIds,
    entryIdForLinkCommand,
  } = params;

  let vis: VisibilityHelpers;
  let allVisibleObjects: MindObject[];
  let aliasesByObject: Map<string, ObjectAlias[]>;
  let ownerIdsByNorm: Map<string, Set<string>>;
  let dupKeys: Set<string>;
  let exceededAliasBreaker: boolean;

  if (params.preloaded) {
    ({
      vis,
      allVisibleObjects,
      aliasesByObject,
      ownerIdsByNorm,
      dupKeys,
      exceededAliasBreaker,
    } = params.preloaded);
  } else {
    vis = createVisibilityHelpers({
      db,
      realms,
      mounts,
      actor,
      viewerRealmId,
      scope,
    });
    allVisibleObjects = vis.sanitizeObjects(
      db.listObjects({
        orgId,
        realmIds: scope.readableLedgerIds,
      }),
    );
    if (allVisibleObjects.length === 0) {
      return { ranks: [], suggestions: [], suggestionsSkipped: false };
    }
    dupKeys = computeDuplicateObjectKeys(allVisibleObjects);
    const allAliases = db.listObjectAliases(allVisibleObjects.map((o) => o.id));
    exceededAliasBreaker = allAliases.length > MAX_WRITE_ECHO_VISIBLE_ALIASES;
    ownerIdsByNorm = new Map<string, Set<string>>();
    aliasesByObject = new Map<string, ObjectAlias[]>();
    if (!exceededAliasBreaker) {
      for (const a of allAliases) {
        let owners = ownerIdsByNorm.get(a.aliasNorm);
        if (!owners) {
          owners = new Set<string>();
          ownerIdsByNorm.set(a.aliasNorm, owners);
        }
        owners.add(a.objectId);
        const list = aliasesByObject.get(a.objectId);
        if (list) list.push(a);
        else aliasesByObject.set(a.objectId, [a]);
      }
    }
  }

  if (exceededAliasBreaker || allVisibleObjects.length === 0) {
    return {
      ranks: [],
      suggestions: [],
      suggestionsSkipped: exceededAliasBreaker,
    };
  }

  const orgRealmsById = new Map(
    realms.filter((r) => r.orgId === orgId).map((r) => [r.id, r]),
  );
  const anchorRealmId = params.preferredRealmId ?? viewerRealmId;
  const targetAndAncestors = new Set<string>([
    anchorRealmId,
    ...getAncestorIds(orgRealmsById, anchorRealmId),
  ]);

  const titleNfkc = title.normalize("NFKC");
  const titleLower = titleNfkc.toLowerCase();
  const rawBody =
    typeof bodyOrPayload === "string"
      ? bodyOrPayload
      : extractReadableText(bodyOrPayload);
  const boundedBody =
    rawBody.length > MENTIONS_BODY_SCAN_MAX_CHARS
      ? rawBody.slice(0, MENTIONS_BODY_SCAN_MAX_CHARS)
      : rawBody;
  const fullNfkc = `${title}\n${boundedBody}`.normalize("NFKC");
  const fullLower = fullNfkc.toLowerCase();

  const bestByObjId = new Map<string, CandidateSuggestionRank>();
  const considerForObj = (objId: string, cand: CandidateSuggestionRank) => {
    const existing = bestByObjId.get(objId);
    if (!existing || compareSuggestionRanks(cand, existing) < 0) {
      bestByObjId.set(objId, cand);
    }
  };

  for (const obj of allVisibleObjects) {
    // Skip inactive objects for passive body/title text mentions
    if (isObjectInactive(obj)) continue;
    if (excludeObjectIds?.has(obj.id)) continue;

    const canonicalRef = formatCanonicalObjectRef(
      obj,
      vis.getSanitizedRealmPath(obj.realmId),
      dupKeys,
    );
    const safeLinkTarget = formatShellSafeObjectRef(canonicalRef, obj.id);
    const linkCommand = entryIdForLinkCommand
      ? `meru-mind object link ${entryIdForLinkCommand} ${safeLinkTarget}`
      : "";
    const inTargetOrAncestor = targetAndAncestors.has(obj.realmId);

    // Signal 1: literal `kind:name`
    const literalRe = buildLiteralKindNameRegex(obj.kind, obj.name);
    const literalTitleHit = literalRe.test(titleNfkc);
    const literalFullHit = literalTitleHit || literalRe.test(fullNfkc);
    if (literalFullHit) {
      considerForObj(obj.id, {
        suggestion: {
          ref: canonicalRef,
          id: obj.id,
          kind: obj.kind,
          name: obj.name,
          matchedBy: "literal",
          linkCommand,
        },
        aboutPriority: 0,
        isLiteral: true,
        inTitle: literalTitleHit,
        isExplicitAlias: false,
        aliasLen: `${obj.kind}:${obj.name}`.length,
        inTargetOrAncestor,
      });
    }

    // Signal 2: eligible unique aliases
    const objAliases = aliasesByObject.get(obj.id) ?? [];
    for (const a of objAliases) {
      if (!isAliasRowMentionEligible(a)) continue;
      if ((ownerIdsByNorm.get(a.aliasNorm)?.size ?? 0) >= 2) continue;
      const matcher = compileAliasMatcher(a.aliasNorm);
      const aliasTitleHit = matchesCompiledAlias(titleNfkc, titleLower, matcher);
      const aliasFullHit =
        aliasTitleHit || matchesCompiledAlias(fullNfkc, fullLower, matcher);
      if (aliasFullHit) {
        considerForObj(obj.id, {
          suggestion: {
            ref: canonicalRef,
            id: obj.id,
            kind: obj.kind,
            name: obj.name,
            matchedBy: aliasTitleHit ? "title" : "alias",
            linkCommand,
          },
          aboutPriority: 0,
          isLiteral: false,
          inTitle: aliasTitleHit,
          isExplicitAlias: a.isExplicit || !a.isName,
          aliasLen: a.aliasNorm.length,
          inTargetOrAncestor,
        });
      }
    }
  }

  const ranks = Array.from(bestByObjId.values()).sort(compareSuggestionRanks);
  const suggestions: WriteTextObjectSuggestion[] = ranks
    .slice(0, MAX_WRITE_ECHO_SUGGESTIONS)
    .map((r) => ({
      ref: r.suggestion.ref,
      id: r.suggestion.id,
      kind: r.suggestion.kind,
      name: r.suggestion.name,
      matchedBy: r.suggestion.matchedBy as WriteTextObjectSuggestion["matchedBy"],
    }));

  return {
    ranks,
    suggestions,
    suggestionsSkipped: false,
  };
}

/**
 * Unified post-write echo shared identically by ALL 3 write surfaces (`cli.ts`, `mcp.ts`,
 * `surface-local.ts` — R2 / T1 #17):
 * - `relatedActive` (neutral lexical recall when no `--supersedes`)
 * - `boundRules` (I3 governing wall & object-scoped rules)
 * - `resolvedViaAlias` (v0.8.2 C6 unique same-kind alias / normalized-name resolution echo + inactive warning)
 * - `unfiled` + `suggestedObjects` (top 3 visible objects ranked deterministically, including ambiguous `--about` aliases & cross-kind `--about` suggestions)
 *   + `createObjectHint` (when tag-only `--about` had no visible object row)
 *   + `suggestionsSkipped` (when visible alias rows > 5,000)
 * - Strictly omits `unfiled`, `suggestedObjects`, `suggestionsSkipped`, `createObjectHint`
 *   on `sensitivity === "secret"` writes!
 * - Strictly non-blocking: suggestion failures never fail a committed write.
 */
export async function buildWriteEcho(params: {
  db: DbPort;
  sea: SeaEngine;
  realms: Realm[];
  mounts: RealmMount[];
  actor: Actor;
  viewerRealmId: string;
  scope: AccessScope;
  newRecord: LedgerRecord;
  about?: string[];
  allowAliasResolution?: boolean;
  resolvedAbout?: ResolveAboutRefsForWriteResult;
  retiredIds?: string[];
  writeScope?: TokenWriteScope;
  requireAbout?: boolean;
  strictAbout?: boolean;
  localActor?: LocalActorRetryFlags;
}): Promise<WriteEchoResult> {
  const { db, sea, realms, mounts, actor, viewerRealmId, scope, newRecord } =
    params;

  const effectiveRetiredIds =
    params.retiredIds !== undefined
      ? params.retiredIds
      : db.listRecordIdsRetiredBy(newRecord.orgId, newRecord.id);

  const rawRelatedActive = await findRelatedActiveForEcho({
    sea,
    actor,
    viewerRealmId,
    newRecord,
    retiredIds: effectiveRetiredIds,
    scopeCeiling: scope,
  });

  let relatedActive: RelatedActiveEcho[] = rawRelatedActive;
  if (rawRelatedActive.length > 0) {
    try {
      const visForRetire = createVisibilityHelpers({
        db,
        realms,
        mounts,
        actor,
        viewerRealmId,
        scope,
      });
      const readableLedgerSet = new Set(scope.readableLedgerIds);
      const candRecordsById = new Map(
        db
          .getRecordsByIds(rawRelatedActive.map((r) => r.id))
          .map((r) => [r.id, r]),
      );
      const visibleObjectsForRetire = visForRetire.sanitizeObjects(
        db.listObjects({
          orgId: newRecord.orgId,
          realmIds: scope.readableLedgerIds,
        }),
      );
      const visibleObjectsByIdForRetire = new Map(
        visibleObjectsForRetire.map((o) => [o.id, o]),
      );
      const dupKeysForRetire = computeDuplicateObjectKeys(
        visibleObjectsForRetire,
      );
      const firstVisibleObjectRefForEntry = (
        entryId: string,
      ): string | null => {
        const objIds = db.listObjectIdsForEntry(entryId, newRecord.orgId);
        for (const oid of objIds) {
          const obj = visibleObjectsByIdForRetire.get(oid);
          if (!obj) continue;
          const canonical = formatCanonicalObjectRef(
            obj,
            visForRetire.getSanitizedRealmPath(obj.realmId),
            dupKeysForRetire,
          );
          return formatShellSafeObjectRef(canonical, obj.id);
        }
        return null;
      };
      const newRecObjectRef = firstVisibleObjectRefForEntry(newRecord.id);
      const localFlagParts = formatLocalRetryFlagParts(
        params.localActor,
        "write",
      );
      const localFlagSuffix =
        localFlagParts.length > 0 ? ` ${localFlagParts.join(" ")}` : "";

      relatedActive = rawRelatedActive.map((item) => {
        const candRec = candRecordsById.get(item.id);
        if (!candRec) return item;
        if (
          candRec.orgId !== newRecord.orgId ||
          candRec.sensitivity === "secret" ||
          isRuleAsset(candRec) ||
          candRec.redactedAt !== null ||
          !RECORD_STATUS_META[candRec.status].allowedAsRetireTarget ||
          candRec.supersededById !== null ||
          candRec.retiredById != null ||
          !readableLedgerSet.has(candRec.realmId) ||
          !visForRetire.canSeeRecord(candRec)
        ) {
          return item;
        }
        if (
          candRec.kind === "decision" &&
          candRec.confirmedByHuman === true &&
          actor.kind !== "human"
        ) {
          return item;
        }
        let canWriteCandRealm = false;
        try {
          assertWriteAccess({
            realms,
            mounts,
            actor,
            viewerRealmId,
            targetRealmId: candRec.realmId,
            assetKind: "ledger",
            orgPolicy: scope.policy,
            writeScope: params.writeScope ?? "self",
            category: "content",
            scope,
          });
          canWriteCandRealm = true;
        } catch {
          canWriteCandRealm = false;
        }
        if (!canWriteCandRealm) {
          return item;
        }
        const candRealmPath = visForRetire.getSanitizedRealmPath(
          candRec.realmId,
        );
        if (!candRealmPath || candRealmPath.startsWith("@mounted/")) {
          return item;
        }
        const realmArg = formatShellSafeArg(candRealmPath);
        const safeObjRef =
          firstVisibleObjectRefForEntry(candRec.id) ?? newRecObjectRef;
        let aboutFlagPart = "";
        if (safeObjRef) {
          aboutFlagPart = ` --about ${safeObjRef}`;
        } else if (params.requireAbout === true) {
          aboutFlagPart = " --about none";
        }
        const titleArg = formatShellSafeArg(
          `Retire ${candRec.id} (replaced by ${newRecord.id})`,
        );
        const bodyArg = formatShellSafeArg(`Superseded by ${newRecord.id}.`);
        const retireCommand = `meru-mind write --in ${realmArg} --kind receipt${aboutFlagPart} --retires ${candRec.id} --because ${newRecord.id} --title ${titleArg} --body ${bodyArg}${localFlagSuffix}`;
        return { ...item, retireCommand };
      });
    } catch {
      relatedActive = rawRelatedActive;
    }
  }

  let boundRules: BoundRuleEcho[] = [];
  let applicableGuidance: ApplicableGuidance | undefined;
  let guidanceDigest: string | null | undefined;
  try {
    const collected = collectWriteApplicableGuidance({
      db,
      realms,
      mounts,
      actor,
      viewerRealmId,
      scope,
      newRecord,
      about: params.about,
    });
    boundRules = collected.boundRules;
    if (shouldAttachApplicableGuidance(collected.applicableGuidance)) {
      applicableGuidance = collected.applicableGuidance;
      guidanceDigest = collected.applicableGuidance.digest;
    }
  } catch (err) {
    // Post-commit collector error MUST NOT fail the committed write NOR fake status="complete" with empty rules!
    console.warn(
      "[meru-mind] post-write applicableGuidance collection failed:",
      err instanceof Error ? err.message : String(err),
    );
    const targetRealmObj = realms.find((r) => r.id === newRecord.realmId);
    const fallbackScopeLabel = targetRealmObj?.path ?? "/";
    applicableGuidance = {
      version: 1,
      status: "unavailable",
      digest: null,
      scopeLabel: fallbackScopeLabel,
      binding: [],
      bindingCount: 0,
      methodologies: [],
      methodologyCount: 0,
      retryRef: newRecord.id,
    };
    guidanceDigest = null;
  }

  let resolvedAbout: ResolveAboutRefsForWriteResult | null =
    params.resolvedAbout ?? null;
  if (!resolvedAbout && params.about && params.about.length > 0) {
    try {
      const visForAbout = createVisibilityHelpers({
        db,
        realms,
        mounts,
        actor,
        viewerRealmId,
        scope,
      });
      resolvedAbout = resolveAboutRefsForWrite({
        db,
        realms,
        orgId: newRecord.orgId,
        about: params.about,
        scope,
        vis: visForAbout,
        allowAliasResolution: params.allowAliasResolution,
      });
    } catch {
      resolvedAbout = null;
    }
  }
  const resolvedViaAlias = resolvedAbout?.resolvedViaAlias ?? [];

  if (newRecord.sensitivity === "secret") {
    return {
      ...(relatedActive.length > 0 ? { relatedActive } : {}),
      ...(boundRules.length > 0 ? { boundRules } : {}),
      ...(applicableGuidance ? { applicableGuidance } : {}),
      ...(guidanceDigest !== undefined ? { guidanceDigest } : {}),
      ...(resolvedViaAlias.length > 0 ? { resolvedViaAlias } : {}),
    };
  }

  const bodyText =
    typeof newRecord.payload.body === "string" ? newRecord.payload.body : "";
  const unlinkedBodyMentions = extractUnlinkedBodyMentions(bodyText, {
    refs: newRecord.refs,
    supersedesIds: [...newRecord.supersedesIds, ...effectiveRetiredIds],
    supersedesId: newRecord.supersedesId,
    selfId: newRecord.id,
  });

  const settledIds = new Set<string>([
    newRecord.id,
    ...newRecord.supersedesIds,
    ...effectiveRetiredIds,
  ]);
  const relatedProposals =
    isAllowedSupersedeKind(newRecord.kind, "proposal")
      ? relatedActive.filter(
          (r) => r.kind === "proposal" && !settledIds.has(r.id),
        )
      : [];
  const proposalHint =
    relatedProposals.length === 1
      ? `Related active proposal: ${relatedProposals[0]!.id} ("${relatedProposals[0]!.title}") — if this settles it, pass --supersedes ${relatedProposals[0]!.id}`
      : relatedProposals.length > 1
        ? `Related active proposals: ${relatedProposals.map((p) => p.id).join(", ")} — if this settles one, pass --supersedes <id>`
        : undefined;

  let unfiled = false;
  let suggestedObjects: SuggestedObjectEcho[] | undefined;
  let suggestionsSkipped = false;
  let createObjectHint: string | undefined;
  let openProposalsOnObject: OpenProposalsOnObjectEcho | undefined;

  try {
    const vis = createVisibilityHelpers({
      db,
      realms,
      mounts,
      actor,
      viewerRealmId,
      scope,
    });
    const allVisibleObjects = vis.sanitizeObjects(
      db.listObjects({
        orgId: newRecord.orgId,
        realmIds: scope.readableLedgerIds,
      }),
    );
    const { visibleObjectIdSet, visibleObjectKeySet } =
      buildVisibleObjectLookup(allVisibleObjects);
    const linkedObjectIds = db.listObjectIdsForEntry(
      newRecord.id,
      newRecord.orgId,
    );
    const linkedObjectIdSet = new Set(linkedObjectIds);
    const resourceTags = db.listResourceTagsForEntry(
      newRecord.id,
      newRecord.orgId,
    );

    if (newRecord.kind === "decision" || newRecord.kind === "finding") {
      const visibleLinkedObjectIds = linkedObjectIds.filter((oid) =>
        visibleObjectIdSet.has(oid),
      );
      if (visibleLinkedObjectIds.length > 0) {
        const linkedEntryIds = db.listEntryIdsForObjects(
          newRecord.orgId,
          visibleLinkedObjectIds,
        );
        const candidateProposalIds = linkedEntryIds.filter(
          (eid) => eid.startsWith("rec_") && !settledIds.has(eid),
        );
        if (candidateProposalIds.length > 0) {
          const readableLedgerSet = new Set(scope.readableLedgerIds);
          const matchingProposals = db
            .getRecordsByIds(candidateProposalIds)
            .filter(
              (r) =>
                r.orgId === newRecord.orgId &&
                r.kind === "proposal" &&
                r.status === "active" &&
                r.supersededById === null &&
                r.retiredById == null &&
                r.redactedAt === null &&
                r.sensitivity !== "secret" &&
                readableLedgerSet.has(r.realmId) &&
                vis.canSeeRecord(r),
            )
            .sort((a, b) => {
              const aTime = a.occurredAt ?? a.createdAt;
              const bTime = b.occurredAt ?? b.createdAt;
              return (
                bTime.localeCompare(aTime) ||
                b.createdAt.localeCompare(a.createdAt) ||
                b.id.localeCompare(a.id)
              );
            });
          if (matchingProposals.length > 0) {
            openProposalsOnObject = {
              items: matchingProposals.slice(0, 5).map((p) => ({
                id: p.id,
                title: p.title,
                occurredAt: p.occurredAt,
                realmPath: vis.getSanitizedRealmPath(p.realmId),
              })),
              totalCount: matchingProposals.length,
            };
          }
        }
      }
    }

    unfiled = isRecordUnfiledRelativeToVisibleObjects({
      record: newRecord,
      linkedObjectIds,
      resourceTags,
      visibleObjectIdSet,
      visibleObjectKeySet,
    });

    const ambiguousAliases = resolvedAbout?.ambiguousAliases ?? [];
    const unresolvedRefs = resolvedAbout?.unresolvedRefs ?? [];
    const hasAboutFallback =
      ambiguousAliases.length > 0 || unresolvedRefs.length > 0;

    if (unfiled && resourceTags.length > 0) {
      // Tag-only `--about` that matched no visible object -> suggest creating the object
      const firstTag = resourceTags[0]!;
      const colonIdx = firstTag.indexOf(":");
      if (colonIdx > 0 && colonIdx < firstTag.length - 1) {
        const tagKind = firstTag.slice(0, colonIdx);
        const tagName = firstTag.slice(colonIdx + 1);
        createObjectHint = formatCreateObjectHint(tagKind, tagName);
      }
    }

    if ((unfiled || hasAboutFallback) && allVisibleObjects.length > 0) {
      const orgRealmsById = new Map(
        realms
          .filter((r) => r.orgId === newRecord.orgId)
          .map((r) => [r.id, r]),
      );
      const targetAndAncestors = new Set<string>([
        newRecord.realmId,
        ...getAncestorIds(orgRealmsById, newRecord.realmId),
      ]);
      const dupKeys = computeDuplicateObjectKeys(allVisibleObjects);
      const visibleObjectsById = new Map(allVisibleObjects.map((o) => [o.id, o]));

      const allAliases = db.listObjectAliases(
        allVisibleObjects.map((o) => o.id),
      );
      const exceededAliasBreaker =
        allAliases.length > MAX_WRITE_ECHO_VISIBLE_ALIASES;
      if (unfiled && exceededAliasBreaker) {
        suggestionsSkipped = true;
      }

      const ownerIdsByNorm = new Map<string, Set<string>>();
      const aliasesByObject = new Map<string, ObjectAlias[]>();
      if (!exceededAliasBreaker) {
        for (const a of allAliases) {
          let owners = ownerIdsByNorm.get(a.aliasNorm);
          if (!owners) {
            owners = new Set<string>();
            ownerIdsByNorm.set(a.aliasNorm, owners);
          }
          owners.add(a.objectId);
          const list = aliasesByObject.get(a.objectId);
          if (list) list.push(a);
          else aliasesByObject.set(a.objectId, [a]);
        }
      }

      const bestByObjId = new Map<string, CandidateSuggestionRank>();
      const considerForObj = (objId: string, cand: CandidateSuggestionRank) => {
        const existing = bestByObjId.get(objId);
        if (!existing || compareSuggestionRanks(cand, existing) < 0) {
          bestByObjId.set(objId, cand);
        }
      };

      // Signal 0a: Ambiguous same-kind `--about` alias candidates (strictly visible; includes inactive)
      for (const amb of ambiguousAliases) {
        for (const cand of amb.candidates) {
          if (linkedObjectIdSet.has(cand.id)) continue;
          const obj = visibleObjectsById.get(cand.id);
          if (!obj) continue;
          const safeLinkTarget = formatShellSafeObjectRef(cand.ref, cand.id);
          considerForObj(cand.id, {
            suggestion: {
              ref: cand.ref,
              id: cand.id,
              kind: cand.kind,
              name: cand.name,
              matchedBy: "ambiguous_alias",
              linkCommand: `meru-mind object link ${newRecord.id} ${safeLinkTarget}`,
            },
            aboutPriority: 2,
            isLiteral: true,
            inTitle: true,
            isExplicitAlias: true,
            aliasLen: amb.objectName.length,
            inTargetOrAncestor: targetAndAncestors.has(obj.realmId),
          });
        }
      }

      // Signal 0b: Cross-kind suggestions for unresolved `--about` refs (exact name, normalized own name, or explicit non-path alias)
      for (const unresolved of unresolvedRefs) {
        const crossMatches = findCrossKindVisibleObjectsForUnresolvedAbout({
          unresolved,
          allVisibleObjects,
          aliasesByObject,
          vis,
          dupKeys,
        });
        for (const hit of crossMatches) {
          if (linkedObjectIdSet.has(hit.obj.id)) continue;
          const safeLinkTarget = formatShellSafeObjectRef(hit.ref, hit.obj.id);
          considerForObj(hit.obj.id, {
            suggestion: {
              ref: hit.ref,
              id: hit.obj.id,
              kind: hit.obj.kind,
              name: hit.obj.name,
              matchedBy: "cross_kind",
              linkCommand: `meru-mind object link ${newRecord.id} ${safeLinkTarget}`,
            },
            aboutPriority: 1,
            isLiteral: hit.isExactName,
            inTitle: true,
            isExplicitAlias: !hit.isExactName,
            aliasLen: hit.obj.name.length,
            inTargetOrAncestor: targetAndAncestors.has(hit.obj.realmId),
          });
        }
      }

      // Signals 1 & 2: title/body text scanning for unfiled records (shared with assertRequireAboutDeclared)
      if (unfiled && !exceededAliasBreaker) {
        const textScan = suggestVisibleObjectsForWriteText({
          db,
          realms,
          mounts,
          actor,
          viewerRealmId,
          scope,
          orgId: newRecord.orgId,
          title: newRecord.title,
          bodyOrPayload: newRecord.payload,
          preferredRealmId: newRecord.realmId,
          excludeObjectIds: linkedObjectIdSet,
          entryIdForLinkCommand: newRecord.id,
          preloaded: {
            vis,
            allVisibleObjects,
            aliasesByObject,
            ownerIdsByNorm,
            dupKeys,
            exceededAliasBreaker,
          },
        });
        for (const rank of textScan.ranks) {
          considerForObj(rank.suggestion.id, rank);
        }
      }

      const ranked = Array.from(bestByObjId.values());
      if (ranked.length > 0) {
        ranked.sort(compareSuggestionRanks);
        suggestedObjects = ranked
          .slice(0, MAX_WRITE_ECHO_SUGGESTIONS)
          .map((r) => r.suggestion);
      }
    }
  } catch {
    // Non-blocking best-effort echo: never fail a committed write
  }

  return {
    ...(relatedActive.length > 0 ? { relatedActive } : {}),
    ...(proposalHint ? { proposalHint } : {}),
    ...(openProposalsOnObject ? { openProposalsOnObject } : {}),
    ...(boundRules.length > 0 ? { boundRules } : {}),
    ...(applicableGuidance ? { applicableGuidance } : {}),
    ...(guidanceDigest !== undefined ? { guidanceDigest } : {}),
    ...(resolvedViaAlias.length > 0 ? { resolvedViaAlias } : {}),
    ...(unfiled ? { unfiled: true } : {}),
    ...(suggestedObjects && suggestedObjects.length > 0
      ? { suggestedObjects }
      : {}),
    ...(suggestionsSkipped ? { suggestionsSkipped: true } : {}),
    ...(createObjectHint ? { createObjectHint } : {}),
    ...(unlinkedBodyMentions ? { unlinkedBodyMentions } : {}),
  };
}
