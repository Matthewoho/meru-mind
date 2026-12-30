import crypto from "node:crypto";
import {
  assertRuleGovernancePermission,
  assertWriteAccess,
  assertWritePermission,
  effectiveWriteScope as resolveEffectiveWriteScope,
  getDescendantIds,
  intersectAccessScopes,
  isRealmEffectivelyArchived,
  resolveAccessScope,
  resolveRuleGovernanceWriteAccess,
} from "./policy.js";
import type { MindEngine } from "./index.js";
import type { DbPort } from "./ports.js";
import {
  downloadTicketTtlSec,
  MAX_UNCONSUMED_BYTES_PER_ACTOR,
  MAX_UNCONSUMED_UPLOADS_PER_ACTOR,
  normalizeAttachmentMime,
  PENDING_UPLOAD_TTL_MS,
  sanitizeAttachmentFilename,
  UPLOAD_TICKET_TTL_SEC,
  validateAttachmentInputs,
  validateSha256Hex,
} from "./engine/attachments.js";
import {
  OPAQUE_ENTRY_NOT_FOUND,
  OPAQUE_OBJECT_NOT_FOUND,
  resolveVisibleRealm,
  validateObjectCreateBaseInputs,
} from "./engine/objects.js";
import {
  formatShellSafeArg,
  parseRefSyntax,
  resolveAboutRefsForWrite,
  resolveUnifiedObjectRead,
  type ExplicitInRealm,
  type LocalActorRetryFlags,
  type WriteRetryContext,
} from "./engine/refs.js";
import {
  createVisibilityHelpers,
  filterVisibleChangeFrames,
} from "./engine/visibility.js";
import {
  assertValidIdempotencyKeyChars,
  isInternalIdempotentReplay,
  markInternalIdempotentReplay,
  sweepAttachments,
} from "./engine/ledger.js";
import { isRecordEligibleForAttachments } from "./engine/sea.js";
import { assertNoAccidentalSecret } from "./engine/secret-guard.js";
import {
  assertRequireAboutDeclared,
  assertStrictAboutResolved,
  buildWriteEcho,
  formatCreateObjectHint,
  resolveEffectiveWriteAbout,
  resolveWriteTargetRealm,
  validateDefaultAboutHint,
  writeEverydayConclusion,
} from "./engine/surface-write.js";
import { UNFILED_RECORD_KINDS_SET } from "./engine/unfiled.js";
import { buildWriteRecordPayload } from "./engine/content-hash.js";
import {
  isRuleAsset,
  isRuleSubtypeMethodology,
  ruleSubtypeToExtKind,
} from "./rule-semantics.js";
import { validateStrictOccurredAt } from "./query/params.js";
import { computeRuleBudgetForRealm } from "./engine/object-rules.js";
import {
  assertCookieRulePreviewCommitGuard,
  assertValidRuleWriteContent,
  parseOptionalRuleSubtype,
} from "./engine/rule-validation.js";
import { ChangeWakeBus, MindPump } from "./server/pump.js";
import { getActorPulseVisibility } from "./server/pulse.js";
import {
  createAuthToken,
  isPrincipalTokenActive,
  toPublicToken,
  updateAuthToken,
} from "./server/tokens.js";
import {
  validateWorkBindingConfig,
  type WorkBindingRecord,
} from "./work/provider.js";
import {
  resolveWorkBindingForRealm,
  WorkProviderRegistry,
  type SafeListReadyResult,
  type SafeResolveResult,
} from "./work/registry.js";
import type {
  MindSurface,
  SurfaceAddRuleCommitInput,
  SurfaceAddRuleInput,
  SurfaceAddRulePreviewInput,
  SurfaceAddRuleResult,
  SurfaceApproveRuleInput,
  SurfaceChangesParams,
  SurfaceCreateObjectInput,
  SurfaceCreateRealmInput,
  SurfaceCreateUploadTicketInput,
  SurfaceUpdateRealmInput,
  SurfaceCreateTokenInput,
  SurfaceCreateTokenResult,
  SurfaceDeleteObjectInput,
  SurfaceGrepParams,
  SurfaceLinkObjectInput,
  SurfaceLsParams,
  SurfaceMountRealmInput,
  SurfaceMoveInput,
  SurfaceMoveObjectInput,
  SurfaceRawAddInput,
  SurfaceRedactInput,
  SurfaceRejectRuleCommitInput,
  SurfaceRejectRuleInput,
  SurfaceRejectRulePreviewInput,
  SurfaceRejectRuleResult,
  SurfaceSearchParams,
  SurfaceSetObjectScopeInput,
  SurfaceSetObjectStateInput,
  SurfaceSettleInput,
  SurfaceShowParams,
  SurfaceTreeParams,
  SurfaceUnlinkObjectInput,
  SurfaceUpdateObjectAliasesInput,
  SurfaceUpdateTokenInput,
  SurfaceWriteInput,
  SurfaceWriteResult,
} from "./surface.js";
import {
  MindError,
  type AccessScope,
  type AddRuleResult,
  type ApproveRuleResult,
  type AttachmentDownloadTicket,
  type AuthTokenPublic,
  type ChangeLogEntry,
  type ChangesResult,
  type CreateObjectResult,
  type Distillation,
  type EntryGovernanceActions,
  type GrepResult,
  type ImportBatchInput,
  type ImportBatchResult,
  type LedgerRecord,
  type LinkObjectResult,
  type LsResult,
  type MindObject,
  type MoveEntriesResult,
  type ObjectAliasUpdateResult,
  type ObjectScopeSetResult,
  type ObjectStateSetResult,
  type Organization,
  type Principal,
  type Realm,
  type RealmArchiveResult,
  type RealmMount,
  type RealmUnarchiveResult,
  type RedactResult,
  type RejectRulePreviewResult,
  type RejectRuleResult,
  type RuleAddPreviewResult,
  type RuleBindingMode,
  type RuleScope,
  type SeabedEntry,
  type SearchResult,
  type Sensitivity,
  type ShowResult,
  type ShowSupersedeChainResult,
  type TokenWriteScope,
  type TreeResult,
  type UploadTicketResult,
  type VerifyImportInput,
  type VerifyImportResult,
  type WhoamiResult,
} from "./types.js";

export interface LocalMindSurfaceOptions {
  engine: MindEngine;
  principal: Principal;
  /** Optional shared ChangeWakeBus (owned by `meru-mind serve`) */
  wakeBus?: ChangeWakeBus;
  /** Optional WorkProviderRegistry (defaults to official Linear + GitHub static registry) */
  workRegistry?: WorkProviderRegistry;
  /** Optional untrusted workspace hint (.meru-mind-realm); intersected with principal scope */
  defaultWorkspaceHint?: string | null;
  /** Optional store descriptor shown in whoami (defaults to engine.homeDir) */
  storeDescriptor?: { path: string; localOnly: boolean };
  /** Whether close() closes the underlying MindEngine (default: false when engine is shared by server) */
  ownsEngine?: boolean;
  /** Whether isolated HTML/SVG preview sandboxing is permitted for this deployment (default: false, fail-closed) */
  sandboxAllowed?: boolean;
  /** Whether bounded same-origin Markdown preview is permitted for this deployment (default: false, fail-closed) */
  markdownPreviewAllowed?: boolean;
  /** Whether official built-in Studio browser Cookie sessions may perform preview -> commit rule governance (default: false, fail-closed) */
  cookieRuleGovernanceAllowed?: boolean;
}

const ATTACHMENT_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const lastAttachmentSweepByDb = new WeakMap<DbPort, number>();

/**
 * Records that DB-driven lazy attachment sweeping ran at `nowMs` for this DB instance
 * so subsequent `createUploadTicket` calls throttle sweeps to at most once per hour (zero timers).
 */
export function markAttachmentsSwept(db: DbPort, nowMs: number = Date.now()): void {
  lastAttachmentSweepByDb.set(db, nowMs);
}

/**
 * Post-commit attachment storage purge shared by `LocalMindSurface.redact` and direct CLI `redact`.
 * Strips internal `storageKey`s from the returned `RedactResult` and records any failed purge
 * under `residualLocations` as `attachment:<attId>`.
 */
export async function finalizeRedactedAttachments(
  engine: Pick<MindEngine, "db" | "attachmentStorage">,
  res: RedactResult,
): Promise<RedactResult> {
  const pending = res.pendingDeleteAttachmentKeys ?? [];
  let residualLocations = res.residualLocations;
  if (pending.length > 0) {
    const purgedAt = new Date().toISOString();
    const extraResiduals: string[] = [];
    for (const item of pending) {
      const deleted = await engine.attachmentStorage
        .delete(item.storageKey)
        .catch(() => false);
      if (deleted) {
        engine.db.markEntryBlobPurged(item.attId, purgedAt);
      } else {
        extraResiduals.push(`attachment:${item.attId}`);
      }
    }
    if (extraResiduals.length > 0) {
      residualLocations = Array.from(
        new Set([...residualLocations, ...extraResiduals]),
      ).sort();
    }
  }
  const { pendingDeleteAttachmentKeys: _internalKeys, ...publicRes } = res;
  return {
    ...publicRes,
    residualLocations,
  };
}

/**
 * Single authoritative org-root human admin predicate (v0.8.2 C8).
 * Reuses the exact security predicate of `assertOrgRootHuman`:
 * - `principal.authKind !== "cookie"` (browser Cookie sessions are ALWAYS `false`)
 * - `principal.actor.kind === "human"` (agents/systems are ALWAYS `false`)
 * - `principal.boundRealmId === root.id` (`viewer.parentId === null`; fail-closed if root is missing)
 * - Actor record exists in DB with `role === "admin"` and is not disabled
 */
export function isOrgRootHumanAdmin(
  db: DbPort,
  principal: Pick<Principal, "orgId" | "actor" | "boundRealmId" | "authKind">,
): boolean {
  if (principal.authKind === "cookie") return false;
  if (principal.actor.kind !== "human") return false;
  const root = db.getRealmByPath(principal.orgId, "/");
  if (!root || principal.boundRealmId !== root.id) return false;
  if (db.isActorDisabled(principal.orgId, principal.actor.id)) return false;
  const actorRec = db.getActor(principal.orgId, principal.actor.id);
  return Boolean(actorRec && actorRec.role === "admin");
}

/**
 * Single authoritative org-root human rule-governance admin predicate (v0.9.11).
 * Orthogonal to `isOrgRootHumanAdmin`: grants ONLY rule governance on strict descendants
 * (never object/realm/token/admin mutations). Always reads live DB actor row (never cached Cookie role).
 */
export function isOrgRootHumanRuleAdmin(
  db: DbPort,
  principal: Pick<Principal, "orgId" | "actor" | "boundRealmId" | "authKind">,
  cookieRuleGovernanceAllowed = false,
): boolean {
  if (principal.authKind === "cookie" && !cookieRuleGovernanceAllowed) {
    return false;
  }
  if (principal.actor.kind !== "human") return false;
  const root = db.getRealmByPath(principal.orgId, "/");
  if (!root || root.parentId !== null || principal.boundRealmId !== root.id) {
    return false;
  }
  if (db.isActorDisabled(principal.orgId, principal.actor.id)) return false;
  const actorRec = db.getActor(principal.orgId, principal.actor.id);
  return Boolean(actorRec && actorRec.role === "admin");
}

/**
 * Local in-process implementation of `MindSurface`.
 * Single authoritative policy choke point used by local CLI, stdio MCP, HTTP REST, and Streamable HTTP MCP.
 */
export class LocalMindSurface implements MindSurface {
  readonly mode = "local" as const;
  readonly principal: Principal;

  private readonly engine: MindEngine;
  private readonly wakeBus: ChangeWakeBus;
  private readonly workRegistry: WorkProviderRegistry;
  private readonly ownsWakeBusSubscription: (() => void) | null;
  private readonly ownsEngine: boolean;
  private readonly sandboxAllowed: boolean;
  private readonly markdownPreviewAllowed: boolean;
  private readonly cookieRuleGovernanceAllowed: boolean;
  private readonly defaultWorkspaceHint: string | null;
  private readonly storeDescriptor: { path: string; localOnly: boolean };
  private lastReadSeq = 0;

  constructor(options: LocalMindSurfaceOptions) {
    this.engine = options.engine;
    this.principal = options.principal;
    this.workRegistry =
      options.workRegistry ?? WorkProviderRegistry.createDefault();
    this.ownsEngine = options.ownsEngine ?? false;
    this.sandboxAllowed = Boolean(options.sandboxAllowed);
    this.markdownPreviewAllowed = Boolean(options.markdownPreviewAllowed);
    this.cookieRuleGovernanceAllowed = Boolean(
      options.cookieRuleGovernanceAllowed,
    );
    this.defaultWorkspaceHint = options.defaultWorkspaceHint ?? null;
    this.storeDescriptor = options.storeDescriptor ?? {
      path: options.engine.homeDir,
      localOnly: true,
    };

    if (options.wakeBus) {
      this.wakeBus = options.wakeBus;
      this.ownsWakeBusSubscription = null;
    } else {
      this.wakeBus = new ChangeWakeBus();
      this.ownsWakeBusSubscription = this.engine.db.onChangeCommitted((events) =>
        this.wakeBus.notifyEvents(events),
      );
    }
  }

  private assertActivePrincipal(): void {
    if (!isPrincipalTokenActive(this.engine.db, this.principal)) {
      throw new MindError("ACCESS_DENIED", "Authentication token has been revoked");
    }
  }

  /**
   * Enforces Fable's v0.4 weakened browser Cookie boundary right at the surface choke point:
   * Cookie sessions may ONLY read and run reversible operations (inbox triage / write / pulse).
   * Irreversible or scope-widening mutations strictly return 403 (`ACCESS_DENIED`) with a copyable CLI command.
   */
  private assertNotWeakenedCookie(actionName: string, cliCommand: string): void {
    if (this.principal.authKind === "cookie") {
      throw new MindError(
        "ACCESS_DENIED",
        `"${actionName}" is not allowed from a browser Cookie session (read + reversible actions only). Run this operation with a CLI Bearer token instead.`,
        {
          reason: "cookie_session_restricted",
          try: cliCommand,
        },
      );
    }
  }

  private assertHuman(actionName: string, cliCommand: string): void {
    this.assertActivePrincipal();
    if (this.principal.actor.kind !== "human") {
      throw new MindError(
        "ACCESS_DENIED",
        `Only human actors can ${actionName} (actor "${this.principal.actor.id}" is "${this.principal.actor.kind}").`,
        { try: cliCommand },
      );
    }
  }

  private assertCookieRuleGovernancePrecheck(cliCommand: string): void {
    if (this.principal.authKind !== "cookie") return;
    if (!this.cookieRuleGovernanceAllowed) {
      throw new MindError(
        "ACCESS_DENIED",
        "Rule governance is disabled for browser Cookie sessions on this server.",
        {
          reason: "cookie_session_restricted",
          try: cliCommand,
        },
      );
    }
    if (
      this.principal.actor.kind !== "human" ||
      this.engine.db.isActorDisabled(
        this.principal.orgId,
        this.principal.actor.id,
      )
    ) {
      throw new MindError(
        "ACCESS_DENIED",
        "Active human actor is required for browser Studio rule governance.",
        { reason: "rule_admin_required", try: cliCommand },
      );
    }
    const actorRec = this.engine.db.getActor(
      this.principal.orgId,
      this.principal.actor.id,
    );
    if (!actorRec) {
      throw new MindError(
        "ACCESS_DENIED",
        "Active human actor record is required for browser Studio rule governance.",
        { reason: "rule_admin_required", try: cliCommand },
      );
    }
  }

  private assertCookieRuleGovernancePolicy(
    principal: Principal,
    targetRealm: Realm,
    viewerRealm: Realm,
    cliCommand?: string,
  ): void {
    if (principal.authKind !== "cookie") return;
    if (!this.cookieRuleGovernanceAllowed) {
      throw new MindError(
        "ACCESS_DENIED",
        "Rule governance is disabled for browser Cookie sessions on this server.",
        {
          reason: "cookie_session_restricted",
          ...(cliCommand ? { try: cliCommand } : {}),
        },
      );
    }
    if (
      principal.actor.kind !== "human" ||
      this.engine.db.isActorDisabled(principal.orgId, principal.actor.id)
    ) {
      throw new MindError(
        "ACCESS_DENIED",
        "Active human actor is required for browser Studio rule governance.",
        {
          reason: "rule_admin_required",
          ...(cliCommand ? { try: cliCommand } : {}),
        },
      );
    }
    const actorRec = this.engine.db.getActor(
      principal.orgId,
      principal.actor.id,
    );
    if (!actorRec) {
      throw new MindError(
        "ACCESS_DENIED",
        "Active human actor record is required for browser Studio rule governance.",
        {
          reason: "rule_admin_required",
          ...(cliCommand ? { try: cliCommand } : {}),
        },
      );
    }
    if (targetRealm.parentId === null || targetRealm.id !== viewerRealm.id) {
      if (actorRec.role !== "admin") {
        throw new MindError(
          "ACCESS_DENIED",
          "Root or cross-realm rule governance from Studio requires an active admin role.",
          {
            reason: "rule_admin_required",
            ...(cliCommand ? { try: cliCommand } : {}),
          },
        );
      }
    }
  }

  private isOrgRootHumanRuleAdmin(): boolean {
    return isOrgRootHumanRuleAdmin(
      this.engine.db,
      this.principal,
      this.cookieRuleGovernanceAllowed,
    );
  }

  private resolveScopeContext(includeDescendantSeabed = false): {
    org: Organization;
    realms: Realm[];
    mounts: RealmMount[];
    scope: AccessScope;
  } {
    this.assertActivePrincipal();
    const org = this.engine.db.getOrg(this.principal.orgId);
    if (!org) {
      throw new MindError(
        "NOT_FOUND",
        `Organization not found: ${this.principal.orgId}`,
      );
    }
    const realms = this.engine.db.listRealms();
    const mounts = this.engine.db.listMounts();
    const scope = resolveAccessScope({
      realms,
      mounts,
      viewerRealmId: this.principal.boundRealmId,
      orgPolicy: org.policy,
      includeDescendantSeabed,
    });
    return { org, realms, mounts, scope };
  }

  private updateLastReadSeq(scope: AccessScope): void {
    const seq = this.engine.db.getLatestVisibleChangeLogSeq({
      orgId: this.principal.orgId,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      driveRealmIds: scope.readableDriveIds,
      includeSecret: false,
    });
    if (seq > this.lastReadSeq) {
      this.lastReadSeq = seq;
    }
  }

  private effectiveWriteScope(): TokenWriteScope {
    return resolveEffectiveWriteScope(this.principal);
  }

  private isOrgRootPrincipal(realms: Realm[]): boolean {
    const root = realms.find(
      (r) =>
        r.orgId === this.principal.orgId &&
        r.parentId === null &&
        r.path === "/",
    );
    return Boolean(root && this.principal.boundRealmId === root.id);
  }

  private resolveObjectIdForSurface(
    rawRef: string,
    ctx: { org: Organization; realms: Realm[]; mounts: RealmMount[]; scope: AccessScope },
  ): string {
    const parsed = parseRefSyntax(rawRef);
    if (parsed.kind !== "object") {
      throw new MindError(
        "INVALID_REF",
        `Expected object reference (<kind>:<name>, /<realm>/<kind>:<name>, or obj_...), got "${rawRef}"`,
        { try: "meru-mind ls --only objects" },
      );
    }
    const vis = createVisibilityHelpers({
      db: this.engine.db,
      realms: ctx.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      scope: ctx.scope,
    });
    const resolved = resolveUnifiedObjectRead({
      db: this.engine.db,
      realms: ctx.realms,
      orgId: ctx.org.id,
      parsed,
      scope: ctx.scope,
      vis,
      verb: "show",
    });
    if (!resolved.object) {
      throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND, {
        try: formatCreateObjectHint(resolved.objectKind, resolved.objectName),
      });
    }
    return resolved.object.id;
  }

  async whoami(): Promise<WhoamiResult> {
    const ctx = this.resolveScopeContext(false);
    const res = this.engine.sea.whoami({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      boundSource: this.principal.boundSource,
      writeScope: this.effectiveWriteScope(),
      storePath: this.storeDescriptor.path,
      scopeCeiling: ctx.scope,
    });
    if (res.latestSeq > this.lastReadSeq) {
      this.lastReadSeq = res.latestSeq;
    }
    const pulseVisibility =
      this.principal.actor.kind === "human"
        ? getActorPulseVisibility(
            this.engine.db,
            this.principal.orgId,
            this.principal.actor.id,
          )
        : "scoped";
    const boundRealm = ctx.realms.find(
      (r) => r.id === this.principal.boundRealmId && r.orgId === ctx.org.id,
    );
    let canWriteRules: boolean;
    let ruleScope: RuleScope;
    if (this.principal.authKind === "cookie") {
      const liveActorRec =
        this.principal.actor.kind === "human" &&
        !this.engine.db.isActorDisabled(ctx.org.id, this.principal.actor.id)
          ? this.engine.db.getActor(ctx.org.id, this.principal.actor.id)
          : null;
      if (!this.cookieRuleGovernanceAllowed || !liveActorRec || !boundRealm) {
        canWriteRules = false;
        ruleScope = "none";
      } else if (
        liveActorRec.role === "admin" &&
        (boundRealm.parentId === null || ctx.org.policy === "open")
      ) {
        canWriteRules = true;
        ruleScope = "org";
      } else if (boundRealm.parentId !== null) {
        canWriteRules = true;
        ruleScope = "self";
      } else {
        canWriteRules = false;
        ruleScope = "none";
      }
    } else {
      canWriteRules = this.principal.actor.kind === "human";
      if (!canWriteRules) {
        ruleScope = "none";
      } else if (ctx.org.policy === "open" || this.isOrgRootHumanRuleAdmin()) {
        ruleScope = "org";
      } else {
        ruleScope = "self";
      }
    }
    return {
      ...res,
      store: {
        path: this.storeDescriptor.path,
        localOnly: this.storeDescriptor.localOnly,
      },
      write: {
        ...res.write,
        canWriteRules,
        ruleScope,
        canRedact:
          this.principal.actor.kind === "human" &&
          this.principal.authKind !== "cookie",
      },
      ...(this.principal.noPulse ? { noPulse: true } : {}),
      ...(pulseVisibility === "private" ? { pulseVisibility: "private" as const } : {}),
      ...(this.principal.strictAbout ? { strictAbout: true } : {}),
      ...(this.principal.requireAbout ? { requireAbout: true } : {}),
    };
  }

  async tree(params?: SurfaceTreeParams): Promise<TreeResult> {
    const ctx = this.resolveScopeContext(false);
    const res = this.engine.sea.tree({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      target: params?.ref,
      depth: params?.depth,
      includeObjects: params?.includeObjects,
      limit: params?.limit,
      scopeCeiling: ctx.scope,
    });
    this.updateLastReadSeq(ctx.scope);
    return res;
  }

  async ls(params?: SurfaceLsParams): Promise<LsResult> {
    const includeDescendantSeabed = Boolean(params?.includeDescendantSeabed);
    const ctx = this.resolveScopeContext(includeDescendantSeabed);
    const res = await this.engine.sea.ls({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      ref: params?.ref,
      only: params?.only,
      mode: params?.mode,
      includeImported: params?.includeImported,
      declaredNone: params?.declaredNone,
      kind: params?.kind,
      about: params?.about,
      since: params?.since,
      until: params?.until,
      history: params?.history,
      includeDescendantSeabed,
      limit: params?.limit,
      cursor: params?.cursor,
      scopeCeiling: ctx.scope,
    });
    this.updateLastReadSeq(ctx.scope);
    return res;
  }

  async show(params: SurfaceShowParams): Promise<ShowResult> {
    const trimmedRef = params.ref.trim();
    const isExactSeaOrAtt =
      trimmedRef.startsWith("sea_") || trimmedRef.startsWith("att_");
    const ceilingIncludeDescendantSeabed = isExactSeaOrAtt
      ? (params.includeDescendantSeabed ?? true)
      : (params.includeDescendantSeabed ?? false);
    const ctx = this.resolveScopeContext(ceilingIncludeDescendantSeabed);
    const effectiveScopeCeiling = params.scopeCeiling
      ? intersectAccessScopes(ctx.scope, params.scopeCeiling)
      : ctx.scope;
    let effectiveDiveScopeCeiling: AccessScope | undefined;
    if (!ceilingIncludeDescendantSeabed) {
      let diveCeiling = this.resolveScopeContext(true).scope;
      if (params.diveScopeCeiling) {
        diveCeiling = intersectAccessScopes(
          diveCeiling,
          params.diveScopeCeiling,
        );
      } else if (params.scopeCeiling) {
        diveCeiling = intersectAccessScopes(diveCeiling, params.scopeCeiling);
      }
      effectiveDiveScopeCeiling = diveCeiling;
    }
    const res = await this.engine.sea.show({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      ref: params.ref,
      with: params.with,
      around: params.around,
      cursor: params.cursor,
      chars: params.chars,
      full: params.full,
      history: params.history,
      context: params.context,
      includeDescendantSeabed: params.includeDescendantSeabed,
      includeStaleNarrative: params.includeStaleNarrative,
      scopeCeiling: effectiveScopeCeiling,
      ...(effectiveDiveScopeCeiling
        ? { diveScopeCeiling: effectiveDiveScopeCeiling }
        : {}),
      sandboxAllowed: this.sandboxAllowed,
      markdownPreviewAllowed: this.markdownPreviewAllowed,
    });
    this.updateLastReadSeq(effectiveScopeCeiling);
    if (res.refType === "entry" && res.entry.kind === "record") {
      const actions = this.computeEntryGovernanceActions(
        res.entry.record.id,
        ctx,
        effectiveScopeCeiling,
      );
      if (actions) {
        return { ...res, actions };
      }
    }
    return res;
  }

  private computeEntryGovernanceActions(
    recordId: string,
    ctx: {
      org: Organization;
      realms: Realm[];
      mounts: RealmMount[];
      scope: AccessScope;
    },
    effectiveScope: AccessScope,
  ): EntryGovernanceActions | undefined {
    if (this.principal.actor.kind !== "human") return undefined;
    if (this.engine.db.isActorDisabled(ctx.org.id, this.principal.actor.id)) {
      return undefined;
    }
    const rawRec = this.engine.db.getRecord(recordId);
    if (
      !rawRec ||
      rawRec.orgId !== ctx.org.id ||
      rawRec.status !== "active" ||
      rawRec.redactedAt !== null ||
      rawRec.supersededById !== null ||
      rawRec.sensitivity === "secret"
    ) {
      return undefined;
    }
    const entryRealm = ctx.realms.find(
      (r) => r.id === rawRec.realmId && r.orgId === ctx.org.id,
    );
    const viewerRealm = ctx.realms.find(
      (r) => r.id === this.principal.boundRealmId && r.orgId === ctx.org.id,
    );
    if (!entryRealm || !viewerRealm) return undefined;
    if (isRealmEffectivelyArchived(ctx.realms, entryRealm.id)) {
      return undefined;
    }
    if (this.principal.authKind === "cookie") {
      if (!this.cookieRuleGovernanceAllowed) return undefined;
      const liveActorRec = this.engine.db.getActor(
        ctx.org.id,
        this.principal.actor.id,
      );
      if (!liveActorRec) return undefined;
      if (
        (entryRealm.parentId === null || entryRealm.id !== viewerRealm.id) &&
        liveActorRec.role !== "admin"
      ) {
        return undefined;
      }
    }
    const orgRuleAdmin = this.isOrgRootHumanRuleAdmin();
    const ruleWriteAccess = resolveRuleGovernanceWriteAccess({
      realms: ctx.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      targetRealmId: entryRealm.id,
      orgPolicy: ctx.org.policy,
      writeScope: this.effectiveWriteScope(),
      orgRuleAdmin,
    });
    if (ruleWriteAccess !== "write") return undefined;

    const readableLedgerSet = new Set(effectiveScope.readableLedgerIds);
    const vis = createVisibilityHelpers({
      db: this.engine.db,
      realms: ctx.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      scope: effectiveScope,
    });
    const canSeeAllEntryBindings = (): boolean => {
      const rawObjIds = this.engine.db.listObjectIdsForEntry(
        rawRec.id,
        rawRec.orgId,
      );
      for (const oid of rawObjIds) {
        const obj = this.engine.db.getObject(oid);
        if (
          !obj ||
          obj.orgId !== rawRec.orgId ||
          !readableLedgerSet.has(obj.realmId)
        ) {
          return false;
        }
      }
      if (rawRec.thingId) {
        const thingRec = this.engine.db.getRecord(rawRec.thingId);
        if (
          !thingRec ||
          thingRec.orgId !== rawRec.orgId ||
          !vis.canSeeRecord(thingRec)
        ) {
          return false;
        }
      }
      return true;
    };

    const actions: EntryGovernanceActions = {};
    if (isRuleAsset(rawRec)) {
      if (canSeeAllEntryBindings()) {
        actions.reviseRule = true;
      }
    } else if (rawRec.kind === "proposal") {
      const legacySettled =
        this.engine.db.findLegacySettlingHumanVerdictForProposal(
          rawRec.realmId,
          rawRec.id,
        );
      if (!legacySettled && canSeeAllEntryBindings()) {
        actions.reviewRuleProposal = true;
      }
    } else if (rawRec.kind === "decision") {
      actions.promoteDecisionToRule = true;
    }
    return Object.keys(actions).length > 0 ? actions : undefined;
  }

  private isSameAccessScope(a: AccessScope, b: AccessScope): boolean {
    if (a.orgId !== b.orgId || a.policy !== b.policy) return false;
    if (
      a.readableLedgerIds.length !== b.readableLedgerIds.length ||
      a.readableSeabedIds.length !== b.readableSeabedIds.length ||
      a.readableDriveIds.length !== b.readableDriveIds.length
    ) {
      return false;
    }
    const ledgerSet = new Set(a.readableLedgerIds);
    for (const id of b.readableLedgerIds) {
      if (!ledgerSet.has(id)) return false;
    }
    const seabedSet = new Set(a.readableSeabedIds);
    for (const id of b.readableSeabedIds) {
      if (!seabedSet.has(id)) return false;
    }
    const driveSet = new Set(a.readableDriveIds);
    for (const id of b.readableDriveIds) {
      if (!driveSet.has(id)) return false;
    }
    return true;
  }

  async search(params: SurfaceSearchParams): Promise<SearchResult> {
    const effectiveIncludeDescendantSeabed =
      params.includeDescendantSeabed ?? true;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (params.signal?.aborted) {
        throw new MindError("UNAVAILABLE", "Search cancelled", {
          reason: "aborted",
        });
      }
      const ctx = this.resolveScopeContext(effectiveIncludeDescendantSeabed);
      const res = await this.engine.sea.search({
        actor: this.principal.actor,
        viewerRealmId: this.principal.boundRealmId,
        query: params.query,
        in: params.in,
        about: params.about,
        kind: params.kind,
        since: params.since,
        until: params.until,
        sort: params.sort,
        history: params.history,
        includeDescendantSeabed: params.includeDescendantSeabed,
        limit: params.limit,
        cursor: params.cursor,
        signal: params.signal,
        scopeCeiling: ctx.scope,
      });
      if (params.signal?.aborted) {
        throw new MindError("UNAVAILABLE", "Search cancelled", {
          reason: "aborted",
        });
      }
      // Revalidate principal & live read scope after async embedding/search work
      // (prevents returning data projected under a revoked token or narrowed scope).
      this.assertActivePrincipal();
      const afterCtx = this.resolveScopeContext(
        effectiveIncludeDescendantSeabed,
      );
      if (this.isSameAccessScope(ctx.scope, afterCtx.scope)) {
        this.updateLastReadSeq(afterCtx.scope);
        return res;
      }
      if (params.cursor) {
        throw new MindError(
          "CONFLICT",
          `Cursor "${params.cursor}" is stale because the underlying index or visibility changed`,
          {
            reason: "cursor_stale",
            try: "Restart from page 1 without --cursor",
          },
        );
      }
    }
    throw new MindError(
      "CONFLICT",
      "Search visibility scope changed concurrently during read; please retry",
      { reason: "cursor_stale" },
    );
  }

  async grep(params: SurfaceGrepParams): Promise<GrepResult> {
    const effectiveIncludeDescendantSeabed =
      params.includeDescendantSeabed ?? true;
    // Share a single Page-1 retry budget (max 1 retry = 2 total scans) across
    // LocalMindSurface and SeaEngine while always re-verifying principal & scope before returning.
    const driftRetryState = { retriesUsed: 0, maxRetries: 1 };
    while (true) {
      if (params.signal?.aborted) {
        throw new MindError("UNAVAILABLE", "Grep cancelled", {
          reason: "aborted",
        });
      }
      let activeScope = this.resolveScopeContext(
        effectiveIncludeDescendantSeabed,
      ).scope;
      const res = await this.engine.sea.grep({
        actor: this.principal.actor,
        viewerRealmId: this.principal.boundRealmId,
        pattern: params.pattern,
        in: params.in,
        about: params.about,
        kind: params.kind,
        since: params.since,
        until: params.until,
        sort: params.sort,
        history: params.history,
        includeDescendantSeabed: params.includeDescendantSeabed,
        caseSensitive: params.caseSensitive,
        caseSensitiveExplicit: params.caseSensitiveExplicit,
        literal: params.literal,
        context: params.context,
        limit: params.limit,
        cursor: params.cursor,
        signal: params.signal,
        scopeCeiling: activeScope,
        driftRetryState,
        refreshScopeForRetry: () => {
          this.assertActivePrincipal();
          activeScope = this.resolveScopeContext(
            effectiveIncludeDescendantSeabed,
          ).scope;
          return activeScope;
        },
      });
      // Revalidate principal & live read scope after async yields (prevents returning data
      // projected under a revoked token or narrowed scope).
      this.assertActivePrincipal();
      const afterCtx = this.resolveScopeContext(
        effectiveIncludeDescendantSeabed,
      );
      if (this.isSameAccessScope(activeScope, afterCtx.scope)) {
        this.updateLastReadSeq(afterCtx.scope);
        return res;
      }
      if (params.cursor) {
        throw new MindError(
          "CONFLICT",
          `Cursor "${params.cursor}" is stale because the underlying index or visibility changed`,
          {
            reason: "cursor_stale",
            try: "Restart from page 1 without --cursor",
          },
        );
      }
      if (driftRetryState.retriesUsed >= driftRetryState.maxRetries) {
        break;
      }
      driftRetryState.retriesUsed += 1;
    }
    throw new MindError(
      "CONFLICT",
      "Grep visibility scope changed concurrently during read; please retry",
      { reason: "cursor_stale" },
    );
  }

  async changes(params?: SurfaceChangesParams): Promise<ChangesResult> {
    this.assertActivePrincipal();
    const pump = new MindPump(this.engine.db, this.wakeBus, this.principal);
    const pollRes = await pump.poll({
      sinceSeq: params?.sinceSeq ?? 0,
      generation: params?.generation,
      limit: params?.limit ?? 50,
      realmRef: params?.in,
      about: params?.about,
      includeDescendantSeabed: params?.includeDescendantSeabed,
      waitSeconds: params?.waitSeconds ?? 0,
      signal: params?.signal,
    });
    if (pollRes.latestSeq > this.lastReadSeq) {
      this.lastReadSeq = pollRes.latestSeq;
    }
    const entries: ChangeLogEntry[] = pollRes.frames.map((f) => ({
      seq: f.seq,
      generation: f.generation,
      orgId: this.principal.orgId,
      realmId: f.realmId,
      entityType: f.entityType,
      entityId: f.entityId,
      op: f.op,
      assetClass: f.assetClass,
      actorId: f.actorId,
      createdAt: f.createdAt,
    }));
    return {
      generation: pollRes.generation,
      sinceSeq: pollRes.sinceSeq,
      latestSeq: pollRes.latestSeq,
      topologyVersion: pollRes.topologyVersion,
      ...(pollRes.resetRequired ? { resetRequired: true } : {}),
      entries,
    };
  }

  async write(params: SurfaceWriteInput): Promise<SurfaceWriteResult> {
    const ctx = this.resolveScopeContext(false);
    const isExplicitlyBound =
      ctx.org.policy === "tree" ||
      (this.principal.boundSource !== "open-default:/" &&
        this.principal.boundSource !== "token-root:/");

    // Workspace marker hint is strictly untrusted: resolveWriteTargetRealm only accepts it in open mode
    // and we intersect against principal scope so it can never escape a tree boundary.
    const rawHint =
      params.workspaceHint !== undefined
        ? params.workspaceHint
        : this.defaultWorkspaceHint;
    let validatedHint: string | null = null;
    if (rawHint && rawHint.trim()) {
      try {
        const candidate = resolveVisibleRealm({
          realms: ctx.realms,
          orgId: ctx.org.id,
          ref: rawHint.trim(),
          scope: ctx.scope,
        });
        validatedHint = candidate.path;
      } catch {
        // Untrusted workspace hint outside visible scope is ignored (or rejected if tree mode)
        validatedHint = null;
      }
    }

    let preferredRealmId = this.principal.boundRealmId;
    let explicitInRealm: ExplicitInRealm | null = null;
    if (params.in?.trim()) {
      let resolvedIn: Realm | null = null;
      try {
        resolvedIn = resolveVisibleRealm({
          realms: ctx.realms,
          orgId: ctx.org.id,
          ref: params.in.trim(),
          scope: ctx.scope,
        });
      } catch {
        resolvedIn = null;
      }
      if (resolvedIn) {
        assertWritePermission({
          realms: ctx.realms,
          mounts: ctx.mounts,
          actor: this.principal.actor,
          viewerRealmId: this.principal.boundRealmId,
          targetRealmId: resolvedIn.id,
          assetKind: "ledger",
          orgPolicy: ctx.org.policy,
          writeScope: this.effectiveWriteScope(),
          category: "content",
        });
        preferredRealmId = resolvedIn.id;
        explicitInRealm = { id: resolvedIn.id, path: resolvedIn.path };
      }
    }

    // Validate idempotencyKey characters (no NUL bytes or lone surrogates) and occurredAt strictly AFTER
    // explicit `--in` write-permission check and BEFORE any repair hints or routing side effects.
    assertValidIdempotencyKeyChars(params.idempotencyKey);
    const validatedOccurredAt = validateStrictOccurredAt(params.occurredAt);

    // Strictly validate untrusted defaultAboutHint shape (S18); NEVER read process env/cwd here (S6).
    // Runs strictly AFTER explicit `--in` write-permission check so read-only mounts fail with `forbidden`
    // even when a default-about reference is ambiguous.
    const validatedDefaultAboutHint = validateDefaultAboutHint(
      params.defaultAboutHint,
    );
    const aboutRes = resolveEffectiveWriteAbout({
      db: this.engine.db,
      realms: ctx.realms,
      orgId: ctx.org.id,
      scope: ctx.scope,
      explicitAbout: params.about,
      defaultAboutHint: validatedDefaultAboutHint,
    });

    const allowAliasResolution = aboutRes.aboutSource === "explicit";
    // Token-level policy is a strict floor: client flags can tighten but never disable it.
    const effectiveStrictAbout =
      params.strictAbout === true || this.principal.strictAbout === true;
    const effectiveRequireAbout = this.principal.requireAbout === true;

    const retryStrictAbout: boolean | undefined =
      params.strictAbout === true
        ? true
        : params.strictAbout === false && this.principal.strictAbout !== true
          ? false
          : undefined;

    const writeRetryContext: WriteRetryContext = {
      command: "write",
      kind: params.kind,
      sensitivity: params.sensitivity,
      supersedes: params.supersedes,
      retires: params.retires,
      appliesWhen: params.appliesWhen,
      because: params.because,
      occurredAt: validatedOccurredAt,
      idempotencyKey: params.idempotencyKey?.trim() || undefined,
      strictAbout: retryStrictAbout,
      about: aboutRes.effectiveAbout,
    };

    // Pre-routing zero-side-effect `require_about` + `strict_about` validation (v0.8.2 C7 / v0.8.9):
    // MUST run strictly BEFORE resolveWriteTargetRealm (which can lazily create `/inbox` in open mode),
    // BEFORE idempotency checks, and BEFORE any DB or change_log write.
    assertRequireAboutDeclared({
      db: this.engine.db,
      realms: ctx.realms,
      mounts: ctx.mounts,
      scope: ctx.scope,
      orgId: ctx.org.id,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      kind: params.kind,
      aboutSource: aboutRes.aboutSource,
      requireAbout: effectiveRequireAbout,
      title: params.title,
      body: params.body,
      sensitivity: params.sensitivity,
      preferredRealmId,
      explicitInRealm,
      retryContext: writeRetryContext,
    });
    assertStrictAboutResolved({
      db: this.engine.db,
      realms: ctx.realms,
      mounts: ctx.mounts,
      scope: ctx.scope,
      orgId: ctx.org.id,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      about: aboutRes.effectiveAbout,
      allowAliasResolution,
      strictAbout: effectiveStrictAbout,
      explicitInRealm,
      retryContext: writeRetryContext,
    });

    const routed = resolveWriteTargetRealm({
      db: this.engine.db,
      ledger: this.engine.ledger,
      realms: ctx.realms,
      mounts: ctx.mounts,
      scope: ctx.scope,
      orgId: ctx.org.id,
      orgPolicy: ctx.org.policy,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      isExplicitlyBound,
      explicitIn: params.in,
      workspaceMarkerRef: validatedHint,
      about: aboutRes.effectiveAbout,
      allowAliasResolution,
      retryContext: writeRetryContext,
      deferArchiveCheck: true,
    });

    const refreshedScope =
      routed.realms !== ctx.realms
        ? resolveAccessScope({
            realms: routed.realms,
            mounts: ctx.mounts,
            viewerRealmId: this.principal.boundRealmId,
            orgPolicy: ctx.org.policy,
            includeDescendantSeabed: false,
          })
        : ctx.scope;

    const writeScope = this.effectiveWriteScope();
    assertWritePermission({
      realms: routed.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      targetRealmId: routed.realm.id,
      assetKind: "ledger",
      orgPolicy: ctx.org.policy,
      writeScope,
      category: "content",
    });

    // Collision hints (v0.3 + v0.5.4 + v0.7.0 L2): look back to the EARLIER of `baselineSeq` or 10 minutes ago
    // and route EVERY candidate frame through the single shared `filterVisibleChangeFrames` boundary
    // so secret entry_object/resource_tag frames, non-readable object refs, descendant seabed frames
    // without dive, and L5-filtered distillations can NEVER leak into `write` responses.
    const COLLISION_LOOKBACK_MS = 10 * 60_000;
    const baselineSeq =
      params.lastReadSeq !== undefined ? params.lastReadSeq : this.lastReadSeq;
    const lookbackIso = new Date(Date.now() - COLLISION_LOOKBACK_MS).toISOString();
    const recent = this.engine.db.listChangeLog({
      orgId: ctx.org.id,
      realmIds: [routed.realm.id],
      ...(baselineSeq > 0
        ? { sinceSeq: baselineSeq, sinceCreatedAt: lookbackIso, combineSinceWithOr: true }
        : { sinceCreatedAt: lookbackIso }),
      order: "desc",
      limit: 80,
      includeSecret: false,
    });
    const peerRawFrames = recent.entries.filter(
      (e) => e.actorId !== this.principal.actor.id,
    );
    const collisionVis = createVisibilityHelpers({
      db: this.engine.db,
      realms: routed.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      scope: refreshedScope,
    });
    const collisionHints: ChangeLogEntry[] = filterVisibleChangeFrames({
      db: this.engine.db,
      frames: peerRawFrames,
      vis: collisionVis,
      scope: refreshedScope,
      ledgerRealmIds: refreshedScope.readableLedgerIds.includes(routed.realm.id)
        ? [routed.realm.id]
        : [],
      seabedRealmIds: refreshedScope.readableSeabedIds.includes(routed.realm.id)
        ? [routed.realm.id]
        : [],
      driveRealmIds: refreshedScope.readableDriveIds.includes(routed.realm.id)
        ? [routed.realm.id]
        : [],
      includeOrgLevel: false,
      includeSecret: false,
      limit: 10,
    }).reverse();

    const effectiveKind = (params.kind ?? "finding").trim().toLowerCase();
    const aboutExplicitNone =
      aboutRes.aboutSource === "explicit_none" &&
      UNFILED_RECORD_KINDS_SET.has(effectiveKind);

    const record = await writeEverydayConclusion({
      db: this.engine.db,
      ledger: this.engine.ledger,
      realms: routed.realms,
      mounts: ctx.mounts,
      scope: refreshedScope,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      targetRealmId: routed.realm.id,
      writeScope,
      title: params.title,
      body: params.body,
      kind: params.kind,
      extKind: params.extKind,
      about: aboutRes.effectiveAbout,
      allowAliasResolution,
      strictAbout: effectiveStrictAbout,
      retryStrictAbout,
      explicitInRealm,
      aboutExplicitNone,
      supersedes: params.supersedes,
      retires: params.retires,
      appliesWhen: params.appliesWhen,
      because: params.because,
      occurredAt: validatedOccurredAt,
      originSessionId: params.originSessionId,
      sensitivity: params.sensitivity,
      explicitIdempotencyKey: params.idempotencyKey,
      attachments: params.attachments,
    });

    const retiredIds =
      params.retires && params.retires.length > 0
        ? this.engine.db.listRecordIdsRetiredBy(ctx.org.id, record.id)
        : [];

    const echo = await buildWriteEcho({
      db: this.engine.db,
      sea: this.engine.sea,
      realms: routed.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      scope: refreshedScope,
      newRecord: record,
      about: aboutRes.effectiveAbout,
      allowAliasResolution,
      retiredIds,
      writeScope,
      requireAbout: effectiveRequireAbout,
      strictAbout: effectiveStrictAbout,
    });

    const seqAfter = this.engine.db.getLatestVisibleChangeLogSeq({
      orgId: ctx.org.id,
      ledgerRealmIds: refreshedScope.readableLedgerIds,
      seabedRealmIds: refreshedScope.readableSeabedIds,
      driveRealmIds: refreshedScope.readableDriveIds,
      includeSecret: false,
    });
    if (seqAfter > this.lastReadSeq) {
      this.lastReadSeq = seqAfter;
    }

    return {
      record,
      realmPath: collisionVis.getSanitizedRealmPath(routed.realm.id),
      routedBy: routed.routedBy,
      aboutSource: aboutRes.aboutSource,
      ...(aboutRes.ignoredDefaultAbout.length > 0
        ? { ignoredDefaultAbout: aboutRes.ignoredDefaultAbout }
        : {}),
      ...(echo.relatedActive ? { relatedActive: echo.relatedActive } : {}),
      ...(echo.proposalHint ? { proposalHint: echo.proposalHint } : {}),
      ...(echo.openProposalsOnObject
        ? { openProposalsOnObject: echo.openProposalsOnObject }
        : {}),
      ...(retiredIds.length > 0 ? { retiredIds } : {}),
      ...(echo.boundRules ? { boundRules: echo.boundRules } : {}),
      ...(echo.applicableGuidance
        ? { applicableGuidance: echo.applicableGuidance }
        : {}),
      ...(echo.guidanceDigest !== undefined
        ? { guidanceDigest: echo.guidanceDigest }
        : {}),
      ...(echo.resolvedViaAlias
        ? { resolvedViaAlias: echo.resolvedViaAlias }
        : {}),
      ...(collisionHints.length > 0 ? { collisionHints } : {}),
      ...(echo.unfiled ? { unfiled: true } : {}),
      ...(echo.suggestedObjects
        ? { suggestedObjects: echo.suggestedObjects }
        : {}),
      ...(echo.suggestionsSkipped ? { suggestionsSkipped: true } : {}),
      ...(echo.createObjectHint
        ? { createObjectHint: echo.createObjectHint }
        : {}),
      ...(echo.unlinkedBodyMentions
        ? { unlinkedBodyMentions: echo.unlinkedBodyMentions }
        : {}),
    };
  }

  async rawAdd(params: SurfaceRawAddInput): Promise<SeabedEntry> {
    const ctx = this.resolveScopeContext(false);
    let explicitInRealm: ExplicitInRealm | null = null;
    if (params.in?.trim()) {
      let resolvedIn: Realm | null = null;
      try {
        resolvedIn = resolveVisibleRealm({
          realms: ctx.realms,
          orgId: ctx.org.id,
          ref: params.in.trim(),
          scope: ctx.scope,
        });
      } catch {
        resolvedIn = null;
      }
      if (resolvedIn) {
        assertWritePermission({
          realms: ctx.realms,
          mounts: ctx.mounts,
          actor: this.principal.actor,
          viewerRealmId: this.principal.boundRealmId,
          targetRealmId: resolvedIn.id,
          assetKind: "seabed",
          orgPolicy: ctx.org.policy,
          writeScope: this.effectiveWriteScope(),
          category: "content",
        });
        explicitInRealm = { id: resolvedIn.id, path: resolvedIn.path };
      }
    }
    if (params.idempotencyKey !== undefined && !params.idempotencyKey.trim()) {
      throw new MindError(
        "INVALID_INPUT",
        "idempotencyKey cannot be empty when provided",
      );
    }
    assertValidIdempotencyKeyChars(params.idempotencyKey);
    const validatedOccurredAt = validateStrictOccurredAt(params.occurredAt);

    const normalizedAttachments = validateAttachmentInputs(params.attachments);
    if (normalizedAttachments.length > 0 && params.sensitivity === "secret") {
      throw new MindError(
        "INVALID_INPUT",
        "Secret entries cannot accept file attachments",
      );
    }

    const text = (params.text ?? "").trim();
    if (!text && normalizedAttachments.length === 0) {
      throw new MindError("INVALID_INPUT", "Raw seabed text cannot be empty");
    }
    assertNoAccidentalSecret({
      texts: [text, ...normalizedAttachments.map((a) => a.caption)],
      sensitivity: params.sensitivity ?? "internal",
      surfaceHint:
        'Remove the credential value or re-run with --sensitivity secret',
    });

    if (
      params.about !== undefined &&
      (!Array.isArray(params.about) ||
        !params.about.every((item) => typeof item === "string"))
    ) {
      throw new MindError(
        "INVALID_INPUT",
        'Field "about" must be an array of strings',
      );
    }
    if (
      params.strictAbout !== undefined &&
      typeof params.strictAbout !== "boolean"
    ) {
      throw new MindError(
        "INVALID_INPUT",
        'Field "strictAbout" must be a boolean',
      );
    }

    // Only honor explicit `params.about` (trimmed, non-empty).
    // Never inherit `.meru-mind-about` / `MERU_MIND_DEFAULT_ABOUT`, and stay exempt from `require_about`.
    const explicitAbout = (params.about ?? [])
      .map((s) => s.trim())
      .filter(Boolean);

    // Token-level `strictAbout` is a strict floor: client flags can tighten but never disable it.
    const effectiveStrictAbout =
      params.strictAbout === true || this.principal.strictAbout === true;
    const retryStrictAbout: boolean | undefined =
      params.strictAbout === true
        ? true
        : params.strictAbout === false && this.principal.strictAbout !== true
          ? false
          : undefined;
    const rawRetryContext: WriteRetryContext = {
      command: "raw",
      kind: params.kind ?? "message",
      sensitivity: params.sensitivity,
      topicId: params.topicId?.trim() || undefined,
      sourceRef: params.sourceRef?.trim() || undefined,
      occurredAt: validatedOccurredAt,
      idempotencyKey: params.idempotencyKey?.trim() || undefined,
      strictAbout: retryStrictAbout,
      about: explicitAbout,
    };

    // Pre-routing zero-side-effect strict `--about` validation (runs strictly before resolveWriteTargetRealm
    // so rejected requests never lazily create `/inbox` in open mode).
    if (effectiveStrictAbout && explicitAbout.length > 0) {
      assertStrictAboutResolved({
        db: this.engine.db,
        realms: ctx.realms,
        mounts: ctx.mounts,
        scope: ctx.scope,
        orgId: ctx.org.id,
        actor: this.principal.actor,
        viewerRealmId: this.principal.boundRealmId,
        about: explicitAbout,
        allowAliasResolution: true,
        strictAbout: true,
        explicitInRealm,
        command: "raw",
        retryContext: rawRetryContext,
      });
    }

    const isExplicitlyBound =
      ctx.org.policy === "tree" ||
      (this.principal.boundSource !== "open-default:/" &&
        this.principal.boundSource !== "token-root:/");
    const routed = resolveWriteTargetRealm({
      db: this.engine.db,
      ledger: this.engine.ledger,
      realms: ctx.realms,
      mounts: ctx.mounts,
      scope: ctx.scope,
      orgId: ctx.org.id,
      orgPolicy: ctx.org.policy,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      isExplicitlyBound,
      explicitIn: params.in,
      workspaceMarkerRef: params.workspaceHint ?? this.defaultWorkspaceHint,
      about: explicitAbout,
      allowAliasResolution: true,
      retryContext: rawRetryContext,
      deferArchiveCheck: true,
    });

    const effectiveScope =
      routed.realms !== ctx.realms
        ? resolveAccessScope({
            realms: routed.realms,
            mounts: ctx.mounts,
            viewerRealmId: this.principal.boundRealmId,
            orgPolicy: ctx.org.policy,
            includeDescendantSeabed: false,
          })
        : ctx.scope;

    let objectIds: string[] | undefined;
    let resourceTags: string[] | undefined;
    if (explicitAbout.length > 0) {
      const vis = createVisibilityHelpers({
        db: this.engine.db,
        realms: routed.realms,
        mounts: ctx.mounts,
        actor: this.principal.actor,
        viewerRealmId: this.principal.boundRealmId,
        scope: effectiveScope,
      });
      const resolvedAbout = resolveAboutRefsForWrite({
        db: this.engine.db,
        realms: routed.realms,
        orgId: ctx.org.id,
        about: explicitAbout,
        scope: effectiveScope,
        vis,
        allowAliasResolution: true,
        explicitInRealm,
        command: "raw",
        retryContext: rawRetryContext,
      });
      objectIds = resolvedAbout.objectIds;
      resourceTags = resolvedAbout.resourceTags;
    }

    return this.engine.ledger.captureSeabed({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      targetRealmId: routed.realm.id,
      kind: params.kind ?? "message",
      text,
      topicId: params.topicId,
      sourceRef: params.sourceRef,
      ...(objectIds && objectIds.length > 0 ? { objectIds } : {}),
      ...(resourceTags && resourceTags.length > 0 ? { resourceTags } : {}),
      occurredAt: validatedOccurredAt,
      originSessionId: params.originSessionId,
      sensitivity: params.sensitivity,
      idempotencyKey: params.idempotencyKey,
      writeScope: this.effectiveWriteScope(),
      ...(normalizedAttachments.length > 0
        ? { attachments: normalizedAttachments }
        : {}),
    });
  }

  private getBoundSubtreeRealmIds(realms: Realm[]): Set<string> {
    return new Set<string>([
      this.principal.boundRealmId,
      ...getDescendantIds(realms, this.principal.boundRealmId),
    ]);
  }

  private assertWithinBoundSubtree(
    realms: Realm[],
    targetRealm: Realm,
    action: string,
  ): void {
    const allowed = this.getBoundSubtreeRealmIds(realms);
    if (!allowed.has(targetRealm.id)) {
      throw new MindError(
        "ACCESS_DENIED",
        `Cannot ${action} "${targetRealm.path}": realm is outside your bound subtree.`,
      );
    }
  }

  async settle(params: SurfaceSettleInput): Promise<Distillation> {
    const aboutPart = params.about ? ` --about ${params.about}` : "";
    const inPart = params.in ? ` --in ${params.in}` : "";
    const periodPart = params.periodKey ? ` --period ${params.periodKey}` : "";
    const cliCmd = `meru-mind settle --layer ${params.layer}${inPart}${aboutPart}${periodPart}`;
    this.assertNotWeakenedCookie("settle", cliCmd);
    const ctx = this.resolveScopeContext(false);
    let targetRealmId: string | undefined;
    if (params.in?.trim()) {
      const targetRealm = resolveVisibleRealm({
        realms: ctx.realms,
        orgId: ctx.org.id,
        ref: params.in.trim(),
        scope: ctx.scope,
      });
      targetRealmId = targetRealm.id;
    }
    return this.engine.sea.settle({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      targetRealmId,
      about: params.about,
      layer: params.layer,
      periodKey: params.periodKey,
      narrativeMd: params.narrativeMd,
      sourceIds: params.sourceIds,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
    });
  }

  async move(params: SurfaceMoveInput): Promise<MoveEntriesResult> {
    // Reversible governance verb: allowed for human actors via local, Bearer, AND browser Cookie!
    this.assertHuman(
      "move entries between realms",
      `meru-mind entry move ${params.entryIds.join(" ")} --to ${params.targetRealmRef} --as-human`,
    );
    const ctx = this.resolveScopeContext(false);
    const targetRealm = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.targetRealmRef,
      scope: ctx.scope,
    });
    if (ctx.org.policy === "tree") {
      this.assertWithinBoundSubtree(ctx.realms, targetRealm, "move entries into");
    }

    const readableLedgerSet = new Set(ctx.scope.readableLedgerIds);
    const readableSeabedSet = new Set(ctx.scope.readableSeabedIds);
    const writableSourceRealmIds =
      ctx.org.policy === "tree"
        ? this.getBoundSubtreeRealmIds(ctx.realms)
        : undefined;

    if (params.expectedFromRealmRef) {
      const expectedFrom = resolveVisibleRealm({
        realms: ctx.realms,
        orgId: ctx.org.id,
        ref: params.expectedFromRealmRef,
        scope: ctx.scope,
      });
      for (const id of params.entryIds) {
        const rec = this.engine.db.getRecord(id);
        const sea = rec ? null : this.engine.db.getSeabedEntry(id);
        const entryOrgId = rec?.orgId ?? sea?.orgId ?? null;
        const curRealmId = rec?.realmId ?? sea?.realmId ?? null;
        const isReadable = rec
          ? readableLedgerSet.has(rec.realmId)
          : sea
            ? readableSeabedSet.has(sea.realmId)
            : false;
        if (!curRealmId || entryOrgId !== ctx.org.id || !isReadable) {
          throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
        }
        // Idempotent success if already moved to targetRealm; CAS conflict if moved elsewhere (within readable scope only)
        if (curRealmId !== expectedFrom.id && curRealmId !== targetRealm.id) {
          throw new MindError(
            "CONFLICT",
            `Entry "${id}" has already been moved out of "${expectedFrom.path}" by another actor.`,
            {
              reason: "cas_realm_mismatch",
              entryId: id,
              expectedRealmId: expectedFrom.id,
              actualRealmId: curRealmId,
            },
          );
        }
      }
    }

    return this.engine.ledger.moveEntries({
      actor: this.principal.actor,
      orgId: ctx.org.id,
      entryIds: params.entryIds,
      targetRealmId: targetRealm.id,
      dryRun: params.dryRun,
      allowedSourceLedgerIds: readableLedgerSet,
      allowedSourceSeabedIds: readableSeabedSet,
      writableSourceRealmIds,
    });
  }

  async getEntryChain(entryId: string): Promise<ShowSupersedeChainResult> {
    const ctx = this.resolveScopeContext(false);
    const chain = this.engine.ledger.getSupersedeChain({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      recordId: entryId,
      scopeCeiling: ctx.scope,
    });
    const vis = createVisibilityHelpers({
      db: this.engine.db,
      realms: ctx.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      scope: ctx.scope,
      includeDescendantSeabed: false,
    });
    const eligibleIds: string[] = [];
    for (const r of chain.nodes) {
      if (isRecordEligibleForAttachments(r, ctx.org.id, vis.canSeeRecord)) {
        eligibleIds.push(r.id);
      }
    }
    const attachmentCounts =
      eligibleIds.length > 0
        ? this.engine.db.countActiveAttachmentsByEntryIds(
            ctx.org.id,
            eligibleIds,
          )
        : new Map<string, number>();
    return {
      nodes: chain.nodes.map((r) => {
        const cnt = attachmentCounts.get(r.id);
        const originSessionHash = vis.projectEntryOriginSessionHash(r);
        return {
          id: r.id,
          realmId: r.realmId,
          kind: r.kind,
          status: r.status,
          title: r.title,
          occurredAt: r.occurredAt,
          createdAt: r.createdAt,
          authorId: r.authorId,
          authorKind: r.authorKind,
          ...(originSessionHash ? { originSessionHash } : {}),
          sensitivity: r.sensitivity,
          supersedesId: r.supersedesId,
          supersedesIds: r.supersedesIds,
          supersededById: r.supersededById,
          ...(cnt && cnt > 0 ? { attachmentCount: cnt } : {}),
        };
      }),
      currentHeadId: chain.currentHeadId,
      orphanSuperseded: chain.orphanSuperseded,
    };
  }

  addRule(params: SurfaceAddRulePreviewInput): Promise<RuleAddPreviewResult>;
  addRule(params: SurfaceAddRuleCommitInput): Promise<AddRuleResult>;
  addRule(params: SurfaceAddRuleInput): Promise<SurfaceAddRuleResult>;
  async addRule(params: SurfaceAddRuleInput): Promise<SurfaceAddRuleResult> {
    const rawAbout = params.about ?? [];
    const previewAbout = rawAbout
      .filter((a): a is string => typeof a === "string" && a.trim().length > 0)
      .map((a) => a.trim());
    const aboutHint =
      previewAbout.length > 0
        ? ` ${previewAbout.map((a) => `--about ${a}`).join(" ")}`
        : "";
    const methHint = isRuleSubtypeMethodology(params.subtype)
      ? " --methodology"
      : "";
    const reclassifyHint = params.reclassify ? " --reclassify" : "";
    const cliCmd = `meru-mind rule add --in ${params.in}${methHint}${reclassifyHint} --title ${JSON.stringify(params.title)} --body ${JSON.stringify(params.body)}${aboutHint} --as-human`;
    this.assertHuman("add rules", cliCmd);
    this.assertCookieRuleGovernancePrecheck(cliCmd);
    assertCookieRulePreviewCommitGuard({
      authKind: this.principal.authKind,
      mode: params.mode,
      reviewSha: params.reviewSha,
      cliHint: cliCmd,
    });

    if (
      params.mode !== undefined &&
      params.mode !== "preview" &&
      params.mode !== "commit"
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid mode "${String(params.mode)}"; expected "preview" or "commit"`,
      );
    }

    const subtype = parseOptionalRuleSubtype(params.subtype);
    const extKind = ruleSubtypeToExtKind(subtype);
    const reclassify = Boolean(params.reclassify);
    let bindingMode: RuleBindingMode | undefined;
    if (params.bindingMode !== undefined) {
      if (
        params.bindingMode !== "preserve" &&
        params.bindingMode !== "realm" &&
        params.bindingMode !== "explicit"
      ) {
        throw new MindError(
          "INVALID_INPUT",
          `Invalid bindingMode "${String(params.bindingMode)}"; expected "preserve", "realm", or "explicit"`,
          { reason: "invalid_binding_mode" },
        );
      }
      bindingMode = params.bindingMode;
    }

    const ctx = this.resolveScopeContext(false);
    const viewerRealm = ctx.realms.find(
      (r) => r.id === this.principal.boundRealmId && r.orgId === ctx.org.id,
    );
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", "Realm not found in visible scope");
    }
    if (this.principal.authKind === "cookie" && viewerRealm.parentId === null) {
      this.assertCookieRuleGovernancePolicy(
        this.principal,
        viewerRealm,
        viewerRealm,
        cliCmd,
      );
    }
    const targetRealm = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.in,
      scope: ctx.scope,
    });
    if (this.principal.authKind === "cookie") {
      this.assertCookieRuleGovernancePolicy(
        this.principal,
        targetRealm,
        viewerRealm,
        cliCmd,
      );
    }
    const orgRuleAdmin = this.isOrgRootHumanRuleAdmin();
    assertRuleGovernancePermission({
      realms: ctx.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      targetRealmId: targetRealm.id,
      orgPolicy: ctx.org.policy,
      writeScope: this.effectiveWriteScope(),
      orgRuleAdmin,
      scope: ctx.scope,
    });
    assertValidIdempotencyKeyChars(params.idempotencyKey);
    for (const item of rawAbout) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new MindError(
          "INVALID_INPUT",
          "--about values must not be empty",
          {
            try: 'Omit --about for a realm-wide rule, or pass "--about <kind>:<name>"',
          },
        );
      }
      if (item.trim().toLowerCase() === "none") {
        throw new MindError(
          "INVALID_INPUT",
          'Rules do not accept "--about none"; omit --about for a realm-wide rule',
          {
            try: 'Omit --about for a realm-wide rule, or pass "--about <kind>:<name>"',
          },
        );
      }
    }
    const aboutList = rawAbout.map((a) => a.trim());
    if (
      (bindingMode === "realm" || bindingMode === "preserve") &&
      aboutList.length > 0
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `bindingMode "${bindingMode}" cannot be combined with explicit --about bindings`,
        { reason: "invalid_binding_mode" },
      );
    }
    if (bindingMode === "explicit" && aboutList.length === 0) {
      throw new MindError(
        "INVALID_INPUT",
        'bindingMode "explicit" requires at least one --about binding; use bindingMode "realm" for an unbound rule',
        { reason: "invalid_binding_mode" },
      );
    }

    const sensitivity: Sensitivity = params.sensitivity ?? "internal";
    const validatedContent = assertValidRuleWriteContent({
      title: params.title,
      body: params.body,
      subtype,
      sensitivity,
    });
    assertNoAccidentalSecret({
      texts: [validatedContent.title, validatedContent.body],
      sensitivity,
      surfaceHint: "Remove plaintext credentials before adding a rule.",
    });
    const explicitRuleRealm: ExplicitInRealm = {
      id: targetRealm.id,
      path: targetRealm.path,
    };
    const ruleIdemKey = params.idempotencyKey?.trim() || undefined;
    const ruleLocalActor: LocalActorRetryFlags | undefined =
      this.principal.authKind === "local"
        ? params.retryLocalActor
          ? {
              ...params.retryLocalActor,
              ...(this.principal.actor.kind === "human"
                ? { asHuman: true }
                : {}),
            }
          : {
              ...(this.principal.actor.kind === "human"
                ? { asHuman: true }
                : {}),
              ...(this.principal.actor.id !== "user"
                ? { actorId: this.principal.actor.id }
                : {}),
              ...(this.principal.actor.family
                ? { actorFamily: this.principal.actor.family }
                : {}),
            }
        : undefined;
    const ruleRetryContext: WriteRetryContext = {
      command: "rule",
      sensitivity,
      supersedes: params.supersedes,
      because: params.because,
      occurredAt: params.occurredAt,
      idempotencyKey: ruleIdemKey,
      strictAbout: params.retryStrictAbout,
      localActor: ruleLocalActor,
      about: aboutList,
    };
    const vis = createVisibilityHelpers({
      db: this.engine.db,
      realms: ctx.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      scope: ctx.scope,
    });

    let resolvedObjectIds: string[] = [];
    let resolvedResourceTags: string[] = [];
    let resolvedThingId: string | null = null;
    if (aboutList.length > 0) {
      const effectiveStrictAbout = this.principal.strictAbout === true;
      if (effectiveStrictAbout) {
        assertStrictAboutResolved({
          db: this.engine.db,
          realms: ctx.realms,
          mounts: ctx.mounts,
          scope: ctx.scope,
          orgId: ctx.org.id,
          actor: this.principal.actor,
          viewerRealmId: this.principal.boundRealmId,
          about: aboutList,
          allowAliasResolution: true,
          strictAbout: true,
          explicitInRealm: explicitRuleRealm,
          command: "rule",
          retryContext: ruleRetryContext,
        });
      }
      const resolvedAbout = resolveAboutRefsForWrite({
        db: this.engine.db,
        realms: ctx.realms,
        orgId: ctx.org.id,
        about: aboutList,
        scope: ctx.scope,
        vis,
        explicitInRealm: explicitRuleRealm,
        command: "rule",
        retryContext: ruleRetryContext,
      });
      resolvedObjectIds = resolvedAbout.objectIds;
      resolvedResourceTags = resolvedAbout.resourceTags;
      resolvedThingId = resolvedAbout.thingId ?? null;
    }

    const supersedesList = (params.supersedes ?? [])
      .map((s) => s.trim())
      .filter(Boolean);
    const becauseList = (params.because ?? [])
      .map((s) => s.trim())
      .filter(Boolean);

    if (params.mode === "preview") {
      return this.engine.ledger.previewAddRule({
        actor: this.principal.actor,
        viewerRealmId: this.principal.boundRealmId,
        targetRealmId: targetRealm.id,
        subtype,
        title: params.title,
        body: params.body,
        sensitivity: params.sensitivity,
        bindingMode,
        objectIds: resolvedObjectIds,
        resourceTags: resolvedResourceTags,
        thingId: resolvedThingId,
        refs: becauseList,
        supersedesIds: supersedesList.length > 0 ? supersedesList : undefined,
        reclassify,
        expectedHead: params.expectedHead,
        occurredAt: params.occurredAt,
        writeScope: this.effectiveWriteScope(),
        scopeCeiling: ctx.scope,
        orgRuleAdmin,
        allowRedactedReingest:
          this.principal.authKind === "local" &&
          this.principal.actor.kind === "human",
      });
    }

    const record = await this.engine.ledger.appendRecord({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      targetRealmId: targetRealm.id,
      thingId: resolvedThingId,
      kind: "rule",
      extKind,
      title: validatedContent.title,
      payload: buildWriteRecordPayload(validatedContent.body),
      refs: becauseList,
      objectIds: resolvedObjectIds,
      resourceTags: resolvedResourceTags,
      retryAboutRefs:
        aboutList.length > 0 ? Array.from(new Set(aboutList)) : undefined,
      retryStrictAbout: params.retryStrictAbout,
      retryIdempotencyKey: ruleIdemKey,
      retryLocalActor: ruleLocalActor,
      supersedesIds: supersedesList.length > 0 ? supersedesList : undefined,
      reclassify,
      bindingMode,
      reviewSha: params.reviewSha,
      expectedHead: params.expectedHead,
      orgRuleAdmin,
      scopeCeiling: ctx.scope,
      occurredAt: params.occurredAt,
      originSessionId: params.originSessionId,
      sensitivity: params.sensitivity,
      idempotencyKey: params.idempotencyKey,
      writeScope: this.effectiveWriteScope(),
      allowRedactedReingest:
        this.principal.authKind === "local" &&
        this.principal.actor.kind === "human",
    });
    const isReplay = isInternalIdempotentReplay(record);
    const isMethodology = isRuleSubtypeMethodology(subtype);
    const budgetInfo = !isMethodology
      ? computeRuleBudgetForRealm({
          db: this.engine.db,
          realms: ctx.realms,
          orgId: ctx.org.id,
          targetRealmId: targetRealm.id,
          scope: ctx.scope,
          vis,
          sanitizedVisibleObjects: vis.sanitizeObjects(
            this.engine.db.listObjects({
              orgId: ctx.org.id,
              realmIds: ctx.scope.readableLedgerIds,
            }),
          ),
        })
      : null;
    const budgetWarnings = [
      ...validatedContent.warnings,
      ...(budgetInfo?.warnings ?? []),
    ];
    const addResult: AddRuleResult = {
      ...record,
      ...(budgetWarnings.length > 0 ? { budgetWarnings } : {}),
      ...(budgetInfo ? { ruleBudget: budgetInfo.ruleBudget } : {}),
    };
    if (isReplay) {
      markInternalIdempotentReplay(addResult);
    }
    return addResult;
  }

  async approveRule(params: SurfaceApproveRuleInput): Promise<ApproveRuleResult> {
    const rawProposalId =
      typeof params?.proposalId === "string" ? params.proposalId.trim() : "";
    const cliCmd = rawProposalId
      ? `meru-mind rule approve ${formatShellSafeArg(rawProposalId)} --preview --as-human`
      : "meru-mind rule approve <proposal_id> --preview --as-human";
    // Enforce human + Cookie precheck + preview/commit guard BEFORE reading any proposal (zero existence oracle)
    this.assertHuman("approve rule proposals", cliCmd);
    this.assertCookieRuleGovernancePrecheck(cliCmd);
    assertCookieRulePreviewCommitGuard({
      authKind: this.principal.authKind,
      mode: params.mode,
      reviewSha: params.reviewSha,
      cliHint: cliCmd,
    });
    if (!rawProposalId) {
      throw new MindError("INVALID_INPUT", "proposalId must be a non-empty string");
    }

    let explicitBindingMode: RuleBindingMode | undefined;
    if (params.bindingMode !== undefined) {
      if (
        params.bindingMode !== "preserve" &&
        params.bindingMode !== "realm" &&
        params.bindingMode !== "explicit"
      ) {
        throw new MindError(
          "INVALID_INPUT",
          `Invalid bindingMode "${String(params.bindingMode)}"; expected "preserve", "realm", or "explicit"`,
          { reason: "invalid_binding_mode" },
        );
      }
      explicitBindingMode = params.bindingMode;
    }

    const rawAbout = params.about ?? [];
    for (const item of rawAbout) {
      if (typeof item !== "string" || item.trim().length === 0) {
        throw new MindError(
          "INVALID_INPUT",
          "--about values must not be empty",
          {
            try: 'Omit --about to preserve proposal bindings, or pass "--binding-mode explicit --about <kind>:<name>"',
          },
        );
      }
      if (item.trim().toLowerCase() === "none") {
        throw new MindError(
          "INVALID_INPUT",
          'Rules do not accept "--about none"; use "--binding-mode realm" for a realm-wide rule',
          {
            try: 'Pass "--binding-mode realm" for a realm-wide rule, or "--binding-mode explicit --about <kind>:<name>"',
          },
        );
      }
    }
    const aboutList = rawAbout.map((a) => a.trim());
    if (
      (explicitBindingMode === "preserve" || explicitBindingMode === "realm") &&
      aboutList.length > 0
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `bindingMode "${explicitBindingMode}" cannot be combined with explicit --about bindings`,
        { reason: "invalid_binding_mode" },
      );
    }
    if (explicitBindingMode === "explicit" && aboutList.length === 0) {
      throw new MindError(
        "INVALID_INPUT",
        'bindingMode "explicit" requires at least one --about binding; use bindingMode "realm" for an unbound rule',
        { reason: "invalid_binding_mode" },
      );
    }
    const effectiveBindingMode: RuleBindingMode | undefined =
      explicitBindingMode ?? (aboutList.length > 0 ? "explicit" : undefined);

    const ctx = this.resolveScopeContext(false);
    const viewerRealm = ctx.realms.find(
      (r) => r.id === this.principal.boundRealmId && r.orgId === ctx.org.id,
    );
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
    }
    if (this.principal.authKind === "cookie" && viewerRealm.parentId === null) {
      this.assertCookieRuleGovernancePolicy(
        this.principal,
        viewerRealm,
        viewerRealm,
        cliCmd,
      );
    }

    const targetRealm =
      params.in !== undefined
        ? resolveVisibleRealm({
            realms: ctx.realms,
            orgId: ctx.org.id,
            ref: params.in,
            scope: ctx.scope,
          })
        : undefined;
    if (this.principal.authKind === "cookie" && targetRealm) {
      this.assertCookieRuleGovernancePolicy(
        this.principal,
        targetRealm,
        viewerRealm,
        cliCmd,
      );
    }

    const vis = createVisibilityHelpers({
      db: this.engine.db,
      realms: ctx.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      scope: ctx.scope,
    });
    const visibleProposal = (() => {
      const rec = this.engine.db.getRecord(rawProposalId);
      return rec && rec.orgId === ctx.org.id && vis.canSeeRecord(rec)
        ? rec
        : null;
    })();
    const visibleProposalRealm = visibleProposal
      ? ctx.realms.find(
          (r) =>
            r.id === visibleProposal.realmId && r.orgId === ctx.org.id,
        )
      : undefined;

    if (this.principal.authKind === "cookie" && visibleProposalRealm) {
      this.assertCookieRuleGovernancePolicy(
        this.principal,
        visibleProposalRealm,
        viewerRealm,
        cliCmd,
      );
      const effectiveTarget = targetRealm ?? visibleProposalRealm;
      this.assertCookieRuleGovernancePolicy(
        this.principal,
        effectiveTarget,
        viewerRealm,
        cliCmd,
      );
    }

    let resolvedObjectIds: string[] | undefined;
    let resolvedResourceTags: string[] | undefined;
    let resolvedThingId: string | null | undefined;
    if (aboutList.length > 0) {
      const explicitAboutRealm = targetRealm ?? visibleProposalRealm;
      const explicitInRealm: ExplicitInRealm | null = explicitAboutRealm
        ? { id: explicitAboutRealm.id, path: explicitAboutRealm.path }
        : null;
      if (this.principal.strictAbout === true) {
        assertStrictAboutResolved({
          db: this.engine.db,
          realms: ctx.realms,
          mounts: ctx.mounts,
          scope: ctx.scope,
          orgId: ctx.org.id,
          actor: this.principal.actor,
          viewerRealmId: this.principal.boundRealmId,
          about: aboutList,
          allowAliasResolution: true,
          strictAbout: true,
          explicitInRealm,
          command: "rule",
        });
      }
      const resolvedAbout = resolveAboutRefsForWrite({
        db: this.engine.db,
        realms: ctx.realms,
        orgId: ctx.org.id,
        about: aboutList,
        scope: ctx.scope,
        vis,
        explicitInRealm,
        command: "rule",
      });
      resolvedObjectIds = resolvedAbout.objectIds;
      resolvedResourceTags = resolvedAbout.resourceTags;
      resolvedThingId = resolvedAbout.thingId ?? null;
    }

    const orgRuleAdmin = this.isOrgRootHumanRuleAdmin();
    return this.engine.ledger.approveRuleProposal({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      mode: params.mode,
      proposalId: rawProposalId,
      targetRealmId: targetRealm?.id,
      explicitTargetRealmRef: params.in,
      subtype: params.subtype,
      title: params.title,
      body: params.body,
      sensitivity: params.sensitivity,
      bindingMode: effectiveBindingMode,
      ...(resolvedObjectIds !== undefined ? { objectIds: resolvedObjectIds } : {}),
      ...(resolvedResourceTags !== undefined
        ? { resourceTags: resolvedResourceTags }
        : {}),
      ...(resolvedThingId !== undefined ? { thingId: resolvedThingId } : {}),
      ...(aboutList.length > 0
        ? { explicitAboutRefs: Array.from(new Set(aboutList)) }
        : {}),
      supersedesIds: params.supersedes,
      reclassify: params.reclassify,
      reviewSha: params.reviewSha,
      expectedHead: params.expectedHead,
      verdictBody: params.verdictBody,
      idempotencyKey: params.idempotencyKey,
      originSessionId: params.originSessionId,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
      orgRuleAdmin,
      allowRedactedReingest:
        this.principal.authKind === "local" &&
        this.principal.actor.kind === "human",
      includeAsHumanHint: this.principal.authKind === "local",
      retryLocalActor: params.retryLocalActor,
    });
  }

  rejectRule(
    params: SurfaceRejectRulePreviewInput,
  ): Promise<RejectRulePreviewResult>;
  rejectRule(params: SurfaceRejectRuleCommitInput): Promise<RejectRuleResult>;
  rejectRule(params: SurfaceRejectRuleInput): Promise<SurfaceRejectRuleResult>;
  async rejectRule(
    params: SurfaceRejectRuleInput,
  ): Promise<SurfaceRejectRuleResult> {
    const rawProposalId =
      typeof params?.proposalId === "string" ? params.proposalId.trim() : "";
    const cliCmd = rawProposalId
      ? `meru-mind rule reject ${formatShellSafeArg(rawProposalId)} --reason "<reason>" --as-human`
      : 'meru-mind rule reject <proposal_id> --reason "<reason>" --as-human';
    // Enforce human + Cookie precheck + preview/commit guard BEFORE reading any proposal (zero existence oracle)
    this.assertHuman("reject rule proposals", cliCmd);
    this.assertCookieRuleGovernancePrecheck(cliCmd);
    assertCookieRulePreviewCommitGuard({
      authKind: this.principal.authKind,
      mode: params.mode,
      reviewSha: params.reviewSha,
      cliHint: cliCmd,
    });

    if (
      params.mode !== undefined &&
      params.mode !== "preview" &&
      params.mode !== "commit"
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid mode "${String(params.mode)}"; expected "preview" or "commit"`,
      );
    }

    if (!rawProposalId) {
      throw new MindError("INVALID_INPUT", "proposalId must be a non-empty string");
    }
    const ctx = this.resolveScopeContext(false);
    const viewerRealm = ctx.realms.find(
      (r) => r.id === this.principal.boundRealmId && r.orgId === ctx.org.id,
    );
    if (!viewerRealm) {
      throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
    }
    if (this.principal.authKind === "cookie") {
      if (viewerRealm.parentId === null) {
        this.assertCookieRuleGovernancePolicy(
          this.principal,
          viewerRealm,
          viewerRealm,
          cliCmd,
        );
      }
      const vis = createVisibilityHelpers({
        db: this.engine.db,
        realms: ctx.realms,
        mounts: ctx.mounts,
        actor: this.principal.actor,
        viewerRealmId: this.principal.boundRealmId,
        scope: ctx.scope,
      });
      const rec = this.engine.db.getRecord(rawProposalId);
      if (rec && rec.orgId === ctx.org.id && vis.canSeeRecord(rec)) {
        const proposalRealm = ctx.realms.find(
          (r) => r.id === rec.realmId && r.orgId === ctx.org.id,
        );
        if (proposalRealm) {
          this.assertCookieRuleGovernancePolicy(
            this.principal,
            proposalRealm,
            viewerRealm,
            cliCmd,
          );
        }
      }
    }

    const orgRuleAdmin = this.isOrgRootHumanRuleAdmin();
    if (params.mode === "preview") {
      return this.engine.ledger.previewRejectRuleProposal({
        actor: this.principal.actor,
        viewerRealmId: this.principal.boundRealmId,
        proposalId: rawProposalId,
        reason: params.reason,
        writeScope: this.effectiveWriteScope(),
        scopeCeiling: ctx.scope,
        orgRuleAdmin,
      });
    }
    return this.engine.ledger.rejectRuleProposal({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      proposalId: rawProposalId,
      reason: params.reason,
      reviewSha: params.reviewSha,
      idempotencyKey: params.idempotencyKey,
      originSessionId: params.originSessionId,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
      orgRuleAdmin,
      allowRedactedReingest:
        this.principal.authKind === "local" &&
        this.principal.actor.kind === "human",
    });
  }

  async redact(params: SurfaceRedactInput): Promise<RedactResult> {
    if (typeof params?.entryId !== "string" || !params.entryId.trim()) {
      throw new MindError(
        "INVALID_INPUT",
        "redact requires a non-empty string entryId",
        { try: "meru-mind redact <entryId> --reason <reason> --as-human" },
      );
    }
    const entryId = params.entryId.trim();
    const reason =
      params.reason === undefined
        ? undefined
        : typeof params.reason === "string"
          ? params.reason
          : (() => {
              throw new MindError(
                "INVALID_INPUT",
                "redact reason must be a string",
              );
            })();
    const cliCmd = `meru-mind redact ${entryId}${reason ? ` --reason ${JSON.stringify(reason)}` : ""} --as-human`;
    this.assertNotWeakenedCookie("redact", cliCmd);
    this.assertHuman("redact entries", cliCmd);
    const ctx = this.resolveScopeContext(true);
    const redactVis = createVisibilityHelpers({
      db: this.engine.db,
      realms: ctx.realms,
      mounts: ctx.mounts,
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      scope: ctx.scope,
    });
    if (ctx.org.policy === "tree" && !this.isOrgRootPrincipal(ctx.realms)) {
      const rec = this.engine.db.getRecord(entryId);
      const sea = rec ? null : this.engine.db.getSeabedEntry(entryId);
      const entryOrgId = rec?.orgId ?? sea?.orgId ?? null;
      const entryRealmId = rec?.realmId ?? sea?.realmId ?? null;
      const isVisible = rec
        ? ctx.scope.readableLedgerIds.includes(rec.realmId)
        : sea
          ? ctx.scope.readableSeabedIds.includes(sea.realmId)
          : false;
      if (!entryRealmId || entryOrgId !== ctx.org.id || !isVisible) {
        throw new MindError("NOT_FOUND", OPAQUE_ENTRY_NOT_FOUND);
      }
      const boundSubtree = this.getBoundSubtreeRealmIds(ctx.realms);
      if (!boundSubtree.has(entryRealmId)) {
        const safePath = redactVis.getSanitizedRealmPath(entryRealmId);
        throw new MindError(
          "ACCESS_DENIED",
          `Cannot redact entry in "${safePath}": realm is outside your bound subtree.`,
        );
      }
    }
    const res = this.engine.ledger.redact({
      actor: this.principal.actor,
      entryId,
      reason,
      viewerRealmId: this.principal.boundRealmId,
      visibleDriveRealmIds: new Set(ctx.scope.readableDriveIds),
      visibleLedgerRealmIds: new Set(ctx.scope.readableLedgerIds),
      canSeeRecord: redactVis.canSeeRecord,
      resolveRealmPath: redactVis.getSanitizedRealmPath,
    });
    return finalizeRedactedAttachments(this.engine, res);
  }

  async createRealm(params: SurfaceCreateRealmInput): Promise<Realm> {
    const cliCmd = `meru-mind realm create --parent ${params.parentRef} --slug ${params.slug} --name ${JSON.stringify(params.name)} --scope "<scope>" --as-human`;
    this.assertNotWeakenedCookie("realm create", cliCmd);
    this.assertHuman("create realms", cliCmd);
    const ctx = this.resolveScopeContext(false);
    const parent = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.parentRef,
      scope: ctx.scope,
    });
    this.assertWithinBoundSubtree(ctx.realms, parent, "create child realm under");
    return this.engine.ledger.createRealm({
      orgId: ctx.org.id,
      parentId: parent.id,
      slug: params.slug,
      name: params.name,
      scope: params.scope,
      actor: this.principal.actor,
    });
  }

  async updateRealm(params: SurfaceUpdateRealmInput): Promise<Realm> {
    const cliCmd = `meru-mind realm set ${params.ref}${params.scope !== undefined ? ` --scope ${JSON.stringify(params.scope)}` : ""}${params.name !== undefined ? ` --name ${JSON.stringify(params.name)}` : ""} --as-human`;
    this.assertNotWeakenedCookie("realm set", cliCmd);
    this.assertHuman("update realm metadata", cliCmd);
    const ctx = this.resolveScopeContext(false);
    const target = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.ref,
      scope: ctx.scope,
    });
    this.assertWithinBoundSubtree(ctx.realms, target, "update realm");
    return this.engine.ledger.updateRealm({
      actor: this.principal.actor,
      orgId: ctx.org.id,
      realmId: target.id,
      name: params.name,
      scope: params.scope,
    });
  }

  async mountRealm(params: SurfaceMountRealmInput): Promise<RealmMount> {
    const cliCmd = `meru-mind realm mount --viewer ${params.viewerRef} --target ${params.targetRef}${params.scope ? ` --scope ${params.scope}` : ""} --as-human`;
    this.assertNotWeakenedCookie("realm mount", cliCmd);
    this.assertHuman("mount realms", cliCmd);
    const ctx = this.resolveScopeContext(false);
    const viewer = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.viewerRef,
      scope: ctx.scope,
    });
    const target = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.targetRef,
      scope: ctx.scope,
    });
    return this.engine.ledger.mountRealm({
      actor: this.principal.actor,
      viewerRealmId: viewer.id,
      targetRealmId: target.id,
      scope: params.scope,
    });
  }

  async unmountRealm(params: {
    viewerRef: string;
    targetRef: string;
  }): Promise<boolean> {
    const cliCmd = `meru-mind realm unmount --viewer ${params.viewerRef} --target ${params.targetRef} --as-human`;
    this.assertNotWeakenedCookie("realm unmount", cliCmd);
    this.assertHuman("unmount realms", cliCmd);
    const ctx = this.resolveScopeContext(false);
    const viewer = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.viewerRef,
      scope: ctx.scope,
    });
    const target = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.targetRef,
      scope: ctx.scope,
    });
    return this.engine.ledger.unmountRealm({
      actor: this.principal.actor,
      viewerRealmId: viewer.id,
      targetRealmId: target.id,
    });
  }

  async archiveRealm(params: { ref: string }): Promise<RealmArchiveResult> {
    const cliCmd = `meru-mind realm archive ${params.ref} --as-human`;
    this.assertNotWeakenedCookie("realm archive", cliCmd);
    this.assertHuman("archive realms", cliCmd);
    const ctx = this.resolveScopeContext(false);
    const target = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.ref,
      scope: ctx.scope,
    });
    this.assertWithinBoundSubtree(ctx.realms, target, "archive realm");
    return this.engine.ledger.archiveRealm({
      actor: this.principal.actor,
      orgId: ctx.org.id,
      realmId: target.id,
    });
  }

  async unarchiveRealm(params: { ref: string }): Promise<RealmUnarchiveResult> {
    const cliCmd = `meru-mind realm unarchive ${params.ref} --as-human`;
    this.assertNotWeakenedCookie("realm unarchive", cliCmd);
    this.assertHuman("unarchive realms", cliCmd);
    const ctx = this.resolveScopeContext(false);
    const target = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.ref,
      scope: ctx.scope,
    });
    this.assertWithinBoundSubtree(ctx.realms, target, "unarchive realm");
    return this.engine.ledger.unarchiveRealm({
      actor: this.principal.actor,
      orgId: ctx.org.id,
      realmId: target.id,
    });
  }

  async setOrgPolicy(params: { policy: "open" | "tree" }): Promise<Organization> {
    const cliCmd = `meru-mind org set-policy --policy ${params.policy} --as-human`;
    this.assertNotWeakenedCookie("org set-policy", cliCmd);
    this.assertHuman("change organization policy", cliCmd);
    return this.engine.ledger.setOrgPolicy({
      orgId: this.principal.orgId,
      policy: params.policy,
      actor: this.principal.actor,
    });
  }

  private assertOrgRootHuman(action: string, cliCmd: string): void {
    this.assertNotWeakenedCookie(action, cliCmd);
    this.assertHuman(action, cliCmd);
    // R2-P1-2: Fail closed if root realm "/" is missing
    const root = this.engine.db.getRealmByPath(this.principal.orgId, "/");
    if (!root || this.principal.boundRealmId !== root.id) {
      throw new MindError(
        "ACCESS_DENIED",
        `Realm-scoped principals cannot ${action}; an organization root-realm human admin token is required.`,
        { try: cliCmd },
      );
    }
    if (this.principal.authKind !== "local") {
      const actorRec = this.engine.db.getActor(
        this.principal.orgId,
        this.principal.actor.id,
      );
      if (!actorRec || actorRec.role !== "admin") {
        throw new MindError(
          "ACCESS_DENIED",
          `Organization admin role is required to ${action} (actor "${this.principal.actor.id}" has role "${actorRec?.role ?? "member"}").`,
          { try: cliCmd },
        );
      }
    }
  }

  async createToken(
    params: SurfaceCreateTokenInput,
  ): Promise<SurfaceCreateTokenResult> {
    const cliCmd = `meru-mind token create --actor-id ${params.actorId} --kind ${params.actorKind}${params.boundRealmRef ? ` --in ${params.boundRealmRef}` : ""}${params.writeScope ? ` --write-scope ${params.writeScope}` : ""}${params.noPulse ? " --no-pulse" : ""}${params.strictAbout ? " --strict-about" : ""}${params.requireAbout ? " --require-about" : ""}`;
    this.assertOrgRootHuman("create authentication tokens", cliCmd);
    return createAuthToken({
      db: this.engine.db,
      orgId: this.principal.orgId,
      actorId: params.actorId,
      actorKind: params.actorKind,
      actorFamily: params.actorFamily,
      actorRole: params.actorRole,
      boundRealmId: params.boundRealmRef,
      writeScope: params.writeScope,
      noPulse: params.noPulse,
      strictAbout: params.strictAbout,
      requireAbout: params.requireAbout,
      label: params.label,
      createdBy: this.principal.actor.id,
    });
  }

  async listTokens(params?: {
    includeRevoked?: boolean;
  }): Promise<AuthTokenPublic[]> {
    const cliCmd = "meru-mind token list";
    this.assertOrgRootHuman("list authentication tokens", cliCmd);
    return this.engine.db
      .listTokens(this.principal.orgId, Boolean(params?.includeRevoked))
      .map(toPublicToken);
  }

  async updateToken(params: SurfaceUpdateTokenInput): Promise<AuthTokenPublic> {
    const flagParts: string[] = [];
    if (params.strictAbout === true) flagParts.push("--strict-about");
    else if (params.strictAbout === false) flagParts.push("--no-strict-about");
    if (params.requireAbout === true) flagParts.push("--require-about");
    else if (params.requireAbout === false) flagParts.push("--no-require-about");
    if (params.noPulse === true) flagParts.push("--no-pulse");
    else if (params.noPulse === false) flagParts.push("--pulse");
    const cliCmd = `meru-mind token update ${formatShellSafeArg(params.tokenId)}${flagParts.length > 0 ? ` ${flagParts.join(" ")}` : ""}`;
    this.assertOrgRootHuman("update authentication tokens", cliCmd);
    return updateAuthToken({
      db: this.engine.db,
      orgId: this.principal.orgId,
      tokenId: params.tokenId,
      actorId: this.principal.actor.id,
      strictAbout: params.strictAbout,
      requireAbout: params.requireAbout,
      noPulse: params.noPulse,
    });
  }

  async revokeToken(params: { tokenId: string }): Promise<boolean> {
    const cliCmd = `meru-mind token revoke ${params.tokenId}`;
    this.assertOrgRootHuman("revoke authentication tokens", cliCmd);
    return this.engine.db.revokeToken(
      this.principal.orgId,
      params.tokenId,
      new Date().toISOString(),
    );
  }

  async createObject(
    params: SurfaceCreateObjectInput,
  ): Promise<CreateObjectResult> {
    validateObjectCreateBaseInputs({
      kind: params.kind,
      name: params.name,
      targetRealmRef: params.in,
      ifNotExists: params.ifNotExists,
      aliases: params.aliases,
    });
    const ctx = this.resolveScopeContext(false);
    const parentObjectId = params.parentRef?.trim()
      ? this.resolveObjectIdForSurface(params.parentRef.trim(), ctx)
      : params.parentRef === null
        ? null
        : undefined;
    return this.engine.objects.createObjectWithStatus({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      targetRealmRef: params.in,
      parentObjectId,
      kind: params.kind,
      name: params.name,
      aliases: params.aliases,
      ifNotExists: params.ifNotExists,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
    });
  }

  private isOrgRootHumanAdmin(): boolean {
    return isOrgRootHumanAdmin(this.engine.db, this.principal);
  }

  async moveObject(params: SurfaceMoveObjectInput): Promise<MindObject> {
    this.assertNotWeakenedCookie(
      "object move",
      `meru-mind object move ${formatShellSafeArg(params.ref)} --parent ${formatShellSafeArg(params.parentRef ?? "none")}`,
    );
    const ctx = this.resolveScopeContext(false);
    const objectId = this.resolveObjectIdForSurface(params.ref, ctx);
    const parentRaw = params.parentRef?.trim() ?? "";
    const nextParentId =
      !parentRaw ||
      parentRaw.toLowerCase() === "none" ||
      parentRaw.toLowerCase() === "null"
        ? null
        : this.resolveObjectIdForSurface(parentRaw, ctx);
    return this.engine.objects.moveObject({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      objectId,
      parentObjectId: nextParentId,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
      orgAdmin: this.isOrgRootHumanAdmin(),
    });
  }

  async deleteObject(params: SurfaceDeleteObjectInput): Promise<boolean> {
    this.assertNotWeakenedCookie(
      "object delete",
      `meru-mind object delete ${formatShellSafeArg(params.ref)}`,
    );
    const ctx = this.resolveScopeContext(false);
    const objectId = this.resolveObjectIdForSurface(params.ref, ctx);
    return this.engine.objects.deleteObject({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      objectId,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
      orgAdmin: this.isOrgRootHumanAdmin(),
    });
  }

  async linkObject(params: SurfaceLinkObjectInput): Promise<LinkObjectResult> {
    const ctx = this.resolveScopeContext(false);
    const entryId = params.entryId.trim();
    const rec = this.engine.db.getRecord(entryId);
    if (
      rec &&
      rec.orgId === ctx.org.id &&
      ctx.scope.readableLedgerIds.includes(rec.realmId) &&
      isRuleAsset(rec)
    ) {
      const cliCmd = `meru-mind object link ${formatShellSafeArg(entryId)} --to ${formatShellSafeArg(params.objectRef)} --as-human`;
      this.assertNotWeakenedCookie("object link on rule", cliCmd);
      this.assertHuman("link rules to objects", cliCmd);
    }
    const isExplicitNone = params.objectRef.trim().toLowerCase() === "none";
    const objectId = isExplicitNone
      ? null
      : this.resolveObjectIdForSurface(params.objectRef, ctx);
    return this.engine.objects.linkEntryObject({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      entryId,
      objectId,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
      orgAdmin: this.isOrgRootHumanAdmin(),
    });
  }

  async unlinkObject(params: SurfaceUnlinkObjectInput): Promise<boolean> {
    const ctx = this.resolveScopeContext(false);
    const entryId = params.entryId.trim();
    const rec = this.engine.db.getRecord(entryId);
    if (
      rec &&
      rec.orgId === ctx.org.id &&
      ctx.scope.readableLedgerIds.includes(rec.realmId) &&
      isRuleAsset(rec)
    ) {
      const cliCmd = `meru-mind object unlink ${formatShellSafeArg(entryId)} --from ${formatShellSafeArg(params.objectRef)} --as-human`;
      this.assertNotWeakenedCookie("object unlink on rule", cliCmd);
      this.assertHuman("unlink rules from objects", cliCmd);
    }
    const objectId = this.resolveObjectIdForSurface(params.objectRef, ctx);
    return this.engine.objects.unlinkEntryObject({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      entryId,
      objectId,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
      orgAdmin: this.isOrgRootHumanAdmin(),
    });
  }

  async setObjectState(
    params: SurfaceSetObjectStateInput,
  ): Promise<ObjectStateSetResult> {
    const ctx = this.resolveScopeContext(false);
    const objectId = this.resolveObjectIdForSurface(params.ref, ctx);
    const cliCmd = `meru-mind object set ${formatShellSafeArg(params.ref)} --state ${formatShellSafeArg(params.state)}${params.label ? ` --label ${formatShellSafeArg(params.label)}` : ""} --as-human`;
    return this.engine.objects.setObjectState({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      objectId,
      state: params.state,
      label: params.label,
      since: params.since,
      because: params.because,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
      orgAdmin: this.isOrgRootHumanAdmin(),
      onActiveRulesGuard: () => {
        this.assertNotWeakenedCookie("object set inactive (active rules)", cliCmd);
      },
    });
  }

  async setObjectScope(
    params: SurfaceSetObjectScopeInput,
  ): Promise<ObjectScopeSetResult> {
    const cliCmd = `meru-mind object set ${formatShellSafeArg(params.ref)} --scope ${formatShellSafeArg(params.scope ?? "")} --as-human`;
    this.assertNotWeakenedCookie("object set scope", cliCmd);
    const ctx = this.resolveScopeContext(false);
    const objectId = this.resolveObjectIdForSurface(params.ref, ctx);
    return this.engine.objects.setObjectScope({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      objectId,
      scope: params.scope,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
      orgAdmin: this.isOrgRootHumanAdmin(),
    });
  }

  async updateObjectAliases(
    params: SurfaceUpdateObjectAliasesInput,
  ): Promise<ObjectAliasUpdateResult> {
    if (params.remove && params.remove.length > 0) {
      const cliCmd = `meru-mind object alias ${formatShellSafeArg(params.ref)} ${params.remove.map((r) => `--remove ${formatShellSafeArg(r)}`).join(" ")} --as-human`;
      this.assertNotWeakenedCookie("object alias remove", cliCmd);
    }
    const pathAdds = (params.add ?? []).filter((a) => a.trim().startsWith("/"));
    if (pathAdds.length > 0) {
      const cliCmd = `meru-mind object alias ${formatShellSafeArg(params.ref)} ${pathAdds.map((a) => `--add ${formatShellSafeArg(a)}`).join(" ")} --as-human`;
      this.assertNotWeakenedCookie("object alias add path", cliCmd);
    }
    const ctx = this.resolveScopeContext(false);
    const objectId = this.resolveObjectIdForSurface(params.ref, ctx);
    return this.engine.objects.updateObjectAliases({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      objectId,
      add: params.add,
      remove: params.remove,
      writeScope: this.effectiveWriteScope(),
      scopeCeiling: ctx.scope,
      orgAdmin: this.isOrgRootHumanAdmin(),
    });
  }

  async importBatch(params: ImportBatchInput): Promise<ImportBatchResult> {
    this.assertNotWeakenedCookie("import", "meru-mind import md <path>");
    const writeScope = this.effectiveWriteScope();
    const hasSeabedItems =
      Array.isArray(params?.items) &&
      params.items.some((it) => it && it.target === "seabed");
    const ctx = this.resolveScopeContext(
      writeScope === "subtree" && hasSeabedItems,
    );
    return this.engine.importer.ingestBatch({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      writeScope,
      scopeCeiling: ctx.scope,
      input: params,
    });
  }

  async verifyImport(params: VerifyImportInput): Promise<VerifyImportResult> {
    const writeScope = this.effectiveWriteScope();
    const hasSeabedItems =
      Array.isArray(params?.items) &&
      params.items.some((it) => it && it.target === "seabed");
    const allowDescendantSeabed = writeScope === "subtree" && hasSeabedItems;
    const ctx = this.resolveScopeContext(allowDescendantSeabed);
    return this.engine.importer.verifyImportManifest({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      writeScope,
      scopeCeiling: ctx.scope,
      input: params,
    });
  }

  async bindWork(params: {
    realmRef: string;
    provider: string;
    config: Record<string, unknown>;
  }): Promise<WorkBindingRecord> {
    const cliCmd = `meru-mind work bind --in ${params.realmRef} --provider ${params.provider} --config-json '${JSON.stringify(params.config)}' --as-human`;
    this.assertNotWeakenedCookie("work bind", cliCmd);
    this.assertHuman("bind external work providers", cliCmd);
    validateWorkBindingConfig(params.config);
    if (!this.workRegistry.get(params.provider)) {
      throw new MindError(
        "INVALID_INPUT",
        `Unknown work provider "${params.provider}". Registered official providers: ${this.workRegistry.listIds().join(", ")}`,
      );
    }
    const ctx = this.resolveScopeContext(false);
    const target = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.realmRef,
      scope: ctx.scope,
    });
    const now = new Date().toISOString();
    const existing = this.engine.db.getWorkBinding(ctx.org.id, target.id);
    const binding: WorkBindingRecord = {
      orgId: ctx.org.id,
      realmId: target.id,
      provider: params.provider,
      config: params.config,
      createdBy: existing?.createdBy ?? this.principal.actor.id,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.engine.db.upsertWorkBinding(binding);
    return binding;
  }

  async unbindWork(params: { realmRef: string }): Promise<boolean> {
    const cliCmd = `meru-mind work unbind --in ${params.realmRef} --as-human`;
    this.assertNotWeakenedCookie("work unbind", cliCmd);
    this.assertHuman("unbind external work providers", cliCmd);
    const ctx = this.resolveScopeContext(false);
    const target = resolveVisibleRealm({
      realms: ctx.realms,
      orgId: ctx.org.id,
      ref: params.realmRef,
      scope: ctx.scope,
    });
    return this.engine.db.deleteWorkBinding(ctx.org.id, target.id);
  }

  async listWorkBindings(): Promise<WorkBindingRecord[]> {
    const ctx = this.resolveScopeContext(false);
    const visible = new Set(ctx.scope.readableLedgerIds);
    return this.engine.db
      .listWorkBindings(ctx.org.id)
      .filter((b) => visible.has(b.realmId));
  }

  async resolveWork(params: {
    realmRef?: string;
    items: string[];
  }): Promise<SafeResolveResult> {
    const ctx = this.resolveScopeContext(false);
    const targetRealm = params.realmRef
      ? resolveVisibleRealm({
          realms: ctx.realms,
          orgId: ctx.org.id,
          ref: params.realmRef,
          scope: ctx.scope,
        })
      : ctx.realms.find((r) => r.id === this.principal.boundRealmId)!;
    const binding = resolveWorkBindingForRealm({
      db: this.engine.db,
      realms: ctx.realms,
      orgId: ctx.org.id,
      realmId: targetRealm.id,
    });
    if (!binding) {
      return {
        unavailable: true,
        provider: "none",
        reason: `status unavailable: no work provider bound to "${targetRealm.path}" or its ancestors`,
      };
    }
    const parsedItems = params.items.map((raw) => {
      const loc = this.workRegistry.parseLocator(raw, binding.provider);
      return loc ?? (raw as `work:${string}:${string}`);
    });
    return this.workRegistry.resolveSafe({
      binding,
      items: parsedItems,
      principalId: this.principal.actor.id,
      realmId: targetRealm.id,
    });
  }

  async listReadyWork(params?: {
    realmRef?: string;
    limit?: number;
    cursor?: string;
  }): Promise<SafeListReadyResult> {
    const ctx = this.resolveScopeContext(false);
    const targetRealm = params?.realmRef
      ? resolveVisibleRealm({
          realms: ctx.realms,
          orgId: ctx.org.id,
          ref: params.realmRef,
          scope: ctx.scope,
        })
      : ctx.realms.find((r) => r.id === this.principal.boundRealmId)!;
    const binding = resolveWorkBindingForRealm({
      db: this.engine.db,
      realms: ctx.realms,
      orgId: ctx.org.id,
      realmId: targetRealm.id,
    });
    if (!binding) {
      return {
        unavailable: true,
        provider: "none",
        reason: `status unavailable: no work provider bound to "${targetRealm.path}" or its ancestors`,
      };
    }
    return this.workRegistry.listReadySafe({
      binding,
      limit: params?.limit,
      cursor: params?.cursor,
      principalId: this.principal.actor.id,
      realmId: targetRealm.id,
    });
  }

  async createUploadTicket(
    params: SurfaceCreateUploadTicketInput,
  ): Promise<UploadTicketResult> {
    this.assertNotWeakenedCookie(
      "upload attachment",
      'meru-mind write --title "<title>" --body "<body>" --attach <path> --attach-caption "<caption>"',
    );
    const ctx = this.resolveScopeContext(false);

    if (ctx.org.policy === "tree") {
      assertWriteAccess({
        realms: ctx.realms,
        mounts: ctx.mounts,
        actor: this.principal.actor,
        viewerRealmId: this.principal.boundRealmId,
        targetRealmId: this.principal.boundRealmId,
        assetKind: "ledger",
        orgPolicy: ctx.org.policy,
        writeScope: this.effectiveWriteScope(),
        category: "content",
        scope: ctx.scope,
      });
    } else {
      assertWritePermission({
        realms: ctx.realms,
        mounts: ctx.mounts,
        actor: this.principal.actor,
        viewerRealmId: this.principal.boundRealmId,
        targetRealmId: this.principal.boundRealmId,
        assetKind: "ledger",
        orgPolicy: ctx.org.policy,
        writeScope: this.effectiveWriteScope(),
        category: "content",
        scope: ctx.scope,
      });
    }

    const filename = sanitizeAttachmentFilename(params.filename);
    if (typeof params.mime !== "string" || !params.mime.trim()) {
      throw new MindError("INVALID_INPUT", "Attachment mime is required");
    }
    const norm = normalizeAttachmentMime(params.mime);
    if (
      typeof params.bytes !== "number" ||
      !Number.isSafeInteger(params.bytes) ||
      params.bytes < 0
    ) {
      throw new MindError(
        "INVALID_INPUT",
        "Attachment bytes must be a non-negative integer",
      );
    }
    if (params.bytes > this.engine.maxAttachmentBytes) {
      throw new MindError(
        "INVALID_INPUT",
        `Attachment exceeds maximum size of ${this.engine.maxAttachmentBytes} bytes (got ${params.bytes})`,
        { maxBytes: this.engine.maxAttachmentBytes },
      );
    }
    const sha256 = validateSha256Hex(params.sha256);

    // DB-driven lazy sweep at most once per hour (zero background timers)
    const nowMs = Date.now();
    const lastSweep = lastAttachmentSweepByDb.get(this.engine.db) ?? 0;
    if (nowMs - lastSweep >= ATTACHMENT_SWEEP_INTERVAL_MS) {
      lastAttachmentSweepByDb.set(this.engine.db, nowMs);
      await sweepAttachments(
        this.engine.db,
        this.engine.attachmentStorage,
        nowMs,
      ).catch(() => {});
    }

    const allocated = this.engine.db.transaction(() => {
      const nowIso = new Date(nowMs).toISOString();
      const stats = this.engine.db.getActorUnconsumedUploadStats(
        ctx.org.id,
        this.principal.actor.id,
        nowIso,
      );
      if (stats.count >= MAX_UNCONSUMED_UPLOADS_PER_ACTOR) {
        throw new MindError(
          "CONFLICT",
          `Unconsumed attachment upload limit reached (${stats.count}/${MAX_UNCONSUMED_UPLOADS_PER_ACTOR}) for actor "${this.principal.actor.id}"`,
          {
            reason: "upload_quota_exceeded",
            maxCount: MAX_UNCONSUMED_UPLOADS_PER_ACTOR,
            currentCount: stats.count,
          },
        );
      }
      if (stats.totalBytes + params.bytes > MAX_UNCONSUMED_BYTES_PER_ACTOR) {
        throw new MindError(
          "CONFLICT",
          `Unconsumed attachment byte quota exceeded for actor "${this.principal.actor.id}" (limit: ${MAX_UNCONSUMED_BYTES_PER_ACTOR} bytes)`,
          {
            reason: "upload_quota_exceeded",
            maxTotalBytes: MAX_UNCONSUMED_BYTES_PER_ACTOR,
            currentBytes: stats.totalBytes,
          },
        );
      }

      const uploadId = `upl_${crypto.randomBytes(8).toString("hex")}`;
      const tmpKey = `tmp_${uploadId}`;
      const storageKey = `blob_${crypto.randomBytes(16).toString("hex")}`;
      const pendingExpiresAt = new Date(
        nowMs + PENDING_UPLOAD_TTL_MS,
      ).toISOString();

      this.engine.db.insertPendingUpload({
        uploadId,
        orgId: ctx.org.id,
        actorId: this.principal.actor.id,
        boundRealmId: this.principal.boundRealmId,
        tmpKey,
        storageKey,
        filename,
        mime: norm.mime,
        expectedBytes: params.bytes,
        declaredSha256: sha256,
        createdAt: nowIso,
        expiresAt: pendingExpiresAt,
        consumedAt: null,
        consumedEntryId: null,
      });

      return { uploadId, tmpKey, storageKey };
    });

    const signed = this.engine.attachmentStorage.signUpload({
      uploadId: allocated.uploadId,
      tmpKey: allocated.tmpKey,
      storageKey: allocated.storageKey,
      bytes: params.bytes,
      mime: norm.mime,
      sha256,
      ttlSec: UPLOAD_TICKET_TTL_SEC,
    });
    const expiresAt = new Date(
      nowMs + UPLOAD_TICKET_TTL_SEC * 1000,
    ).toISOString();

    return {
      uploadId: allocated.uploadId,
      method: signed.method,
      uploadUrl: signed.url,
      headers: signed.headers,
      expiresAt,
      maxBytes: this.engine.maxAttachmentBytes,
    };
  }

  async getAttachmentDownloadTicket(
    attachmentId: string,
    options?: { includeDescendantSeabed?: boolean; download?: boolean },
  ): Promise<AttachmentDownloadTicket> {
    const ceilingIncludeDescendantSeabed =
      options?.includeDescendantSeabed ?? true;
    const ctx = this.resolveScopeContext(ceilingIncludeDescendantSeabed);
    const resolved = this.engine.sea.resolveVisibleAttachment({
      actor: this.principal.actor,
      viewerRealmId: this.principal.boundRealmId,
      attachmentId,
      includeDescendantSeabed: options?.includeDescendantSeabed,
      scopeCeiling: ctx.scope,
      sandboxAllowed: this.sandboxAllowed,
      markdownPreviewAllowed: this.markdownPreviewAllowed,
    });
    const effectivePreviewMode =
      options?.download === true ? "download" : resolved.previewMode;
    const ttlSec = downloadTicketTtlSec(
      resolved.blob.channel,
      effectivePreviewMode,
    );
    const expiresAt = new Date(Date.now() + ttlSec * 1000).toISOString();
    const url = this.engine.attachmentStorage.signDownload({
      key: resolved.blob.storageKey,
      attId: resolved.blob.id,
      filename: resolved.blob.filename,
      mime: resolved.blob.mime,
      channel: resolved.blob.channel,
      previewMode: effectivePreviewMode,
      bytes: resolved.blob.bytes,
      ttlSec,
    });
    return {
      url,
      expiresAt,
      mime: resolved.blob.mime,
      filename: resolved.blob.filename,
      bytes: resolved.blob.bytes,
      previewMode: effectivePreviewMode,
    };
  }

  async close(): Promise<void> {
    if (this.ownsWakeBusSubscription) {
      this.ownsWakeBusSubscription();
    }
    if (this.ownsEngine) {
      await this.engine.close();
    }
  }
}
