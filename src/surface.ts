import type {
  AboutAliasResolutionItem,
  LocalActorRetryFlags,
} from "./engine/refs.js";
import type {
  BoundRuleEcho,
  IgnoredDefaultAboutEntry,
  OpenProposalsOnObjectEcho,
  RelatedActiveEcho,
  SuggestedObjectEcho,
  WriteAboutSource,
} from "./engine/surface-write.js";
import type { DefaultAboutHint } from "./engine/workspace-marker.js";
import type { WorkBindingRecord } from "./work/provider.js";
import type { SafeListReadyResult, SafeResolveResult } from "./work/registry.js";
import type {
  AccessScope,
  ActorRole,
  AddRuleResult,
  ApplicableGuidance,
  ApproveRuleResult,
  AttachmentDownloadTicket,
  AttachmentInput,
  AuthTokenPublic,
  ChangeLogEntry,
  ChangesResult,
  CreateObjectResult,
  Distillation,
  DistillationLayer,
  GrepResult,
  GrepSort,
  ImportBatchInput,
  ImportBatchResult,
  LedgerRecord,
  LinkObjectResult,
  LsMode,
  LsOnlyFilter,
  LsResult,
  MindObject,
  MountScope,
  MoveEntriesResult,
  ObjectAliasUpdateResult,
  ObjectScopeSetResult,
  ObjectState,
  ObjectStateSetResult,
  OrgPolicy,
  Organization,
  Principal,
  Realm,
  RealmArchiveResult,
  RealmMount,
  RealmUnarchiveResult,
  RedactResult,
  RejectRulePreviewResult,
  RejectRuleResult,
  RuleAddPreviewResult,
  RuleBindingMode,
  RuleSubtype,
  SeabedEntry,
  SeabedKind,
  SearchResult,
  SearchSort,
  Sensitivity,
  ShowResult,
  ShowSupersedeChainResult,
  TokenWriteScope,
  TreeResult,
  UnlinkedBodyMentions,
  UploadTicketResult,
  VerifyImportInput,
  VerifyImportResult,
  WhoamiResult,
  WriteRouteSource,
} from "./types.js";

export interface SurfaceTreeParams {
  ref?: string;
  depth?: number | "all";
  includeObjects?: boolean;
  limit?: number;
}

export interface SurfaceLsParams {
  ref?: string;
  only?: LsOnlyFilter;
  mode?: LsMode;
  includeImported?: boolean;
  declaredNone?: boolean;
  kind?: string;
  about?: string;
  since?: string;
  until?: string;
  history?: boolean;
  includeDescendantSeabed?: boolean;
  limit?: number;
  cursor?: string;
}

export interface SurfaceShowParams {
  ref: string;
  with?: string[];
  around?: string;
  cursor?: string;
  chars?: number;
  full?: boolean;
  history?: boolean;
  context?: number;
  includeDescendantSeabed?: boolean;
  /** Human-only Studio UI opt-in to view collapsed historic text on hard_stale card_object */
  includeStaleNarrative?: boolean;
  /** Optional internal/SDK narrowing ceiling (intersected with principal scope; never widens) */
  scopeCeiling?: AccessScope;
  /** Optional internal/SDK narrowing ceiling for descendant-dive hint evaluation (intersected with principal dive scope; never widens) */
  diveScopeCeiling?: AccessScope;
}

export interface SurfaceSearchParams {
  query: string;
  in?: string;
  about?: string;
  kind?: string;
  since?: string;
  until?: string;
  sort?: SearchSort;
  history?: boolean;
  includeDescendantSeabed?: boolean;
  limit?: number;
  cursor?: string;
  signal?: AbortSignal;
}

export interface SurfaceGrepParams {
  pattern: string;
  in?: string;
  about?: string;
  kind?: string;
  since?: string;
  until?: string;
  sort?: GrepSort;
  history?: boolean;
  includeDescendantSeabed?: boolean;
  caseSensitive?: boolean;
  caseSensitiveExplicit?: boolean;
  literal?: boolean;
  context?: number;
  limit?: number;
  cursor?: string;
  signal?: AbortSignal;
}

export interface SurfaceChangesParams {
  sinceSeq?: number;
  generation?: number;
  in?: string;
  about?: string;
  limit?: number;
  includeDescendantSeabed?: boolean;
  /** Optional long-poll wait in seconds (0..25); supported on server/pump surfaces */
  waitSeconds?: number;
  signal?: AbortSignal;
}

export interface SurfaceWriteInput {
  in?: string;
  title: string;
  body: string;
  kind?: string;
  extKind?: string | null;
  about?: string[];
  /** Optional strict mode (v0.8.2 C7): reject unresolved or ambiguous `--about` refs pre-routing with zero side effects */
  strictAbout?: boolean;
  supersedes?: string[];
  retires?: string[];
  appliesWhen?: string | null;
  because?: string[];
  occurredAt?: string | null;
  sensitivity?: Sensitivity;
  idempotencyKey?: string;
  /** Untrusted workspace hint (.meru-mind-realm); intersected with principal scope */
  workspaceHint?: string | null;
  /** Optional process-entrypoint default about hint (MERU_MIND_DEFAULT_ABOUT or .meru-mind-about); validated strictly */
  defaultAboutHint?: DefaultAboutHint | null;
  /** Optional last sequence observed by this session for write-time collision hints */
  lastReadSeq?: number;
  /** Optional private origin session identifier (strictly separate from public MindPulse session tags; HMAC-hashed on committed insert). */
  originSessionId?: string | null;
  /** Optional pre-uploaded immutable attachments (`uploadId` + required `caption`) */
  attachments?: AttachmentInput[];
}

export interface SurfaceWriteResult {
  record: LedgerRecord;
  /** Sanitized realm path where the record was written (omitted only by legacy mocks/servers). */
  realmPath?: string;
  routedBy: WriteRouteSource;
  aboutSource: WriteAboutSource;
  ignoredDefaultAbout?: IgnoredDefaultAboutEntry[];
  relatedActive?: RelatedActiveEcho[];
  proposalHint?: string;
  openProposalsOnObject?: OpenProposalsOnObjectEcho;
  retiredIds?: string[];
  boundRules?: BoundRuleEcho[];
  applicableGuidance?: ApplicableGuidance;
  guidanceDigest?: string | null;
  resolvedViaAlias?: AboutAliasResolutionItem[];
  /** Recent same-realm changes by other actors since the session's lastReadSeq (advisory, never blocks writes) */
  collisionHints?: ChangeLogEntry[];
  unfiled?: boolean;
  suggestedObjects?: SuggestedObjectEcho[];
  suggestionsSkipped?: boolean;
  createObjectHint?: string;
  unlinkedBodyMentions?: UnlinkedBodyMentions;
}

export interface SurfaceRawAddInput {
  in?: string;
  kind?: SeabedKind;
  text: string;
  topicId?: string;
  sourceRef?: string;
  /** Explicit object refs (`<kind>:<name>`, `/<realm>/<kind>:<name>`, `obj_...`). Never inherits default about; exempt from require_about; honors token strict_about. */
  about?: string[];
  strictAbout?: boolean;
  occurredAt?: string | null;
  sensitivity?: Sensitivity;
  idempotencyKey?: string;
  workspaceHint?: string | null;
  /** Optional private origin session identifier (strictly separate from public MindPulse session tags; HMAC-hashed on committed insert). */
  originSessionId?: string | null;
  /** Optional pre-uploaded immutable attachments (`uploadId` + required `caption`) */
  attachments?: AttachmentInput[];
}

export interface SurfaceCreateUploadTicketInput {
  filename: string;
  mime: string;
  bytes: number;
  sha256: string;
}

export interface SurfaceMoveInput {
  entryIds: string[];
  targetRealmRef: string;
  dryRun?: boolean;
  /** Optional CAS guard: verify every entry currently resides in this realm before moving (ideal for inbox triage) */
  expectedFromRealmRef?: string;
  idempotencyKey?: string;
}

export interface SurfaceSettleInput {
  in?: string;
  about?: string;
  layer: DistillationLayer;
  periodKey?: string;
  narrativeMd?: string;
  sourceIds?: string[];
}

export interface SurfaceAddRuleInput {
  mode?: "preview" | "commit";
  in: string;
  title: string;
  body: string;
  subtype?: RuleSubtype;
  reclassify?: boolean;
  bindingMode?: RuleBindingMode;
  about?: string[];
  supersedes?: string[];
  because?: string[];
  reviewSha?: string;
  expectedHead?: string | null;
  occurredAt?: string | null;
  sensitivity?: Sensitivity;
  idempotencyKey?: string;
  /** Optional private origin session identifier (strictly separate from public MindPulse session tags; HMAC-hashed on committed insert). */
  originSessionId?: string | null;
  /** Local CLI explicit `--strict-about` / `--strict-about=false` flag for retries; never set on remote HTTP/MCP. */
  retryStrictAbout?: boolean;
  /** Local CLI explicit actor/scope flags (`--home`, `--org`, `--as-human`, `--actor`, `--family`); never set on remote HTTP/MCP. */
  retryLocalActor?: LocalActorRetryFlags;
}

export type SurfaceAddRulePreviewInput = SurfaceAddRuleInput & {
  mode: "preview";
};

export type SurfaceAddRuleCommitInput = SurfaceAddRuleInput & {
  mode?: "commit";
};

export type SurfaceAddRuleResult = AddRuleResult | RuleAddPreviewResult;

export interface SurfaceApproveRuleInput {
  mode: "preview" | "commit";
  proposalId: string;
  in?: string;
  subtype?: RuleSubtype;
  title?: string;
  body?: string;
  sensitivity?: Sensitivity;
  bindingMode?: RuleBindingMode;
  about?: string[];
  supersedes?: string[];
  reclassify?: boolean;
  reviewSha?: string;
  expectedHead?: string | null;
  verdictBody?: string;
  idempotencyKey?: string;
  /** Optional private origin session identifier (strictly separate from public MindPulse session tags; HMAC-hashed on committed insert). */
  originSessionId?: string | null;
  /** Local CLI explicit actor/scope flags for preview confirmCommand; never set on remote HTTP/MCP. */
  retryLocalActor?: LocalActorRetryFlags;
}

export interface SurfaceRejectRuleInput {
  mode?: "preview" | "commit";
  proposalId: string;
  reason: string;
  reviewSha?: string;
  idempotencyKey?: string;
  /** Optional private origin session identifier (strictly separate from public MindPulse session tags; HMAC-hashed on committed insert). */
  originSessionId?: string | null;
}

export type SurfaceRejectRulePreviewInput = SurfaceRejectRuleInput & {
  mode: "preview";
};

export type SurfaceRejectRuleCommitInput = SurfaceRejectRuleInput & {
  mode?: "commit";
};

export type SurfaceRejectRuleResult = RejectRuleResult | RejectRulePreviewResult;

export interface SurfaceRedactInput {
  entryId: string;
  reason?: string;
}

export interface SurfaceCreateRealmInput {
  parentRef: string;
  slug: string;
  name: string;
  scope?: string | null;
}

export interface SurfaceUpdateRealmInput {
  ref: string;
  name?: string;
  scope?: string;
}

export interface SurfaceMountRealmInput {
  viewerRef: string;
  targetRef: string;
  scope?: MountScope;
}

export interface SurfaceCreateTokenInput {
  actorId: string;
  actorKind: "human" | "agent";
  actorFamily?: string | null;
  actorRole?: ActorRole;
  boundRealmRef?: string | null;
  writeScope?: TokenWriteScope;
  noPulse?: boolean;
  strictAbout?: boolean;
  requireAbout?: boolean;
  label?: string | null;
}

export interface SurfaceUpdateTokenInput {
  tokenId: string;
  strictAbout?: boolean;
  requireAbout?: boolean;
  noPulse?: boolean;
}

export interface SurfaceCreateTokenResult {
  token: string;
  record: AuthTokenPublic;
}

export interface SurfaceCreateObjectInput {
  in?: string;
  kind: string;
  name: string;
  parentRef?: string | null;
  aliases?: string[];
  ifNotExists?: boolean;
}

export interface SurfaceMoveObjectInput {
  ref: string;
  parentRef: string | null;
}

export interface SurfaceDeleteObjectInput {
  ref: string;
}

export interface SurfaceLinkObjectInput {
  entryId: string;
  objectRef: string;
}

export interface SurfaceUnlinkObjectInput {
  entryId: string;
  objectRef: string;
}

export interface SurfaceSetObjectStateInput {
  ref: string;
  state: ObjectState;
  label?: string;
  since?: string;
  because?: string;
}

export interface SurfaceSetObjectScopeInput {
  ref: string;
  scope: string | null;
}

export interface SurfaceUpdateObjectAliasesInput {
  ref: string;
  add?: string[];
  remove?: string[];
}

/**
 * First stable public TypeScript contract of Meru Mind (v0.3+).
 * Hides raw `DbPort` completely so local CLI/SDK, stdio MCP, HTTP REST, Streamable HTTP MCP,
 * and browser governance clients all execute through the exact same policy choke point.
 */
export interface MindSurface {
  readonly mode: "local" | "remote";
  readonly principal: Principal;

  whoami(): Promise<WhoamiResult>;
  tree(params?: SurfaceTreeParams): Promise<TreeResult>;
  ls(params?: SurfaceLsParams): Promise<LsResult>;
  show(params: SurfaceShowParams): Promise<ShowResult>;
  search(params: SurfaceSearchParams): Promise<SearchResult>;
  grep(params: SurfaceGrepParams): Promise<GrepResult>;
  changes(params?: SurfaceChangesParams): Promise<ChangesResult>;
  write(params: SurfaceWriteInput): Promise<SurfaceWriteResult>;
  rawAdd(params: SurfaceRawAddInput): Promise<SeabedEntry>;
  settle(params: SurfaceSettleInput): Promise<Distillation>;
  move(params: SurfaceMoveInput): Promise<MoveEntriesResult>;
  getEntryChain(entryId: string): Promise<ShowSupersedeChainResult>;

  // Human governance operations (Cookie sessions receive 403 + CLI command for irreversible/scope-widening verbs;
  // official built-in Studio Cookie sessions may perform preview -> commit rule governance when enabled)
  addRule(params: SurfaceAddRulePreviewInput): Promise<RuleAddPreviewResult>;
  addRule(params: SurfaceAddRuleCommitInput): Promise<AddRuleResult>;
  addRule(params: SurfaceAddRuleInput): Promise<SurfaceAddRuleResult>;
  approveRule(params: SurfaceApproveRuleInput): Promise<ApproveRuleResult>;
  rejectRule(params: SurfaceRejectRulePreviewInput): Promise<RejectRulePreviewResult>;
  rejectRule(params: SurfaceRejectRuleCommitInput): Promise<RejectRuleResult>;
  rejectRule(params: SurfaceRejectRuleInput): Promise<SurfaceRejectRuleResult>;
  redact(params: SurfaceRedactInput): Promise<RedactResult>;
  createRealm(params: SurfaceCreateRealmInput): Promise<Realm>;
  updateRealm(params: SurfaceUpdateRealmInput): Promise<Realm>;
  mountRealm(params: SurfaceMountRealmInput): Promise<RealmMount>;
  unmountRealm(params: { viewerRef: string; targetRef: string }): Promise<boolean>;
  archiveRealm(params: { ref: string }): Promise<RealmArchiveResult>;
  unarchiveRealm(params: { ref: string }): Promise<RealmUnarchiveResult>;
  setOrgPolicy(params: { policy: OrgPolicy }): Promise<Organization>;

  // Server token management (human bearer/local only)
  createToken(params: SurfaceCreateTokenInput): Promise<SurfaceCreateTokenResult>;
  listTokens(params?: { includeRevoked?: boolean }): Promise<AuthTokenPublic[]>;
  updateToken(params: SurfaceUpdateTokenInput): Promise<AuthTokenPublic>;
  revokeToken(params: { tokenId: string }): Promise<boolean>;

  // Object lifecycle management (v0.6.5 remote & local parity)
  createObject(params: SurfaceCreateObjectInput): Promise<CreateObjectResult>;
  moveObject(params: SurfaceMoveObjectInput): Promise<MindObject>;
  deleteObject(params: SurfaceDeleteObjectInput): Promise<boolean>;
  linkObject(params: SurfaceLinkObjectInput): Promise<LinkObjectResult>;
  unlinkObject(params: SurfaceUnlinkObjectInput): Promise<boolean>;
  setObjectState(params: SurfaceSetObjectStateInput): Promise<ObjectStateSetResult>;
  setObjectScope(params: SurfaceSetObjectScopeInput): Promise<ObjectScopeSetResult>;
  updateObjectAliases(
    params: SurfaceUpdateObjectAliasesInput,
  ): Promise<ObjectAliasUpdateResult>;

  // Unified online/local batch import & independent verification (v0.6.5)
  importBatch(params: ImportBatchInput): Promise<ImportBatchResult>;
  verifyImport(params: VerifyImportInput): Promise<VerifyImportResult>;

  // External WorkProvider SSOT bindings & live queries (v0.5; zero task tables in mind-core)
  bindWork(params: {
    realmRef: string;
    provider: string;
    config: Record<string, unknown>;
  }): Promise<WorkBindingRecord>;
  unbindWork(params: { realmRef: string }): Promise<boolean>;
  listWorkBindings(): Promise<WorkBindingRecord[]>;
  resolveWork(params: {
    realmRef?: string;
    items: string[];
  }): Promise<SafeResolveResult>;
  listReadyWork(params?: {
    realmRef?: string;
    limit?: number;
    cursor?: string;
  }): Promise<SafeListReadyResult>;

  // Immutable entry attachments (v0.9.0; two-phase signed upload & visibility-inherited download tickets)
  createUploadTicket(
    params: SurfaceCreateUploadTicketInput,
  ): Promise<UploadTicketResult>;
  getAttachmentDownloadTicket(
    attachmentId: string,
    options?: { includeDescendantSeabed?: boolean; download?: boolean },
  ): Promise<AttachmentDownloadTicket>;

  close(): Promise<void>;
}
