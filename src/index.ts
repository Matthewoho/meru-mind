import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalSignedAttachmentAdapter } from "./adapters/attachment-local.js";
import { LocalBlobStore } from "./adapters/blob-store.js";
import { createEmbedderFromEnv } from "./adapters/embedder.js";
import { FrozenDriveAdapter } from "./adapters/frozen-drive.js";
import { LocalFsDriveAdapter } from "./adapters/local-drive.js";
import { SqliteDb } from "./adapters/sqlite-db.js";
import { resolveMaxAttachmentBytes } from "./engine/attachments.js";
import { LedgerEngine } from "./engine/ledger.js";
import { ImporterEngine } from "./engine/importer.js";
import { ObjectEngine } from "./engine/objects.js";
import { closeGrepWorker } from "./engine/grep-executor.js";
import { SeaEngine } from "./engine/sea.js";
import { SliceExporter } from "./engine/slice.js";
import {
  acquireStoreWriterLease,
  type StoreWriterLeaseHandle,
} from "./server/writer-lock.js";
import type {
  AttachmentStoragePort,
  BlobPort,
  DbPort,
  DrivePort,
  EmbedderPort,
} from "./ports.js";
import { MindError } from "./types.js";

export * from "./types.js";
export * from "./record-semantics.js";
export * from "./rule-semantics.js";
export * from "./policy.js";
export * from "./ports.js";
export {
  CURRENT_FTS_BODY_VERSION,
  CURRENT_SCHEMA_VERSION,
  META_KEY_FTS_BODY_VERSION,
  SqliteDb,
  migrateV18StoreOffline,
  normalizeForFts,
  parseSearchQuery,
  buildFtsMatchExpression,
  buildDateLiteralFtsExpr,
  CJK_COVERAGE_THRESHOLD,
  type DateConcept,
  type MigrateV18OfflineOptions,
  type MigrateV18OfflineResult,
  type SearchConcept,
  type ParsedSearchQuery,
} from "./adapters/sqlite-db.js";
export { computeHighlightRanges, placeholders } from "./query/fts-query.js";
export {
  MAX_IF_RULES_CHANGED_DIGESTS,
  GUIDANCE_DIGEST_RE,
  MAX_UNLINKED_BODY_MENTIONS,
  MAX_APPLIES_WHEN_CHARS,
  compareByteOrder,
  normalizeExactTitle,
  buildDecisionAppliesWhenTryHint,
  validateAppliesWhen,
  parseStrictInt,
  parseNonNegativeSafeInt,
  normalizeIsoBound,
  validateIsoRange,
  validateStrictOccurredAt,
  formatChangesSinceError,
  validateIfRulesChangedDigests,
  matchesGuidanceDigest,
  extractUnlinkedBodyMentions,
} from "./query/params.js";
export {
  EVERYDAY_VERBS,
  EVERYDAY_VERB_FLAGS,
  GLOBAL_FLAGS,
  REMOVED_FLAG_HINTS,
  isEverydayVerb,
  getAllowedEverydayFlags,
  assertAllowedFlags,
  assertAllowedEverydayFlags,
  type CliMode,
  type EverydayVerb,
  type EverydayVerbFlagSpec,
} from "./cli-flags.js";
export {
  detectPlaintextSecret,
  assertNoAccidentalSecret,
  type SecretPatternMatch,
} from "./engine/secret-guard.js";
export {
  MAX_SCOPE_CHARS,
  normalizeScopeText,
  type NormalizeScopeTextOptions,
} from "./engine/scope-text.js";
export {
  GREP_DEFAULT_LIMIT,
  GREP_MAX_ALTERNATIVES,
  GREP_MAX_CONTEXT,
  GREP_MAX_LIMIT,
  GREP_MAX_LINE_CODEPOINTS,
  GREP_MAX_LINES_PER_ENTRY,
  GREP_MAX_PAGE_BYTES,
  GREP_MAX_PATTERN_CHARS,
  GREP_MAX_SCANNED_BYTES,
  GREP_MAX_SCANNED_ENTRIES,
  GREP_MIN_TERM_CODEPOINTS,
  GREP_YIELD_INTERVAL,
  anyTextMatchesGrep,
  collectSanitizedPayloadStrings,
  compileGrepPlan,
  escapeRegexLiteral,
  extractProvableLiteralsForAliasTip,
  extractSanitizedPayloadLines,
  foldWithOffsetMap,
  formatGrepMessage,
  grepKindBucketAndPriority,
  matchBlocksWithGrep,
  parseGrepContext,
  parseGrepPatterns,
  parseGrepSort,
  sanitizeCompactTitle,
  sanitizeSingleLineControlChars,
  sliceCenteredMatchLine,
  sliceRegexMatchLine,
  type CompiledGrepPlan,
  type FoldedOffsetMap,
  type GrepEntryMatchResult,
  type GrepLineDescriptor,
  type GrepNeedle,
  type GrepTextBlock,
  type ParsedGrepPattern,
} from "./engine/grep.js";
export {
  closeGrepWorker,
  getDefaultGrepExecutor,
  GrepRegexExecutor,
  runGrepRegexBatch,
  type GrepRegexExecutorOptions,
  type GrepWorkerBatchItem,
  type GrepWorkerBlockResult,
  type GrepWorkerExecutorStats,
  type GrepWorkerLineHit,
  type GrepWorkerRunOptions,
} from "./engine/grep-executor.js";
export {
  BRIEF_UNFILED_COUNT_CAP,
  MENTIONS_BODY_SCAN_MAX_CHARS,
  MENTIONS_CANDIDATE_CAP,
  MENTIONS_GENERIC_ALIAS_BREAKER,
  MENTIONS_IN_MEMORY_SCAN_THRESHOLD,
  MENTIONS_WINDOW_DAYS,
  UNFILED_RECORD_KINDS,
  UNFILED_RECORD_KINDS_SET,
  buildAliasFtsExpr,
  buildBoundedScanText,
  buildLiteralKindNameRegex,
  buildVisibleObjectLookup,
  findRelatedMentionsForObject,
  findUnfiledMentionsForObject,
  isRecordUnfiledRelativeToVisibleObjects,
  isUnfiledSearchHit,
  normalizeObjectTagKey,
  type RelatedMentionMatch,
  type RelatedMentionsResult,
  type UnfiledMentionsResult,
} from "./engine/unfiled.js";
export type {
  MindSurface,
  SurfaceTreeParams,
  SurfaceLsParams,
  SurfaceShowParams,
  SurfaceSearchParams,
  SurfaceGrepParams,
  SurfaceChangesParams,
  SurfaceWriteInput,
  SurfaceWriteResult,
  SurfaceRawAddInput,
  SurfaceMoveInput,
  SurfaceSettleInput,
  SurfaceAddRuleInput,
  SurfaceAddRulePreviewInput,
  SurfaceAddRuleCommitInput,
  SurfaceAddRuleResult,
  SurfaceApproveRuleInput,
  SurfaceRejectRuleInput,
  SurfaceRejectRulePreviewInput,
  SurfaceRejectRuleCommitInput,
  SurfaceRejectRuleResult,
  SurfaceRedactInput,
  SurfaceCreateRealmInput,
  SurfaceCreateUploadTicketInput,
  SurfaceUpdateRealmInput,
  SurfaceMountRealmInput,
  SurfaceCreateTokenInput,
  SurfaceCreateTokenResult,
  SurfaceUpdateTokenInput,
  SurfaceCreateObjectInput,
  SurfaceMoveObjectInput,
  SurfaceDeleteObjectInput,
  SurfaceLinkObjectInput,
  SurfaceUnlinkObjectInput,
  SurfaceSetObjectScopeInput,
  SurfaceSetObjectStateInput,
  SurfaceUpdateObjectAliasesInput,
} from "./surface.js";
export {
  finalizeRedactedAttachments,
  isOrgRootHumanAdmin,
  isOrgRootHumanRuleAdmin,
  LocalMindSurface,
  markAttachmentsSwept,
  type LocalMindSurfaceOptions,
} from "./surface-local.js";
export {
  RemoteMindSurface,
  type RemoteMindSurfaceOptions,
} from "./surface-remote.js";
export {
  ChangeWakeBus,
  MindPump,
  type PumpPollParams,
  type PumpPollResult,
} from "./server/pump.js";
export {
  TOKEN_PREFIX,
  DEFAULT_SSO_TOKEN_TTL_DAYS,
  MAX_DISPLAY_NAME_CHARS,
  sanitizeDisplayName,
  hashAuthToken,
  generateAuthTokenPlaintext,
  toPublicToken,
  createAuthToken,
  updateAuthToken,
  resolvePrincipalFromToken,
  isPrincipalTokenActive,
  TokenTouchThrottle,
  DEFAULT_TOKEN_TOUCH_THROTTLE_MS,
  type CreateAuthTokenParams,
  type CreateAuthTokenResult,
  type UpdateAuthTokenParams,
} from "./server/tokens.js";
export {
  OidcManager,
  OIDC_TX_COOKIE_PREFIX,
  OIDC_HOST_TX_COOKIE_PREFIX,
  DEVICE_TX_COOKIE_NAME,
  DEVICE_HOST_TX_COOKIE_NAME,
  INVITE_TX_COOKIE_NAME,
  INVITE_HOST_TX_COOKIE_NAME,
  INVITE_CODE_PREFIX,
  MAX_PENDING_DEVICE_CODES_GLOBAL,
  normalizeIpRateLimitKey,
  isTrustedProxyIp,
  extractClientIp,
  loadOidcConfigFromEnv,
  sanitizeReturnTo,
  hashInviteCode,
  toPublicInvite,
  createInvite,
} from "./server/oidc.js";
export {
  MAX_HARNESS_SESSION_CHARS,
  MAX_HARNESS_CLIENT_CHARS,
  PARENT_MAP_TTL_MS,
  MAX_PARENT_MAP_ENTRIES,
  sanitizeHarnessSessionId,
  sanitizeHarnessClientHint,
  resolveParentMapFilePath,
  recordHarnessParentLink,
  lookupHarnessParentSession,
  resolveHarnessSessionContext,
  resolvePrivateOriginSessionId,
  type HarnessParentMapEntry,
  type HarnessParentMapSchema,
  type HarnessSessionContext,
} from "./harness-session.js";
export {
  DEFAULT_RELEASES_API_URL,
  compareSemver,
  detectInstallMode,
  checkForUpgrade,
  runUpgrade,
  formatUpgradeMarkdown,
  type InstallMode,
  type InstallInfo,
  type RemoteServerVersionInfo,
  type UpgradeCheckResult,
  type UpgradeRunResult,
  type ExecFileFn,
  type DetectInstallModeOptions,
  type CheckForUpgradeOptions,
  type RunUpgradeOptions,
} from "./upgrade.js";
export {
  resolveCredentialsFilePath,
  readCredentialsFile,
  saveProfileCredential,
  lookupSavedCredential,
  normalizeServerUrlKey,
  type SavedProfileCredential,
  type CredentialsFileSchema,
} from "./credentials.js";
export {
  SERVE_LOCK_FILENAME,
  resolveLockControlDir,
  readLiveServeLock,
  assertNoLiveServeLock,
  acquireServeWriterLock,
  acquireStoreWriterLease,
  tryAcquireStoreWriterLease,
  type ServeLockInfo,
  type ServeWriterLockHandle,
  type StoreWriterLeaseHandle,
} from "./server/writer-lock.js";
export {
  startMindServer,
  SERVER_VERSION,
  type AccessLogEntry,
  type MindServerOptions,
  type MindServerHandle,
} from "./server/http-server.js";
export { createSurfaceMcpServer } from "./server/mcp-http.js";
export {
  MindPulseStore,
  pulseVisibilityMetaKey,
  getActorPulseVisibility,
  setActorPulseVisibility,
  sanitizeActorDisplayName,
  sanitizeClientHint,
  sanitizeObservedActivity,
  sanitizePulseNoteText,
  sanitizePulseHeaderNote,
  MAX_FOCUS_REFS,
  MAX_FOCUS_ITEM_CHARS,
  MAX_NOTE_CHARS,
  MAX_ACTIVITY_CHARS,
  MAX_TRAIL_ITEMS,
  MAX_TRAIL_ITEMS_PER_NAMESPACE,
  PULSE_SNAPSHOT_VERSION,
  MAX_SESSION_TAG_CHARS,
  MAX_CLIENT_HINT_CHARS,
  MAX_ACTOR_DISPLAY_NAME_CHARS,
  MAX_TOTAL_SESSIONS,
  MAX_COOKIE_SESSIONS_PER_PRINCIPAL,
  ONLINE_WINDOW_MS,
  SILENT_WINDOW_MS,
  ACTIVE_PEER_WINDOW_MS,
  STALE_EVICT_MS,
  TURN_ENDED_EVICT_MS,
  type PulseEntry,
  type PulseAssetClass,
  type PulseCursor,
  type PulseVisibility,
  type PulseKeyInput,
  type PulseOverlap,
  type PulseDeclareResult,
  type InFlightWorkGroup,
  type PulseListResult,
} from "./server/pulse.js";
export {
  normalizeDeterministicKey,
  normalizeTargetKeys,
  extractDeterministicKeysFromText,
  describeTargetKey,
  MAX_TARGET_KEYS,
  MAX_TARGET_KEY_CHARS,
  type PulseTargetKind,
} from "./server/pulse-keys.js";
export {
  PULSE_ACTION_OP_META,
  VALID_PULSE_ACTION_OPS,
  isKnownPulseActionOp,
  getPulseActionMeta,
  formatPulseActionSummaryEn,
  settlePulseAction,
  stripLoneSurrogates,
  truncateSurrogateSafe,
  type PulseActionOpMeta,
  type SettledPulseAction,
} from "./server/pulse-action.js";
export {
  withLivePulse,
  type LivePulseSessionContext,
} from "./server/live-pulse.js";
export {
  UiSessionManager,
  UI_SESSION_COOKIE_NAME,
  UI_HOST_SESSION_COOKIE_NAME,
  parseCookieHeader,
} from "./server/ui-auth.js";
export {
  STRICT_UI_CSP,
  buildUiCsp,
  buildMermaidFrameCsp,
  isLoopbackHost,
  assertWebDirAllowed,
  createUiRouteHandler,
  ejectDefaultUiShell,
} from "./server/ui-router.js";
export {
  CLIENT_JS_SOURCE,
  DEFAULT_FAVICON_SVG,
  DEFAULT_SHELL_HTML,
  DEFAULT_SHELL_CSS,
  DEFAULT_SHELL_JS,
} from "./server/ui-assets.js";
export { MARKDOWN_JS_SOURCE } from "./server/markdown-renderer.js";
export {
  MERMAID_FRAME_HTML_SOURCE,
  MERMAID_FRAME_JS_SOURCE,
} from "./server/mermaid-frame.js";
export { MERU_MIND_VERSION } from "./version.js";
export {
  ADVERSARIAL_FIXTURE_KEYS,
  DEMO_ORG_ID,
  seedAdversarialFixtures,
  seedDemoOrg,
  type AdversarialFixturesSummary,
  type DemoSeedSummary,
} from "./server/demo-seed.js";
export {
  attachPumpWebSocketServer,
  isOriginAllowed,
  isExactOriginAllowed,
  type AttachPumpWsOptions,
  type PumpWsHandle,
} from "./server/ws-pump.js";
export {
  validateWorkBindingConfig,
  resolveEnvSecretRef,
  formatDefaultAnnotateComment,
  type WorkRef,
  type WorkLocator,
  type StatusType,
  type ProviderCtx,
  type WorkItemSnapshot,
  type WorkResolveOutcome,
  type AnnotateNote,
  type WorkProvider,
  type WorkBindingRecord,
} from "./work/provider.js";
export {
  LinearWorkProvider,
  type LinearProviderOptions,
} from "./work/linear-provider.js";
export {
  GitHubWorkProvider,
  type GitHubProviderOptions,
} from "./work/github-provider.js";
export {
  WorkProviderRegistry,
  resolveWorkBindingForRealm,
  type CircuitBreakerConfig,
  type SafeResolveResult,
  type SafeListReadyResult,
} from "./work/registry.js";
export {
  DeliveryRetryWorker,
  type DeliveryWorkerOptions,
  type DeliveryDrainResult,
} from "./work/delivery-worker.js";
export {
  LocalSignedAttachmentAdapter,
  assertSafeAttachmentKey,
  type LocalSignedAttachmentAdapterOptions,
  type UploadTicketPayload,
  type DownloadTicketPayload,
} from "./adapters/attachment-local.js";
export { FrozenDriveAdapter } from "./adapters/frozen-drive.js";
export { LocalBlobStore } from "./adapters/blob-store.js";
export {
  NoopEmbedder,
  OpenAICompatibleEmbedder,
  createEmbedderFromEnv,
  isLoopbackEmbedUrl,
  normalizeAndValidateEmbedding,
} from "./adapters/embedder.js";
export {
  LocalFsDriveAdapter,
  normalizeSafeRelPath,
} from "./adapters/local-drive.js";
export {
  DEFAULT_MAX_ATTACHMENT_BYTES,
  HARD_MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_ENTRY,
  MAX_UNCONSUMED_UPLOADS_PER_ACTOR,
  MAX_UNCONSUMED_BYTES_PER_ACTOR,
  MAX_CAPTION_CHARS,
  ATTACHMENT_CARD_CAPTION_MAX,
  UPLOAD_TICKET_TTL_SEC,
  PENDING_UPLOAD_TTL_MS,
  MAX_ATTACHMENT_FILENAME_CHARS,
  MAX_INDEXABLE_ATTACHMENT_BODY_CHARS,
  OPAQUE_ATTACHMENT_NOT_FOUND,
  OPAQUE_UPLOAD_NOT_FOUND,
  attachmentBlocklistKey,
  normalizeAttachmentMime,
  resolvePreviewMode,
  isIndexableAttachmentCandidate,
  extractIndexableAttachmentBodyText,
  downloadTicketTtlSec,
  resolveMaxAttachmentBytes,
  sanitizeAttachmentFilename,
  validateSha256Hex,
  validateAttachmentCaption,
  validateAttachmentInputs,
  buildContentDisposition,
  buildContentCspHeader,
  toAttachmentCard,
  entryAttachmentText,
  appendAttachmentText,
  type NormalizedAttachmentMime,
} from "./engine/attachments.js";
export {
  ORIGIN_SESSION_HEADER,
  ORIGIN_SESSION_ENV,
  ORIGIN_SESSION_HMAC_META_PREFIX,
  OPAQUE_ORIGIN_SESSION_HASH_RE,
  STORED_ORIGIN_SESSION_HASH_PREFIX,
  STORED_ORIGIN_SESSION_HASH_RE,
  MAX_RAW_ORIGIN_SESSION_LEN,
  validateRawOriginSessionInput,
  encodeOriginSessionHeaderValue,
  decodeOriginSessionHeaderValue,
  isOpaqueOriginSessionHash,
  isStoredOriginSessionHash,
  isVerifiedStoredOriginSessionHash,
  originSessionHmacMetaKey,
  isOriginSessionMetaKey,
  computeOriginSessionHash,
  computeOriginSessionRowMac,
  getOriginSessionHmacKey,
  projectOriginSessionHash,
  sanitizePublicOriginSession,
} from "./engine/session-provenance.js";
export {
  LedgerEngine,
  DEFAULT_ROOT_REALM_SCOPE,
  assertValidIdempotencyKeyChars,
  computePayloadHash,
  isAllowedSupersedeKind,
  prepareAndPromoteAttachments,
  sweepAttachments,
  type PrepareAndPromoteAttachmentsParams,
  type PreparedAttachmentsResult,
} from "./engine/ledger.js";
export {
  collectDoctorGovernanceContext,
  runRealmDoctor,
  type DoctorBackupFreshness,
  type DoctorDecisionOnInactiveObjectItem,
  type DoctorFinding,
  type DoctorFindingCode,
  type DoctorGovernanceInput,
  type DoctorGovernanceRealmRow,
  type DoctorIndexCoverageGaps,
  type DoctorMissingAppliesWhenRealmRow,
  type DoctorReport,
  type DoctorRuleTextViolation,
  type DoctorSensingOptions,
  type DoctorSensingSignals,
  type DoctorSeverity,
  type DoctorStaleCitationItem,
  type DoctorUntriggerableMethodology,
} from "./engine/doctor.js";
export {
  canonicalizeJson,
  sha256Bytes,
  computeRecordContentSha256,
  computeSeabedContentSha256,
  computeFileContentSha256,
  buildWriteRecordPayload,
  REDACTED_CONTENT_BLOCKED_MSG,
  REDACTED_CONTENT_TRY_HINT,
} from "./engine/content-hash.js";
export {
  OPAQUE_FILE_NOT_FOUND,
  SAFE_SHELL_OBJECT_REF_RE,
  parseRefSyntax,
  buildRepairedAboutArgs,
  formatAboutCommandTryHint,
  formatCanonicalFileRef,
  formatStoredSourceRef,
  formatRealmQualifiedObjectRef,
  computeDuplicateObjectKeys,
  compareAmbiguousObjectCandidates,
  formatCanonicalObjectRef,
  formatShellSafeObjectRef,
  formatShellSafeArg,
  formatLosslessShellArg,
  resolveFileRef,
  resolveChangeAboutFilter,
  resolveReadOnlyPathAliasFallback,
  resolveUnifiedObjectRead,
  resolveAboutRefsForWrite,
  type AboutAliasResolutionItem,
  type AboutAmbiguousAliasCandidate,
  type AboutAmbiguousAliasItem,
  type AboutUnresolvedRefItem,
  type AboutWriteCommand,
  type ExplicitInRealm,
  type LocalActorRetryFlags,
  type ParsedRef,
  type ReadOnlyPathAliasFallbackResult,
  type ResolveAboutRefsForWriteResult,
  type UnifiedObjectResolution,
  type WriteRetryContext,
} from "./engine/refs.js";
export {
  assertRequireAboutDeclared,
  assertStrictAboutResolved,
  formatCreateObjectHint,
  suggestVisibleObjectsForWriteText,
  writeEverydayConclusion,
  collectWriteApplicableGuidance,
  findBoundRulesForEcho,
  findCrossKindVisibleObjectsForUnresolvedAbout,
  findSameKindNearNameVisibleObjects,
  findRelatedActiveForEcho,
  parseStrictAboutEnv,
  resolveWriteTargetRealm,
  EVERYDAY_WRITE_KINDS,
  buildWriteEcho,
  resolveEffectiveWriteAbout,
  validateDefaultAboutHint,
  validateExplicitWriteAbout,
  MAX_WRITE_ECHO_SUGGESTIONS,
  MAX_WRITE_ECHO_VISIBLE_ALIASES,
  type BoundRuleEcho,
  type CrossKindObjectMatch,
  type SameKindNearNameMatch,
  type EffectiveWriteAboutResolution,
  type ExplicitWriteAboutValidation,
  type IgnoredDefaultAboutEntry,
  type OpenProposalOnObjectItem,
  type OpenProposalsOnObjectEcho,
  type RelatedActiveEcho,
  type SuggestedObjectEcho,
  type SurfaceWriteParams,
  type ResolveWriteTargetParams,
  type ResolvedWriteTarget,
  type WriteAboutSource,
  type WriteEchoResult,
  type WriteTextObjectSuggestion,
} from "./engine/surface-write.js";
export {
  discoverProcessDefaultAbout,
  discoverWorkspaceAboutMarker,
  discoverWorkspaceRealmMarker,
  isValidDefaultAboutRef,
  MAX_DEFAULT_ABOUT_REFS,
  parseDefaultAboutEnv,
  WORKSPACE_ABOUT_MARKER_FILE,
  WORKSPACE_REALM_MARKER_FILE,
  type DefaultAboutHint,
  type DefaultAboutSource,
  type WorkspaceAboutMarker,
  type WorkspaceRealmMarker,
} from "./engine/workspace-marker.js";
export {
  mapMindErrorCodeToWire,
  toSurfaceError,
  formatSurfaceErrorText,
} from "./format/errors.js";
export {
  compileAliasMatcher,
  createInactiveBadgeResolver,
  formatInactiveBadge,
  formatInactiveBadgesMarkdown,
  isAliasRowMentionEligible,
  isEligibleAliasForm,
  isValidCalendarDate,
  matchesAliasForm,
  matchesCompiledAlias,
  MAX_ALIAS_LENGTH,
  MAX_EXPLICIT_ALIASES_PER_OBJECT,
  normalizeAlias,
  isPathAliasInput,
  OBJECT_STATE_LABEL_RE,
  PATH_ALIAS_RE,
  validateExplicitAliasInput,
  validateStrictIsoDate,
  type CompiledAliasMatcher,
  type InactiveBadgeResolver,
} from "./format/inactive-badges.js";
export {
  ObjectEngine,
  normalizeResourceTag,
  normalizeRealmPath,
  resolveRealmByPath,
  resolveVisibleRealm,
  assertNoObjectCycle,
  getDescendantObjectIds,
  validateObjectCreateBaseInputs,
  OPAQUE_REALM_NOT_FOUND,
  OPAQUE_OBJECT_NOT_FOUND,
  OPAQUE_ENTRY_NOT_FOUND,
} from "./engine/objects.js";
export {
  ImporterEngine,
  MAX_IMPORT_ITEM_BYTES,
  MAX_IMPORT_BATCH_ITEMS,
  MAX_VERIFY_MANIFEST_ITEMS,
  MAX_IMPORT_ITEM_SUPERSEDES,
  MAX_IMPORT_ITEM_REFS,
  MAX_IMPORT_ITEM_OBJECT_REFS,
  MAX_IMPORT_ITEM_RESOURCE_TAGS,
  MAX_IMPORT_MD_BYTES,
  normalizeSourceRef,
  decodeUtf8Strict,
  resolveImportSkipSecret,
  matchesExcludePattern,
  parseMarkdownDocument,
  resolveMostPreciseDeclaredTimestamp,
  planMarkdownImport,
  planJsonlImport,
  chunkImportBatchItems,
  planSourceVerification,
  chunkVerifyManifestItems,
  mergeVerifyImportResults,
  type ParsedMarkdownDoc,
  type PlanMarkdownImportResult,
  type PlanJsonlImportResult,
  type PlanSourceVerificationResult,
} from "./engine/importer.js";
export { exportRecordsAsMarkdown } from "./engine/export-md.js";
export {
  createBackupBundle,
  restoreBackupBundle,
  verifyBackupBundle,
  type BackupBundleAttachmentEntry,
  type BackupBundleCoverage,
  type BackupBundleDriveEntry,
  type BackupBundleFormat,
  type BackupBundleLegacyBlobEntry,
  type BackupBundleManifest,
  type BackupBundleResult,
  type BackupBundleSurfaceCoverage,
  type CreateBackupBundleParams,
  type RestoreBackupBundleParams,
  type RestoreBackupBundleResult,
  type VerifyBackupBundleParams,
  type VerifyBackupBundleResult,
} from "./engine/backup-bundle.js";
export {
  classifyRulesForViewer,
  collectActiveDecisionHeads,
  collectApplicableGuidance,
  collectApplicableMethodologies,
  collectBriefMethodologiesForRealm,
  collectObjectCardEntryIds,
  collectObjectScopedRules,
  collectWallRules,
  computeGoverningRealmIds,
  computeGovernanceInventoryForObject,
  computeGovernanceInventoryForRealm,
  computeGuidanceDigest,
  computeRuleBudgetForRealm,
  evaluateCardObjectFreshness,
  extractRuleBodyText,
  fetchActiveRuleAssetsInRealms,
  formatShortGuidanceDigest,
  hasActiveRulesOnObjectHierarchy,
  resolveRecordGovernanceScopes,
  sanitizeNarrativeForAgent,
  shouldAttachApplicableGuidance,
  shouldRenderApplicableGuidanceFooter,
  walkVisibleWithinAncestors,
  type GuidanceDigestRuleInput,
  type GuidanceObjectRefTarget,
  type GuidanceTargetScope,
  type RecordGovernanceScopeInput,
} from "./engine/object-rules.js";
export {
  assertNoNulByte,
  assertValidRuleWriteContent,
  computeRuleAddReviewSha,
  computeRuleApprovalReviewSha,
  computeRuleApprovalReviewShaV1,
  computeRuleApprovalReviewShaV1WithVerdictBody,
  computeRuleApprovalReviewShaV2,
  computeRuleRejectReviewSha,
  deriveRuleGovernanceIdempotencyKey,
  normalizeReviewShaPrefix,
  parseOptionalRuleSubtype,
  REVIEW_SHA_PREFIX_RE,
  type RuleAddReviewShaInput,
  type RuleApprovalReviewShaInput,
  type RuleHeadBindingDigest,
  type RuleRejectReviewShaInput,
  type ValidatedRuleWriteContent,
} from "./engine/rule-validation.js";
export {
  createVisibilityHelpers,
  filterVisibleChangeFrames,
  parseDriveSourceRef,
  sanitizeRealmsForScope,
  type FilterableChangeFrame,
  type VisibilityHelpers,
} from "./engine/visibility.js";
export {
  buildCanonicalEntryContent,
  buildRecordFtsBody,
  buildSnippet,
  buildSnippetWithMeta,
  DEFAULT_SHOW_LIMIT,
  extractReadableText,
  isInternalMeruRef,
  MAX_SHOW_LIMIT,
  RECORD_PAYLOAD_REF_KEYS,
  stripMarkdownForSnippet,
  windowText,
  type SnippetConceptLike,
  type SnippetWithMeta,
  type WindowTextResult,
} from "./format/snippet.js";
export {
  isProposalWithinRecentWindow,
  parseStrictSqlCompatibleIsoMs,
  RECENT_PROPOSAL_WINDOW_DAYS,
  RECENT_PROPOSAL_WINDOW_MS,
  resolveProposalTimestampMs,
} from "./engine/proposals.js";
export {
  SeaEngine,
  MAX_CJK_SPAN_RUN_CHARS,
  CJK_SPAN_WINDOW_STRIDE,
  MAX_CJK_SPAN_WINDOWS,
  MAX_CJK_SPAN_SCANNED_CHARS,
  MAX_CJK_PROBE_RUNS,
  MAX_CJK_PROBE_TOTAL_CHARS,
  MAX_MATCHED_TERMS,
  MAX_EMBED_CHUNK_CHARS,
  EMBED_CHUNK_OVERLAP,
  MAX_EMBED_CHUNKS,
  DEFAULT_EMBED_CANDIDATE_COSINE,
  DEFAULT_EMBED_MIN_COSINE,
  DEFAULT_EMBED_STRONG_COSINE,
  chunkTextForEmbedding,
  type ResolveVisibleAttachmentResult,
} from "./engine/sea.js";
export {
  SliceExporter,
  restoreWritablePermissions,
} from "./engine/slice.js";
export {
  formatApplicableGuidanceFooter,
  formatBehaviorBadge,
  formatBriefMarkdown,
  formatCatMarkdown,
  formatChangesMarkdown,
  formatDoctorMarkdown,
  formatExportMdMarkdown,
  formatGenericMarkdown,
  formatImportBatchMarkdown,
  formatImportDryRunMarkdown,
  formatImportJsonlMarkdown,
  formatImportMdMarkdown,
  formatImportVerifyMarkdown,
  formatLsMarkdown,
  formatObjectCreateMarkdown,
  formatObjectsMarkdown,
  formatRecallMarkdown,
  formatReplayMarkdown,
  formatRuleApproveMarkdown,
  formatRuleRejectMarkdown,
  formatSearchMarkdown,
  formatGrepMarkdown,
  formatShowMarkdown,
  formatTagsMarkdown,
  formatThingsMarkdown,
  formatTokenListMarkdown,
  formatTreeMarkdown,
  formatWhoamiMarkdown,
} from "./format/markdown.js";

export interface MindEngineOptions {
  /** Runtime data home directory. Defaults to MERU_MIND_HOME or ~/.meru-mind */
  homeDir?: string;
  /** Optional custom ports (for testing or custom adapters) */
  db?: DbPort;
  blobs?: BlobPort;
  drive?: DrivePort;
  embedder?: EmbedderPort;
  attachmentStorage?: AttachmentStoragePort;
  /** Per-attachment byte ceiling (defaults to 100 MiB; configurable down only) */
  maxAttachmentBytes?: number;
  /** Override vector dimensions (must match embedder.dimensions) */
  vectorDimensions?: number;
  /** Enable sqlite-vec extension loading (default: true) */
  enableVector?: boolean;
  /** Internal flag set by `meru-mind serve` after acquiring the exclusive writer lock */
  isServerOwner?: boolean;
}

export interface MindEngine {
  readonly homeDir: string;
  readonly db: DbPort;
  readonly blobs: BlobPort;
  readonly drive: DrivePort;
  readonly embedder: EmbedderPort;
  readonly attachmentStorage: AttachmentStoragePort;
  readonly maxAttachmentBytes: number;
  readonly ledger: LedgerEngine;
  readonly objects: ObjectEngine;
  readonly sea: SeaEngine;
  readonly importer: ImporterEngine;
  readonly slice: SliceExporter;
  close(): Promise<void>;
}

/**
 * Resolves the default runtime home outside any source repository.
 */
export function resolveDefaultHomeDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = env.MERU_MIND_HOME?.trim();
  if (fromEnv) {
    return path.resolve(fromEnv);
  }
  return path.join(os.homedir(), ".meru-mind");
}

function realpathExistingPrefix(targetDir: string): string {
  const abs = path.resolve(targetDir);
  const parts: string[] = [];
  let cur = abs;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    parts.unshift(path.basename(cur));
    cur = parent;
  }
  const realBase = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return parts.length > 0 ? path.join(realBase, ...parts) : realBase;
}

function isInsideSourcePackage(targetDir: string): boolean {
  let cur = realpathExistingPrefix(targetDir);
  const root = path.parse(cur).root;
  while (cur !== root) {
    const pkgPath = path.join(cur, "package.json");
    if (fs.existsSync(pkgPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
          name?: string;
        };
        if (pkg.name === "@meru-mind/core") {
          return true;
        }
      } catch {
        // ignore invalid package.json
      }
    }
    cur = path.dirname(cur);
  }
  return false;
}

let activeMindEngineCount = 0;

export async function createMindEngine(
  options: MindEngineOptions = {},
): Promise<MindEngine> {
  const homeDir = path.resolve(options.homeDir ?? resolveDefaultHomeDir());

  // Prevent accidentally storing user runtime data inside the open-source repository tree.
  if (isInsideSourcePackage(homeDir)) {
    throw new MindError(
      "FORBIDDEN_HOME_PATH",
      `Refusing to store runtime data inside the @meru-mind/core repository (${homeDir}). Set MERU_MIND_HOME or --home to an external path (e.g. ~/.meru-mind).`,
    );
  }

  // Hold a lifetime OS-backed writer lease for standalone local engines so `meru-mind serve`
  // and `migrateV18StoreOffline` cannot acquire an exclusive lock while this engine is open.
  let writerLease: StoreWriterLeaseHandle | null = null;
  if (!options.isServerOwner && !options.db) {
    writerLease = acquireStoreWriterLease({
      homeDir,
      url: "local://engine",
    });
  }

  let openedDb: DbPort | null = null;
  let openedDrive: DrivePort | null = null;
  try {
    fs.mkdirSync(homeDir, { recursive: true });

    const embedder = options.embedder ?? createEmbedderFromEnv();
    const vectorDimensions = options.vectorDimensions ?? embedder.dimensions;

    const db =
      options.db ??
      new SqliteDb({
        dbPath: path.join(homeDir, "mind.sqlite"),
        vectorDimensions,
        enableVector: options.enableVector ?? true,
        skipWriterLease: true,
      });
    if (!options.db) {
      openedDb = db;
    }

    const blobs =
      options.blobs ?? new LocalBlobStore(path.join(homeDir, "blobs"));

    const drive: DrivePort =
      options.drive ?? new LocalFsDriveAdapter(path.join(homeDir, "drive"));

    const maxAttachmentBytes = resolveMaxAttachmentBytes(
      options.maxAttachmentBytes,
    );
    const attachmentStorage: AttachmentStoragePort =
      options.attachmentStorage ??
      new LocalSignedAttachmentAdapter({
        rootDir: path.join(homeDir, "attachments"),
      });

    await drive.init();
    if (!options.drive) {
      openedDrive = drive;
    }

    const ledger = new LedgerEngine(
      db,
      blobs,
      drive,
      embedder,
      attachmentStorage,
    );
    const objects = new ObjectEngine(db);
    const sea = new SeaEngine(db, blobs, drive, embedder, attachmentStorage);
    const importer = new ImporterEngine(db, ledger, sea);
    const slice = new SliceExporter(db, drive, ledger, sea, homeDir);

    activeMindEngineCount += 1;
    let engineClosed = false;

    return {
      homeDir,
      db,
      blobs,
      drive,
      embedder,
      attachmentStorage,
      maxAttachmentBytes,
      ledger,
      objects,
      sea,
      importer,
      slice,
      async close() {
        if (engineClosed) return;
        engineClosed = true;
        activeMindEngineCount = Math.max(0, activeMindEngineCount - 1);
        try {
          if (activeMindEngineCount === 0) {
            await closeGrepWorker();
          } else {
            await sea.close();
          }
        } finally {
          try {
            await drive.close();
          } finally {
            try {
              db.close();
            } finally {
              if (writerLease) {
                writerLease.release();
                writerLease = null;
              }
            }
          }
        }
      },
    };
  } catch (err) {
    if (openedDrive) {
      try {
        await openedDrive.close();
      } catch {
        // ignore close failure on aborted init
      }
    }
    if (openedDb) {
      try {
        openedDb.close();
      } catch {
        // ignore close failure on aborted init
      }
    }
    if (writerLease) {
      writerLease.release();
      writerLease = null;
    }
    throw err;
  }
}
