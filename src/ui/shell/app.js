// Meru Mind Official Built-In Studio UI
// Built strictly on the server-hosted `/_meru/client.js` contract (zero direct /v1/* calls, zero raw HTML injection, strict CSP).
import { createMindClient, applyHighlightRanges, computeHighlightRanges, loadMarkdownTools } from "/_meru/client.js";

const SVG_NS = "http://www.w3.org/2000/svg";

// Mirror of src/rule-semantics.ts (parity enforced by test/v095-rule-semantics-gate.test.ts)
const RULE_SUBTYPE_METHODOLOGY = "methodology";

function isRuleAsset(rec) {
  return rec?.kind === "rule";
}

function isBindingRule(rec) {
  return isRuleAsset(rec) && rec?.extKind !== RULE_SUBTYPE_METHODOLOGY;
}

function isMethodologyRule(rec) {
  return isRuleAsset(rec) && rec?.extKind === RULE_SUBTYPE_METHODOLOGY;
}

function makeMeruSubLogo(size = 18) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 400 400");
  svg.setAttribute("aria-hidden", "true");
  for (const [cls, pts] of [
    ["logo-left", "34,132 124,132 244,344 154,344"],
    ["logo-right", "366,132 276,132 200,266 244,344"],
    ["logo-top", "78,56 322,56 366,132 34,132"],
  ]) {
    const p = document.createElementNS(SVG_NS, "polygon");
    p.setAttribute("class", cls);
    p.setAttribute("points", pts);
    svg.appendChild(p);
  }
  return svg;
}

/* ==================== Single Source of Truth Vocabulary (EN + ZH-CN) ==================== */

const VOCAB = {
  en: {
    // Core domain concepts
    realms: "Realms",
    rootRealm: "Root",
    tabEntries: "Entries",
    tabObjects: "Objects",
    tabRules: "Rules",
    tabInbox: "Inbox",

    // Record kinds (certainty family)
    kindFinding: "Finding",
    kindDecision: "Decision",
    kindProposal: "Proposal",
    kindClaim: "Claim",
    kindVerdict: "Verdict",
    kindRule: "Rule",
    kindMethodology: "Methodology",
    kindEntry: "Entry",
    kindAll: "All",

    // Record statuses
    statusActive: "Active",
    statusSuperseded: "Superseded",
    statusRedacted: "Redacted",
    statusDraft: "Draft",
    statusArchived: "Archived",
    redactedTitle: "[Redacted]",
    redactedBody: "This entry has been permanently redacted.",

    // Rule origin & whisper banner
    ruleLocal: "Local",
    ruleInherited: "Inherited",
    ruleGroupRealmOwn: "Local",
    ruleGroupRealmInherited: "Inherited",
    ruleGroupRealmScoped: "Object-scoped",
    rulesBannerCount: (n) => "Rules (" + n + ")",
    rulesBannerHint: "Expand realm rules",
    rulesBannerCollapse: "Collapse realm rules",
    bindingRulesTab: "Rules",
    methodologiesTab: "Methodologies",
    governanceBinding: (n) => "Rules " + n,
    governanceMethodology: (n) => "Methodologies " + n,
    governancePending: (n) => "Pending proposals " + n,
    governancePendingStale: (n, stale) => "Pending proposals " + n + " (" + stale + " stale)",
    governanceDigestLabel: "Digest",
    governanceOverBudgetTitle: "Governance budget exceeded",
    governanceBannerExpand: "Expand rules & methodologies",
    governanceBannerCollapse: "Collapse rules & methodologies",
    governanceTabsLabel: "Governance categories",
    methodologyOpenHint: "Open full playbook",
    methodologyEmpty: "No methodologies in this scope.",
    bindingRulesEmpty: "No binding rules in this scope.",

    // Topbar & navigation
    toggleNav: "Toggle navigation",
    collapseSidebarTooltip: "Collapse sidebar (⌘\\)",
    expandSidebarTooltip: "Expand sidebar (⌘\\)",
    resizeSidebar: "Resize sidebar",
    resizeSidebarTooltip: "Drag to resize sidebar · Double-click to reset",
    searchPrompt: "Search entries, objects, realms...",
    newEntryTooltip: "New entry (C)",
    refreshTooltip: "Refresh (R)",
    showInspectorTooltip: "Show properties ([)",
    hideInspectorTooltip: "Hide properties ([)",
    realtimeStatusPrefix: "Realtime",
    realtimeWs: "Live (WebSocket)",
    realtimeLongPoll: "Live (Long-Poll)",
    realtimeConnecting: "Connecting",
    realtimeDisconnected: "Disconnected",
    realtimeAuthRequired: "Sign-in required",

    // Presence
    presence: "Presence",
    activeFocus: "Active",
    activeHere: "Active here",
    activeInChildren: "Active in child realms",
    expandRealm: "Expand child realms",
    collapseRealm: "Collapse child realms",
    expandActor: "Expand",
    collapseActor: "Collapse",
    inFlight: "By task",
    people: "By member",
    presenceGrouping: "Presence grouping",
    unkeyedSection: "No task",
    noActiveTasks: "No active tasks right now",
    browsingTag: "Browsing",
    browserClient: "Browser",
    actorHumanMember: "Human",
    collisionNote: "independent sessions working",
    sessionsPlural: "sessions",
    sessionSingle: "session",
    hereTag: "Here",
    nowTag: "now",
    loadMoreSessions: "Load more",
    noPresence: "No active sessions.",
    inspectWork: "Inspect work",
    memberActions: "Member actions",
    openRealmPrefix: "Open",
    copyActorId: "Copy actor ID",
    viewActorActivity: "View activity history",
    expandPresenceDrawer: "Expand activity drawer",
    collapsePresenceDrawer: "Collapse activity drawer",
    actorActivityBreadcrumb: "Activity",
    actorActivityLiveHeading: "Live now",
    actorActivityHistoryHeading: "History",
    actorActivityNoLive: "No active sessions right now.",
    actorActivityNoHistory: "No visible activity history in your current scope.",
    actorActivityLoading: "Loading activity…",
    actorActivityLoadFailed: "Could not load activity history.",
    actorActivityRetry: "Retry",
    actorActivityToday: "Today",
    actorActivityYesterday: "Yesterday",
    actorActivityKindRaw: "Raw",
    actorActivityFocusSession: "Selected session",
    actorActivityLoadMore: "Load more activity",
    actorActivityBackToRealm: "Back to realm",
    actorActivityOpenFull: "Open full activity history",
    pulseBrowsingRealm: (realm) => "Browsing " + realm,
    actorLiveNowLabel: "Now",
    actorLiveRecentLabel: "Recent",
    sessWorking: "Working",
    sessOnline: "Online",
    sessTurnEnded: (age) => "Ended " + age + " ago",
    sessSilent: (age) => "Silent " + age + " ago",
    sessActive: (age) => "Active " + age + " ago",
    sessQuiet: (age) => "Quiet " + age + " ago",
    dotOnlineWorking: "Working (live heartbeat)",
    dotOnline: "Online (live heartbeat)",
    dotPassive: "Recent memory activity (no live heartbeat)",
    dotTurnEnded: "Turn ended",
    dotCollision: "Multiple sessions editing concurrently",
    dotIdle: "No recent activity",
    inboxTooltip: "No realm assigned yet",
    actionWrite: "Write",
    actionRead: "Read",
    actionSearch: "Search",
    actionObject: "Object",
    actionSettle: "Settle",
    actionMove: "Move",
    actionNote: "Working",
    actionIdle: "Idle",
    lastWriteTag: "Last write",
    otherSessionsHeading: "Other sessions",
    pulseRawMessage: "message",
    pulseRawArtifact: "artifact",
    pulseRawEvidence: "evidence",
    pulseRawSignal: "signal",
    pulseRecordThing: "thing",
    pulseRecordClaim: "claim",
    pulseRecordProposal: "proposal",
    pulseRecordVerdict: "verdict",
    pulseRecordFinding: "finding",
    pulseRecordDecision: "decision",
    pulseRecordRule: "rule",
    pulseStateActive: "active",
    pulseStateInactive: "inactive",
    pulseOpInspectObject: (target) => "inspecting " + target,
    pulseOpReadEntry: (title) => title ? ('reading "' + title + '"') : "reading entry",
    pulseOpReadRaw: (rawKind) => rawKind ? ("reading raw (" + rawKind + ")") : "reading raw entry",
    pulseOpReadDistillation: (periodKey) => "reading distillation (" + periodKey + ")",
    pulseOpReadFile: (target) => "reading file:" + target,
    pulseOpSearch: (query) => query ? ('searching "' + query + '"') : "searching",
    pulseOpWriteEntry: (recordKind, title) =>
      recordKind && title
        ? ("wrote " + recordKind + ': "' + title + '"')
        : (recordKind ? ("wrote " + recordKind) : "wrote entry"),
    pulseOpAddRaw: (rawKind) => rawKind ? ("added raw (" + rawKind + ")") : "added raw entry",
    pulseOpSettle: (layer, target, periodKey) =>
      target ? ("settled " + layer + " for " + target) : ("settled " + layer + " (" + periodKey + ")"),
    pulseOpMoveEntries: (count) => "moved " + count + " " + (count === 1 ? "entry" : "entries"),
    pulseOpAddRule: (title) => title ? ('added rule: "' + title + '"') : "added rule",
    pulseOpCreateObject: (target) => "created " + target,
    pulseOpEnsureObject: (target) => "ensured " + target,
    pulseOpMoveObject: (target) => "moved " + target,
    pulseOpDeleteObject: (target) => "deleted " + target,
    pulseOpLinkObject: (target) => target ? ("linked " + target) : "linked object",
    pulseOpUnlinkObject: (target) => target ? ("unlinked " + target) : "unlinked object",
    pulseOpSetObjectState: (target, stateVal) => "set " + target + " state=" + stateVal,
    pulseOpUpdateObjectScope: (target) => "updated scope for " + target,
    pulseOpUpdateObjectAliases: (target) => "updated aliases for " + target,

    // Entries list & filters
    filterEntriesPlaceholder: "Filter entries...",
    showHistory: "Include history",
    loadMoreEntries: "Show more",
    loadingMoreEntries: "Loading...",
    loadMoreFailed: "Could not load more entries. Try again.",
    loadMoreWithTotal: (shown, total) => "Show more · " + shown + " of " + total,
    loadMoreShownOnly: (shown) => "Show more · " + shown + " shown",
    allEntriesShown: (total) => "All " + total + " shown",
    loadedEntriesCount: (n) => n + " shown",
    noFilteredEntries: "No entries match the current filter.",
    clearFilter: "Clear filter",
    noBodyText: "No body text.",

    // Teaching empty states
    emptyEntriesDesc: "Entries hold findings, decisions, and proposals shared with every agent in this realm.",
    emptyEntriesSubtree: (n, childCount) =>
      "No direct entries here yet. " + childCount + " child realms hold " + n + " entries — pick one on the left or press ⌘K to search.",
    newEntryBtn: "New Entry",
    emptyObjectsDesc: "Objects represent people, projects, and services. They appear automatically when entries link them with --about.",
    emptyObjectsHint: (realm) => 'meru-mind write --in ' + realm + ' --about service:api --title "..."',
    emptyObjectsFiltered: (q) => 'No objects matching "' + q + '".',
    filterObjectsPlaceholder: "Filter objects by name or type...",
    emptyRulesDesc: "Rules apply automatically to every agent in this realm. As a human-only guardrail, add rules from your terminal:",
    emptyInboxDesc: "Inbox is clear. Notes written without a target realm land here until you route them.",

    // Inbox triage
    chooseRealm: "Choose realm",
    moveToRealm: "Move",
    routedToast: (dest) => "Moved to " + dest,
    triageConflict: "Could not move entry (it may have been moved already).",

    // Composer modal
    composerTitle: (realm) => "New Entry · " + realm,
    composerClose: "Close (Esc)",
    composerKindLabel: "Entry kind",
    composerPlaceholderFinding: "What did you find or confirm?",
    composerPlaceholderDecision: "What was decided?",
    composerPlaceholderProposal: "What are you proposing?",
    composerBodyPlaceholder: "Add context, evidence, or details...",
    composerSave: "Save",
    composerSaving: "Saving...",
    composerTitleRequired: "Please enter a title before saving.",
    composerSavedToast: (realm) => "Saved to " + realm,
    composerSupersedesLabel: (title, id) =>
      "Supersedes proposal: " + (title ? (title + " (" + id + ")") : id),
    composerClearSupersedes: "Detach superseded proposal",
    composerLinkedAboutLabel: (refs) => "Linked: " + refs.join(", "),
    composerSecretBlocked: (pattern) =>
      "This looks like it contains a secret" +
      (pattern ? " (" + pattern + ")" : "") +
      ", so it wasn't saved. Remove the sensitive value or reference an environment variable name (e.g. env:API_KEY) and try again.",
    composerWriteFailed: "Could not save entry.",

    // Document Reader
    readerResolveProposal: "Resolve…",
    readerResolveProposalTooltip: "Write a decision or finding that supersedes this proposal",
    md: "Markdown view",
    raw: "Raw source",
    html: "HTML preview",
    readerViewMode: "Document view mode",
    htmlNotice: "Static HTML preview (scripts & network disabled).",
    htmlRender: "Render static preview",
    htmlHide: "Show raw source",
    payload: "Structured Payload",
    backToList: "Back to list",
    prevEntry: "Previous entry (K)",
    nextEntry: "Next entry (J)",
    mermaidDiagramView: "Diagram",
    mermaidSourceView: "Source",
    mermaidExpand: "Expand diagram",
    mermaidFit: "Fit to column",
    mermaidCopy: "Copy Mermaid source",
    mermaidCopied: "Copied",
    mermaidTooLarge: "Diagram exceeds 50,000-character limit; showing source.",
    mermaidTooMany: "Exceeded 20-diagram limit per document; showing source.",
    mermaidRenderFailed: "Mermaid syntax error — showing source: ",
    mermaidTimeout: "Mermaid render timed out — showing source.",

    // Attachments
    attachmentsLabel: "Attachments",
    attachmentsCountTooltip: (n) => n === 1 ? "1 attachment" : (String(n) + " attachments"),
    attachmentDownload: "Download",
    attachmentOpenNewTab: "Open in new tab",
    attachmentClosePreview: "Close preview (Esc)",
    attachmentLoading: "Opening…",
    attachmentLoadFailed: "Could not open attachment.",
    attachmentNotFound: "Attachment not found or no longer accessible.",
    attachmentForbidden: "You do not have permission to access this attachment.",
    attachmentMediaError: "Could not load attachment media.",
    attachmentMarkdownLoading: "Loading Markdown preview…",
    attachmentMarkdownTooLarge: "File exceeds the 256 KB inline preview limit. Download to read locally.",
    attachmentMarkdownFailed: "Could not load Markdown preview.",
    attachmentMatchedHint: (names) => "Matched attachment: " + names,
    attachmentMatchedInFilename: "filename",
    attachmentMatchedInCaption: "caption",
    attachmentMatchedInBoth: "filename & caption",
    attachmentParentEntry: "Parent entry",
    attachmentTicketUnavailable: "Attachment preview requires an updated client runtime.",

    // Right Inspector
    properties: "Properties",
    realmProperties: "Realm",
    objectProperties: "Object",
    closeInspector: "Close properties ([)",
    openDocument: "Open full document",
    linkedRefs: "Linked Objects & Tags",
    linkedContext: (n) => "Linked Entries (" + n + ")",
    supersedeChain: "History",
    headTag: "Current",
    activePeers: "Active Peers",
    actions: "Actions",
    copyId: "Copy ID",
    copyRef: "Copy Ref",
    copyLink: "Copy link",
    copyCmd: "Copy command",
    copiedToast: (what) => "Copied " + what,
    copiedLinkToast: "Copied link",
    copiedCmdToast: "Copied command",
    copyUnavailable: "Copy unavailable in this context",
    cliMoveCmd: "Copy CLI move command",
    cliRedactCmd: "Copy CLI redact command",
    cliMoveLabel: "Move via CLI",
    cliRedactLabel: "Redact via CLI",
    cliRequiresBearer: "Irreversible or cross-realm actions run via CLI with a Bearer token:",
    dismiss: "Dismiss",
    propId: "ID",
    propRef: "Ref",
    propKind: "Kind",
    propStatus: "Status",
    propRealm: "Realm",
    propAuthor: "Author",
    propRecorded: "Recorded",
    propSource: "Source",
    propPath: "Path",
    propName: "Name",
    propEntries: "Entries",
    propObjects: "Objects",
    propRules: "Rules",
    propMethodologies: "Methodologies",
    propLinked: "Linked",

    // Profile & Auth
    profileTooltip: "Profile & session",
    roleAdmin: "admin",
    roleMember: "member",
    actorHuman: "human",
    actorAgent: "agent",
    displayNameLabel: "Display name",
    displayNamePlaceholder: "Display name",
    save: "Save",
    saving: "Saving...",
    displayNameSaved: "Display name updated",
    saveFailed: "Failed to save",
    privateBrowsingLabel: "Private browsing",
    privateBrowsingTooltip: "When on, your browsing location and reads are visible only to you and ancestors",
    privateBrowsingOnToast: "Private browsing enabled",
    privateBrowsingOffToast: "Private browsing disabled",
    signOut: "Sign out",
    authTitleSso: "Sign in to Meru Mind",
    authTitleCli: "Sign in via CLI",
    authSsoDesc: "Continue with your team's single sign-on provider (OIDC).",
    authSsoBtn: "Sign in with SSO",
    authOrCli: "or CLI",
    authCliDescSso: "Sign in from your terminal or SSH session using an SSO device code:",
    authCliDescLocal: "Run this command in your terminal to open a single-use browser sign-in link:",
    copyLoginCmd: "Copy login command",

    // Search Modal & Workspace Search
    searchModalPlaceholder: "Search entries, objects, realms...",
    searchObjectsOnlyPlaceholder: "Quick find objects by name, alias, or type...",
    searchClose: "Close search",
    searchClear: "Clear search",
    searchHint: "Type to search entries, objects, and realms live.",
    searchShortQueryHint: "Type at least 2 characters, or press Enter to search now.",
    searchObjectsOnlyHint: "Type to filter visible objects across all realms.",
    searchScopeAll: "All visible",
    searchScopeRealm: "Current realm",
    searchScopeObject: "Current object",
    searchScopeLabel: "Search scope",
    searchKindLabel: "Entry kind filter",
    searchObjectsOnlyChip: "Objects only",
    searchObjectsOnlyDismiss: "Search all entries too",
    searchToggleHistory: "Include superseded history",
    searchToggleSeabed: "Include descendant raw archives",
    searchPromoteCanvas: "View all in workspace",
    searchKbdNav: "Navigate",
    searchKbdOpen: "Open",
    searchKbdWorkspace: "Workspace",
    searchLoading: "Searching...",
    searchLoadMore: "Load more",
    searchResultsCount: (n, hasMore) =>
      n + (hasMore ? "+" : "") + " " + (n === 1 && !hasMore ? "result" : "results"),
    canvasSearchTitle: "Search results",
    canvasSearchEditHint: "Edit query",
    canvasSearchClose: "Close search results",
    canvasSearchBackLabel: (q) => 'Search "' + q + '"',
    sidebarQuickFindObjects: "Quick find objects",
    objectStreamSearchTooltip: "Search this object's records",
    objectStreamSearchPlaceholder: "Search records in this object...",
    realmSearchPlaceholder: "Search entries in this realm...",
    searchSubtreeNotice: (realm) => "Searching " + realm + " and child realms",
    searchNoResults: (q) => 'No matching entries for "' + q + '".',
    searchNoMatches: (q) => 'No matching objects, realms, or entries for "' + q + '".',
    searchObjectsHeading: "Objects",
    searchRealmsHeading: "Realms",
    searchEntriesHeading: "Entries",
    searchPathAliasTag: "Path alias",
    searchUndated: "undated",
    searchScopeMixed: (parts) =>
      "Results span multiple scopes: " + parts + " — narrow with an object filter",
    searchFailed: "Search failed",

    // Settings Modal
    settings: "Settings",
    settingsTooltip: "Settings (⌘,)",
    closeSettings: "Close settings",
    appearance: "Appearance",
    realtimeAuth: "Realtime & Session",
    shortcuts: "Shortcuts",
    language: "Language",
    languageDesc: "Switch interface language between English and Simplified Chinese.",
    themeTitle: "Theme",
    themeDesc: "Monochromatic two-tone light or dark theme.",
    themeLight: "Light",
    themeDark: "Dark",
    surfaceTitle: "Surface Material",
    surfaceDesc: "A/B compare standard UI with real-time WebGL2 optical liquid glass on floating surfaces.",
    surfaceStandard: "Standard",
    surfaceLiquidGlass: "Liquid Glass",
    surfaceToggleTooltip: (on) => (on ? "Liquid Glass ON (click for Standard)" : "Surface: Standard (click for Liquid Glass)"),
    transportTitle: "Realtime Transport",
    transportDesc: "WebSocket primary with automatic Long-Poll fallback.",
    sessionScopeTitle: "Session Scope",
    sessionScopeDesc: "Browser sessions support reading, writing, and inbox routing. Irreversible actions stay CLI-only.",
    sessionScopeVal: "HttpOnly Cookie",
    shortcutHint: "Active when not typing in an input.",
    scSearch: "Open global search",
    scStep: "Focus next / previous entry",
    scOpen: "Open focused entry",
    scEsc: "Return to list / close dialog",
    scCompose: "Compose a new entry",
    scRefresh: "Refresh current realm",
    scInspector: "Toggle properties panel",
    scSidebar: "Toggle sidebar",
    scSettings: "Open settings",

    // Relative time
    timeJustNow: "just now",
    timeMinAgo: (m) => m + "m ago",
    timeHourAgo: (h) => h + "h ago",
    timeDayAgo: (d) => d + "d ago",

    // Object kinds (26 curated categories + custom slug support)
    objKindProject: "Project",
    objKindService: "Service",
    objKindPerson: "Person",
    objKindRepo: "Repo",
    objKindEnv: "Environment",
    objKindDatabase: "Database",
    objKindCluster: "Cluster",
    objKindDomain: "Domain",
    objKindVendor: "Vendor",
    objKindAccount: "Account",
    objKindTeam: "Team",
    objKindChannel: "Channel",
    objKindWorkflow: "Workflow",
    objKindModel: "Model",
    objKindAgent: "Agent",
    objKindIncident: "Incident",
    objKindTool: "Tool",
    objKindDoc: "Document",
    objKindQueue: "Queue",
    objKindStorage: "Storage",
    objKindNetwork: "Network",
    objKindKey: "Key",
    objKindMetric: "Metric",
    objKindApp: "App",
    objKindFeature: "Feature",
    objKindRegion: "Region",

    // New Object Modal & Directory
    newObjectTooltip: "New object (custom categories supported)",
    newObjectTitle: (realm) => "New Object · " + realm,
    newObjectKindLabel: "Category (kind)",
    newObjectKindPlaceholder: "service, database, or any custom slug...",
    newObjectKindInvalid: "Use lowercase letters, digits, hyphens, or underscores (cannot be \"file\").",
    newObjectNameLabel: "Name",
    newObjectNamePlaceholder: "e.g. billing-api, prod-pg",
    newObjectNameRequired: "Please enter an object name.",
    newObjectParentLabel: "Parent (optional)",
    newObjectParentPlaceholder: "e.g. project:platform",
    newObjectSubmit: "Create",
    newObjectSubmitting: "Creating...",
    newObjectCreatedToast: (ref) => "Created " + ref,
    newObjectCreateFailed: "Could not create object.",
    newObjectReadOnlyHint: "This realm is read-only in the browser session. Run this command via CLI:",
    objectsFilterAll: "All",

    // Center Object Page (v0.7.0)
    signalRules: "Rules",
    signalPeers: "Active peers",
    ruleGroupWall: "Realm rules",
    ruleGroupWallTooltip: "Binding rules inherited from this realm and ancestors",
    ruleGroupObject: "Object & ancestors",
    ruleGroupObjectTooltip: "Binding rules scoped to this object and its ancestors",
    ruleGroupWith: "Related object rules",
    ruleGroupWithTooltip: "Rules from linked comparison objects",
    objSecRecentProposals: "Recent proposals",
    objOlderProposalsNote: (n, days) =>
      n + " older proposal" + (n === 1 ? "" : "s") + " (>" + days + "d) not yet superseded",
    objViewAllProposals: "View all proposals",
    objMoreProposals: (n) => "+" + n + " more",
    objStreamFilterProposals: "Proposals",
    objStreamFilterClear: "Show all entries",
    objSecActiveDecisions: "Active Decisions",
    objSecNarrative: "Summary",
    objSecChildren: "Children",
    objSecCoOccurring: "Co-occurring",
    objSecRecordStream: "Record Stream",
    objEmptyStream: "No records linked to this object yet.",
    showMoreDecisions: (n) => "Show more (+" + n + ")",
    showFewerDecisions: "Show top 5",
    narrativeNonBinding: "AI Summary",
    narrativeNonBindingTooltip: "Generated by an agent; informational, not a binding rule",
    freshnessFresh: "Fresh",
    freshnessFreshTooltip: "Summary reflects the latest confirmed entries",
    freshnessSoftStale: "Newer entries",
    freshnessSoftStaleTooltip: (n) =>
      n ? (n + " newer entries added since this summary") : "Newer entries added since this summary",
    freshnessHardStale: "Outdated summary",
    freshnessHardStaleTooltip: "Summary is outdated because rules or decisions changed",
    freshnessReasonMissingBasis: "Outdated: summary is missing baseline scope metadata (re-settle required)",
    freshnessReasonDecisionSuperseded: (id, by) => id + " was superseded by " + by,
    freshnessReasonDecisionRemoved: (id) => "Decision " + id + " is no longer active",
    freshnessReasonRuleRemoved: (id, by) =>
      by ? ("Rule " + id + " was superseded by " + by) : ("Rule " + id + " is no longer active"),
    freshnessReasonRuleAdded: (id) => "New rule " + id + " added",
    freshnessReasonDecisionAdded: (n) =>
      "Newer entries since summary: +" + n + " decision" + (n === 1 ? "" : "s"),
    freshnessReasonSep: "; ",
    freshnessHardStaleSummary: (preview, total) =>
      "Outdated: " + preview + (total > 2 ? (" (" + total + " changes total)") : "") + " (re-settle required)",
    freshnessHardStaleRetracted: "Summary was invalidated because a cited rule changed or was redacted (re-settle required).",
    hardStaleExpand: "Show outdated text",
    hardStaleCollapse: "Hide outdated text",
    hardStaleLoading: "Loading historic text...",
    hardStaleUnavailable: "Historic text unavailable.",
    propParent: "Parent",
    propScope: "Scope",
    propAliases: "Aliases",
    propState: "State",
    objStateActive: "Active",
    objStateInactive: "Inactive",
    objStateArchived: "Archived",
    objStateSuperseded: "Superseded",

    // Slice 2 (v0.8.0): Object Forest, Unfiled Triage & Mentions
    objectsForest: "Objects",
    expandObjectKind: "Expand object group",
    collapseObjectKind: "Collapse object group",
    expandObjectChildren: "Expand child objects",
    collapseObjectChildren: "Collapse child objects",
    unfiledNav: "Unfiled",
    unfiledTooltip: () => "Not linked to any object",
    unfiledTitle: "Unfiled Records",
    unfiledSubtitle: (realm) => "Records in " + realm + " not yet linked to any visible object.",
    unfiledDeclaredNoneSubtitle: (realm) => "Records in " + realm + " explicitly declared as having no object. Link to any object to re-file.",
    backToRealm: "Back",
    selectAll: "Select all",
    selectedCount: (n) => n + " selected",
    chooseTargetObject: "Choose target object...",
    selectedObjectsCount: (m) => m + (m === 1 ? " object selected" : " objects selected"),
    clearSelection: "Clear",
    filterTargetObjects: "Filter objects...",
    noObjectsAvailable: "No visible objects available.",
    linkToObject: "Link to object",
    linkNToM: (n, m) => "Link " + n + " \u2192 " + m + (m === 1 ? " object" : " objects"),
    linkingObjects: "Linking...",
    copyCliAction: "Copy CLI",
    copyCliNM: (n, m) => "Copy CLI (" + n + "\u00d7" + m + ")",
    unfiledCopiedCliToast: (n) => "Copied " + n + " CLI link command" + (n === 1 ? "" : "s") + " (run with Bearer token)",
    unfiledCopiedNoneCliToast: (n) => "Copied " + n + " no-object CLI command" + (n === 1 ? "" : "s") + " (run with Bearer token)",
    unfiledReadonlyNotice: "Browser Cookie sessions are read-only in this realm. Select records and target objects to copy Bearer CLI commands.",
    unfiledMarkNone: "No object",
    unfiledMarkingNone: "Marking...",
    unfiledMarkNoneTooltip: "Mark selected records as explicitly having no object",
    unfiledMarkNoneReadonlyTooltip: "Copy CLI commands to mark selected records as no-object",
    unfiledMarkedNoneToast: (n) => "Marked " + n + " record" + (n === 1 ? "" : "s") + " as no-object",
    unfiledTagSelectTooltip: "Select records with this tag",
    unfiledIncludeImported: (k) => "Include imported (" + k + ")",
    unfiledDeclaredNoneToggle: "Declared none",
    unfiledEmpty: "All visible records in this realm are linked to objects.",
    unfiledDeclaredNoneEmpty: "No records in this realm are declared as no-object.",
    unfiledLinkedToast: (n, ref) => "Linked " + n + " record" + (n === 1 ? "" : "s") + " to " + ref,
    unfiledLinkedMultiToast: (n, m) => "Linked " + n + " record" + (n === 1 ? "" : "s") + " to " + m + " objects",
    unfiledPartialToast: (ok, err) => ok + " linked, " + err + " failed",
    unfiledMarkNonePartialToast: (ok, err) => ok + " marked, " + err + " failed",
    unfiledItemOk: "Linked",
    unfiledItemPending: "Linking...",
    unfiledFailedHeading: "Items requiring attention",
    linkFailed: "Failed to link record",
    unlinkFailed: "Failed to unlink object",
    explicitNoneChip: "No object",
    explicitNoneChipTooltip: "Explicitly declared as having no linked object",
    editEntryObjectsTooltip: "Link or edit objects",
    copyEntryObjectCliTooltip: "Read-only: choose an object to copy CLI command",
    unlinkObjectAria: (ref) => "Unlink " + ref,
    unlinkedObjectToast: (ref) => "Unlinked " + ref,
    linkedObjectToast: (ref) => "Linked to " + ref,
    markedNoObjectToast: "Marked as no-object",
    markAsNoObjectOption: "Mark as no-object",
    readerPickerReadonlyHint: "Read-only here \u2014 selecting copies a Bearer CLI command.",
    copiedObjectCliToast: (ref) => "Copied CLI command for " + ref + " (run with Bearer token)",
    errCodeForbidden: "Permission denied for this browser session (read-only outside your bound realm).",
    errCodeConflict: "Operation conflicts with current entry links or state.",
    errCodeNotFound: "Entry or target object was not found in your visible scope.",
    errCodeInvalidInput: "This entry does not support the requested object operation.",
    signalMentions: "Mentions",
    mentionsTooltip: "Mentioned in text, not yet linked",
    mentionsApproxTooltip: "Mentioned in text, not yet linked · Last 90 days only",
    mentionsLoading: "Scanning recent unfiled mentions...",
    mentionsEmpty: "No unfiled mentions left for this object.",
    mentionsSkippedNotice: (aliases) => "Skipped generic aliases (>200 hits): " + aliases,
    mentionsApproxNotice: "Showing recent 90-day pool (capped at 5,000 unfiled candidates).",
    fileToObject: "Link",
    filingToObject: "Linking...",
    mentionLinkedToast: (ref) => "Linked to " + ref,

    // Generic errors
    loadingEntries: "Loading entries…",
    loadEntryFailed: "Failed to load entry",
    loadEntriesFailed: "Failed to load entries",
    loadObjectFailed: "Failed to load object",
  },
  "zh-CN": {
    // Core domain concepts (approved terminology)
    realms: "识界",
    rootRealm: "根识界",
    tabEntries: "记录",
    tabObjects: "对象",
    tabRules: "规矩",
    tabInbox: "待分拣",

    // Record kinds (certainty family)
    kindFinding: "发现",
    kindDecision: "决定",
    kindProposal: "提议",
    kindClaim: "主张",
    kindVerdict: "裁决",
    kindRule: "规矩",
    kindMethodology: "方法论",
    kindEntry: "记录",
    kindAll: "全部",

    // Record statuses
    statusActive: "生效中",
    statusSuperseded: "已被取代",
    statusRedacted: "已销毁",
    statusDraft: "草稿",
    statusArchived: "已归档",
    redactedTitle: "[已销毁]",
    redactedBody: "该记录的内容已被永久销毁。",

    // Rule origin & whisper banner
    ruleLocal: "本识界",
    ruleInherited: "继承自上级",
    ruleGroupRealmOwn: "本识界",
    ruleGroupRealmInherited: "继承自上级",
    ruleGroupRealmScoped: "绑定对象",
    rulesBannerCount: (n) => "规矩 " + n + " 条",
    rulesBannerHint: "展开本识界规矩",
    rulesBannerCollapse: "收起本识界规矩",
    bindingRulesTab: "硬规矩",
    methodologiesTab: "方法论",
    governanceBinding: (n) => "硬规矩 " + n,
    governanceMethodology: (n) => "方法论 " + n,
    governancePending: (n) => "待收口提案 " + n,
    governancePendingStale: (n, stale) => "待收口提案 " + n + "（" + stale + " 条过期）",
    governanceDigestLabel: "指纹",
    governanceOverBudgetTitle: "治理预算告警",
    governanceBannerExpand: "展开硬规矩与方法论",
    governanceBannerCollapse: "收起硬规矩与方法论",
    governanceTabsLabel: "治理分类",
    methodologyOpenHint: "点击阅读完整步骤",
    methodologyEmpty: "当前范围暂无方法论。",
    bindingRulesEmpty: "当前范围暂无硬规矩。",

    // Topbar & navigation
    toggleNav: "切换导航栏",
    collapseSidebarTooltip: "收起侧边栏 (⌘\\)",
    expandSidebarTooltip: "展开侧边栏 (⌘\\)",
    resizeSidebar: "调整侧边栏宽度",
    resizeSidebarTooltip: "拖动调整侧边栏宽度 · 双击重置",
    searchPrompt: "搜索记录、对象、识界…",
    newEntryTooltip: "新记录 (C)",
    refreshTooltip: "刷新 (R)",
    showInspectorTooltip: "显示属性栏 ([)",
    hideInspectorTooltip: "收起属性栏 ([)",
    realtimeStatusPrefix: "实时连接",
    realtimeWs: "已连接（WebSocket）",
    realtimeLongPoll: "已连接（长轮询）",
    realtimeConnecting: "连接中",
    realtimeDisconnected: "未连接",
    realtimeAuthRequired: "需要重新登录",

    // Presence
    presence: "当前在线",
    activeFocus: "在线",
    activeHere: "同域活跃",
    activeInChildren: "子识界活跃",
    expandRealm: "展开子识界",
    collapseRealm: "折叠子识界",
    expandActor: "展开",
    collapseActor: "折叠",
    inFlight: "按任务",
    people: "按成员",
    presenceGrouping: "在线分组视图",
    unkeyedSection: "未关联任务",
    noActiveTasks: "当前没有进行中的任务",
    browsingTag: "浏览中",
    browserClient: "浏览器",
    actorHumanMember: "人类成员",
    collisionNote: "个独立会话同时施工",
    sessionsPlural: "个会话",
    sessionSingle: "个会话",
    hereTag: "当前域",
    nowTag: "刚刚",
    loadMoreSessions: "加载更多",
    noPresence: "当前无活跃会话。",
    inspectWork: "查看进展详情",
    memberActions: "成员操作",
    openRealmPrefix: "前往",
    copyActorId: "复制成员 ID",
    viewActorActivity: "查看活动历史",
    expandPresenceDrawer: "展开活动抽屉",
    collapsePresenceDrawer: "收起活动抽屉",
    actorActivityBreadcrumb: "活动历史",
    actorActivityLiveHeading: "进行中",
    actorActivityHistoryHeading: "历史记录",
    actorActivityNoLive: "当前暂无活跃会话。",
    actorActivityNoHistory: "当前权限范围内暂无可见的活动历史。",
    actorActivityLoading: "正在加载活动历史…",
    actorActivityLoadFailed: "加载活动历史失败。",
    actorActivityRetry: "重试",
    actorActivityToday: "今天",
    actorActivityYesterday: "昨天",
    actorActivityKindRaw: "原始证据",
    actorActivityFocusSession: "当前选中会话",
    actorActivityLoadMore: "加载更多活动",
    actorActivityBackToRealm: "返回识界",
    actorActivityOpenFull: "查看完整活动历史",
    pulseBrowsingRealm: (realm) => "正在浏览 " + realm,
    actorLiveNowLabel: "此刻",
    actorLiveRecentLabel: "最近",
    sessWorking: "工作中",
    sessOnline: "在线",
    sessTurnEnded: (age) => age + " 前结束",
    sessSilent: (age) => "静默 " + age,
    sessActive: (age) => age + " 前活跃",
    sessQuiet: (age) => age + " 前静默",
    dotOnlineWorking: "工作中（实时心跳）",
    dotOnline: "在线（实时心跳）",
    dotPassive: "近期查/写记忆（无实时心跳）",
    dotTurnEnded: "本回合已结束",
    dotCollision: "多会话同时施工，注意撞车",
    dotIdle: "近期无新活动",
    inboxTooltip: "未指定识界，待归类",
    actionWrite: "写入",
    actionRead: "查阅",
    actionSearch: "搜索",
    actionObject: "对象",
    actionSettle: "沉淀",
    actionMove: "移动",
    actionNote: "任务中",
    actionIdle: "空闲",
    lastWriteTag: "最近写入",
    otherSessionsHeading: "其他会话",
    pulseRawMessage: "消息",
    pulseRawArtifact: "产物",
    pulseRawEvidence: "证据",
    pulseRawSignal: "信号",
    pulseRecordThing: "事项",
    pulseRecordClaim: "主张",
    pulseRecordProposal: "提议",
    pulseRecordVerdict: "裁决",
    pulseRecordFinding: "发现",
    pulseRecordDecision: "决定",
    pulseRecordRule: "规矩",
    pulseStateActive: "活跃",
    pulseStateInactive: "非活跃",
    pulseOpInspectObject: (target) => "查看对象 " + target,
    pulseOpReadEntry: (title) => title ? ("阅读记录：「" + title + "」") : "阅读记录",
    pulseOpReadRaw: (rawKind) => rawKind ? ("阅读原始记录（" + rawKind + "）") : "阅读原始记录",
    pulseOpReadDistillation: (periodKey) => "阅读沉淀摘要（" + periodKey + "）",
    pulseOpReadFile: (target) => "阅读文件：" + target,
    pulseOpSearch: (query) => query ? ("正在搜索「" + query + "」") : "正在搜索",
    pulseOpWriteEntry: (recordKind, title) =>
      recordKind && title
        ? ("写入" + recordKind + "：「" + title + "」")
        : (recordKind ? ("写入" + recordKind) : "写入记录"),
    pulseOpAddRaw: (rawKind) => rawKind ? ("写入原始记录（" + rawKind + "）") : "写入原始记录",
    pulseOpSettle: (_layer, target, periodKey) =>
      target ? ("沉淀摘要 " + target) : ("沉淀摘要（" + periodKey + "）"),
    pulseOpMoveEntries: (count) => "移动 " + count + " 条记录",
    pulseOpAddRule: (title) => title ? ("新增规矩：「" + title + "」") : "新增规矩",
    pulseOpCreateObject: (target) => "创建对象 " + target,
    pulseOpEnsureObject: (target) => "确认对象 " + target,
    pulseOpMoveObject: (target) => "移动对象 " + target,
    pulseOpDeleteObject: (target) => "删除对象 " + target,
    pulseOpLinkObject: (target) => target ? ("关联对象 " + target) : "关联对象",
    pulseOpUnlinkObject: (target) => target ? ("解除关联 " + target) : "解除关联",
    pulseOpSetObjectState: (target, stateVal) => "更新状态 " + target + " → " + stateVal,
    pulseOpUpdateObjectScope: (target) => "更新范围 " + target,
    pulseOpUpdateObjectAliases: (target) => "更新别名 " + target,

    // Entries list & filters
    filterEntriesPlaceholder: "筛选记录…",
    showHistory: "包含历史版本",
    loadMoreEntries: "加载更多",
    loadingMoreEntries: "加载中…",
    loadMoreFailed: "加载更多失败，请重试",
    loadMoreWithTotal: (shown, total) => "加载更多 · 已显示 " + shown + " / " + total,
    loadMoreShownOnly: (shown) => "加载更多 · 已显示 " + shown + " 条",
    allEntriesShown: (total) => "已全部显示 · " + total + " 条",
    loadedEntriesCount: (n) => "已加载 " + n + " 条",
    noFilteredEntries: "没有符合当前筛选条件的记录。",
    clearFilter: "清除筛选",
    noBodyText: "暂无正文内容。",

    // Teaching empty states
    emptyEntriesDesc: "记录用于沉淀本识界内的发现、决定与提议，供你和所有 Agent 共同读取。",
    emptyEntriesSubtree: (n, childCount) =>
      "当前识界下还没有直接记录。下级 " + childCount + " 个子识界共有 " + n + " 条记录，可从左侧切换或按 ⌘K 搜索。",
    newEntryBtn: "新记录",
    emptyObjectsDesc: "对象代表本识界里的人、项目或服务。写入记录时通过 --about 关联即可自动出现在这里。",
    emptyObjectsHint: (realm) => 'meru-mind write --in ' + realm + ' --about service:api --title "..."',
    emptyObjectsFiltered: (q) => '没有匹配“' + q + '”的对象。',
    filterObjectsPlaceholder: "按名称或类型筛选对象…",
    emptyRulesDesc: "规矩会自动约束本识界下的所有 Agent。为防误改，规矩仅支持人类在终端通过 CLI 添加：",
    emptyInboxDesc: "待分拣已清空。写入时未指定识界的记录会先落到这里，方便后续分流。",

    // Inbox triage
    chooseRealm: "选择目标识界",
    moveToRealm: "移入",
    routedToast: (dest) => "已移入 " + dest,
    triageConflict: "移动失败，该记录可能已被分拣。",

    // Composer modal
    composerTitle: (realm) => "新记录 · " + realm,
    composerClose: "关闭 (Esc)",
    composerKindLabel: "记录类型",
    composerPlaceholderFinding: "写下你知道的一件事…",
    composerPlaceholderDecision: "定了什么？",
    composerPlaceholderProposal: "你想提议什么？",
    composerBodyPlaceholder: "补充背景、依据或细节…",
    composerSave: "保存",
    composerSaving: "保存中…",
    composerTitleRequired: "请先填写标题再保存。",
    composerSavedToast: (realm) => "已保存到 " + realm,
    composerSupersedesLabel: (title, id) =>
      "取代提议：" + (title ? (title + " (" + id + ")") : id),
    composerClearSupersedes: "取消关联此提议",
    composerLinkedAboutLabel: (refs) => "关联对象：" + refs.join("、"),
    composerSecretBlocked: (pattern) =>
      "内容里疑似包含密钥或敏感凭据" +
      (pattern ? "（" + pattern + "）" : "") +
      "，为防泄露未保存。请移除敏感值（或改为环境变量名，如 env:API_KEY）后重试。",
    composerWriteFailed: "保存失败，请稍后重试。",

    // Document Reader
    readerResolveProposal: "写结论…",
    readerResolveProposalTooltip: "写入新决定或发现并取代该提议",
    md: "Markdown 阅读视图",
    raw: "查看原文",
    html: "HTML 沙箱预览",
    readerViewMode: "文档阅读视图",
    htmlNotice: "静态 HTML 沙箱预览（脚本与外链请求已完全禁用）。",
    htmlRender: "渲染静态预览",
    htmlHide: "查看源码",
    payload: "结构化数据",
    backToList: "返回列表",
    prevEntry: "上一条 (K)",
    nextEntry: "下一条 (J)",
    mermaidDiagramView: "图表视图",
    mermaidSourceView: "查看源码",
    mermaidExpand: "展开图表",
    mermaidFit: "适应栏宽",
    mermaidCopy: "复制源码",
    mermaidCopied: "已复制",
    mermaidTooLarge: "图表超过 50,000 字符上限，已显示源码",
    mermaidTooMany: "已超过单篇 20 张图表上限，已显示源码",
    mermaidRenderFailed: "Mermaid 渲染失败，已显示源码：",
    mermaidTimeout: "Mermaid 渲染超时，已显示源码",

    // Attachments
    attachmentsLabel: "附件",
    attachmentsCountTooltip: (n) => String(n) + " 个附件",
    attachmentDownload: "下载",
    attachmentOpenNewTab: "在新标签页打开",
    attachmentClosePreview: "关闭预览 (Esc)",
    attachmentLoading: "正在打开…",
    attachmentLoadFailed: "无法打开附件。",
    attachmentNotFound: "附件不存在或已不可访问。",
    attachmentForbidden: "你没有权限访问该附件。",
    attachmentMediaError: "无法加载附件媒体内容。",
    attachmentMarkdownLoading: "正在加载 Markdown 预览…",
    attachmentMarkdownTooLarge: "文件超过 256 KB 在线预览上限，请下载后查看。",
    attachmentMarkdownFailed: "无法加载 Markdown 预览。",
    attachmentMatchedHint: (names) => "命中附件：" + names,
    attachmentMatchedInFilename: "文件名",
    attachmentMatchedInCaption: "说明",
    attachmentMatchedInBoth: "文件名与说明",
    attachmentParentEntry: "所属记录",
    attachmentTicketUnavailable: "当前客户端运行时未启用附件换票接口。",

    // Right Inspector
    properties: "属性",
    realmProperties: "识界属性",
    objectProperties: "对象属性",
    closeInspector: "收起属性栏 ([)",
    openDocument: "展开全文",
    linkedRefs: "关联对象与标签",
    linkedContext: (n) => "关联记录（" + n + "）",
    supersedeChain: "演进历史",
    headTag: "当前版本",
    activePeers: "同域活跃会话",
    actions: "操作",
    copyId: "复制 ID",
    copyRef: "复制引用",
    copyLink: "复制文档链接",
    copyCmd: "复制命令",
    copiedToast: (what) => "已复制 " + what,
    copiedLinkToast: "已复制链接",
    copiedCmdToast: "已复制命令",
    copyUnavailable: "当前环境不支持复制到剪贴板",
    cliMoveCmd: "复制 CLI 移动命令",
    cliRedactCmd: "复制 CLI 销毁命令",
    cliMoveLabel: "通过 CLI 移动",
    cliRedactLabel: "通过 CLI 销毁",
    cliRequiresBearer: "不可逆或跨识界治理操作需在终端使用 CLI 执行：",
    dismiss: "关闭",
    propId: "ID",
    propRef: "引用",
    propKind: "类型",
    propStatus: "状态",
    propRealm: "识界",
    propAuthor: "作者",
    propRecorded: "时间",
    propSource: "来源",
    propPath: "路径",
    propName: "名称",
    propEntries: "记录",
    propObjects: "对象",
    propRules: "规矩",
    propMethodologies: "方法论",
    propLinked: "关联数",

    // Profile & Auth
    profileTooltip: "个人资料与会话",
    roleAdmin: "管理员",
    roleMember: "成员",
    actorHuman: "人类",
    actorAgent: "Agent",
    displayNameLabel: "显示名称",
    displayNamePlaceholder: "输入显示名称",
    save: "保存",
    saving: "保存中…",
    displayNameSaved: "显示名称已更新",
    saveFailed: "保存失败",
    privateBrowsingLabel: "隐身浏览",
    privateBrowsingTooltip: "开启后，阅读位置与记录仅自己和上级可见",
    privateBrowsingOnToast: "已开启隐身浏览",
    privateBrowsingOffToast: "已关闭隐身浏览",
    signOut: "退出登录",
    authTitleSso: "登录 Meru Mind",
    authTitleCli: "通过 CLI 登录",
    authSsoDesc: "使用团队的单点登录（OIDC）继续。",
    authSsoBtn: "使用 SSO 登录",
    authOrCli: "或通过终端 CLI",
    authCliDescSso: "在终端或 SSH 中运行以下命令，通过设备码完成登录：",
    authCliDescLocal: "在终端运行以下命令获取一次性浏览器登录链接：",
    copyLoginCmd: "复制登录命令",

    // Search Modal & Workspace Search
    searchModalPlaceholder: "搜索记录、对象、识界…",
    searchObjectsOnlyPlaceholder: "按名称、别名或类型快速查找对象…",
    searchClose: "关闭搜索",
    searchClear: "清空搜索",
    searchHint: "输入即可实时搜索记录、对象与识界。",
    searchShortQueryHint: "至少输入 2 个字符自动搜索，或按 Enter 立即搜索。",
    searchObjectsOnlyHint: "输入关键词快速查找所有可见对象。",
    searchScopeAll: "全部可见",
    searchScopeRealm: "当前识界",
    searchScopeObject: "当前对象",
    searchScopeLabel: "搜索范围",
    searchKindLabel: "记录类型筛选",
    searchObjectsOnlyChip: "仅对象",
    searchObjectsOnlyDismiss: "同时搜索全部记录",
    searchToggleHistory: "含历史版本",
    searchToggleSeabed: "含下级原始归档",
    searchPromoteCanvas: "在画布中查看全部",
    searchKbdNav: "选择",
    searchKbdOpen: "打开",
    searchKbdWorkspace: "画布展开",
    searchLoading: "搜索中…",
    searchLoadMore: "加载更多",
    searchResultsCount: (n, hasMore) => n + (hasMore ? "+" : "") + " 条结果",
    canvasSearchTitle: "搜索结果",
    canvasSearchEditHint: "修改搜索词",
    canvasSearchClose: "关闭搜索结果",
    canvasSearchBackLabel: (q) => "搜索“" + q + "”",
    sidebarQuickFindObjects: "快速查找对象",
    objectStreamSearchTooltip: "搜索该对象的记录",
    objectStreamSearchPlaceholder: "搜索该对象下的记录…",
    realmSearchPlaceholder: "搜索当前识界及子识界记录…",
    searchSubtreeNotice: (realm) => "在 " + realm + " 及下级识界中搜索",
    searchNoResults: (q) => "未找到与“" + q + "”相关的记录。",
    searchNoMatches: (q) => "未找到与“" + q + "”相关的对象、识界或记录。",
    searchObjectsHeading: "对象",
    searchRealmsHeading: "识界",
    searchEntriesHeading: "记录",
    searchPathAliasTag: "路径别名",
    searchUndated: "未标日期",
    searchScopeMixed: (parts) =>
      "命中跨越多个适用范围：" + parts + " —— 无单一通用结论，请按对象进一步筛选",
    searchFailed: "搜索失败",

    // Settings Modal
    settings: "设置",
    settingsTooltip: "设置 (⌘,)",
    closeSettings: "关闭设置",
    appearance: "外观与语言",
    realtimeAuth: "实时同步与会话",
    shortcuts: "快捷键",
    language: "界面语言",
    languageDesc: "在英文与简体中文之间切换界面文案。",
    themeTitle: "外观主题",
    themeDesc: "单色调浅色 / 深色主题。",
    themeLight: "浅色",
    themeDark: "深色",
    surfaceTitle: "界面材质（A/B）",
    surfaceDesc: "一键在标准平面与实时 WebGL2 光学液态玻璃之间对比切换。",
    surfaceStandard: "标准",
    surfaceLiquidGlass: "液态玻璃",
    surfaceToggleTooltip: (on) => (on ? "液态玻璃已开启（点击切回标准）" : "界面材质：标准（点击开启液态玻璃）"),
    transportTitle: "实时传输",
    transportDesc: "优先 WebSocket，不可用时自动降级长轮询。",
    sessionScopeTitle: "会话权限",
    sessionScopeDesc: "浏览器会话支持浏览、写入与待分拣归档，不可逆操作保留在终端 CLI。",
    sessionScopeVal: "HttpOnly Cookie",
    shortcutHint: "未聚焦输入框时生效。",
    scSearch: "打开全局搜索",
    scStep: "切换上一条 / 下一条记录",
    scOpen: "展开当前选中的记录",
    scEsc: "返回列表 / 关闭弹窗",
    scCompose: "撰写新记录",
    scRefresh: "刷新当前识界",
    scInspector: "显示 / 收起右侧属性栏",
    scSidebar: "收起 / 展开左侧边栏",
    scSettings: "打开设置",

    // Relative time
    timeJustNow: "刚刚",
    timeMinAgo: (m) => m + " 分钟前",
    timeHourAgo: (h) => h + " 小时前",
    timeDayAgo: (d) => d + " 天前",

    // Object kinds (26 curated categories + custom slug support)
    objKindProject: "项目",
    objKindService: "服务",
    objKindPerson: "成员",
    objKindRepo: "代码库",
    objKindEnv: "环境",
    objKindDatabase: "数据库",
    objKindCluster: "集群",
    objKindDomain: "域名",
    objKindVendor: "供应商",
    objKindAccount: "账号",
    objKindTeam: "团队",
    objKindChannel: "频道",
    objKindWorkflow: "工作流",
    objKindModel: "模型",
    objKindAgent: "智能体",
    objKindIncident: "事件",
    objKindTool: "工具",
    objKindDoc: "文档",
    objKindQueue: "队列",
    objKindStorage: "存储",
    objKindNetwork: "网络",
    objKindKey: "密钥",
    objKindMetric: "指标",
    objKindApp: "应用",
    objKindFeature: "功能",
    objKindRegion: "区域",

    // New Object Modal & Directory
    newObjectTooltip: "新建对象（支持自定义分类）",
    newObjectTitle: (realm) => "新建对象 · " + realm,
    newObjectKindLabel: "分类 (kind)",
    newObjectKindPlaceholder: "选择或输入任意自定义分类，如 pg-cluster…",
    newObjectKindInvalid: "分类须以小写字母开头，仅含小写字母、数字、- 或 _（不能为 file）。",
    newObjectNameLabel: "名称",
    newObjectNamePlaceholder: "例如 billing-api、prod-pg",
    newObjectNameRequired: "请先填写对象名称。",
    newObjectParentLabel: "上级对象（可选）",
    newObjectParentPlaceholder: "例如 project:platform",
    newObjectSubmit: "创建",
    newObjectSubmitting: "创建中…",
    newObjectCreatedToast: (ref) => "已创建 " + ref,
    newObjectCreateFailed: "创建对象失败。",
    newObjectReadOnlyHint: "当前浏览器会话对该识界为只读，请在终端运行以下 CLI 命令：",
    objectsFilterAll: "全部",

    // Center Object Page (v0.7.0)
    signalRules: "规矩",
    signalPeers: "活跃协作",
    ruleGroupWall: "识界规矩",
    ruleGroupWallTooltip: "继承自当前及上级识界的硬约束",
    ruleGroupObject: "对象及上级",
    ruleGroupObjectTooltip: "绑定到当前对象及其上级对象的硬约束",
    ruleGroupWith: "关联对象规矩",
    ruleGroupWithTooltip: "通过联动对比引入的对象规矩",
    objSecRecentProposals: "近期提议",
    objOlderProposalsNote: (n, days) => "另有 " + n + " 条 " + days + " 天前的提议未被取代",
    objViewAllProposals: "查看全部提议",
    objMoreProposals: (n) => "另有 +" + n + " 条",
    objStreamFilterProposals: "提议",
    objStreamFilterClear: "显示全部记录",
    objSecActiveDecisions: "现行决定",
    objSecNarrative: "简介",
    objSecChildren: "下级对象",
    objSecCoOccurring: "关联对象",
    objSecRecordStream: "记录流",
    objEmptyStream: "该对象下暂无关联记录。",
    showMoreDecisions: (n) => "展开更多 +" + n,
    showFewerDecisions: "仅看前 5 条",
    narrativeNonBinding: "AI 摘要",
    narrativeNonBindingTooltip: "Agent 自动生成，不具约束力",
    freshnessFresh: "最新",
    freshnessFreshTooltip: "摘要已覆盖最新已确认记录",
    freshnessSoftStale: "有新记录",
    freshnessSoftStaleTooltip: (n) =>
      n ? ("摘要生成后又有 " + n + " 条新记录") : "摘要生成后又有新记录",
    freshnessHardStale: "摘要已过时",
    freshnessHardStaleTooltip: "规矩或决定已变更，摘要已过时",
    freshnessReasonMissingBasis: "已过时：卡片缺少基线范围信息（需重新 settle）",
    freshnessReasonDecisionSuperseded: (id, by) => id + " 已被 " + by + " 取代",
    freshnessReasonDecisionRemoved: (id) => "决定 " + id + " 已失效",
    freshnessReasonRuleRemoved: (id, by) =>
      by ? ("规矩 " + id + " 已被 " + by + " 取代") : ("规矩 " + id + " 已失效"),
    freshnessReasonRuleAdded: (id) => "新增规矩 " + id,
    freshnessReasonDecisionAdded: (n) => "其后新增：决定 +" + n,
    freshnessReasonSep: "；",
    freshnessHardStaleSummary: (preview, total) =>
      "已过时：" + preview + (total > 2 ? (" 等 " + total + " 项变更") : "") + "（需重新 settle）",
    freshnessHardStaleRetracted: "引用的规矩已变更或撤回，原摘要已失效（需重新 settle）。",
    hardStaleExpand: "展开历史文本",
    hardStaleCollapse: "收起历史文本",
    hardStaleLoading: "正在加载历史文本…",
    hardStaleUnavailable: "暂无可查看的历史文本。",
    propParent: "上级对象",
    propScope: "定位范围",
    propAliases: "别名",
    propState: "状态",
    objStateActive: "活跃",
    objStateInactive: "非活跃",
    objStateArchived: "已归档",
    objStateSuperseded: "已被取代",

    // Slice 2 (v0.8.0): Object Forest, Unfiled Triage & Mentions
    objectsForest: "对象",
    expandObjectKind: "展开对象分组",
    collapseObjectKind: "折叠对象分组",
    expandObjectChildren: "展开下级对象",
    collapseObjectChildren: "折叠下级对象",
    unfiledNav: "未归位",
    unfiledTooltip: () => "未关联到任何对象",
    unfiledTitle: "未归位记录",
    unfiledSubtitle: (realm) => realm + " 中尚未关联到任何可见对象的记录，勾选后可归位。",
    unfiledDeclaredNoneSubtitle: (realm) => realm + " 中已声明无对象的记录，仍可勾选归位到任意对象。",
    backToRealm: "返回",
    selectAll: "全选",
    selectedCount: (n) => "已选 " + n + " 条",
    chooseTargetObject: "选择目标对象…",
    selectedObjectsCount: (m) => "已选 " + m + " 个对象",
    clearSelection: "清空",
    filterTargetObjects: "筛选对象…",
    noObjectsAvailable: "当前没有可用的可见对象。",
    linkToObject: "归位到对象",
    linkNToM: (n, m) => "归位 " + n + " 条 \u2192 " + m + " 个对象",
    linkingObjects: "归位中…",
    copyCliAction: "复制 CLI 命令",
    copyCliNM: (n, m) => "复制 CLI (" + n + "\u00d7" + m + ")",
    unfiledCopiedCliToast: (n) => "已复制 " + n + " 条 CLI 归位命令（需 Bearer 令牌执行）",
    unfiledCopiedNoneCliToast: (n) => "已复制 " + n + " 条无对象 CLI 命令（需 Bearer 令牌执行）",
    unfiledReadonlyNotice: "浏览器 Cookie 会话在当前识界为只读模式，勾选记录与目标对象后可复制 Bearer 令牌 CLI 命令。",
    unfiledMarkNone: "无对象",
    unfiledMarkingNone: "标记中…",
    unfiledMarkNoneTooltip: "将已选记录标记为明确无对象",
    unfiledMarkNoneReadonlyTooltip: "复制将已选记录标记为无对象的 CLI 命令",
    unfiledMarkedNoneToast: (n) => "已将 " + n + " 条记录标记为无对象",
    unfiledTagSelectTooltip: "选中同标签记录",
    unfiledIncludeImported: (k) => "含历史导入 (" + k + ")",
    unfiledDeclaredNoneToggle: "已声明无对象",
    unfiledEmpty: "当前识界下的可见记录已全部归位。",
    unfiledDeclaredNoneEmpty: "当前识界下没有已声明无对象的记录。",
    unfiledLinkedToast: (n, ref) => "已将 " + n + " 条记录归位到 " + ref,
    unfiledLinkedMultiToast: (n, m) => "已将 " + n + " 条记录归位到 " + m + " 个对象",
    unfiledPartialToast: (ok, err) => "成功归位 " + ok + " 条，失败 " + err + " 条",
    unfiledMarkNonePartialToast: (ok, err) => "成功标记 " + ok + " 条，失败 " + err + " 条",
    unfiledItemOk: "已归位",
    unfiledItemPending: "归位中…",
    unfiledFailedHeading: "未完成归位的记录",
    linkFailed: "归位失败",
    unlinkFailed: "解除对象关联失败",
    explicitNoneChip: "无对象",
    explicitNoneChipTooltip: "已明确声明无关联对象",
    editEntryObjectsTooltip: "添加或管理关联对象",
    copyEntryObjectCliTooltip: "只读模式：选择对象复制 CLI 命令",
    unlinkObjectAria: (ref) => "解除与 " + ref + " 的关联",
    unlinkedObjectToast: (ref) => "已解除与 " + ref + " 的关联",
    linkedObjectToast: (ref) => "已关联到 " + ref,
    markedNoObjectToast: "已标记为无对象",
    markAsNoObjectOption: "标记为无对象",
    readerPickerReadonlyHint: "当前识界只读 \u2014 点选将复制 Bearer CLI 命令。",
    copiedObjectCliToast: (ref) => "已复制 " + ref + " 的 CLI 命令（需 Bearer 令牌执行）",
    errCodeForbidden: "当前浏览器会话无写入权限（仅绑定识界可写）。",
    errCodeConflict: "操作与记录当前关联状态冲突。",
    errCodeNotFound: "可见范围内未找到该记录或目标对象。",
    errCodeInvalidInput: "当前记录不支持该对象操作。",
    signalMentions: "提及",
    mentionsTooltip: "正文提到了它但还没关联",
    mentionsApproxTooltip: "正文提到了它但还没关联 · 仅统计近 90 天",
    mentionsLoading: "正在扫描近 90 天未归位提及…",
    mentionsEmpty: "当前没有未归位的提及记录。",
    mentionsSkippedNotice: (aliases) => "已跳过高频泛词别名（>200 命中）：" + aliases,
    mentionsApproxNotice: "仅扫描近 90 天最新 5,000 条未归位候选。",
    fileToObject: "归位",
    filingToObject: "归位中…",
    mentionLinkedToast: (ref) => "已归位到 " + ref,

    // Generic errors
    loadingEntries: "正在加载记录…",
    loadEntryFailed: "加载记录失败",
    loadEntriesFailed: "加载记录失败",
    loadObjectFailed: "加载对象失败",
  },
};

function detectStudioLang() {
  const saved = localStorage.getItem("meru-studio-lang");
  if (saved === "en" || saved === "zh-CN") return saved;
  return (navigator.language || "").toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function st(key, ...args) {
  const dict = VOCAB[state.lang] || VOCAB.en;
  const val = dict[key] !== undefined ? dict[key] : VOCAB.en[key];
  if (typeof val === "function") return val(...args);
  return val !== undefined ? val : key;
}

/* ==================== Monochrome Linear SVG Icon Registry (1.5px stroke, 24×24) ==================== */

function makeSvg(elements, size = 16, strokeWidth = 1.5) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const item of elements) {
    if (typeof item === "string") {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", item);
      svg.appendChild(p);
    } else if (item && item.tag) {
      const el = document.createElementNS(SVG_NS, item.tag);
      for (const [k, v] of Object.entries(item.attrs || {})) {
        el.setAttribute(k, String(v));
      }
      svg.appendChild(el);
    }
  }
  return svg;
}

const ICONS = {
  logo: () => makeMeruSubLogo(18),
  realm: (size = 14) => makeSvg(["M3 7.5A2 2 0 0 1 5 5.5h4.2l1.8 2H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-10Z"], size),
  inbox: (size = 14) => makeSvg(["M22 12h-6l-2 3h-4l-2-3H2", "M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"], size),
  entries: () => makeSvg(["M5 7h14", "M5 12h14", "M5 17h9"], 14),
  objects: () => makeSvg(["M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3Z", "M12 12l8-4.5", "M12 12v9", "M12 12L4 7.5"], 14),
  rules: () => makeSvg(["M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3Z"], 14),

  // Certainty-family kind icons
  kindFinding: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 8.5 } },
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 2.6, fill: "currentColor", stroke: "none" } },
  ], size),
  kindDecision: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 8.5 } },
    "M8.5 12.2l2.3 2.3 4.8-4.8",
  ], size),
  kindProposal: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 8.5, "stroke-dasharray": "3.4 3.1" } },
  ], size),
  kindClaim: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 8.5 } },
    "M9.75 9.25v5.5",
    "M14.25 9.25v5.5",
  ], size),
  kindVerdict: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 9 } },
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 5 } },
  ], size),
  kindRule: (size = 14) => makeSvg(["M12 3l7 3v5c0 4.5-3 8.2-7 10-4-1.8-7-5.5-7-10V6l7-3Z"], size),
  kindMethodology: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 9 } },
    "M16.24 7.76l-2.12 6.36-6.36 2.12 2.12-6.36 6.36-2.12Z",
  ], size),
  kindNeutral: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 8 } },
  ], size),

  user: () => makeSvg(["M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2", "M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z"], 12),
  users: () => makeSvg([
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2",
    "M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z",
    "M22 21v-2a4 4 0 0 0-3-3.87",
    "M16 3.13a4 4 0 0 1 0 7.75",
  ], 13),
  search: (size = 15) => makeSvg(["M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z", "M21 21l-4.35-4.35"], size),
  history: (size = 14) => makeSvg(["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5", "M12 7v5l3 2"], size),
  archive: (size = 14) => makeSvg([
    { tag: "rect", attrs: { x: 3, y: 4, width: 18, height: 4, rx: 1 } },
    "M5 8v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8",
    "M10 12h4",
  ], size),
  plus: (size = 15) => makeSvg(["M12 5v14", "M5 12h14"], size),
  refresh: () => makeSvg(["M21 12a9 9 0 1 1-2.64-6.36", "M21 3v6h-6"], 15),
  panelLeft: () => makeSvg(["M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5Z", "M9 3v18"], 15),
  panelRight: () => makeSvg(["M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5Z", "M15 3v18"], 15),
  liquidGlass: () => makeSvg(["M12 2.7l5.65 5.65a8 8 0 1 1-11.3 0Z", "M9.5 14.5a3.2 3.2 0 0 0 3 2"], 15),
  settings: () => makeSvg([
    "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
    "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.08a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z",
  ], 15),
  dots: () => makeSvg([
    { tag: "circle", attrs: { cx: 5, cy: 12, r: 0.9, fill: "currentColor" } },
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 0.9, fill: "currentColor" } },
    { tag: "circle", attrs: { cx: 19, cy: 12, r: 0.9, fill: "currentColor" } },
  ], 14, 1.5),
  copy: () => makeSvg(["M8 8h11a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2Z", "M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h3"], 14),
  check: () => makeSvg(["M5 12.5l4.2 4.2L19 7"], 13),
  arrowRight: () => makeSvg(["M5 12h14", "M13 6l6 6-6 6"], 14),
  arrowLeft: () => makeSvg(["M19 12H5", "M11 18l-6-6 6-6"], 13),
  close: (size = 15) => makeSvg(["M18 6L6 18", "M6 6l12 12"], size),
  circleX: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 9 } },
    "M15 9l-6 6",
    "M9 9l6 6",
  ], size),
  circleSlash: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 9 } },
    "M5.64 5.64l12.72 12.72",
  ], size),
  menu: () => makeSvg(["M4 7h16", "M4 12h16", "M4 17h16"], 16),
  logout: () => makeSvg(["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4", "M16 17l5-5-5-5", "M21 12H9"], 14),
  work: () => makeSvg(["M6 3v12", "M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M18 9a9 9 0 0 1-9 9"], 13),
  collision: () => makeSvg(["M16 3h5v5", "M4 20L21 3", "M21 16v5h-5", "M15 15l6 6", "M4 4l5 5"], 13),
  chevronRight: (size = 12) => makeSvg(["M9 6l6 6-6 6"], size),
  chevronDown: (size = 12) => makeSvg(["M6 9l6 6 6-6"], size),
  chevronUp: () => makeSvg(["M18 15l-6-6-6 6"], 14),
  drawerUp: (size = 13) => makeSvg(["M12 19V5", "M6 11l6-6 6 6"], size),
  activity: (size = 14) => makeSvg(["M3 12h4l2.5-6 5 12 2.5-6H21"], size),
  bot: (size = 15) => makeSvg([
    { tag: "rect", attrs: { x: 4, y: 7, width: 16, height: 12, rx: 3 } },
    "M12 7V4",
    { tag: "circle", attrs: { cx: 12, cy: 3, r: 1 } },
    "M9 12.5h.01",
    "M15 12.5h.01",
    "M9.5 16h5",
  ], size),
  link: () => makeSvg(["M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71", "M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"], 14),
  terminal: () => makeSvg(["M4 17l6-6-6-6", "M12 19h8"], 14),
  bookOpen: () => makeSvg(["M2 4h6a4 4 0 0 1 4 4v12a3 3 0 0 0-3-3H2z", "M22 4h-6a4 4 0 0 0-4 4v12a3 3 0 0 1 3-3h7z"], 14),
  code: () => makeSvg(["M16 18l6-6-6-6", "M8 6l-6 6 6 6"], 14),
  eye: (size = 14) => makeSvg(["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z"], size),
  eyeOff: (size = 14) => makeSvg([
    "M9.88 9.88a3 3 0 1 0 4.24 4.24",
    "M10.73 5.08A10.43 10.43 0 0 1 12 5c6.5 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68",
    "M6.61 6.61A13.53 13.53 0 0 0 2 12s3.5 7 10 7a9.74 9.74 0 0 0 5.39-1.61",
    "M2 2l20 20",
  ], size),
  alertTriangle: (size = 14) => makeSvg([
    "M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z",
    "M12 9v4",
    "M12 17h.01",
  ], size),
  mentions: (size = 14) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 4 } },
    "M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94",
  ], size),
  unfiledTray: (size = 14) => makeSvg([
    "M22 12h-6l-2 3h-4l-2-3H2",
    "M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z",
    "M12 7v4",
  ], size),
  // Pure 1.5px linear action glyphs for MindPulse session rows & trail
  actionWrite: (size = 12) => makeSvg([
    "M12 20h9",
    "M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4 12.5-12.5Z",
  ], size),
  actionRead: (size = 12) => makeSvg([
    "M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z",
    "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z",
  ], size),
  actionSearch: (size = 12) => makeSvg([
    "M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z",
    "M21 21l-4.35-4.35",
  ], size),
  actionObject: (size = 12) => makeSvg([
    "M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3Z",
    "M12 12l8-4.5",
    "M12 12v9",
    "M12 12L4 7.5",
  ], size),
  actionSettle: (size = 12) => makeSvg([
    "M12 3l9 4.5-9 4.5-9-4.5L12 3Z",
    "M3 12l9 4.5 9-4.5",
    "M3 16.5l9 4.5 9-4.5",
  ], size),
  actionMove: (size = 12) => makeSvg([
    "M5 12h14",
    "M13 6l6 6-6 6",
  ], size),
  actionNote: (size = 12) => makeSvg([
    "M3 12h4l2.5-6 5 12 2.5-6H21",
  ], size),
  actionBrowser: (size = 12) => makeSvg([
    { tag: "rect", attrs: { x: 2.5, y: 3.5, width: 19, height: 13, rx: 2 } },
    "M8 20.5h8",
    "M12 16.5v4",
  ], size),
  actionIdle: (size = 12) => makeSvg([
    { tag: "circle", attrs: { cx: 12, cy: 12, r: 7 } },
  ], size),
  sparkle: (size = 12) => makeSvg([
    "M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z",
  ], size),
  // Attachment type & preview toolbar glyphs (1.5px linear SVG)
  attImage: (size = 14) => makeSvg([
    { tag: "rect", attrs: { x: 3, y: 4, width: 18, height: 16, rx: 2 } },
    { tag: "circle", attrs: { cx: 8.5, cy: 9.5, r: 1.5 } },
    "M21 15l-4.5-4.5L7 20",
  ], size),
  attVideo: (size = 14) => makeSvg([
    { tag: "rect", attrs: { x: 3, y: 5, width: 18, height: 14, rx: 2 } },
    "M10 9.5l5 2.5-5 2.5v-5Z",
  ], size),
  attAudio: (size = 14) => makeSvg([
    "M4 10v4",
    "M8 7v10",
    "M12 4v16",
    "M16 7v10",
    "M20 10v4",
  ], size),
  attHtml: (size = 14) => makeSvg([
    "M8 8l-4 4 4 4",
    "M16 8l4 4-4 4",
    "M13.5 5.5l-3 13",
  ], size),
  attMarkdown: (size = 14) => makeSvg([
    "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z",
    "M14 3v5h5",
    "M9 13h6",
    "M9 17h4",
  ], size),
  attFile: (size = 14) => makeSvg([
    "M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5Z",
    "M14 3v5h5",
  ], size),
  paperclip: (size = 12) => makeSvg([
    "M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48",
  ], size),
  download: (size = 15) => makeSvg([
    "M12 4v11",
    "M7.5 10.5L12 15l4.5-4.5",
    "M4 19h16",
  ], size),
  externalLink: (size = 15) => makeSvg([
    "M14 4h6v6",
    "M10 14L20 4",
    "M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5",
  ], size),
};

function kindMeta(rawKind, extKind, guidanceKind) {
  if (rawKind && typeof rawKind === "object") {
    const rawGKind = typeof rawKind.guidanceKind === "string" ? rawKind.guidanceKind : "";
    const isRuleByPred = typeof isRuleAsset === "function" ? isRuleAsset(rawKind) : false;
    const isMethByPred = typeof isMethodologyRule === "function" ? isMethodologyRule(rawKind) : false;
    if (isRuleByPred) {
      if (rawGKind === "binding") {
        return { key: "rule", label: st("kindRule"), icon: ICONS.kindRule };
      }
      if (rawGKind === RULE_SUBTYPE_METHODOLOGY || isMethByPred) {
        return { key: "methodology", label: st("kindMethodology"), icon: ICONS.kindMethodology };
      }
      return { key: "rule", label: st("kindRule"), icon: ICONS.kindRule };
    }
    const rawRecordKind = typeof rawKind.kind === "string" ? rawKind.kind : "";
    if (!rawRecordKind) {
      if (rawGKind === RULE_SUBTYPE_METHODOLOGY) {
        return { key: "methodology", label: st("kindMethodology"), icon: ICONS.kindMethodology };
      }
      if (rawGKind === "binding") {
        return { key: "rule", label: st("kindRule"), icon: ICONS.kindRule };
      }
    }
    switch (rawRecordKind) {
      case "finding":
        return { key: "finding", label: st("kindFinding"), icon: ICONS.kindFinding };
      case "decision":
        return { key: "decision", label: st("kindDecision"), icon: ICONS.kindDecision };
      case "proposal":
        return { key: "proposal", label: st("kindProposal"), icon: ICONS.kindProposal };
      case "claim":
        return { key: "claim", label: st("kindClaim"), icon: ICONS.kindClaim };
      case "verdict":
        return { key: "verdict", label: st("kindVerdict"), icon: ICONS.kindVerdict };
      default:
        return { key: "other", label: st("kindEntry"), icon: ICONS.kindNeutral };
    }
  }

  const k = String(rawKind || "").trim().toLowerCase();
  const exactExt = typeof extKind === "string" ? extKind : "";
  const exactGKind = typeof guidanceKind === "string" ? guidanceKind : "";
  switch (k) {
    case "finding":
      return { key: "finding", label: st("kindFinding"), icon: ICONS.kindFinding };
    case "decision":
      return { key: "decision", label: st("kindDecision"), icon: ICONS.kindDecision };
    case "proposal":
      return { key: "proposal", label: st("kindProposal"), icon: ICONS.kindProposal };
    case "claim":
      return { key: "claim", label: st("kindClaim"), icon: ICONS.kindClaim };
    case "verdict":
      return { key: "verdict", label: st("kindVerdict"), icon: ICONS.kindVerdict };
    case "rule":
      if (exactGKind === "binding") {
        return { key: "rule", label: st("kindRule"), icon: ICONS.kindRule };
      }
      if (exactGKind === RULE_SUBTYPE_METHODOLOGY || exactExt === RULE_SUBTYPE_METHODOLOGY) {
        return { key: "methodology", label: st("kindMethodology"), icon: ICONS.kindMethodology };
      }
      return { key: "rule", label: st("kindRule"), icon: ICONS.kindRule };
    case "methodology":
      return { key: "methodology", label: st("kindMethodology"), icon: ICONS.kindMethodology };
    default:
      return { key: "other", label: st("kindEntry"), icon: ICONS.kindNeutral };
  }
}

function recordKindMeta(item, kindFallback) {
  if (item && typeof item === "object") {
    if (item.kind || item.guidanceKind) return kindMeta(item);
    return kindMeta(kindFallback || "");
  }
  return kindMeta(item || kindFallback || "");
}

function statusMeta(rawStatus, isRedacted = false) {
  if (isRedacted) return { key: "redacted", label: st("statusRedacted"), notable: true };
  const s = String(rawStatus || "").trim().toLowerCase();
  if (s === "superseded") return { key: "superseded", label: st("statusSuperseded"), notable: true };
  if (s === "retracted" || s === "redacted") return { key: "redacted", label: st("statusRedacted"), notable: true };
  if (s === "draft") return { key: "draft", label: st("statusDraft"), notable: true };
  if (s === "archived") return { key: "archived", label: st("statusArchived"), notable: true };
  return { key: "active", label: st("statusActive"), notable: false };
}

function makeObjIconSvg(elements, size = 15, strokeWidth = 1.5) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const item of elements) {
    if (typeof item === "string") {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", item);
      svg.appendChild(p);
    } else if (item && item.tag) {
      const el = document.createElementNS(SVG_NS, item.tag);
      for (const [k, v] of Object.entries(item.attrs || {})) {
        el.setAttribute(k, String(v));
      }
      svg.appendChild(el);
    }
  }
  return svg;
}

const OBJECT_KIND_ICONS = {
  project: [
    "M2 4.5A1.5 1.5 0 0 1 3.5 3h3l1.3 1.5h4.7A1.5 1.5 0 0 1 14 6v5.5A1.5 1.5 0 0 1 12.5 13h-9A1.5 1.5 0 0 1 2 11.5v-7Z",
  ],
  service: [
    "M8 2L14 5.1 8 8.2 2 5.1 8 2Z",
    "M2 8.1L8 11.2 14 8.1",
    "M2 11L8 14.1 14 11",
  ],
  person: [
    { tag: "circle", attrs: { cx: 8, cy: 5.2, r: 2.5 } },
    "M3 13.5c.6-2.4 2.5-3.7 5-3.7s4.4 1.3 5 3.7",
  ],
  repo: [
    { tag: "circle", attrs: { cx: 4.5, cy: 3.5, r: 1.5 } },
    { tag: "circle", attrs: { cx: 11.5, cy: 5.5, r: 1.5 } },
    { tag: "circle", attrs: { cx: 4.5, cy: 12.5, r: 1.5 } },
    "M4.5 5v6",
    "M11.5 7c0 2.5-1.8 4-7 4",
  ],
  env: [
    "M2 5h3",
    "M8 5h6",
    { tag: "circle", attrs: { cx: 6.5, cy: 5, r: 1.5 } },
    "M2 11h6",
    "M11 11h3",
    { tag: "circle", attrs: { cx: 9.5, cy: 11, r: 1.5 } },
  ],
  database: [
    { tag: "ellipse", attrs: { cx: 8, cy: 4, rx: 5, ry: 2 } },
    "M3 4v8c0 1.1 2.2 2 5 2s5-.9 5-2V4",
    "M3 8c0 1.1 2.2 2 5 2s5-.9 5-2",
  ],
  cluster: [
    { tag: "rect", attrs: { x: 2, y: 2.5, width: 12, height: 4.2, rx: 1.2 } },
    { tag: "rect", attrs: { x: 2, y: 9.3, width: 12, height: 4.2, rx: 1.2 } },
    "M4.8 4.6h.01",
    "M4.8 11.4h.01",
  ],
  domain: [
    { tag: "circle", attrs: { cx: 8, cy: 8, r: 5.8 } },
    "M2.4 8h11.2",
    "M8 2.2c1.8 1.6 2.6 3.7 2.6 5.8s-.8 4.2-2.6 5.8c-1.8-1.6-2.6-3.7-2.6-5.8S6.2 3.8 8 2.2Z",
  ],
  vendor: [
    "M3 13.5V3.5A1 1 0 0 1 4 2.5h5a1 1 0 0 1 1 1v10",
    "M10 6.5h2.5a1 1 0 0 1 1 1v6",
    "M2 13.5h12",
    "M5.5 5.5h2",
    "M5.5 8.5h2",
  ],
  account: [
    { tag: "rect", attrs: { x: 2, y: 3.5, width: 12, height: 9, rx: 1.5 } },
    "M2 6.8h12",
    "M4.8 10h2.4",
  ],
  team: [
    { tag: "circle", attrs: { cx: 6, cy: 5.5, r: 2 } },
    "M2 13c.5-2 2-3.2 4-3.2s3.5 1.2 4 3.2",
    "M11 4a1.8 1.8 0 0 1 0 3.4",
    "M11.8 9.8c1.3.4 2.1 1.4 2.4 3.2",
  ],
  channel: [
    "M3 3.5h10a1.5 1.5 0 0 1 1.5 1.5v5.5A1.5 1.5 0 0 1 13 12H6.5L3.5 14v-2H3a1.5 1.5 0 0 1-1.5-1.5V5A1.5 1.5 0 0 1 3 3.5Z",
  ],
  workflow: [
    { tag: "circle", attrs: { cx: 3.5, cy: 4, r: 1.5 } },
    { tag: "circle", attrs: { cx: 12.5, cy: 8, r: 1.5 } },
    { tag: "circle", attrs: { cx: 3.5, cy: 12, r: 1.5 } },
    "M5 4h3a2 2 0 0 1 2 2v2h1",
    "M5 12h3a2 2 0 0 0 2-2V8",
  ],
  model: [
    { tag: "rect", attrs: { x: 4.5, y: 4.5, width: 7, height: 7, rx: 1.4 } },
    "M6.5 2v2.5",
    "M9.5 2v2.5",
    "M6.5 11.5V14",
    "M9.5 11.5V14",
    "M2 6.5h2.5",
    "M2 9.5h2.5",
    "M11.5 6.5H14",
    "M11.5 9.5H14",
  ],
  agent: [
    { tag: "rect", attrs: { x: 2.5, y: 5, width: 11, height: 8, rx: 2 } },
    "M8 2.2V5",
    "M6 8.8h.01",
    "M10 8.8h.01",
    "M6 11h4",
  ],
  incident: [
    "M9 2L3.5 9H8l-1 5 5.5-7H8l1-5Z",
  ],
  tool: [
    { tag: "rect", attrs: { x: 1.5, y: 2.5, width: 13, height: 11, rx: 1.8 } },
    "M4.2 5.8L6.8 8 4.2 10.2",
    "M8.4 10.2h3.4",
  ],
  doc: [
    "M4 2.5h5.2L12.5 5.8v7.7a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z",
    "M9 2.5v3.5h3.5",
    "M5.5 8.5h5",
    "M5.5 11h3.5",
  ],
  queue: [
    "M2.5 4.5h9",
    "M9.5 2.8L11.5 4.5 9.5 6.2",
    "M2.5 8h11",
    "M11.5 6.3L13.5 8 11.5 9.7",
    "M2.5 11.5h7.5",
  ],
  storage: [
    "M2.5 5h11v7.5a1.2 1.2 0 0 1-1.2 1.2H3.7a1.2 1.2 0 0 1-1.2-1.2V5Z",
    "M2 2.8h12v2.2H2V2.8Z",
    "M6.3 8.5h3.4",
  ],
  network: [
    { tag: "circle", attrs: { cx: 8, cy: 3.5, r: 1.6 } },
    { tag: "circle", attrs: { cx: 3.5, cy: 12.2, r: 1.6 } },
    { tag: "circle", attrs: { cx: 12.5, cy: 12.2, r: 1.6 } },
    "M8 5.1v3",
    "M8 8.1L4.6 11",
    "M8 8.1l3.4 2.9",
  ],
  key: [
    { tag: "circle", attrs: { cx: 5.5, cy: 8.5, r: 2.8 } },
    "M8.2 7.5L13.5 3.5",
    "M11.3 5.2l1.4 1.4",
    "M13 4l1.2 1.2",
  ],
  metric: [
    "M2 12.5h12",
    "M3.5 10l2.8-3.2 2.6 2.2 3.6-4.5",
  ],
  app: [
    { tag: "rect", attrs: { x: 2, y: 2.5, width: 12, height: 11, rx: 1.8 } },
    "M2 5.8h12",
    "M4.5 4.2h.01",
    "M6.8 4.2h.01",
  ],
  feature: [
    "M3.5 14V2.5",
    "M3.5 3h9l-1.8 3 1.8 3h-9",
  ],
  region: [
    "M8 14s4.5-3.8 4.5-7.4a4.5 4.5 0 1 0-9 0C3.5 10.2 8 14 8 14Z",
    { tag: "circle", attrs: { cx: 8, cy: 6.6, r: 1.5 } },
  ],
  object: [
    "M8 2L13.5 5v6L8 14l-5.5-3V5L8 2Z",
    "M8 8l5.5-3",
    "M8 8v6",
    "M8 8L2.5 5",
  ],
};

const OBJECT_KIND_MATCH_RULES = [
  { key: "cluster", tokens: ["cluster", "k8s", "kube", "vm", "node", "host", "fleet", "pod"], stems: ["cluster", "kube", "k8s"] },
  { key: "database", tokens: ["database", "db", "pg", "postgres", "mysql", "redis", "sqlite", "mongo", "sql", "rds", "clickhouse"], stems: ["database", "postgres", "mysql", "redis", "sqlite", "mongo", "clickhouse"] },
  { key: "account", tokens: ["account", "billing", "wallet", "sub", "subscription", "tenant"], stems: ["account", "billing", "wallet", "subscription"] },
  { key: "channel", tokens: ["channel", "slack", "lark", "chat", "group", "room", "topic", "im"], stems: ["channel", "slack", "lark"] },
  { key: "workflow", tokens: ["workflow", "ci", "cd", "pipeline", "cron", "job", "action", "build", "release", "deploy"], stems: ["workflow", "pipeline", "cron"] },
  { key: "model", tokens: ["model", "llm", "ai", "embedding", "checkpoint", "weights"], stems: ["model", "embedding"] },
  { key: "agent", tokens: ["agent", "bot", "worker", "assistant", "copilot"], stems: ["agent", "assistant", "worker"] },
  { key: "incident", tokens: ["incident", "alert", "sla", "bug", "outage", "issue", "postmortem"], stems: ["incident", "outage", "alert", "postmortem"] },
  { key: "tool", tokens: ["tool", "cli", "sdk", "mcp", "plugin", "script", "skill", "hook"], stems: ["plugin", "script"] },
  { key: "doc", tokens: ["doc", "docs", "wiki", "spec", "rfc", "guide", "note", "playbook", "runbook", "sop"], stems: ["playbook", "runbook", "wiki", "guide"] },
  { key: "queue", tokens: ["queue", "mq", "kafka", "pubsub", "stream", "event", "bus", "broker"], stems: ["queue", "kafka", "pubsub", "stream"] },
  { key: "storage", tokens: ["storage", "bucket", "oss", "s3", "blob", "cdn", "disk", "volume", "gcs", "r2"], stems: ["storage", "bucket"] },
  { key: "network", tokens: ["network", "gateway", "proxy", "vpn", "lb", "mesh", "firewall", "vpc", "ingress", "egress", "route"], stems: ["network", "gateway", "proxy", "firewall", "ingress"] },
  { key: "key", tokens: ["key", "cert", "secret", "token", "auth", "sso", "oidc", "iam", "kms", "tls"], stems: ["secret", "token", "cert", "oidc"] },
  { key: "metric", tokens: ["metric", "monitor", "prometheus", "grafana", "slo", "trace", "telemetry", "otel", "dashboard"], stems: ["metric", "monitor", "prometheus", "grafana", "telemetry"] },
  { key: "app", tokens: ["app", "mobile", "ios", "android", "desktop", "client", "frontend", "console", "web-app", "portal"], stems: ["mobile", "android", "desktop", "frontend", "console"] },
  { key: "vendor", tokens: ["vendor", "partner", "provider", "supplier", "company", "org", "saas"], stems: ["vendor", "partner", "provider", "supplier", "company"] },
  { key: "domain", tokens: ["domain", "dns", "site", "web", "url", "endpoint", "website"], stems: ["domain", "website"] },
  { key: "region", tokens: ["region", "cloud", "zone", "dc", "datacenter", "az"], stems: ["region", "datacenter"] },
  { key: "team", tokens: ["team", "squad", "dept", "department", "guild"], stems: ["team", "squad", "department"] },
  { key: "feature", tokens: ["feature", "flag", "experiment", "rollout"], stems: ["feature", "experiment"] },
  { key: "service", tokens: ["service", "svc", "api", "backend", "server", "daemon"], stems: ["service", "backend"] },
  { key: "project", tokens: ["project", "proj", "initiative", "epic", "program"], stems: ["project", "initiative"] },
  { key: "repo", tokens: ["repo", "repository", "git", "pkg", "package", "lib", "library", "crate"], stems: ["repo", "package"] },
  { key: "person", tokens: ["person", "user", "member", "owner", "human", "contact"], stems: ["person", "member"] },
  { key: "env", tokens: ["env", "environment", "stage", "staging", "prod", "production", "dev", "sandbox"], stems: ["environment", "staging", "sandbox"] },
];

function resolveObjectIconKey(rawKind) {
  const k = String(rawKind || "").trim().toLowerCase();
  if (!k) return "object";
  if (OBJECT_KIND_ICONS[k]) return k;
  const parts = k.split(/[-_./:\s]+/).filter(Boolean);
  for (const rule of OBJECT_KIND_MATCH_RULES) {
    if (parts.some((p) => rule.tokens.includes(p))) {
      return rule.key;
    }
  }
  for (const rule of OBJECT_KIND_MATCH_RULES) {
    if (rule.stems.some((s) => k.includes(s))) {
      return rule.key;
    }
  }
  return "object";
}

function iconForObjectKind(rawKind, size = 15) {
  const iconKey = resolveObjectIconKey(rawKind);
  const spec = OBJECT_KIND_ICONS[iconKey] || OBJECT_KIND_ICONS.object;
  const svg = makeObjIconSvg(spec, size, 1.5);
  svg.dataset.objIconKind = iconKey;
  return svg;
}

const OBJECT_KIND_VOCAB_KEY = {
  project: "objKindProject",
  service: "objKindService",
  person: "objKindPerson",
  repo: "objKindRepo",
  env: "objKindEnv",
  database: "objKindDatabase",
  cluster: "objKindCluster",
  domain: "objKindDomain",
  vendor: "objKindVendor",
  account: "objKindAccount",
  team: "objKindTeam",
  channel: "objKindChannel",
  workflow: "objKindWorkflow",
  model: "objKindModel",
  agent: "objKindAgent",
  incident: "objKindIncident",
  tool: "objKindTool",
  doc: "objKindDoc",
  queue: "objKindQueue",
  storage: "objKindStorage",
  network: "objKindNetwork",
  key: "objKindKey",
  metric: "objKindMetric",
  app: "objKindApp",
  feature: "objKindFeature",
  region: "objKindRegion",
};

function formatCustomKindLabel(rawKind) {
  const cleaned = String(rawKind || "").trim();
  if (!cleaned) return st("tabObjects");
  return cleaned
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => (part.length <= 3 && /^[a-z0-9]+$/i.test(part) && /^(db|pg|k8s|vm|ci|cd|ai|llm|mcp|cli|sdk|mq|s3|oss|cdn|vpn|vpc|lb|dns|url|sla|slo|api|svc|ios|org|dc|az|rfc|sop|im)$/i.test(part)
      ? part.toUpperCase()
      : (part.charAt(0).toUpperCase() + part.slice(1))))
    .join(" ");
}

function objectKindLabel(rawKind) {
  const k = String(rawKind || "").trim().toLowerCase();
  if (!k) return st("tabObjects");
  const vocabKey = OBJECT_KIND_VOCAB_KEY[k];
  if (vocabKey) return st(vocabKey);
  return formatCustomKindLabel(rawKind);
}

function objectStateLabel(rawState) {
  const s = String(rawState || "").trim().toLowerCase();
  if (s === "inactive") return st("objStateInactive");
  if (s === "archived") return st("objStateArchived");
  if (s === "superseded") return st("objStateSuperseded");
  return st("objStateActive");
}

const OBJECT_TAG_CHIP_RE = /^[a-z][a-z0-9_-]*:[^\s]+$/i;
const UNFILED_RECORD_KINDS = new Set(["decision", "finding", "claim", "proposal", "verdict"]);

function shellQuoteArg(val) {
  const cleaned = String(val ?? "")
    .replace(/[\t\n\r\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
  if (/^[A-Za-z0-9._:/@-]+$/.test(cleaned) && !cleaned.startsWith("-")) {
    return cleaned;
  }
  return "'" + cleaned.replaceAll("'", "'\\''") + "'";
}

function buildObjectLinkCli(entryId, targetRef) {
  const cleanId = String(entryId ?? "")
    .replace(/[\t\n\r\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
  const cleanRef = String(targetRef ?? "")
    .replace(/[\t\n\r\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
  const refArg = cleanRef.startsWith("-") ? ("--to=" + shellQuoteArg(cleanRef)) : ("--to " + shellQuoteArg(cleanRef));
  return "meru-mind object link " + shellQuoteArg(cleanId) + " " + refArg;
}

function buildObjectUnlinkCli(entryId, targetRef) {
  const cleanId = String(entryId ?? "")
    .replace(/[\t\n\r\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
  const cleanRef = String(targetRef ?? "")
    .replace(/[\t\n\r\u2028\u2029]+/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
  const refArg = cleanRef.startsWith("-") ? ("--from=" + shellQuoteArg(cleanRef)) : ("--from " + shellQuoteArg(cleanRef));
  return "meru-mind object unlink " + shellQuoteArg(cleanId) + " " + refArg;
}

function formatApiErrorByCode(err, fallbackKey = "linkFailed") {
  const code = String(err?.code || "").trim().toLowerCase();
  if (code === "forbidden") return st("errCodeForbidden");
  if (code === "conflict") return st("errCodeConflict");
  if (code === "not_found") return st("errCodeNotFound");
  if (code === "invalid_input") return st("errCodeInvalidInput");
  return st(fallbackKey);
}

function extractErrorTryCmd(err) {
  const raw = err?.try || err?.cliCommand || null;
  return raw ? String(raw) : null;
}

function filterVisibleObjects(query) {
  const q = String(query || "").trim().toLowerCase();
  const allObjs = state.visibleObjects || [];
  if (!q) return allObjs;
  return allObjs.filter((o) => {
    const hay = [
      o.canonicalRef,
      o.name,
      o.kind,
      objectKindLabel(o.kind),
      o.realmPath,
      o.scope,
      ...(o.aliases || []),
    ].filter(Boolean).join(" ").toLowerCase();
    return hay.includes(q);
  });
}

function normalizeObjectTagKey(raw) {
  return String(raw || "").trim().normalize("NFC").toLowerCase();
}

function isEntryVisiblyFiledByTag(entry) {
  if (!entry || !Array.isArray(entry.resourceTags) || entry.resourceTags.length === 0) {
    return false;
  }
  const allObjs = state.visibleObjects || [];
  if (allObjs.length === 0) return false;
  const visibleKeys = new Set();
  for (const o of allObjs) {
    if (!o || !o.kind || !o.name) continue;
    visibleKeys.add(normalizeObjectTagKey(o.kind + ":" + o.name));
  }
  for (const tag of entry.resourceTags) {
    if (visibleKeys.has(normalizeObjectTagKey(tag))) return true;
  }
  return false;
}

function canOfferReaderMarkNoObject(entry) {
  if (!entry) return false;
  const linkedCount = Array.isArray(entry.objectRefs) ? entry.objectRefs.length : 0;
  return Boolean(
    linkedCount === 0 &&
    !isEntryVisiblyFiledByTag(entry) &&
    !entry.aboutExplicitNone &&
    entry.sourceType !== "seabed" &&
    entry.status === "active" &&
    !entry.thingId &&
    entry.sensitivity !== "secret" &&
    UNFILED_RECORD_KINDS.has(entry.kind),
  );
}

function entryObjectLinkSignature(entry) {
  if (!entry) return "";
  const refs = Array.isArray(entry.objectRefs)
    ? entry.objectRefs.map((o) => String(o?.ref || "")).sort().join(",")
    : "";
  const ids = Array.isArray(entry.objectIds)
    ? entry.objectIds.map((id) => String(id || "")).sort().join(",")
    : "";
  return ids + "|" + refs + "|" + (entry.aboutExplicitNone ? "1" : "0");
}

function entryAttachmentsSignature(entry) {
  if (!entry || !Array.isArray(entry.attachments) || entry.attachments.length === 0) return "";
  return entry.attachments
    .map((a) => [a?.id || "", a?.filename || "", a?.bytes ?? "", a?.previewMode || "", a?.caption || ""].join(":"))
    .join("|");
}

function entryChainSignature(chain) {
  if (!chain || !Array.isArray(chain.nodes)) return "";
  return JSON.stringify({
    currentHeadId: chain.currentHeadId || null,
    orphanSuperseded: Boolean(chain.orphanSuperseded),
    nodes: chain.nodes.map((n) => [
      n?.id || "",
      n?.status || "",
      n?.redactedAt || "",
      n?.title || "",
      Number.isInteger(n?.attachmentCount) && n.attachmentCount > 0 ? n.attachmentCount : 0,
    ]),
  });
}

function stripChainAttachmentCounts(chain) {
  if (!chain || !Array.isArray(chain.nodes)) return chain;
  return {
    ...chain,
    nodes: chain.nodes.map((n) => {
      if (!n || !("attachmentCount" in n)) return n;
      const next = { ...n };
      delete next.attachmentCount;
      return next;
    }),
  };
}

const MAX_MARKDOWN_PREVIEW_BYTES = 262144;

function formatBytes(rawBytes) {
  const n = Number(rawBytes);
  if (!Number.isFinite(n) || n < 0) return "0 B";
  if (n < 1024) return Math.round(n) + " B";
  if (n < 1024 * 1024) {
    const kb = n / 1024;
    return (kb >= 100 ? kb.toFixed(0) : kb.toFixed(1).replace(/\.0$/, "")) + " KB";
  }
  if (n < 1024 * 1024 * 1024) {
    const mb = n / (1024 * 1024);
    return (mb >= 100 ? mb.toFixed(0) : mb.toFixed(1).replace(/\.0$/, "")) + " MB";
  }
  const gb = n / (1024 * 1024 * 1024);
  return gb.toFixed(1).replace(/\.0$/, "") + " GB";
}

function iconForAttachment(att, size = 14) {
  const mode = String(att?.previewMode || "").trim().toLowerCase();
  if (mode === "image") return ICONS.attImage(size);
  if (mode === "video") return ICONS.attVideo(size);
  if (mode === "audio") return ICONS.attAudio(size);
  if (mode === "html-sandbox") return ICONS.attHtml(size);
  if (mode === "markdown") return (ICONS.attMarkdown || ICONS.attFile)(size);
  const mime = String(att?.mime || "").trim().toLowerCase();
  if (mime === "text/html" || mime === "application/xhtml+xml") return ICONS.attHtml(size);
  if (mime === "text/markdown" || mime === "text/x-markdown") return (ICONS.attMarkdown || ICONS.attFile)(size);
  if (mime.startsWith("image/")) return ICONS.attImage(size);
  if (mime.startsWith("video/")) return ICONS.attVideo(size);
  if (mime.startsWith("audio/")) return ICONS.attAudio(size);
  return ICONS.attFile(size);
}

function isSafeAttachmentUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) return false;
  if (s.startsWith("/")) return !s.startsWith("//");
  try {
    const origin = (typeof window !== "undefined" && window.location && window.location.origin)
      ? window.location.origin
      : "http://127.0.0.1";
    const u = new URL(s, origin);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function teardownAttachmentPreviewMedia(container) {
  if (typeof state !== "undefined" && state) {
    state.attachmentMarkdownFetchSeq = (state.attachmentMarkdownFetchSeq || 0) + 1;
    if (state.attachmentMarkdownAbort) {
      try {
        state.attachmentMarkdownAbort.abort();
      } catch {}
      state.attachmentMarkdownAbort = null;
    }
  }
  const root = container || (typeof document !== "undefined" ? document.getElementById("meru-modal-layer") : null);
  if (!root || typeof root.querySelectorAll !== "function") return;
  for (const media of root.querySelectorAll("video, audio")) {
    try {
      if (typeof media.pause === "function") media.pause();
    } catch {}
    try {
      media.removeAttribute("src");
      if (typeof media.load === "function") media.load();
    } catch {}
  }
  for (const frame of root.querySelectorAll('iframe[data-ui="attachment-html-iframe"]')) {
    try {
      frame.removeAttribute("src");
    } catch {}
  }
  for (const md of root.querySelectorAll("meru-markdown")) {
    try {
      if (typeof md.teardown === "function") md.teardown();
      md.source = "";
    } catch {}
  }
  for (const mdStage of root.querySelectorAll('[data-ui="attachment-markdown-stage"]')) {
    try {
      while (mdStage.firstChild) mdStage.removeChild(mdStage.firstChild);
    } catch {}
  }
}

function framesCouldAffectPreview(frames, target, isReset = false) {
  if (isReset === true) return true;
  if (
    !target ||
    typeof target !== "object" ||
    !target.hasResolvedParent ||
    !Array.isArray(target.targetIds) ||
    target.targetIds.length === 0
  ) {
    return true;
  }
  if (!Array.isArray(frames)) return true;
  for (const frame of frames) {
    if (!frame || typeof frame !== "object") return true;
    if (
      typeof frame.entityType !== "string" ||
      typeof frame.op !== "string" ||
      typeof frame.entityId !== "string"
    ) {
      return true;
    }
    const et = frame.entityType.trim().toLowerCase();
    const op = frame.op.trim().toLowerCase();
    const eid = frame.entityId.trim();
    const provablyUnrelated =
      (et === "record" || et === "seabed" || et === "entry" || et === "attachment") &&
      (op === "create" || op === "write") &&
      eid.length > 0 &&
      !target.targetIds.includes(eid);
    if (!provablyUnrelated) return true;
  }
  return false;
}

function invalidateAttachmentPreview(entryId = null, opts = {}) {
  const onlyOpenModal = Boolean(opts && opts.onlyOpenModal);
  const targetMatchesEntryId = (target, eid) => {
    if (!target || typeof target !== "object") return false;
    if (Array.isArray(target.targetIds)) {
      return !target.hasResolvedParent || target.targetIds.includes(eid);
    }
    const tEntry = target.entryId || null;
    const tParent = target.parentEntryId || null;
    const tAtt = target.attId || target.attachment?.id || null;
    if (!tEntry && !tParent) return true;
    return tEntry === eid || tParent === eid || tAtt === eid;
  };
  const abortMarkdown = () => {
    state.attachmentMarkdownFetchSeq = (state.attachmentMarkdownFetchSeq || 0) + 1;
    if (state.attachmentMarkdownAbort) {
      try {
        state.attachmentMarkdownAbort.abort();
      } catch {}
      state.attachmentMarkdownAbort = null;
    }
  };
  const clearLoadingChips = (onlyAttId = null) => {
    if (state.attachmentLoadingIds && typeof state.attachmentLoadingIds.clear === "function") {
      if (onlyAttId) {
        state.attachmentLoadingIds.delete(onlyAttId);
      } else {
        state.attachmentLoadingIds.clear();
      }
    }
    if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      for (const el of document.querySelectorAll('[data-ui="attachment-chip"].is-loading')) {
        if (onlyAttId && el.dataset?.attachmentId !== onlyAttId) continue;
        el.disabled = false;
        el.classList.remove("is-loading");
        el.removeAttribute("aria-busy");
      }
    }
  };

  if (onlyOpenModal) {
    if (state.modal === "attachment-preview" || state.attachmentPreview) {
      abortMarkdown();
      if (state.modal === "attachment-preview") {
        closeModal({ restoreFocus: false });
      } else {
        state.attachmentPreview = null;
      }
    }
    return;
  }

  if (!entryId) {
    state.previewFreshnessGen = (state.previewFreshnessGen || 0) + 1;
    state.attachmentTicketSeq = (state.attachmentTicketSeq || 0) + 1;
    state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;
    abortMarkdown();
    clearLoadingChips(null);
    if (state.modal === "attachment-preview") {
      closeModal({ restoreFocus: false });
    }
    return;
  }

  const pendingMatches = targetMatchesEntryId(state.pendingAttachmentPreview, entryId);
  const openMatches = targetMatchesEntryId(state.attachmentPreview, entryId);
  if (!pendingMatches && !openMatches) return;

  state.previewFreshnessGen = (state.previewFreshnessGen || 0) + 1;
  state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;

  if (pendingMatches) {
    const pendingAttId = state.pendingAttachmentPreview?.attId || null;
    state.attachmentTicketSeq = (state.attachmentTicketSeq || 0) + 1;
    clearLoadingChips(pendingAttId);
  } else if (openMatches && !state.pendingAttachmentPreview) {
    state.attachmentTicketSeq = (state.attachmentTicketSeq || 0) + 1;
    clearLoadingChips(null);
  }

  if (openMatches) {
    abortMarkdown();
    if (state.modal === "attachment-preview") {
      closeModal({ restoreFocus: false });
    }
  } else if (
    state.modal === "attachment-preview" &&
    state.attachmentPreview &&
    typeof state.attachmentPreview.freshnessGen === "number"
  ) {
    state.attachmentPreview.freshnessGen = state.previewFreshnessGen;
  }

  if (
    !pendingMatches &&
    state.pendingAttachmentPreview &&
    typeof state.pendingAttachmentPreview.freshnessGen === "number"
  ) {
    state.pendingAttachmentPreview.freshnessGen = state.previewFreshnessGen;
  }
}

function closeAttachmentPreviewIfStale(entryId = null, opts = {}) {
  invalidateAttachmentPreview(entryId, opts);
}

function triggerAttachmentDownload(url, filename) {
  if (!isSafeAttachmentUrl(url)) {
    showToast(st("attachmentLoadFailed"));
    return;
  }
  const a = document.createElement("a");
  a.href = url;
  if (filename) a.download = String(filename);
  a.rel = "noopener noreferrer";
  a.style.display = "none";
  document.body.appendChild(a);
  try {
    a.click();
  } finally {
    if (a.parentNode) a.parentNode.removeChild(a);
  }
}

async function requestAttachmentTicket(attId, opts = {}) {
  const reqOpts = {};
  if (opts && opts.includeDescendantSeabed) {
    reqOpts.includeDescendantSeabed = true;
  }
  if (opts && opts.download) {
    reqOpts.download = true;
  }
  const finalOpts = Object.keys(reqOpts).length > 0 ? reqOpts : undefined;
  if (client?.attachments && typeof client.attachments.ticket === "function") {
    return client.attachments.ticket(attId, finalOpts);
  }
  if (typeof client?.attachmentTicket === "function") {
    return client.attachmentTicket(attId, finalOpts);
  }
  throw new Error(st("attachmentTicketUnavailable"));
}

async function openAttachmentByClick(att, entryId, triggerEl = null, opts = {}) {
  const attId = String(att?.id || "").trim();
  if (!attId) return;
  if (state.attachmentLoadingIds.has(attId)) return;
  const activeEntryBefore = state.openEntry || state.focusedEntry || null;
  const resolvedEntryId = entryId || activeEntryBefore?.id || null;
  const resolvedParentEntryId =
    opts?.parentEntryId ||
    (activeEntryBefore &&
    (!resolvedEntryId || activeEntryBefore.id === resolvedEntryId)
      ? activeEntryBefore.parentEntryId
      : null) ||
    null;
  const isDirectAttachmentView =
    Boolean(resolvedEntryId) && String(resolvedEntryId).startsWith("att_");
  const hasResolvedParent = isDirectAttachmentView
    ? Boolean(resolvedParentEntryId)
    : Boolean(resolvedEntryId);
  const targetIds = Array.from(
    new Set([attId, resolvedEntryId, resolvedParentEntryId].filter(Boolean)),
  );
  const includeDescendantSeabed = Boolean(
    opts?.includeDescendantSeabed ||
      (activeEntryBefore &&
        (!resolvedEntryId || activeEntryBefore.id === resolvedEntryId) &&
        activeEntryBefore.includeDescendantSeabed),
  );
  state.attachmentLoadingIds.add(attId);
  if (triggerEl) {
    triggerEl.disabled = true;
    triggerEl.classList.add("is-loading");
    triggerEl.setAttribute("aria-busy", "true");
  }
  const myNavEpoch = state.navEpoch;
  const myFreshnessGen = state.previewFreshnessGen ?? 0;
  const reqSeq = ++state.attachmentTicketSeq;
  state.pendingAttachmentPreview = {
    reqSeq,
    attId,
    entryId: resolvedEntryId,
    parentEntryId: resolvedParentEntryId,
    targetIds,
    hasResolvedParent,
    freshnessGen: myFreshnessGen,
  };
  try {
    const ticket = await requestAttachmentTicket(attId, { includeDescendantSeabed });
    const expectedFreshnessGen =
      state.pendingAttachmentPreview &&
      state.pendingAttachmentPreview.reqSeq === reqSeq &&
      typeof state.pendingAttachmentPreview.freshnessGen === "number"
        ? state.pendingAttachmentPreview.freshnessGen
        : myFreshnessGen;
    if (
      reqSeq !== state.attachmentTicketSeq ||
      state.navEpoch !== myNavEpoch ||
      (state.previewFreshnessGen ?? 0) !== expectedFreshnessGen
    ) {
      return;
    }
    const activeEntry = state.openEntry || state.focusedEntry || null;
    if (entryId) {
      if (!activeEntry || activeEntry.id !== entryId) return;
      if (activeEntry.redactedAt || activeEntry.status === "retracted") return;
    }
    if (!ticket || !isSafeAttachmentUrl(ticket.url)) {
      showToast(st("attachmentLoadFailed"));
      return;
    }
    const mode = String(ticket.previewMode || "download");
    const filename = String(ticket.filename || att.filename || attId);
    let canPreviewMarkdown = false;
    if (mode === "markdown") {
      const maxMdBytes =
        typeof MAX_MARKDOWN_PREVIEW_BYTES === "number" ? MAX_MARKDOWN_PREVIEW_BYTES : 262144;
      const ticketBytesNum =
        typeof ticket.bytes === "number" && Number.isFinite(ticket.bytes)
          ? ticket.bytes
          : (typeof att?.bytes === "number" && Number.isFinite(att.bytes) ? att.bytes : null);
      const winOrigin =
        typeof window !== "undefined" && window.location && typeof window.location.origin === "string"
          ? window.location.origin
          : "";
      if (
        winOrigin &&
        winOrigin !== "null" &&
        !(ticketBytesNum !== null && ticketBytesNum > maxMdBytes)
      ) {
        try {
          const parsed = new URL(ticket.url, winOrigin);
          if (
            parsed.origin === winOrigin &&
            (parsed.protocol === "http:" || parsed.protocol === "https:")
          ) {
            canPreviewMarkdown = true;
          }
        } catch {
          canPreviewMarkdown = false;
        }
      }
    }
    if (
      mode === "image" ||
      mode === "video" ||
      mode === "audio" ||
      mode === "html-sandbox" ||
      canPreviewMarkdown
    ) {
      closePopover();
      state.attachmentPreview = {
        entryId: resolvedEntryId,
        parentEntryId: resolvedParentEntryId,
        targetIds,
        hasResolvedParent,
        freshnessGen: state.previewFreshnessGen ?? expectedFreshnessGen,
        includeDescendantSeabed,
        attachment: att,
        ticket: {
          url: ticket.url,
          expiresAt: ticket.expiresAt || null,
          mime: ticket.mime || att.mime || "",
          filename,
          bytes: typeof ticket.bytes === "number" && Number.isFinite(ticket.bytes)
            ? ticket.bytes
            : (typeof att?.bytes === "number" && Number.isFinite(att.bytes) ? att.bytes : 0),
          previewMode: mode,
        },
        openedByEl: triggerEl || document.activeElement || null,
      };
      state.modal = "attachment-preview";
      renderModalLayer(true);
      requestAnimationFrame(() => {
        const closeBtn = document.querySelector('#meru-modal-layer [data-ui="attachment-preview-close"]');
        if (closeBtn && typeof closeBtn.focus === "function") {
          try { closeBtn.focus(); } catch {}
        }
      });
    } else {
      triggerAttachmentDownload(ticket.url, filename);
    }
  } catch (err) {
    const expectedFreshnessGen =
      state.pendingAttachmentPreview &&
      state.pendingAttachmentPreview.reqSeq === reqSeq &&
      typeof state.pendingAttachmentPreview.freshnessGen === "number"
        ? state.pendingAttachmentPreview.freshnessGen
        : myFreshnessGen;
    if (
      reqSeq !== state.attachmentTicketSeq ||
      state.navEpoch !== myNavEpoch ||
      (state.previewFreshnessGen ?? 0) !== expectedFreshnessGen
    ) {
      return;
    }
    const activeEntry = state.openEntry || state.focusedEntry || null;
    if (entryId && (!activeEntry || activeEntry.id !== entryId)) return;
    const status = Number(err?.status || 0);
    const code = String(err?.code || "").trim().toLowerCase();
    if (status === 404 || code === "not_found") {
      showToast(st("attachmentNotFound"));
    } else if (status === 403 || status === 401 || code === "forbidden") {
      showToast(st("attachmentForbidden"));
    } else {
      showToast(err?.message || st("attachmentLoadFailed"));
    }
  } finally {
    if (state.pendingAttachmentPreview && state.pendingAttachmentPreview.reqSeq === reqSeq) {
      state.pendingAttachmentPreview = null;
    }
    state.attachmentLoadingIds.delete(attId);
    const clearChipLoading = (el) => {
      if (!el) return;
      el.disabled = false;
      el.classList.remove("is-loading");
      el.removeAttribute("aria-busy");
    };
    clearChipLoading(triggerEl);
    if (typeof document !== "undefined" && typeof document.querySelectorAll === "function") {
      for (const el of document.querySelectorAll('[data-ui="attachment-chip"]')) {
        if (el.dataset?.attachmentId === attId) clearChipLoading(el);
      }
    }
  }
}

async function downloadAttachmentByClick(att, entryId, triggerEl = null, opts = {}) {
  const attId = String(att?.id || "").trim();
  if (!attId) return;
  if (triggerEl && triggerEl.disabled) return;
  const activeEntryBefore = state.openEntry || state.focusedEntry || null;
  const includeDescendantSeabed = Boolean(
    opts?.includeDescendantSeabed ||
      (activeEntryBefore &&
        (!entryId || activeEntryBefore.id === entryId) &&
        activeEntryBefore.includeDescendantSeabed),
  );
  if (triggerEl) {
    triggerEl.disabled = true;
    triggerEl.classList.add("is-loading");
    triggerEl.setAttribute("aria-busy", "true");
  }
  const myNavEpoch = state.navEpoch;
  const reqSeq = ++state.attachmentTicketSeq;
  try {
    const dlTicket = await requestAttachmentTicket(attId, {
      download: true,
      includeDescendantSeabed,
    });
    if (reqSeq !== state.attachmentTicketSeq || state.navEpoch !== myNavEpoch) return;
    const activeEntry = state.openEntry || state.focusedEntry || null;
    if (entryId) {
      if (!activeEntry || activeEntry.id !== entryId) return;
      if (activeEntry.redactedAt || activeEntry.status === "retracted") return;
    }
    if (!dlTicket || !isSafeAttachmentUrl(dlTicket.url)) {
      showToast(st("attachmentLoadFailed"));
      return;
    }
    const dlFilename = String(dlTicket.filename || att?.filename || attId);
    triggerAttachmentDownload(dlTicket.url, dlFilename);
  } catch (err) {
    if (reqSeq !== state.attachmentTicketSeq || state.navEpoch !== myNavEpoch) return;
    const activeEntry = state.openEntry || state.focusedEntry || null;
    if (entryId && (!activeEntry || activeEntry.id !== entryId)) return;
    const status = Number(err?.status || 0);
    const code = String(err?.code || "").trim().toLowerCase();
    if (status === 404 || code === "not_found") {
      showToast(st("attachmentNotFound"));
    } else if (status === 403 || status === 401 || code === "forbidden") {
      showToast(st("attachmentForbidden"));
    } else {
      showToast(err?.message || st("attachmentLoadFailed"));
    }
  } finally {
    if (triggerEl) {
      triggerEl.disabled = false;
      triggerEl.classList.remove("is-loading");
      triggerEl.removeAttribute("aria-busy");
    }
  }
}

function buildAttachmentStrip(entry, surface = "reader") {
  if (!entry) return null;
  const isRedacted = Boolean(entry.redactedAt) || entry.status === "retracted";
  if (isRedacted || !Array.isArray(entry.attachments) || entry.attachments.length === 0) {
    return null;
  }
  const strip = document.createElement("div");
  strip.className = "reader-attachments-strip" + (surface === "inspector" ? " is-inspector" : "");
  strip.dataset.ui = "entry-attachments-strip";
  strip.dataset.surface = surface;
  strip.setAttribute("role", "region");
  strip.setAttribute("aria-label", st("attachmentsLabel"));

  for (const att of entry.attachments) {
    if (!att || !att.id) continue;
    const filename = String(att.filename || att.id);
    const sizeText = formatBytes(att.bytes);
    const caption = String(att.caption || "").trim();
    const isLoading = Boolean(state.attachmentLoadingIds && state.attachmentLoadingIds.has(att.id));

    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "attachment-chip" + (isLoading ? " is-loading" : "");
    chip.dataset.ui = "attachment-chip";
    chip.dataset.attachmentId = String(att.id);
    chip.dataset.previewMode = String(att.previewMode || "download");
    if (isLoading) {
      chip.disabled = true;
      chip.setAttribute("aria-busy", "true");
    }
    chip.title = caption
      ? (filename + " (" + sizeText + ")\n" + caption)
      : (filename + " (" + sizeText + ")");
    chip.setAttribute("aria-label", caption ? (filename + ", " + sizeText + " — " + caption) : (filename + ", " + sizeText));

    const iconWrap = document.createElement("span");
    iconWrap.className = "attachment-chip-icon";
    iconWrap.appendChild(iconForAttachment(att, 14));
    chip.appendChild(iconWrap);

    const nameSpan = document.createElement("span");
    nameSpan.className = "attachment-chip-name";
    nameSpan.textContent = filename;
    chip.appendChild(nameSpan);

    const sizeSpan = document.createElement("span");
    sizeSpan.className = "attachment-chip-size";
    sizeSpan.textContent = sizeText;
    chip.appendChild(sizeSpan);

    chip.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void openAttachmentByClick(att, entry.id, chip, {
        includeDescendantSeabed: Boolean(entry.includeDescendantSeabed),
        parentEntryId: entry.parentEntryId || null,
      });
    });
    strip.appendChild(chip);
  }

  return strip.childElementCount > 0 ? strip : null;
}

function buildAttachmentCountBadge(count) {
  if (!(Number.isInteger(count) && count > 0)) return null;
  const badge = document.createElement("span");
  badge.className = "att-count-badge";
  badge.dataset.ui = "attachment-count-badge";
  badge.dataset.count = String(count);
  const label = st("attachmentsCountTooltip", count);
  badge.title = label;
  badge.setAttribute("aria-label", label);
  badge.appendChild(ICONS.paperclip(12));
  const num = document.createElement("span");
  num.className = "att-count-num";
  num.textContent = String(count);
  badge.appendChild(num);
  return badge;
}

function getEntryObjectChips(item) {
  const chips = [];
  const seen = new Set();
  if (Array.isArray(item?.objectRefs)) {
    for (const o of item.objectRefs) {
      if (!o || !o.ref) continue;
      const key = String(o.ref).toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      chips.push({ ref: String(o.ref), label: String(o.ref), kind: o.kind || "", name: o.name || "", linked: true });
    }
  }
  if (Array.isArray(item?.resourceTags)) {
    for (const tag of item.resourceTags) {
      const t = String(tag || "").trim();
      if (!t || !OBJECT_TAG_CHIP_RE.test(t)) continue;
      const key = t.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      chips.push({ ref: t, label: t, kind: t.split(":")[0] || "", name: t.slice(t.indexOf(":") + 1), linked: false });
    }
  }
  return chips;
}

function formatSearchScopeSummary(summary) {
  if (!summary) return "";
  const objs = Array.isArray(summary.objects) ? summary.objects.slice(0, 5) : [];
  const parts = objs
    .filter((o) => o && o.ref)
    .map((o) => String(o.ref) + "×" + String(o.count ?? 0));
  if (typeof summary.unfiledCount === "number" && summary.unfiledCount > 0) {
    const unfiledLabel = state.lang === "zh-CN" ? st("unfiledNav") : "unfiled";
    parts.push(unfiledLabel + "×" + String(summary.unfiledCount));
  }
  if (parts.length === 0) return "";
  return st("searchScopeMixed", parts.join(state.lang === "zh-CN" ? "、" : ", "));
}

function renderSearchEntryResults(body, searchResults, onSelectEntry, opts) {
  const items = searchResults?.items || [];
  if (items.length === 0) return false;
  const isStale = Boolean(opts?.stale);

  const grpHead = document.createElement("div");
  grpHead.className = "search-group-heading";
  grpHead.textContent = st("searchEntriesHeading");
  body.appendChild(grpHead);

  const scopeText = formatSearchScopeSummary(searchResults?.scopeSummary);
  if (scopeText) {
    const scopeBanner = document.createElement("div");
    scopeBanner.className = "search-scope-banner";
    scopeBanner.dataset.ui = "search-scope-banner";
    scopeBanner.textContent = scopeText;
    body.appendChild(scopeBanner);
  }

  for (const item of items) {
    const hl = searchResults.highlights?.[item.id] || null;
    const km = typeof recordKindMeta === "function" ? recordKindMeta(item) : kindMeta(item);
    const row = document.createElement("button");
    row.type = "button";
    row.className = "search-result-row" + (isStale ? " is-stale-row" : "");
    if (isStale) {
      row.disabled = true;
      row.setAttribute("aria-disabled", "true");
    }

    const top = document.createElement("div");
    top.className = "search-result-top";
    const leftTitle = document.createElement("span");
    leftTitle.className = "search-result-title-wrap";
    leftTitle.appendChild(km.icon(13));
    const tEl = document.createElement("span");
    tEl.className = "search-result-title";
    if (hl?.titleRanges?.length) {
      tEl.appendChild(applyHighlightRanges(item.title || st("kindEntry"), hl.titleRanges));
    } else {
      tEl.textContent = String(item.title || st("kindEntry"));
    }
    leftTitle.appendChild(tEl);

    const dateText = item.occurredAt
      ? String(item.occurredAt).slice(0, 10)
      : st("searchUndated");
    const metaWrap = document.createElement("span");
    metaWrap.className = "search-result-meta-wrap";
    const tag = document.createElement("span");
    tag.className = "origin-tag";
    tag.dataset.ui = "search-result-meta";
    tag.textContent = km.label + " · " + (item.realmPath || "/") + " · " + dateText;
    if (item.occurredAt) {
      tag.title = formatStamp(item.occurredAt);
    }
    metaWrap.appendChild(tag);
    const isItemRedacted = Boolean(item.redactedAt) || item.status === "retracted";
    if (!isItemRedacted && typeof buildAttachmentCountBadge === "function") {
      const attBadge = buildAttachmentCountBadge(item.attachmentCount);
      if (attBadge) metaWrap.appendChild(attBadge);
    }
    top.appendChild(leftTitle);
    top.appendChild(metaWrap);
    row.appendChild(top);

    const objChips = getEntryObjectChips(item).slice(0, 2);
    if (objChips.length > 0) {
      const chipsWrap = document.createElement("div");
      chipsWrap.className = "entry-object-chips search-result-chips";
      for (const chip of objChips) {
        const chipEl = document.createElement("span");
        chipEl.className = "entry-object-chip";
        chipEl.dataset.ui = "entry-object-chip";
        chipEl.dataset.objectRef = chip.ref;
        chipEl.textContent = chip.label;
        chipEl.title = chip.ref;
        chipsWrap.appendChild(chipEl);
      }
      row.appendChild(chipsWrap);
    }

    if (item.snippet) {
      const sn = document.createElement("p");
      sn.className = "search-result-snippet";
      if (hl?.snippetRanges?.length) {
        sn.appendChild(applyHighlightRanges(item.snippet, hl.snippetRanges));
      } else {
        sn.textContent = item.snippet;
      }
      row.appendChild(sn);
    }

    const matchedAtts = !isItemRedacted && Array.isArray(item.matchedAttachments)
      ? item.matchedAttachments.filter((a) => a && typeof a.filename === "string" && a.filename.trim())
      : [];
    if (matchedAtts.length > 0) {
      const hintLine = document.createElement("div");
      hintLine.className = "search-matched-attachment";
      hintLine.dataset.ui = "search-matched-attachment";
      hintLine.dataset.matchCount = String(matchedAtts.length);
      const matchFieldLabel = (matchedIn) => {
        if (matchedIn === "both") return st("attachmentMatchedInBoth");
        if (matchedIn === "caption") return st("attachmentMatchedInCaption");
        return st("attachmentMatchedInFilename");
      };
      const sep = state.lang === "zh-CN" ? "、" : ", ";
      const details = matchedAtts
        .map((a) => String(a.filename).trim() + " (" + matchFieldLabel(a.matchedIn) + ")")
        .join(sep);
      const fullHint = st("attachmentMatchedHint", details);
      hintLine.title = fullHint;
      hintLine.setAttribute("aria-label", fullHint);
      hintLine.appendChild(ICONS.paperclip(11));
      const nameSpan = document.createElement("span");
      nameSpan.className = "search-matched-attachment-name";
      nameSpan.textContent = String(matchedAtts[0].filename).trim();
      hintLine.appendChild(nameSpan);
      if (matchedAtts.length > 1) {
        const moreSpan = document.createElement("span");
        moreSpan.className = "search-matched-attachment-more";
        moreSpan.textContent = "+" + String(matchedAtts.length - 1);
        hintLine.appendChild(moreSpan);
      }
      row.appendChild(hintLine);
    }

    row.addEventListener("click", () => {
      if (isStale) return;
      onSelectEntry(item.id);
    });
    if (opts && typeof opts.onRowCreated === "function") {
      opts.onRowCreated(row, item);
    }
    body.appendChild(row);
  }
  return true;
}

function isMacPlatform() {
  try {
    const nav = typeof navigator !== "undefined" ? navigator : null;
    const plat = String(nav?.userAgentData?.platform || nav?.platform || nav?.userAgent || "");
    return /Mac|iPhone|iPad|iPod/i.test(plat);
  } catch {
    return true;
  }
}

const SEARCH_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function meetsAutoSearchMinQuery(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  if (SEARCH_CJK_RE.test(trimmed)) return true;
  const nonWs = trimmed.replace(/\s+/g, "");
  return nonWs.length >= 2;
}

function renderHighlightedText(text, query, precomputedRanges = null) {
  const str = String(text ?? "");
  const ranges = Array.isArray(precomputedRanges) && precomputedRanges.length > 0
    ? precomputedRanges
    : (query && typeof computeHighlightRanges === "function" ? computeHighlightRanges(str, query) : []);
  if (ranges.length > 0 && typeof applyHighlightRanges === "function") {
    return applyHighlightRanges(str, ranges);
  }
  return document.createTextNode(str);
}

let globalImeComposing = false;
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("compositionstart", () => {
    globalImeComposing = true;
  }, true);
  document.addEventListener("compositionend", () => {
    globalImeComposing = false;
  }, true);
  document.addEventListener("blur", () => {
    globalImeComposing = false;
  }, true);
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("blur", () => {
    globalImeComposing = false;
  });
}

function isImeComposingEvent(ev, localFlag = false) {
  return Boolean(localFlag || globalImeComposing || ev?.isComposing || ev?.keyCode === 229);
}

function createEmptySearchState() {
  return {
    q: "",
    scope: "all", // "all" | "realm" | "object"
    kind: "all", // "all" | "rule" | "decision" | "finding" | "proposal"
    history: false,
    seabed: false,
    objectOnly: false,
    targetObjectRef: null,
    targetRealmPath: null,
    scopedObjectRef: null,
    items: [],
    highlights: {},
    scopeSummary: null,
    nextCursor: null,
    hasMore: false,
    status: "idle", // "idle" | "loading" | "loading-more" | "done" | "error"
    error: null,
    seq: 0,
    abortController: null,
    loadMoreAbortController: null,
    debounceTimer: null,
    activeIndex: -1,
    scrollTop: 0,
    active: false,
    pathAliasMatch: null,
    executedQuery: "",
    executedSignature: "",
    syncedChangeGen: -1,
  };
}

function createInitialSearchState() {
  return createEmptySearchState();
}

function createInitialScopedSearchState() {
  return {
    items: [],
    highlights: {},
    nextCursor: null,
    hasMore: false,
    status: "idle", // "idle" | "loading" | "loading-more" | "done" | "error"
    error: null,
    seq: 0,
    abortController: null,
    loadMoreAbortController: null,
    debounceTimer: null,
    executedQuery: "",
    executedSignature: "",
    syncedChangeGen: -1,
    targetKey: null,
  };
}

function realtimeStatusLabel(status) {
  switch (status) {
    case "ws": return st("realtimeWs");
    case "long-poll": return st("realtimeLongPoll");
    case "connecting": return st("realtimeConnecting");
    case "auth-required": return st("realtimeAuthRequired");
    default: return st("realtimeDisconnected");
  }
}

function formatPulseAge(sec) {
  if (typeof sec !== "number" || !Number.isFinite(sec)) return "";
  if (sec < 60) return sec + "s";
  const m = Math.floor(sec / 60);
  return m < 60 ? (m + "m") : (Math.floor(m / 60) + "h");
}

function formatRelativeTime(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return formatStamp(iso);
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return st("timeJustNow");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return st("timeMinAgo", diffMin);
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return st("timeHourAgo", diffHour);
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) return st("timeDayAgo", diffDay);
  return String(iso).slice(0, 10);
}

function formatStamp(iso) {
  if (!iso) return "-";
  return String(iso).slice(0, 16).replace("T", " ");
}

function formatAuthorName(entry) {
  if (!entry) return "";
  if (entry.authorDisplayName && String(entry.authorDisplayName).trim()) {
    return String(entry.authorDisplayName).trim();
  }
  if (entry.authorId) {
    if (state.whoami?.actor?.id === entry.authorId && state.whoami?.actor?.displayName) {
      return state.whoami.actor.displayName;
    }
    return "@" + entry.authorId;
  }
  return "";
}

function shortSessionHandle(sessionId) {
  const cleaned = String(sessionId || "").replace(/^ps_/, "");
  return cleaned ? ("#" + cleaned.slice(0, 4)) : "";
}

function isBrowserSession(s) {
  const raw = String(s?.clientType || s?.clientHint || "").trim().toLowerCase();
  return raw === "browser";
}

function sessionClientBucketKey(s) {
  const clientKey = String(s?.clientType || s?.clientHint || s?.actorKind || "session").trim().toLowerCase();
  return String(s?.actorId || "") + "|" + clientKey;
}

function countSessionClientBuckets(sessions) {
  const counts = new Map();
  for (const s of sessions || []) {
    const k = sessionClientBucketKey(s);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return counts;
}

function formatActorLabel(s) {
  const dn = typeof s?.actorDisplayName === "string" ? s.actorDisplayName.trim() : "";
  if (dn) return dn;
  return String(s?.actorId || "");
}

function formatSessionClientName(s) {
  if (isBrowserSession(s)) return st("browserClient");
  if (s?.clientHint && String(s.clientHint).trim()) return String(s.clientHint).trim();
  return s?.actorKind === "human" ? st("actorHuman") : st("actorAgent");
}

function formatSessionDisplayLabel(s, bucketCounts, opts = {}) {
  const actorLabel = formatActorLabel(s);
  const whoPrefix = opts.showActor && actorLabel ? (actorLabel + " · ") : "";
  const baseName = formatSessionClientName(s);
  const dupCount = bucketCounts ? (bucketCounts.get(sessionClientBucketKey(s)) || 1) : 1;
  const suffix = dupCount > 1 ? (" " + shortSessionHandle(s.sessionId)) : "";
  return whoPrefix + baseName + suffix;
}

function formatHumanRealmPath(realmPath) {
  const p = realmPath || "/";
  if (p === "/") {
    const root = (state.realms || []).find((r) => r.path === "/");
    return realmDisplayName(root);
  }
  return p;
}

function pulseActionMeta(kind) {
  switch (kind) {
    case "write":
    case "raw":
      return { kind: "write", label: st("actionWrite"), icon: ICONS.actionWrite, isWrite: true };
    case "settle":
      return { kind: "settle", label: st("actionSettle"), icon: ICONS.actionSettle, isWrite: true };
    case "move":
      return { kind: "move", label: st("actionMove"), icon: ICONS.actionMove, isWrite: true };
    case "object":
      return { kind: "object", label: st("actionObject"), icon: ICONS.actionObject, isWrite: true };
    case "search":
      return { kind: "search", label: st("actionSearch"), icon: ICONS.actionSearch, isWrite: false };
    case "read":
      return { kind: "read", label: st("actionRead"), icon: ICONS.actionRead, isWrite: false };
    case "note":
      return { kind: "note", label: st("actionNote"), icon: ICONS.actionNote, isWrite: false };
    case "browser":
      return { kind: "browser", label: st("browserClient"), icon: ICONS.actionBrowser, isWrite: false };
    default:
      return { kind: "idle", label: st("actionIdle"), icon: ICONS.actionIdle, isWrite: false };
  }
}

function getSessionActionKind(s) {
  if (typeof s?.note === "string" && s.note.trim()) {
    return "note";
  }
  const rawClient = String(s?.clientType || s?.clientHint || "").trim().toLowerCase();
  const isBrowser = typeof isBrowserSession === "function" ? isBrowserSession(s) : rawClient === "browser";
  if ((isBrowser || s?.mode === "observing") && s?.cursor && typeof s.cursor === "object") {
    const targetRef = typeof s.cursor.targetRef === "string" ? s.cursor.targetRef.trim() : "";
    if (!targetRef) {
      return isBrowser ? "browser" : "read";
    }
    const trail = Array.isArray(s.trail) ? s.trail : [];
    const match =
      trail.find((ti) => ti && typeof ti.targetRef === "string" && ti.targetRef.trim() === targetRef) ||
      (s.lastWrite && typeof s.lastWrite.targetRef === "string" && s.lastWrite.targetRef.trim() === targetRef
        ? s.lastWrite
        : null);
    if (match?.kind) return match.kind;
    if (typeof OBJECT_TAG_CHIP_RE !== "undefined" && OBJECT_TAG_CHIP_RE.test(targetRef)) return "object";
    return "read";
  }
  if (Array.isArray(s?.trail) && s.trail.length > 0 && s.trail[0]?.kind) {
    return s.trail[0].kind;
  }
  if (s?.lastWrite?.kind) {
    return s.lastWrite.kind;
  }
  if (s?.mode === "working") {
    return "note";
  }
  if (s?.activity) {
    return "read";
  }
  if (isBrowser) {
    return "browser";
  }
  return "idle";
}

function pulseRecordKindLabel(rawKind) {
  switch (String(rawKind || "").trim().toLowerCase()) {
    case "thing": return st("pulseRecordThing");
    case "claim": return st("pulseRecordClaim");
    case "proposal": return st("pulseRecordProposal");
    case "verdict": return st("pulseRecordVerdict");
    case "finding": return st("pulseRecordFinding");
    case "decision": return st("pulseRecordDecision");
    case "rule": return st("pulseRecordRule");
    default: return "";
  }
}

function pulseRawKindLabel(rawKind) {
  switch (String(rawKind || "").trim().toLowerCase()) {
    case "message": return st("pulseRawMessage");
    case "artifact": return st("pulseRawArtifact");
    case "evidence": return st("pulseRawEvidence");
    case "signal": return st("pulseRawSignal");
    default: return "";
  }
}

function formatPulseActionDetail(detail) {
  if (!detail || typeof detail !== "object" || typeof detail.op !== "string") {
    return null;
  }
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim() : "");
  switch (detail.op) {
    case "inspect_object": {
      const target = str(detail.target);
      return target ? st("pulseOpInspectObject", target) : null;
    }
    case "read_entry":
      return st("pulseOpReadEntry", str(detail.title));
    case "read_raw": {
      const rk = detail.rawKind ? pulseRawKindLabel(detail.rawKind) : "";
      if (detail.rawKind && !rk) return null;
      return st("pulseOpReadRaw", rk);
    }
    case "read_distillation": {
      const pk = str(detail.periodKey);
      return pk ? st("pulseOpReadDistillation", pk) : null;
    }
    case "read_file": {
      const target = str(detail.target);
      return target ? st("pulseOpReadFile", target) : null;
    }
    case "search":
      return st("pulseOpSearch", str(detail.query));
    case "write_entry": {
      const rk = detail.recordKind ? pulseRecordKindLabel(detail.recordKind) : "";
      if (detail.recordKind && !rk) return null;
      return st("pulseOpWriteEntry", rk, rk ? str(detail.title) : "");
    }
    case "add_raw": {
      const rk = detail.rawKind ? pulseRawKindLabel(detail.rawKind) : "";
      if (detail.rawKind && !rk) return null;
      return st("pulseOpAddRaw", rk);
    }
    case "settle": {
      const layer = str(detail.layer);
      const target = str(detail.target);
      const pk = str(detail.periodKey);
      if (!layer || (!target && !pk)) return null;
      return st("pulseOpSettle", layer, target, pk);
    }
    case "move_entries":
      return typeof detail.count === "number" && Number.isFinite(detail.count) && detail.count >= 0
        ? st("pulseOpMoveEntries", Math.floor(detail.count))
        : null;
    case "add_rule":
      return st("pulseOpAddRule", str(detail.title));
    case "create_object": {
      const target = str(detail.target);
      return target ? st("pulseOpCreateObject", target) : null;
    }
    case "ensure_object": {
      const target = str(detail.target);
      return target ? st("pulseOpEnsureObject", target) : null;
    }
    case "move_object": {
      const target = str(detail.target);
      return target ? st("pulseOpMoveObject", target) : null;
    }
    case "delete_object": {
      const target = str(detail.target);
      return target ? st("pulseOpDeleteObject", target) : null;
    }
    case "link_object":
      return st("pulseOpLinkObject", str(detail.target));
    case "unlink_object":
      return st("pulseOpUnlinkObject", str(detail.target));
    case "set_object_state": {
      const target = str(detail.target);
      if (!target) return null;
      if (detail.state !== "active" && detail.state !== "inactive") return null;
      const stateLbl = detail.state === "inactive" ? st("pulseStateInactive") : st("pulseStateActive");
      return st("pulseOpSetObjectState", target, stateLbl);
    }
    case "update_object_scope": {
      const target = str(detail.target);
      return target ? st("pulseOpUpdateObjectScope", target) : null;
    }
    case "update_object_aliases": {
      const target = str(detail.target);
      return target ? st("pulseOpUpdateObjectAliases", target) : null;
    }
    default:
      return null;
  }
}

function pulseItemText(item) {
  if (!item) return "";
  const localized = formatPulseActionDetail(item.detail);
  if (localized) return localized;
  return typeof item.summary === "string" ? item.summary.trim() : "";
}

function sessionActivityText(s) {
  if (!s) return "";
  const latestTrail = Array.isArray(s.trail) && s.trail.length > 0 ? s.trail[0] : null;
  const trailText = pulseItemText(latestTrail);
  if (trailText) return trailText;
  const lwText = pulseItemText(s.lastWrite);
  if (lwText) return lwText;
  const detailText = formatPulseActionDetail(s.activityDetail);
  if (detailText) return detailText;
  return typeof s.activity === "string" ? s.activity.trim() : "";
}

function formatFreshnessSummary(freshness) {
  if (!freshness || typeof freshness !== "object") return "";
  const status = freshness.status;
  if (status === "fresh") return "";
  const reasons = Array.isArray(freshness.reasons) ? freshness.reasons : [];

  if (status === "hard_stale") {
    if (reasons.some((r) => r && r.kind === "missing_basis")) {
      return st("freshnessReasonMissingBasis");
    }
    const hardMsgs = [];
    for (const r of reasons) {
      if (!r || typeof r.kind !== "string") continue;
      if (r.kind === "decision_superseded" && r.entryId && r.replacedById) {
        hardMsgs.push(st("freshnessReasonDecisionSuperseded", r.entryId, r.replacedById));
      } else if (r.kind === "decision_removed" && r.entryId) {
        hardMsgs.push(st("freshnessReasonDecisionRemoved", r.entryId));
      } else if (r.kind === "rule_removed" && r.entryId) {
        hardMsgs.push(st("freshnessReasonRuleRemoved", r.entryId, r.replacedById || null));
      } else if (r.kind === "rule_added" && r.entryId) {
        hardMsgs.push(st("freshnessReasonRuleAdded", r.entryId));
      }
    }
    if (hardMsgs.length > 0) {
      const preview = hardMsgs.slice(0, 2).join(st("freshnessReasonSep"));
      return st("freshnessHardStaleSummary", preview, hardMsgs.length);
    }
    return freshness.summaryLine || st("freshnessHardStale");
  }

  if (status === "soft_stale") {
    const decAdded = reasons.find((r) => r && r.kind === "decision_added" && typeof r.count === "number");
    const count = decAdded
      ? decAdded.count
      : (Array.isArray(freshness.addedDecisionIds) ? freshness.addedDecisionIds.length : 0);
    if (count > 0) {
      return st("freshnessReasonDecisionAdded", count);
    }
    return freshness.summaryLine || st("freshnessSoftStale");
  }

  return freshness.summaryLine || "";
}

function resolveCursorDisplayText(s) {
  const cursor = s?.cursor;
  if (!cursor || typeof cursor !== "object") return "";
  const targetRef = typeof cursor.targetRef === "string" ? cursor.targetRef.trim() : "";
  if (targetRef) {
    const trail = Array.isArray(s.trail) ? s.trail : [];
    const match =
      trail.find((ti) => ti && typeof ti.targetRef === "string" && ti.targetRef.trim() === targetRef) ||
      (s.lastWrite && typeof s.lastWrite.targetRef === "string" && s.lastWrite.targetRef.trim() === targetRef
        ? s.lastWrite
        : null);
    if (match) {
      const matchedText = pulseItemText(match);
      if (matchedText) return matchedText;
    }
    if (typeof OBJECT_TAG_CHIP_RE !== "undefined" && OBJECT_TAG_CHIP_RE.test(targetRef)) {
      return st("pulseOpInspectObject", targetRef);
    }
    return st("pulseBrowsingRealm", formatHumanRealmPath(cursor.realmPath || s.realmPath || "/"));
  }
  return st("pulseBrowsingRealm", formatHumanRealmPath(cursor.realmPath || s.realmPath || "/"));
}

function getSessionCardPrimaryTitle(s) {
  const note = typeof s?.note === "string" ? s.note.trim() : "";
  if (note) return note;
  const isBrowser = typeof isBrowserSession === "function"
    ? isBrowserSession(s)
    : String(s?.clientType || s?.clientHint || "").trim().toLowerCase() === "browser";
  if ((isBrowser || s?.mode === "observing") && s?.cursor && typeof resolveCursorDisplayText === "function") {
    const cursorText = resolveCursorDisplayText(s);
    if (cursorText) return cursorText;
  }
  const firstKey = Array.isArray(s?.keys)
    ? s.keys.find((k) => typeof k === "string" && k.trim())
    : "";
  if (firstKey) return firstKey.trim();
  const actText = sessionActivityText(s);
  if (actText) return actText;
  return formatHumanRealmPath(s?.cursor?.realmPath || s?.realmPath || "/");
}

function getSessionPrimaryText(s, opts = {}) {
  const note = typeof s?.note === "string" ? s.note.trim() : "";
  if (note) return note;
  const isBrowser = typeof isBrowserSession === "function"
    ? isBrowserSession(s)
    : String(s?.clientType || s?.clientHint || "").trim().toLowerCase() === "browser";
  if ((isBrowser || s?.mode === "observing") && s?.cursor && typeof resolveCursorDisplayText === "function") {
    const cursorText = resolveCursorDisplayText(s);
    if (cursorText) return cursorText;
  }
  const firstKey = Array.isArray(s?.keys)
    ? s.keys.find((k) => typeof k === "string" && k.trim())
    : "";
  if (firstKey) return firstKey.trim();
  const actText = sessionActivityText(s);
  if (actText) return actText;
  const realmLabel = formatHumanRealmPath(s?.cursor?.realmPath || s?.realmPath || "/");
  if (opts.nested) {
    const clientLbl = formatSessionClientName(s);
    return realmLabel ? (clientLbl + " · " + realmLabel) : clientLbl;
  }
  const who = formatActorLabel(s) || formatSessionClientName(s);
  return realmLabel ? (who + " · " + realmLabel) : who;
}

function dedupTooltipParts(parts) {
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    if (typeof part !== "string" || !part) continue;
    for (const seg of part.split(" · ")) {
      const trimmed = seg.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out.join(" · ");
}

function getSessionActionTimestamp(s) {
  return s?.lastActionAt || s?.lastSeenAt || "";
}

function comparePulsesByActionTime(a, b) {
  const aRank = getSessionActionTimestamp(a);
  const bRank = getSessionActionTimestamp(b);
  const cmp = String(bRank).localeCompare(String(aRank));
  if (cmp !== 0) return cmp;
  return String(b?.lastSeenAt || "").localeCompare(String(a?.lastSeenAt || ""));
}

function formatCompactActionTime(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return st("nowTag");
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return diffMin + "m";
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return diffHour + "h";
  const diffDay = Math.floor(diffHour / 24);
  return diffDay + "d";
}

function isTurnEndedSession(s) {
  return s?.state === "turn_ended" || s?.turnPhase === "turn_ended";
}

function isPassiveMemorySession(s) {
  if (!s || s.online || isTurnEndedSession(s)) return false;
  if (s.heartbeat === true) return false;
  return Boolean(
    s.active ||
    (Array.isArray(s.trail) && s.trail.length > 0) ||
    s.lastWrite ||
    s.activity,
  );
}

function sessionDotClass(s) {
  if (isTurnEndedSession(s)) return "status-dot turn-ended";
  if (s?.online) {
    const isWorkingAgent = s.actorKind !== "human" && (s.state === "working" || s.mode === "working");
    return isWorkingAgent ? "status-dot working" : "status-dot";
  }
  if (isPassiveMemorySession(s)) return "status-dot passive";
  if (s?.active) return "status-dot passive";
  return "status-dot idle";
}

function sessionDotTitle(s) {
  if (isTurnEndedSession(s)) {
    const age = formatPulseAge(s?.ageSeconds);
    return age ? (st("dotTurnEnded") + " · " + st("sessTurnEnded", age)) : st("dotTurnEnded");
  }
  if (s?.online) {
    const isWorkingAgent = s.actorKind !== "human" && (s.state === "working" || s.mode === "working");
    return isWorkingAgent ? st("dotOnlineWorking") : st("dotOnline");
  }
  if (isPassiveMemorySession(s)) {
    return st("dotPassive");
  }
  const badge = formatSessionStateBadge(s);
  return badge || st("dotIdle");
}

function groupDotClass(g) {
  const sessions = Array.isArray(g?.sessions) ? g.sessions : [];
  if (sessions.some((s) => !isTurnEndedSession(s) && s.online && s.actorKind !== "human" && (s.state === "working" || s.mode === "working"))) {
    return "status-dot working";
  }
  if ((sessions.length === 0 && g?.online) || sessions.some((s) => !isTurnEndedSession(s) && s.online)) {
    return "status-dot";
  }
  if (sessions.some((s) => isPassiveMemorySession(s))) return "status-dot passive";
  if (sessions.some((s) => isTurnEndedSession(s))) return "status-dot turn-ended";
  if (g?.active) return "status-dot passive";
  return "status-dot idle";
}

function groupDotTitle(g) {
  const sessions = Array.isArray(g?.sessions) ? g.sessions : [];
  if (sessions.some((s) => !isTurnEndedSession(s) && s.online && s.actorKind !== "human" && (s.state === "working" || s.mode === "working"))) {
    return st("dotOnlineWorking");
  }
  if ((sessions.length === 0 && g?.online) || sessions.some((s) => !isTurnEndedSession(s) && s.online)) {
    return st("dotOnline");
  }
  if (sessions.some((s) => isPassiveMemorySession(s))) return st("dotPassive");
  if (sessions.some((s) => isTurnEndedSession(s))) return st("dotTurnEnded");
  return st("dotIdle");
}

function workGroupDotClass(w, participants) {
  if (w?.hasCollision) return "status-dot collision";
  const list = Array.isArray(participants)
    ? participants
    : (Array.isArray(w?.participants) ? w.participants : []);
  if (list.some((p) => !isTurnEndedSession(p) && p.online && p.actorKind !== "human" && (p.state === "working" || p.mode === "working"))) {
    return "status-dot working";
  }
  if (list.some((p) => !isTurnEndedSession(p) && p.online)) return "status-dot";
  if (list.some((p) => isPassiveMemorySession(p))) return "status-dot passive";
  if (list.some((p) => isTurnEndedSession(p))) return "status-dot turn-ended";
  return "status-dot idle";
}

function workGroupDotTitle(w, participants) {
  if (w?.hasCollision) return st("dotCollision");
  const list = Array.isArray(participants)
    ? participants
    : (Array.isArray(w?.participants) ? w.participants : []);
  if (list.some((p) => !isTurnEndedSession(p) && p.online && p.actorKind !== "human" && (p.state === "working" || p.mode === "working"))) {
    return st("dotOnlineWorking");
  }
  if (list.some((p) => !isTurnEndedSession(p) && p.online)) return st("dotOnline");
  if (list.some((p) => isPassiveMemorySession(p))) return st("dotPassive");
  if (list.some((p) => isTurnEndedSession(p))) return st("dotTurnEnded");
  return st("dotIdle");
}

const PULSE_ONLINE_WINDOW_MS = 90_000;
const PULSE_ACTIVE_WINDOW_MS = 15 * 60_000;
const PULSE_TURN_ENDED_WINDOW_MS = 24 * 60 * 60_000;

function recomputePulseFreshness(list, nowMs = Date.now()) {
  if (!Array.isArray(list)) return;
  for (const p of list) {
    if (!p || !p.lastSeenAt) continue;
    const seenMs = Date.parse(p.lastSeenAt);
    if (!Number.isFinite(seenMs)) continue;
    const diffMs = Math.max(0, nowMs - seenMs);
    p.ageSeconds = Math.floor(diffMs / 1000);
    const turnEnded = isTurnEndedSession(p);
    if (turnEnded) {
      p.online = false;
      p.active = diffMs <= PULSE_TURN_ENDED_WINDOW_MS;
      continue;
    }
    if (typeof p.heartbeat === "boolean") {
      p.online = p.heartbeat && diffMs <= PULSE_ONLINE_WINDOW_MS;
    } else if (p.online && diffMs > PULSE_ONLINE_WINDOW_MS) {
      p.online = false;
    }
    p.active = diffMs <= PULSE_ACTIVE_WINDOW_MS;
  }
}

function recomputeLocalPulseFreshness(nowMs = Date.now()) {
  recomputePulseFreshness(state.pulses, nowMs);
  for (const w of state.inFlight || []) {
    recomputePulseFreshness(w?.participants, nowMs);
  }
  if (state.pendingPulsePatch && Array.isArray(state.pendingPulsePatch.pulses)) {
    recomputePulseFreshness(state.pendingPulsePatch.pulses, nowMs);
  }
}

function groupPulsesByActor(pulses) {
  const byActor = new Map();
  for (const p of pulses || []) {
    const key = String(p.actorId || "unknown");
    const rawDisplay = typeof p.actorDisplayName === "string" ? p.actorDisplayName.trim() : "";
    let group = byActor.get(key);
    if (!group) {
      group = {
        actorId: key,
        actorDisplayName: rawDisplay || null,
        actorKind: p.actorKind || "agent",
        online: false,
        active: false,
        sessions: [],
      };
      byActor.set(key, group);
    } else if (!group.actorDisplayName && rawDisplay) {
      group.actorDisplayName = rawDisplay;
    }
    group.sessions.push(p);
    if (p.online && !isTurnEndedSession(p)) group.online = true;
    if (p.active) group.active = true;
  }
  const groups = Array.from(byActor.values());
  for (const g of groups) {
    g.sessions.sort(comparePulsesByActionTime);
  }
  groups.sort((a, b) => comparePulsesByActionTime(a.sessions[0], b.sessions[0]));
  return groups;
}

function looksLikeHtmlDoc(text, sourceRef) {
  if (typeof sourceRef === "string" && /\.html?$/i.test(sourceRef.trim())) return true;
  return /^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<div\b|<section\b|<article\b|<main\b|<table\b|<style\b)/i.test(String(text || "").trim());
}

let activeStudioHtmlPreview = null;
let activeStudioMarkdownEl = null;
let activeObjectNarrativeMarkdownEl = null;

function teardownStudioHtmlPreview() {
  if (activeStudioHtmlPreview) {
    try { activeStudioHtmlPreview.teardown(); } catch {}
    activeStudioHtmlPreview = null;
  }
}

function teardownObjectNarrativeMarkdown() {
  if (activeObjectNarrativeMarkdownEl) {
    if (typeof activeObjectNarrativeMarkdownEl.teardown === "function") {
      try { activeObjectNarrativeMarkdownEl.teardown(); } catch {}
    }
    activeObjectNarrativeMarkdownEl = null;
  }
}

function teardownStudioReader() {
  teardownStudioHtmlPreview();
  if (activeStudioMarkdownEl) {
    if (typeof activeStudioMarkdownEl.teardown === "function") {
      try { activeStudioMarkdownEl.teardown(); } catch {}
    }
    activeStudioMarkdownEl = null;
  }
  teardownObjectNarrativeMarkdown();
}

/**
 * Unified whisper-quiet sliding icon switch (Icon Over Text).
 * Used for both sidebar Presence grouping and center Document Reader view modes.
 */
function createIconSwitch({ uiId, ariaLabel, variant, options, activeKey, datasetKey, onChange }) {
  const seg = document.createElement("div");
  seg.className = "meru-icon-switch" + (variant ? (" " + variant) : "");
  seg.dataset.ui = uiId;
  seg.dataset.activeMode = activeKey;
  seg.setAttribute("role", "tablist");
  seg.setAttribute("aria-label", ariaLabel);

  const initialIdx = Math.max(0, options.findIndex((o) => o.key === activeKey));
  seg.style.setProperty("--switch-idx", String(initialIdx));

  const thumb = document.createElement("span");
  thumb.className = "meru-icon-switch-thumb";
  thumb.setAttribute("aria-hidden", "true");
  seg.appendChild(thumb);

  let currentKey = activeKey;
  const buttons = [];
  options.forEach((opt, idx) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "meru-icon-switch-btn" + (opt.key === currentKey ? " active" : "");
    b.dataset[datasetKey] = opt.key;
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(opt.key === currentKey));
    b.setAttribute("aria-label", opt.label);
    b.title = opt.label;
    b.appendChild(opt.icon());
    b.addEventListener("click", () => {
      if (currentKey === opt.key) return;
      currentKey = opt.key;
      seg.dataset.activeMode = opt.key;
      seg.style.setProperty("--switch-idx", String(idx));
      for (const btn of buttons) {
        const isAct = btn.dataset[datasetKey] === opt.key;
        btn.classList.toggle("active", isAct);
        btn.setAttribute("aria-selected", String(isAct));
      }
      onChange(opt.key);
    });
    buttons.push(b);
    seg.appendChild(b);
  });

  return seg;
}

/**
 * Quiet monochrome segmented choice group (replaces native OS <select> in Settings).
 */
function createChoiceGroup({ ariaLabel, options, activeKey, onChange, uiId }) {
  const group = document.createElement("div");
  group.className = "meru-choice-group";
  if (uiId) group.dataset.ui = uiId;
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-label", ariaLabel);

  let currentKey = activeKey;
  const btns = [];
  for (const opt of options) {
    const btn = document.createElement("button");
    btn.type = "button";
    const isSelected = opt.key === currentKey;
    btn.className = "meru-choice-btn" + (isSelected ? " active" : "");
    btn.setAttribute("role", "radio");
    btn.setAttribute("aria-checked", String(isSelected));
    btn.tabIndex = isSelected ? 0 : -1;
    btn.dataset.choice = opt.key;
    btn.textContent = opt.label;
    const selectOption = (nextKey, moveFocus = false) => {
      if (nextKey === currentKey) return;
      currentKey = nextKey;
      for (const b of btns) {
        const act = b.dataset.choice === currentKey;
        b.classList.toggle("active", act);
        b.setAttribute("aria-checked", String(act));
        b.tabIndex = act ? 0 : -1;
        if (act && moveFocus && typeof b.focus === "function") b.focus();
      }
      onChange(nextKey);
    };
    btn.addEventListener("click", () => selectOption(opt.key, false));
    btn.addEventListener("keydown", (ev) => {
      if (ev.key === "ArrowRight" || ev.key === "ArrowDown" || ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
        ev.preventDefault();
        const curIdx = btns.indexOf(btn);
        if (curIdx < 0 || btns.length === 0) return;
        const step = (ev.key === "ArrowRight" || ev.key === "ArrowDown") ? 1 : -1;
        const nextBtn = btns[(curIdx + step + btns.length) % btns.length];
        if (nextBtn && nextBtn.dataset.choice) selectOption(nextBtn.dataset.choice, true);
      }
    });
    btns.push(btn);
    group.appendChild(btn);
  }
  return group;
}

const app = document.getElementById("app");
const client = createMindClient();

const savedTheme = (() => {
  try {
    return localStorage.getItem("meru-studio-theme") || "light";
  } catch {
    return "light";
  }
})();
document.documentElement.dataset.theme = savedTheme;

const SURFACE_STORAGE_KEY = "meru-studio-surface";
const savedSurface = (() => {
  try {
    return localStorage.getItem(SURFACE_STORAGE_KEY) === "standard" ? "standard" : "liquid-glass";
  } catch {
    return "liquid-glass";
  }
})();
document.documentElement.dataset.surface = savedSurface;

const SIDEBAR_WIDTH_STORAGE_KEY = "meru-studio-sidebar-w";
const SIDEBAR_COLLAPSED_STORAGE_KEY = "meru-studio-sidebar-collapsed";
const PRESENCE_COLLAPSED_STORAGE_KEY = "meru-studio-presence-collapsed";
const SIDEBAR_DEFAULT_W = 272;
const SIDEBAR_MIN_W = 232;
const SIDEBAR_MAX_W = 420;
const SUBTREE_LARGE_THRESHOLD = 80;
const SUBTREE_FALLBACK_MS = 260;

function clampSidebarWidth(w) {
  const n = Number(w);
  if (!Number.isFinite(n)) return SIDEBAR_DEFAULT_W;
  return Math.max(SIDEBAR_MIN_W, Math.min(SIDEBAR_MAX_W, Math.round(n)));
}

function loadSavedSidebarWidth() {
  try {
    const raw = localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (raw === null || raw === "") return SIDEBAR_DEFAULT_W;
    return clampSidebarWidth(Number(raw));
  } catch {
    return SIDEBAR_DEFAULT_W;
  }
}

function applySidebarWidthVar(px) {
  const clamped = clampSidebarWidth(px);
  document.documentElement.style.setProperty("--meru-sidebar-w", clamped + "px");
  return clamped;
}

function loadSavedSidebarCollapsed() {
  try {
    return localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

function persistSidebarCollapsed(collapsed) {
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? "true" : "false");
  } catch {
    // ignore storage quota errors
  }
}

function loadSavedPresenceCollapsed() {
  try {
    return localStorage.getItem(PRESENCE_COLLAPSED_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

applySidebarWidthVar(loadSavedSidebarWidth());

const ACTOR_SESSION_PAGE_SIZE = 5;

const state = {
  lang: detectStudioLang(),
  readerView: "md", // md | raw | html
  oidcEnabled: false,
  oidcLoginUrl: null,
  whoami: null,
  realms: [],
  realmTree: [],
  objectTree: [],
  visibleObjects: [],
  objectCanonicalRefById: new Map(),
  objectScopeCache: new Map(),
  objectAliasesCache: new Map(),
  objectMetaReqSeq: 0,
  objectMetaFloorSeq: 0,
  objectScopeSeqById: new Map(),
  objectAliasesSeqById: new Map(),
  expandedObjectKinds: new Set(),
  expandedObjectKindsLoadedForOrgId: null,
  expandedObjectNodeIds: new Set(),
  collapsedRealmIds: new Set(),
  collapsedLoadedForOrgId: null,
  realmCounts: {},
  hasInboxRealm: false,
  activeRealmPath: "/",
  activeTab: "entries", // entries | objects | rules | inbox | unfiled
  unfiledTriageOpen: false,
  unfiledEntries: [],
  unfiledEntriesRealmPath: null,
  unfiledTotal: 0,
  unfiledHasMore: false,
  unfiledCursor: null,
  unfiledLoading: false,
  unfiledLoadingMore: false,
  unfiledReqSeq: 0,
  unfiledSelectedIds: new Set(),
  unfiledTargetObjectRefs: new Set(),
  unfiledIncludeImported: false,
  unfiledDeclaredNone: false,
  unfiledImportedCount: 0,
  unfiledBatchLinking: false,
  unfiledMarkingNone: false,
  unfiledItemStatus: new Map(), // entryId -> { status: "pending" | "ok" | "error", statusCode?, message?, cliCommand?, title? }
  readerObjectMutatingRefs: new Set(),
  readerObjectError: null, // null | { entryId: string, message: string, cliCommand: string | null }
  brief: null,
  realmEntries: [],
  realmEntriesLoadedKind: "all",
  realmEntriesLoadedHistory: false,
  realmEntriesLoading: false,
  realmEntriesTotal: null,
  realmEntriesHasMore: false,
  realmEntriesCursor: null,
  realmEntriesLoadingMore: false,
  realmEntriesLoadMoreSeq: 0,
  realmEntriesDesiredCount: 25,
  realmEntriesRevalidating: false,
  realmEntriesError: null,
  realmSyncedChangeGen: -1,
  treeSyncedChangeGen: -1,
  treeSyncError: null,
  treeReqSeq: 0,
  entriesReqSeq: 0,
  selectRealmSeq: 0,
  bgRefreshSeq: 0,
  foregroundRealmInFlight: 0,
  lastWorkspaceViewKey: "",
  entryKindFilter: "all",
  entrySearchFilter: "",
  rulesBannerExpanded: false,
  realmMethodologies: [],
  realmGovernanceStats: null,
  realmGuidanceTab: "binding",
  realmObjects: [],
  objectFilter: "",
  objectsFilterKeepMounted: false,
  objectKindFilter: "all",
  showLedgerHistory: false,
  inboxEntries: [],
  triageTargets: new Map(), // entryId -> targetRealmPath
  pulses: [],
  inFlight: [],
  unkeyedCount: 0,
  pulseListSeq: 0,
  pulseApplySeq: 0,
  pulseAppliedRefreshSeq: 0,
  latestAuthoritativePulseById: null,
  selfPulseSessionId: null,
  presenceCollapsed: loadSavedPresenceCollapsed(),
  presenceDrawerOpen: false,
  presenceDrawerRestoreCollapsed: false,
  presenceDrawerSpacerHeight: 0,
  presenceMode: "people", // "in-flight" | "people"
  presenceModeInitialized: false,
  presenceModeUserSet: false,
  collapsedActorIds: new Set(),
  actorVisibleCounts: new Map(),
  presenceHovered: false,
  pendingPulsePatch: null,
  presenceScrollTop: 0,
  navProgressActive: false,
  navEpoch: 0,
  serverChangeGen: 0,
  objectSyncedChangeGen: -1,
  objectSyncedRef: null,
  pulseSyncedChangeGen: -1,
  readerSyncedChangeGen: -1,
  readerSyncedEntryId: null,
  readerRevalidatingError: null,
  readerRevalidateSeq: 0,
  focusedRevalidateSeq: 0,
  focusedRevalGen: 0,
  focusedSyncedChangeGen: -1,
  focusedSyncedEntryId: null,
  focusedRevalidatingError: null,
  actorActivity: null, // null | { actorId, displayName, actorKind, focusSessionId, items, nextCursor, hasMore, kindFilter, status, error, desiredCount, syncedChangeGen, syncInFlight, syncDirty, syncDebounceTimer }
  actorActivityReqSeq: 0,
  openEntry: null, // entry opened full-width in Center Document Reader
  focusedEntryId: null, // list row focused via J/K (or matching openEntry)
  focusedEntry: null, // entry shown in Right Properties Rail
  focusedObjectRef: null, // ref of selected object
  selectedChain: null,
  selectedObject: null,
  selectedObjectActivePeers: [],
  previousObject: null,
  objectRulesExpanded: false,
  objectMethodologies: [],
  objectGovernanceStats: null,
  objectGuidanceTab: "binding",
  objectPeersExpanded: false,
  objectDecisionsExpanded: false,
  objectStaleCardExpanded: false,
  objectStaleCardLoading: false,
  objectStaleCardHistoricMd: null,
  objectStaleCardHistoricCardId: null,
  objectEntries: [],
  objectEntriesLoadedRef: null,
  objectEntriesLoadedKind: "all",
  objectEntriesLoadedHistory: false,
  objectEntriesLoading: false,
  objectEntriesError: null,
  objectEntriesTotal: null,
  objectEntriesHasMore: false,
  objectEntriesCursor: null,
  objectEntriesLoadingMore: false,
  objectEntriesLoadMoreSeq: 0,
  objectEntriesDesiredCount: 25,
  objectRevalidating: false,
  objectLoadError: null,
  objectEntriesReqSeq: 0,
  objectShowHistory: false,
  objectEntryKindFilter: "all",
  objectMentionsExpanded: false,
  objectMentionsLoading: false,
  objectMentionsItems: [],
  objectMentionsTotal: 0,
  objectMentionsSkippedAliases: [],
  objectMentionsApproximate: false,
  objectMentionsReqSeq: 0,
  objectMentionsItemStatus: new Map(), // entryId -> { status: "linking" | "ok" | "error", message?, cliCommand? }
  railCliCommand: null,
  savedListScrollTop: 0,
  restoreListScrollPending: false,
  inspectorOpen: false, // Auto-collapsed by default when nothing is selected (clean 2-pane workspace)
  inspectorPinned: false, // Set when user explicitly opens/closes inspector via toggle button or [
  sidebarCollapsed: loadSavedSidebarCollapsed(),
  sidebarResizing: false,
  sidebarAnimatingCount: 0,
  pendingSidebarRefresh: false,
  pendingScrollActiveObjectIntoView: false,
  mobileNavOpen: false,
  pumpStatus: "disconnected",
  pumpGeneration: null,
  pumpCursorSeq: 0,
  pumpPulseRefreshSeq: 0,
  pumpResetSeq: 0,
  pumpTopologyVersion: null,
  lastSyncedAt: null,
  modal: null, // null | "search" | "write" | "settings" | "create-object" | "attachment-preview"
  attachmentPreview: null, // null | { entryId, parentEntryId, targetIds, hasResolvedParent, freshnessGen, attachment, ticket, openedByEl }
  pendingAttachmentPreview: null, // null | { reqSeq, attId, entryId, parentEntryId, targetIds, hasResolvedParent, freshnessGen }
  previewFreshnessGen: 0,
  attachmentLoadingIds: new Set(),
  attachmentTicketSeq: 0,
  attachmentMarkdownAbort: null,
  attachmentMarkdownFetchSeq: 0,
  settingsTab: "appearance",
  search: createEmptySearchState(),
  canvasSearch: createEmptySearchState(),
  realmSearch: createInitialScopedSearchState(),
  objectStreamSearchOpen: false,
  objectStreamSearchQuery: "",
  objectStreamSearch: createInitialScopedSearchState(),
  searchQuery: "",
  searchResults: null,
  searchPathAliasMatch: null,
  writeKind: "finding",
  writeTitle: "",
  writeBody: "",
  writeTargetRealmPath: null,
  writeSupersedes: [],
  writeSupersedesMeta: null,
  writeAbout: [],
  writeSubmitting: false,
  writeError: null, // null | { kind: "secret" | "error", text: string }
  createObjectKind: "service",
  createObjectName: "",
  createObjectParent: "",
  createObjectSubmitting: false,
  createObjectError: null,
  popover: null,
};

document.documentElement.lang = state.lang;

function clearEl(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
}

function showToast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = String(msg);
  el.classList.add("show");
  clearTimeout(el._timer);
  el._timer = setTimeout(() => el.classList.remove("show"), 3200);
}

async function copyText(text, label) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(label || st("copiedCmdToast"));
  } catch {
    showToast(st("copyUnavailable"));
  }
}

function makeIconBtn(iconEl, label, onClick, extraClass = "") {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "meru-icon-btn" + (extraClass ? " " + extraClass : "");
  btn.title = label;
  btn.setAttribute("aria-label", label);
  btn.appendChild(iconEl);
  btn.addEventListener("click", onClick);
  return btn;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString();
}

function pathDepth(p) {
  if (!p || p === "/") return 0;
  return p.split("/").filter(Boolean).length;
}

function realmDisplayName(realm) {
  if (!realm) return st("rootRealm");
  if (realm.path === "/") return realm.name || st("rootRealm");
  return realm.name || realm.path.slice(1);
}

function applyTheme(theme) {
  const normalized = theme === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = normalized;
  localStorage.setItem("meru-studio-theme", normalized);
  if (activeStudioMarkdownEl && typeof activeStudioMarkdownEl.setTheme === "function") {
    activeStudioMarkdownEl.setTheme(normalized);
  }
  for (const el of document.querySelectorAll("meru-markdown")) {
    if (el !== activeStudioMarkdownEl && typeof el.setTheme === "function") {
      el.setTheme(normalized);
    }
  }
  if (typeof liquidGlassRuntime !== "undefined" && liquidGlassRuntime) {
    liquidGlassRuntime.markDirty(true);
  }
}

function getCurrentSurface() {
  return document.documentElement.dataset.surface === "standard" ? "standard" : "liquid-glass";
}

function applySurface(surface) {
  const normalized = surface === "liquid-glass" ? "liquid-glass" : "standard";
  document.documentElement.dataset.surface = normalized;
  try {
    localStorage.setItem(SURFACE_STORAGE_KEY, normalized);
  } catch {
    // ignore storage failures
  }
  if (typeof liquidGlassRuntime !== "undefined" && liquidGlassRuntime) {
    if (normalized === "liquid-glass") {
      liquidGlassRuntime.enable();
    } else {
      liquidGlassRuntime.disable();
    }
  }
  const btn = document.querySelector('[data-ui="surface-toggle"]');
  if (btn) {
    const isOn = normalized === "liquid-glass";
    const tip = st("surfaceToggleTooltip", isOn);
    btn.classList.toggle("active", isOn);
    btn.setAttribute("aria-pressed", String(isOn));
    btn.setAttribute("aria-label", st("surfaceLiquidGlass"));
    btn.title = tip;
  }
}

function rectOf(el) {
  if (!el || typeof el.getBoundingClientRect !== "function") {
    return { left: 12, right: 12, top: 12, bottom: 12 };
  }
  const r = el.getBoundingClientRect();
  return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
}

function pointRect(x, y) {
  return { left: x, right: x, top: y, bottom: y };
}

function getPopoverLayer() {
  let layer = document.getElementById("meru-popover-layer");
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "meru-popover-layer";
    document.body.appendChild(layer);
  }
  return layer;
}

function positionPopoverElement(pop, popoverState) {
  if (!pop || !popoverState) return;
  const margin = 12;
  const gap = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const anchor = popoverState.anchorRect || pointRect(popoverState.x || margin, popoverState.y || margin);
  const placement = popoverState.placement || "right";
  const box = pop.getBoundingClientRect();
  const w = box.width;
  const h = box.height;
  const clamp = (v, min, max) => Math.max(min, Math.min(v, Math.max(min, max)));

  let left = margin;
  let top = margin;

  if (placement === "above") {
    left = clamp(anchor.left, margin, vw - w - margin);
    const aboveTop = anchor.top - h - gap;
    if (aboveTop >= margin) {
      top = clamp(aboveTop, margin, vh - h - margin);
    } else {
      top = clamp(anchor.bottom + gap, margin, vh - h - margin);
    }
  } else if (placement === "below" || placement === "below-end") {
    const rawLeft = placement === "below-end" ? (anchor.right - w) : anchor.left;
    left = clamp(rawLeft, margin, vw - w - margin);
    const belowTop = anchor.bottom + 6;
    if (belowTop + h <= vh - margin) {
      top = Math.max(margin, belowTop);
    } else {
      top = clamp(anchor.top - h - 6, margin, vh - h - margin);
    }
  } else {
    left = anchor.right + gap;
    if (left + w > vw - margin) {
      left = clamp(anchor.left - w - gap, margin, vw - w - margin);
    } else {
      left = clamp(left, margin, vw - w - margin);
    }
    if (anchor.top + h <= vh - margin) {
      top = Math.max(margin, anchor.top);
    } else {
      top = clamp(anchor.bottom - h, margin, vh - h - margin);
    }
  }

  pop.style.left = Math.round(left) + "px";
  pop.style.top = Math.round(top) + "px";
}

let renderedPopoverRef = null;
let lastAnimatedPopoverRef = null;
let renderedModalKey = "";
let lastAnimatedModalType = null;

let renderedPopoverOpenedAt = 0;

function renderPopoverLayer(force = true) {
  const layer = getPopoverLayer();
  if (!force && state.popover && state.popover === renderedPopoverRef && layer.firstChild) {
    return;
  }
  const isNewPopover = Boolean(state.popover && state.popover !== lastAnimatedPopoverRef);
  clearEl(layer);
  renderedPopoverRef = state.popover || null;
  if (!state.popover) {
    renderedPopoverOpenedAt = 0;
    lastAnimatedPopoverRef = null;
    return;
  }
  renderedPopoverOpenedAt = Date.now();
  const pop = renderPopover();
  if (!pop) return;
  pop.style.visibility = "hidden";
  layer.appendChild(pop);
  positionPopoverElement(pop, state.popover);
  pop.style.visibility = "visible";
  if (isNewPopover && pop.classList) {
    pop.classList.add("meru-popover-enter");
  }
  lastAnimatedPopoverRef = state.popover;
}

function closePopover() {
  if (!state.popover && !renderedPopoverRef) return;
  state.popover = null;
  renderedPopoverRef = null;
  lastAnimatedPopoverRef = null;
  renderPopoverLayer(true);
  if (state.pendingPulsePatch && !state.presenceHovered) {
    const pending = state.pendingPulsePatch;
    applyPulsePayload(pending, false);
    updatePresencePanel();
  }
}

function getModalLayer() {
  let layer = document.getElementById("meru-modal-layer");
  if (!layer) {
    layer = document.createElement("div");
    layer.id = "meru-modal-layer";
    document.body.appendChild(layer);
  }
  return layer;
}

let lastSearchOpenerEl = null;
let activeSearchModalUpdater = null;
let activeCanvasSearchUpdater = null;
let activeRealmSearchUpdater = null;
let activeObjectStreamSearchUpdater = null;
let globalSearchDebounceTimer = null;
let realmSearchDebounceTimer = null;
let objectStreamSearchDebounceTimer = null;

function currentModalKey() {
  if (!state.modal || !state.whoami) return "";
  if (state.modal === "search") {
    return "search|" + state.lang;
  }
  if (state.modal === "attachment-preview") {
    const p = state.attachmentPreview;
    if (!p || !p.ticket) return "";
    return "attachment-preview|" + state.lang + "|" + String(p.attachment?.id || "") + "|" + String(p.ticket.url || "");
  }
  return state.modal + "|" + state.lang + "|" + state.settingsTab + "|" + state.activeRealmPath;
}

function renderModalLayer(force = true) {
  const layer = getModalLayer();
  const nextKey = currentModalKey();
  if (!force && nextKey === renderedModalKey) {
    return;
  }
  if (typeof teardownAttachmentPreviewMedia === "function") {
    teardownAttachmentPreviewMedia(layer);
  }
  if (state.modal !== "attachment-preview" && state.attachmentPreview) {
    state.attachmentPreview = null;
  }
  let searchCaret = null;
  if (state.modal === "search") {
    const prevInp = layer.querySelector("#studio-search-input");
    const prevBody = layer.querySelector('[data-ui="search-modal-body"]');
    if (prevBody) {
      state.search.scrollTop = prevBody.scrollTop;
    }
    if (prevInp) {
      searchCaret = {
        focused: document.activeElement === prevInp,
        start: typeof prevInp.selectionStart === "number" ? prevInp.selectionStart : null,
        end: typeof prevInp.selectionEnd === "number" ? prevInp.selectionEnd : null,
      };
    }
  }
  activeSearchModalUpdater = null;
  clearEl(layer);
  renderedModalKey = nextKey;
  if (!nextKey) {
    lastAnimatedModalType = null;
    return;
  }
  const isNewModalOpen = Boolean(state.modal && state.modal !== lastAnimatedModalType);
  const modal = renderModal();
  if (modal) {
    if (isNewModalOpen) {
      if (modal.classList) modal.classList.add("meru-backdrop-enter");
      const modalPanel = typeof modal.querySelector === "function"
        ? modal.querySelector(".modal-panel")
        : null;
      if (modalPanel && modalPanel.classList) {
        modalPanel.classList.add("meru-modal-enter");
      }
    }
    layer.appendChild(modal);
  }
  lastAnimatedModalType = state.modal || null;
  if (state.modal === "search") {
    const nextBody = layer.querySelector('[data-ui="search-modal-body"]');
    if (nextBody && typeof state.search.scrollTop === "number") {
      nextBody.scrollTop = state.search.scrollTop;
    }
    if (searchCaret?.focused) {
      const nextInp = layer.querySelector("#studio-search-input");
      if (nextInp && typeof nextInp.focus === "function") {
        nextInp.focus();
        if (searchCaret.start !== null && searchCaret.end !== null && typeof nextInp.setSelectionRange === "function") {
          try { nextInp.setSelectionRange(searchCaret.start, searchCaret.end); } catch {}
        }
      }
    }
  }
}

function closeModal(opts = {}) {
  const o = opts && !(opts instanceof Event) ? opts : {};
  if (!state.modal && !renderedModalKey) return;
  const wasSearch = state.modal === "search";
  const wasAttachmentPreview = state.modal === "attachment-preview";
  const attachmentOpenerEl = wasAttachmentPreview ? (state.attachmentPreview?.openedByEl || null) : null;
  if (wasSearch) {
    const prevBody = document.querySelector('#meru-modal-layer [data-ui="search-modal-body"]');
    if (prevBody) {
      state.search.scrollTop = prevBody.scrollTop;
    }
    const hadPendingDebounce = Boolean(state.search.debounceTimer || globalSearchDebounceTimer);
    cancelPendingSearchTimer(state.search);
    if (hadPendingDebounce && !state.search.abortController) {
      state.search.q = state.search.executedQuery || "";
      state.search.status = state.search.items.length > 0 ? "done" : "idle";
      state.search.error = null;
      syncLegacySearchFields(state.search);
    }
  }
  if (typeof teardownAttachmentPreviewMedia === "function") {
    teardownAttachmentPreviewMedia();
  }
  state.attachmentMarkdownFetchSeq = (state.attachmentMarkdownFetchSeq || 0) + 1;
  if (state.attachmentMarkdownAbort) {
    try {
      state.attachmentMarkdownAbort.abort();
    } catch {}
    state.attachmentMarkdownAbort = null;
  }
  activeSearchModalUpdater = null;
  state.attachmentPreview = null;
  state.modal = null;
  renderedModalKey = "";
  lastAnimatedModalType = null;
  renderModalLayer(true);
  if (wasSearch && o.restoreFocus !== false && lastSearchOpenerEl && document.contains(lastSearchOpenerEl)) {
    const target = lastSearchOpenerEl;
    lastSearchOpenerEl = null;
    if (typeof target.focus === "function") {
      try { target.focus(); } catch {}
    }
  } else if (wasSearch) {
    lastSearchOpenerEl = null;
  } else if (wasAttachmentPreview && o.restoreFocus !== false && attachmentOpenerEl && document.contains(attachmentOpenerEl)) {
    if (typeof attachmentOpenerEl.focus === "function") {
      try { attachmentOpenerEl.focus(); } catch {}
    }
  }
  if (wasSearch && o.skipCursorSync !== true && (state.openEntry || state.selectedObject) && typeof syncStudioSelfCursor === "function") {
    void syncStudioSelfCursor({ refreshList: false });
  }
}

/* ==================== Shared Studio Search Engine (Palette + Canvas + Scoped) ==================== */

function syncLegacySearchFields(source = null) {
  const s = source || (state.modal === "search" ? state.search : (state.canvasSearch?.active ? state.canvasSearch : state.search));
  if (!s) return;
  state.searchQuery = s.q;
  state.searchPathAliasMatch = s.pathAliasMatch;
  if (s.status === "done" || s.status === "loading-more" || s.items.length > 0) {
    state.searchResults = {
      query: s.executedQuery || String(s.q || "").trim(),
      items: s.items,
      highlights: s.highlights,
      scopeSummary: s.scopeSummary,
      nextCursor: s.nextCursor,
    };
  } else if (s.status === "idle") {
    state.searchResults = null;
  }
}

function getSearchTargetObjectRef(s = state.search, overrideContext = null) {
  if (overrideContext && Object.prototype.hasOwnProperty.call(overrideContext, "objectRef")) {
    return overrideContext.objectRef || null;
  }
  if (s === state.canvasSearch) {
    return s?.targetObjectRef || s?.scopedObjectRef || state.selectedObject?.ref || state.previousObject?.ref || null;
  }
  return state.selectedObject?.ref || state.previousObject?.ref || s?.targetObjectRef || s?.scopedObjectRef || null;
}

function getSearchTargetRealmPath(s = state.search, overrideContext = null) {
  if (overrideContext && Object.prototype.hasOwnProperty.call(overrideContext, "realmPath")) {
    return overrideContext.realmPath || "/";
  }
  if (s === state.canvasSearch && s?.targetRealmPath) {
    return s.targetRealmPath;
  }
  return state.activeRealmPath || s?.targetRealmPath || "/";
}

function getEffectiveSearchTarget(s = state.search, overrideContext = null) {
  const targetObjectRef = getSearchTargetObjectRef(s, overrideContext);
  const targetRealmPath = getSearchTargetRealmPath(s, overrideContext);
  const effScope = s?.scope === "object"
    ? (targetObjectRef ? "object" : "all")
    : (s?.scope === "realm" ? "realm" : "all");
  return {
    scope: effScope,
    targetObjectRef,
    targetRealmPath,
    targetRef: effScope === "object"
      ? (targetObjectRef || "")
      : (effScope === "realm" ? targetRealmPath : ""),
  };
}

function getEffectiveSearchScope(s = state.search, overrideContext = null) {
  return getEffectiveSearchTarget(s, overrideContext).scope;
}

function buildSearchApiParams(s = state.search, opts = {}) {
  const target = getEffectiveSearchTarget(s, opts.overrideContext || null);
  const params = {
    limit: opts.limit || 20,
  };
  if (target.scope === "realm" && target.targetRealmPath) {
    params.in = target.targetRealmPath;
  } else if (target.scope === "object" && target.targetObjectRef) {
    params.about = target.targetObjectRef;
  }
  if (s.kind && s.kind !== "all") {
    params.kind = s.kind;
  }
  if (s.history) {
    params.history = true;
  }
  if (s.seabed) {
    params.includeDescendantSeabed = true;
  }
  if (opts.cursor) {
    params.cursor = opts.cursor;
  }
  return params;
}

function buildSearchSignature(s = state.search, overrideContext = null) {
  const target = getEffectiveSearchTarget(s, overrideContext);
  return [
    String(s?.q || "").trim(),
    target.scope,
    target.targetRef,
    s?.kind || "all",
    s?.history ? "1" : "0",
    s?.seabed ? "1" : "0",
    String(state?.serverChangeGen ?? 0),
  ].join("|");
}

function isSearchServerStale(s) {
  return Boolean(s && s.syncedChangeGen !== (state?.serverChangeGen ?? 0));
}

function isTreeDirectoryFresh() {
  if (state?.treeSyncError) return false;
  if (typeof state?.treeSyncedChangeGen === "number") {
    return state.treeSyncedChangeGen === (state?.serverChangeGen ?? 0);
  }
  return true;
}

function clearScopedSearchCache(s) {
  if (!s) return;
  s.items = [];
  s.highlights = {};
  if ("scopeSummary" in s) s.scopeSummary = null;
  if ("pathAliasMatch" in s) s.pathAliasMatch = null;
  if ("total" in s) s.total = null;
  s.nextCursor = null;
  s.hasMore = false;
  s.executedSignature = "";
  s.syncedChangeGen = -1;
}

function prepareUnderlyingSurfaceRevalidationIfStale(opts = {}) {
  if (state.openEntry || state.actorActivity || state.canvasSearch?.active) return null;
  if (state.selectedObject?.ref) {
    const objRef = state.selectedObject.ref;
    const objStale = !state.objectRevalidating && state.objectSyncedChangeGen !== state.serverChangeGen;
    const hasObjQ = Boolean(String(state.objectStreamSearchQuery || "").trim());
    const objSearchStale =
      hasObjQ &&
      state.objectStreamSearch.status !== "loading" &&
      isSearchServerStale(state.objectStreamSearch);
    if (!objStale && !objSearchStale) return null;
    if (objStale) {
      state.objectEntriesDesiredCount = Math.max(
        25,
        state.objectEntriesDesiredCount || 25,
        state.objectEntries.length,
      );
      state.selectedObject = {
        ...state.selectedObject,
        rules: [],
        methodologies: [],
        governanceStats: null,
        applicableGuidance: null,
        activeDecisions: { items: [], totalCount: 0 },
        recentProposals: { items: [], totalCount: 0, olderCount: 0 },
        pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
        narrativeCard: null,
      };
      state.objectMethodologies = [];
      state.objectGovernanceStats = null;
      state.objectEntries = [];
      state.objectEntriesLoadedRef = null;
      state.objectEntriesCursor = null;
      state.objectEntriesHasMore = false;
      state.objectMentionsItems = [];
      state.objectMentionsExpanded = false;
      state.objectRevalidating = true;
      state.objectLoadError = null;
      state.objectSyncedChangeGen = -1;
      state.objectSyncedRef = null;
    }
    if (objSearchStale) {
      cancelPendingObjectStreamSearchTimer();
      state.objectStreamSearch.seq += 1;
      abortInFlightObjectStreamSearch();
      clearScopedSearchCache(state.objectStreamSearch);
      state.objectStreamSearch.status = "loading";
      state.objectStreamSearch.error = null;
    }
    return () => {
      if (state.selectedObject?.ref !== objRef) return;
      if (objSearchStale) {
        runObjectStreamSearch(objRef, { immediate: true, allowSingleChar: true });
      }
      if (objStale) {
        void selectObjectByRef(objRef, false, {
          silent: true,
          skipUrlSync: true,
          preserveLoadedCount: true,
          revalidating: true,
        });
      }
    };
  }
  const realmStale =
    !state.realmEntriesRevalidating &&
    !(opts.fromRender && state.foregroundRealmInFlight > 0) &&
    state.realmSyncedChangeGen !== state.serverChangeGen;
  const hasRealmQ = Boolean(String(state.entrySearchFilter || "").trim());
  const realmSearchStale =
    hasRealmQ &&
    state.realmSearch.status !== "loading" &&
    isSearchServerStale(state.realmSearch);
  if (!realmStale && !realmSearchStale) return null;
  if (realmSearchStale) {
    cancelPendingRealmSearchTimer();
    state.realmSearch.seq += 1;
    abortInFlightRealmSearch();
    clearScopedSearchCache(state.realmSearch);
    state.realmSearch.status = "loading";
    state.realmSearch.error = null;
  }
  if (realmStale) {
    state.realmEntriesDesiredCount = Math.max(
      25,
      state.realmEntriesDesiredCount || 25,
      state.realmEntries.length,
    );
    state.realmEntries = [];
    state.realmEntriesCursor = null;
    state.realmEntriesHasMore = false;
    state.realmEntriesRevalidating = true;
    state.realmEntriesError = null;
  }
  return () => {
    if (realmSearchStale) {
      runRealmEntriesSearch({ immediate: true, allowSingleChar: true });
    }
    if (realmStale) {
      void selectRealm(state.activeRealmPath, undefined, {
        background: true,
        skipUrlSync: true,
        preserveLoadedCount: true,
      });
    }
  };
}

function isSearchResultStale(s = state.search) {
  if (!s || !Array.isArray(s.items) || s.items.length === 0) return false;
  return s.executedSignature !== buildSearchSignature(s);
}

function matchVisibleObjectsForPalette(rawQuery, maxItems = 8) {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return [];
  const scored = [];
  for (const obj of state.visibleObjects || []) {
    const ref = String(obj.canonicalRef || "");
    const refLow = ref.toLowerCase();
    const nameLow = String(obj.name || "").toLowerCase();
    const kindLow = String(obj.kind || "").toLowerCase();
    const kindLblLow = String(objectKindLabel(obj.kind) || "").toLowerCase();
    const scopeText = String(obj.scope || state.objectScopeCache.get(obj.id) || "");
    const scopeLow = scopeText.toLowerCase();
    const aliases = Array.isArray(obj.aliases) && obj.aliases.length > 0
      ? obj.aliases
      : (state.objectAliasesCache.get(obj.id) || []);
    const aliasMatch = aliases.find((a) => String(a || "").toLowerCase().includes(q)) || "";

    let score = 0;
    if (refLow === q || nameLow === q || aliases.some((a) => String(a || "").toLowerCase() === q)) {
      score = 100;
    } else if (refLow.startsWith(q) || nameLow.startsWith(q)) {
      score = 80;
    } else if (refLow.includes(q) || nameLow.includes(q)) {
      score = 60;
    } else if (aliasMatch) {
      score = 55;
    } else if (kindLow === q || kindLblLow === q) {
      score = 45;
    } else if (scopeLow && scopeLow.includes(q)) {
      score = 35;
    }
    if (score > 0) {
      scored.push({ obj, ref, scopeText, aliasMatch, score });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref));
  return scored.slice(0, maxItems);
}

function matchRealmsForPalette(rawQuery, maxItems = 4) {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return [];
  return (state.realms || [])
    .filter((r) => {
      const hay = [r.path, r.name, r.slug, r.scope].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(q);
    })
    .slice(0, maxItems);
}

function cancelPendingSearchTimer(s) {
  if (s === state.search && globalSearchDebounceTimer) {
    clearTimeout(globalSearchDebounceTimer);
    globalSearchDebounceTimer = null;
  }
  if (s && s.debounceTimer) {
    clearTimeout(s.debounceTimer);
    s.debounceTimer = null;
  }
}

function cancelPendingGlobalSearchTimer() {
  cancelPendingSearchTimer(state.search);
}

function abortInFlightSearch(s) {
  if (!s) return;
  if (s.abortController) {
    try { s.abortController.abort(); } catch {}
    s.abortController = null;
  }
  if (s.loadMoreAbortController) {
    try { s.loadMoreAbortController.abort(); } catch {}
    s.loadMoreAbortController = null;
  }
}

function abortInFlightGlobalSearch() {
  abortInFlightSearch(state.search);
}

function invalidateSearchGeneration(s) {
  if (!s) return 0;
  cancelPendingSearchTimer(s);
  s.seq += 1;
  abortInFlightSearch(s);
  return s.seq;
}

function notifyPaletteSearchSurface(opts = {}) {
  syncLegacySearchFields(state.search);
  if (state.modal === "search" && typeof activeSearchModalUpdater === "function") {
    activeSearchModalUpdater(opts);
  }
}

function notifyCanvasSearchSurface(opts = {}) {
  syncLegacySearchFields(state.canvasSearch);
  if (state.canvasSearch.active && !state.openEntry) {
    const updated = typeof activeCanvasSearchUpdater === "function"
      ? activeCanvasSearchUpdater(opts)
      : false;
    if (!updated) {
      render();
    }
  }
}

function resetSearchChannel(s, notifyFn, opts = {}) {
  invalidateSearchGeneration(s);
  s.items = [];
  s.highlights = {};
  s.scopeSummary = null;
  s.nextCursor = null;
  s.hasMore = false;
  s.status = "idle";
  s.error = null;
  s.pathAliasMatch = null;
  s.executedQuery = "";
  s.executedSignature = "";
  s.syncedChangeGen = -1;
  if (opts.resetActiveIndex !== false) {
    s.activeIndex = -1;
  }
  if (!opts.silent) {
    notifyFn();
  } else {
    syncLegacySearchFields(s);
  }
}

function scheduleSearchChannel(s, notifyFn, opts = {}) {
  const reqSeq = invalidateSearchGeneration(s);
  const q = String(s.q || "").trim();
  if (!q) {
    resetSearchChannel(s, notifyFn, opts);
    return;
  }
  if (s.objectOnly) {
    resetSearchChannel(s, notifyFn, { ...opts, resetActiveIndex: false });
    return;
  }
  if (!opts.allowSingleChar && !meetsAutoSearchMinQuery(q)) {
    resetSearchChannel(s, notifyFn, { ...opts, resetActiveIndex: false });
    return;
  }

  s.status = "loading";
  s.error = null;
  if (!opts.silent) {
    notifyFn();
  }

  const execute = async () => {
    if (reqSeq !== s.seq) return;
    const curQ = String(s.q || "").trim();
    if (!curQ || s.objectOnly) return;
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    s.abortController = ac;
    const progressToken =
      !opts.background &&
      s === state.canvasSearch &&
      state.canvasSearch?.active &&
      typeof startWorkspaceNavProgress === "function"
        ? startWorkspaceNavProgress()
        : null;

    try {
      let searchRes = null;
      let pathRes = null;
      let committedSig = "";
      let committedGen = state.serverChangeGen ?? 0;
      for (let attempt = 0; attempt < 4; attempt++) {
        committedGen = state.serverChangeGen ?? 0;
        committedSig = buildSearchSignature(s);
        const params = buildSearchApiParams(s, {
          limit: opts.limit || 20,
        });
        const shouldProbePathAlias =
          curQ.startsWith("/") && !state.realms.some((r) => r.path === curQ);
        const isBgReval = Boolean(opts.background) || attempt > 0;
        const searchReqOpts = {
          ...(ac ? { signal: ac.signal } : {}),
          ...(isBgReval ? { revalidate: true } : {}),
        };
        [searchRes, pathRes] = await Promise.all([
          client.search(curQ, params, searchReqOpts),
          shouldProbePathAlias
            ? client.show(curQ, {}, isBgReval ? { revalidate: true } : undefined).catch(() => null)
            : Promise.resolve(null),
        ]);
        if (reqSeq !== s.seq) return;
        if ((state.serverChangeGen ?? 0) === committedGen) {
          if (buildSearchSignature(s) !== committedSig) return;
          break;
        }
        searchRes = null;
      }
      if (!searchRes) return;
      if (s.abortController === ac) s.abortController = null;
      s.items = Array.isArray(searchRes?.items) ? searchRes.items : [];
      s.highlights = searchRes?.highlights && typeof searchRes.highlights === "object"
        ? { ...searchRes.highlights }
        : {};
      s.scopeSummary = searchRes?.scopeSummary || null;
      s.nextCursor = searchRes?.nextCursor || null;
      s.hasMore = Boolean(s.nextCursor);
      s.pathAliasMatch = pathRes?.refType === "object" && pathRes.card
        ? { query: curQ, card: pathRes.card }
        : null;
      s.executedQuery = curQ;
      s.executedSignature = committedSig;
      s.syncedChangeGen = committedGen;
      s.status = "done";
      s.error = null;
      notifyFn();
    } catch (err) {
      if (err?.name === "AbortError" || reqSeq !== s.seq) return;
      if (s.abortController === ac) s.abortController = null;
      if (typeof isSearchServerStale === "function" && isSearchServerStale(s)) {
        s.items = [];
        s.highlights = {};
        s.scopeSummary = null;
        s.nextCursor = null;
        s.hasMore = false;
        s.executedSignature = "";
        s.syncedChangeGen = -1;
      }
      s.status = "error";
      s.error = err?.message || st("searchFailed");
      notifyFn();
    } finally {
      if (progressToken !== null && typeof stopWorkspaceNavProgress === "function") {
        stopWorkspaceNavProgress(progressToken);
      }
    }
  };

  if (opts.immediate) {
    void execute();
  } else {
    const timer = setTimeout(() => {
      if (s.debounceTimer === timer) s.debounceTimer = null;
      if (s === state.search && globalSearchDebounceTimer === timer) globalSearchDebounceTimer = null;
      void execute();
    }, 220);
    s.debounceTimer = timer;
    if (s === state.search) globalSearchDebounceTimer = timer;
  }
}

async function loadMoreSearchChannel(s, notifyFn, opts = {}) {
  if (
    !s ||
    !s.hasMore ||
    !s.nextCursor ||
    s.status === "loading" ||
    s.status === "loading-more" ||
    isSearchResultStale(s)
  ) {
    return;
  }
  const q = String(s.executedQuery || s.q || "").trim();
  if (!q) return;

  const reqSeq = s.seq;
  const reqSig = buildSearchSignature(s);
  const startGen = state.serverChangeGen;
  const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
  s.loadMoreAbortController = ac;
  s.status = "loading-more";
  s.error = null;
  notifyFn({ preserveScroll: true });

  try {
    const params = buildSearchApiParams(s, {
      limit: opts.limit || 20,
      cursor: s.nextCursor,
    });
    const res = await client.search(q, params, ac ? { signal: ac.signal } : {});
    if (reqSeq !== s.seq) return;
    if (state.serverChangeGen !== startGen) {
      scheduleSearchChannel(s, notifyFn, { ...opts, immediate: true, allowSingleChar: true });
      return;
    }
    if (buildSearchSignature(s) !== reqSig) return;
    if (s.loadMoreAbortController === ac) s.loadMoreAbortController = null;

    const seenIds = new Set(s.items.map((x) => x.id));
    const incoming = Array.isArray(res?.items) ? res.items : [];
    for (const item of incoming) {
      if (item && item.id && !seenIds.has(item.id)) {
        seenIds.add(item.id);
        s.items.push(item);
      }
    }
    if (res?.highlights && typeof res.highlights === "object") {
      s.highlights = { ...s.highlights, ...res.highlights };
    }
    s.nextCursor = res?.nextCursor || null;
    s.hasMore = Boolean(s.nextCursor);
    s.status = "done";
    s.error = null;
    notifyFn({ preserveScroll: true });
  } catch (err) {
    if (err?.name === "AbortError" || reqSeq !== s.seq) return;
    if (s.loadMoreAbortController === ac) s.loadMoreAbortController = null;
    if (typeof isSearchServerStale === "function" && isSearchServerStale(s)) {
      s.items = [];
      s.highlights = {};
      s.nextCursor = null;
      s.hasMore = false;
      s.executedSignature = "";
      s.syncedChangeGen = -1;
      s.status = "error";
    } else {
      s.status = "done";
    }
    s.error = err?.message || st("loadMoreFailed");
    notifyFn({ preserveScroll: true });
  }
}

function resetGlobalSearchResults(opts = {}) {
  resetSearchChannel(state.search, notifyPaletteSearchSurface, opts);
}

function scheduleGlobalSearch(opts = {}) {
  scheduleSearchChannel(state.search, notifyPaletteSearchSurface, { limit: 20, ...opts });
}

function runGlobalSearch(opts = {}) {
  scheduleGlobalSearch(opts);
}

async function loadMoreGlobalSearch() {
  await loadMoreSearchChannel(state.search, notifyPaletteSearchSurface, { limit: 20 });
}

function resetCanvasSearchResults(opts = {}) {
  resetSearchChannel(state.canvasSearch, notifyCanvasSearchSurface, opts);
}

function runCanvasSearch(opts = {}) {
  scheduleSearchChannel(state.canvasSearch, notifyCanvasSearchSurface, { limit: 25, ...opts });
}

async function loadMoreCanvasSearch() {
  await loadMoreSearchChannel(state.canvasSearch, notifyCanvasSearchSurface, { limit: 25 });
}

function promoteSearchToCanvas() {
  const q = String(state.search.q || "").trim();
  if (!q) return;
  invalidateSearchGeneration(state.canvasSearch);
  state.search.objectOnly = false;
  const effScope = getEffectiveSearchScope(state.search);
  const targetObjRef = getSearchTargetObjectRef(state.search);
  const targetRealmPath = state.activeRealmPath || "/";

  state.canvasSearch.q = q;
  state.canvasSearch.scope = effScope;
  state.canvasSearch.kind = state.search.kind || "all";
  state.canvasSearch.history = Boolean(state.search.history);
  state.canvasSearch.seabed = Boolean(state.search.seabed);
  state.canvasSearch.objectOnly = false;
  state.canvasSearch.targetObjectRef = effScope === "object"
    ? targetObjRef
    : (state.selectedObject?.ref || state.previousObject?.ref || null);
  state.canvasSearch.scopedObjectRef = state.canvasSearch.targetObjectRef;
  state.canvasSearch.targetRealmPath = targetRealmPath;
  state.canvasSearch.active = true;

  const wantSig = buildSearchSignature(state.canvasSearch);
  if (state.search.status === "done" && state.search.executedSignature === wantSig) {
    state.canvasSearch.items = Array.isArray(state.search.items) ? state.search.items.slice() : [];
    state.canvasSearch.highlights = state.search.highlights ? { ...state.search.highlights } : {};
    state.canvasSearch.scopeSummary = state.search.scopeSummary || null;
    state.canvasSearch.nextCursor = state.search.nextCursor || null;
    state.canvasSearch.hasMore = Boolean(state.search.hasMore);
    state.canvasSearch.pathAliasMatch = state.search.pathAliasMatch || null;
    state.canvasSearch.executedQuery = state.search.executedQuery || q;
    state.canvasSearch.executedSignature = wantSig;
    state.canvasSearch.syncedChangeGen = state.search.syncedChangeGen ?? (state?.serverChangeGen ?? 0);
    state.canvasSearch.status = "done";
    state.canvasSearch.error = null;
  } else {
    state.canvasSearch.items = [];
    state.canvasSearch.highlights = {};
    state.canvasSearch.scopeSummary = null;
    state.canvasSearch.nextCursor = null;
    state.canvasSearch.hasMore = false;
    state.canvasSearch.pathAliasMatch = null;
    state.canvasSearch.executedQuery = "";
    state.canvasSearch.executedSignature = "";
    state.canvasSearch.syncedChangeGen = -1;
    state.canvasSearch.status = "idle";
    state.canvasSearch.error = null;
  }

  if (typeof advanceNavEpoch === "function") advanceNavEpoch();
  if (typeof invalidateAttachmentPreview === "function") invalidateAttachmentPreview();
  if (state.openEntry) {
    teardownStudioReader();
    state.openEntry = null;
    state.focusedEntryId = null;
    state.focusedEntry = null;
    state.selectedChain = null;
  }
  state.actorActivity = null;
  closeModal({ restoreFocus: false });
  syncUrlFromState(false);
  if (state.canvasSearch.executedSignature !== wantSig || state.canvasSearch.status !== "done") {
    runCanvasSearch({ immediate: true, allowSingleChar: true });
  }
  if (typeof renderWithNav === "function") {
    renderWithNav({ kind: "view-enter" });
  } else {
    render();
  }
  if (typeof syncStudioSelfCursor === "function") {
    void syncStudioSelfCursor({ refreshList: true });
  }
}

function exitCanvasSearch(opts = {}) {
  if (!state.canvasSearch.active) return;
  if (!opts.preserveNavEpoch && typeof advanceNavEpoch === "function") {
    advanceNavEpoch();
  }
  if (typeof invalidateAttachmentPreview === "function") invalidateAttachmentPreview();
  invalidateSearchGeneration(state.canvasSearch);
  state.canvasSearch.active = false;
  activeCanvasSearchUpdater = null;
  const triggerUnderlyingRevalidate = !opts.skipRender && typeof prepareUnderlyingSurfaceRevalidationIfStale === "function"
    ? prepareUnderlyingSurfaceRevalidationIfStale()
    : null;
  if (!opts.skipUrlSync) {
    syncUrlFromState(Boolean(opts.replaceUrl));
  }
  if (!opts.skipRender) {
    render();
    if (typeof triggerUnderlyingRevalidate === "function") {
      triggerUnderlyingRevalidate();
    }
    if (typeof syncStudioSelfCursor === "function") {
      void syncStudioSelfCursor({ refreshList: true });
    }
  }
}

function buildSearchFilterBar(opts = {}) {
  const isCanvas = Boolean(opts.isCanvas);
  const searchState = opts.searchState || (isCanvas ? state.canvasSearch : state.search);
  const bar = document.createElement("div");
  bar.className = "search-filter-bar" + (isCanvas ? " is-canvas" : "");
  bar.dataset.ui = "search-filter-bar";

  const onFilterChanged = () => {
    if (!isCanvas) {
      searchState.activeIndex = -1;
    }
    bar.update();
    if (isCanvas) {
      syncUrlFromState(true);
    }
    if (typeof opts.onChange === "function") {
      opts.onChange();
    }
    const q = String(searchState.q || "").trim();
    if (isCanvas) {
      if (q) {
        runCanvasSearch({ immediate: true, allowSingleChar: true });
      } else {
        notifyCanvasSearchSurface();
      }
    } else if (q && !searchState.objectOnly) {
      scheduleGlobalSearch({ immediate: true, allowSingleChar: true });
    } else {
      notifyPaletteSearchSurface();
    }
  };

  const left = document.createElement("div");
  left.className = "search-filter-left";

  let objectsOnlyChip = null;
  if (!isCanvas) {
    objectsOnlyChip = document.createElement("button");
    objectsOnlyChip.type = "button";
    objectsOnlyChip.className = "search-objects-only-chip";
    objectsOnlyChip.dataset.ui = "search-objects-only-chip";
    objectsOnlyChip.title = st("searchObjectsOnlyDismiss");
    const chipLbl = document.createElement("span");
    chipLbl.textContent = st("searchObjectsOnlyChip");
    objectsOnlyChip.appendChild(chipLbl);
    objectsOnlyChip.appendChild(ICONS.close(12));
    objectsOnlyChip.addEventListener("click", () => {
      searchState.objectOnly = false;
      onFilterChanged();
      if (typeof opts.onFallbackFocus === "function") {
        opts.onFallbackFocus();
      }
    });
    left.appendChild(objectsOnlyChip);
  }

  const scopeGroup = document.createElement("div");
  scopeGroup.className = "search-pill-group";
  scopeGroup.dataset.ui = "search-scope-group";
  scopeGroup.setAttribute("role", "group");
  scopeGroup.setAttribute("aria-label", st("searchScopeLabel"));

  const scopeDefs = [
    { id: "all", label: st("searchScopeAll") },
    { id: "realm", label: st("searchScopeRealm") },
    { id: "object", label: st("searchScopeObject") },
  ];
  const scopeButtons = new Map();
  for (const sc of scopeDefs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "search-pill-btn";
    btn.dataset.searchScope = sc.id;
    btn.textContent = sc.label;
    btn.addEventListener("click", () => {
      const liveObjRef = getSearchTargetObjectRef(searchState);
      if (sc.id === "object" && !liveObjRef) return;
      if (getEffectiveSearchScope(searchState) === sc.id && searchState.scope === sc.id) return;
      searchState.scope = sc.id;
      if (sc.id === "object") {
        searchState.targetObjectRef = liveObjRef;
        searchState.scopedObjectRef = liveObjRef;
      }
      onFilterChanged();
    });
    scopeButtons.set(sc.id, btn);
    scopeGroup.appendChild(btn);
  }
  left.appendChild(scopeGroup);

  const kindGroup = document.createElement("div");
  kindGroup.className = "search-pill-group search-kind-group";
  kindGroup.dataset.ui = "search-kind-group";
  kindGroup.setAttribute("role", "group");
  kindGroup.setAttribute("aria-label", st("searchKindLabel"));

  const kindDefs = [
    { id: "all", label: st("kindAll") },
    { id: "rule", label: st("kindRule") },
    { id: "decision", label: st("kindDecision") },
    { id: "finding", label: st("kindFinding") },
    { id: "proposal", label: st("kindProposal") },
  ];
  const kindButtons = new Map();
  for (const kd of kindDefs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "search-pill-btn";
    btn.dataset.searchKind = kd.id;
    btn.textContent = kd.label;
    btn.addEventListener("click", () => {
      if (searchState.kind === kd.id) return;
      searchState.kind = kd.id;
      onFilterChanged();
    });
    kindButtons.set(kd.id, btn);
    kindGroup.appendChild(btn);
  }
  left.appendChild(kindGroup);
  bar.appendChild(left);

  const right = document.createElement("div");
  right.className = "search-toggle-group";

  const histBtn = document.createElement("button");
  histBtn.type = "button";
  histBtn.className = "search-icon-toggle";
  histBtn.dataset.ui = "search-toggle-history";
  histBtn.title = st("searchToggleHistory");
  histBtn.setAttribute("aria-label", st("searchToggleHistory"));
  histBtn.appendChild(ICONS.history(14));
  histBtn.addEventListener("click", () => {
    searchState.history = !searchState.history;
    onFilterChanged();
  });
  right.appendChild(histBtn);

  const seabedBtn = document.createElement("button");
  seabedBtn.type = "button";
  seabedBtn.className = "search-icon-toggle";
  seabedBtn.dataset.ui = "search-toggle-seabed";
  seabedBtn.title = st("searchToggleSeabed");
  seabedBtn.setAttribute("aria-label", st("searchToggleSeabed"));
  seabedBtn.appendChild(ICONS.archive(14));
  seabedBtn.addEventListener("click", () => {
    searchState.seabed = !searchState.seabed;
    onFilterChanged();
  });
  right.appendChild(seabedBtn);

  bar.appendChild(right);

  bar.update = () => {
    const isObjOnly = !isCanvas && Boolean(searchState.objectOnly);
    const activeObjRef = getSearchTargetObjectRef(searchState);
    const targetRealmPath = getSearchTargetRealmPath(searchState);
    const effScope = getEffectiveSearchScope(searchState);

    if (objectsOnlyChip) {
      objectsOnlyChip.hidden = !isObjOnly;
    }
    scopeGroup.hidden = isObjOnly;
    kindGroup.hidden = isObjOnly;
    right.hidden = isObjOnly;

    for (const [id, btn] of scopeButtons.entries()) {
      if (id === "object") {
        btn.hidden = !activeObjRef;
        btn.title = activeObjRef || st("searchScopeObject");
      } else if (id === "realm") {
        btn.hidden = false;
        btn.title = targetRealmPath || "/";
      } else {
        btn.hidden = false;
        btn.title = st("searchScopeAll");
      }
      const active = effScope === id;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    for (const [id, btn] of kindButtons.entries()) {
      const active = (searchState.kind || "all") === id;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    }

    histBtn.classList.toggle("active", Boolean(searchState.history));
    histBtn.setAttribute("aria-pressed", String(Boolean(searchState.history)));
    seabedBtn.classList.toggle("active", Boolean(searchState.seabed));
    seabedBtn.setAttribute("aria-pressed", String(Boolean(searchState.seabed)));

    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    if (activeEl && bar.contains(activeEl)) {
      let node = activeEl;
      let becameHidden = false;
      while (node && node !== bar) {
        if (node.hidden) {
          becameHidden = true;
          break;
        }
        node = node.parentElement;
      }
      if (becameHidden && typeof opts.onFallbackFocus === "function") {
        opts.onFallbackFocus();
      }
    }
  };

  bar.update();
  return bar;
}

/* ---- Scoped Server Search: Realm Entries Tab ---- */

function buildRealmSearchSignature(realmPath = state.activeRealmPath) {
  return [
    String(state.entrySearchFilter || "").trim(),
    realmPath || "/",
    state.entryKindFilter || "all",
    state.showLedgerHistory ? "1" : "0",
    String(state?.serverChangeGen ?? 0),
  ].join("|");
}

function isRealmSearchStale(realmPath = state.activeRealmPath) {
  const rs = state.realmSearch;
  if (!rs || !Array.isArray(rs.items) || rs.items.length === 0) return false;
  return rs.executedSignature !== buildRealmSearchSignature(realmPath);
}

function cancelPendingRealmSearchTimer() {
  if (realmSearchDebounceTimer) {
    clearTimeout(realmSearchDebounceTimer);
    realmSearchDebounceTimer = null;
  }
  if (state.realmSearch.debounceTimer) {
    clearTimeout(state.realmSearch.debounceTimer);
    state.realmSearch.debounceTimer = null;
  }
}

function abortInFlightRealmSearch() {
  if (state.realmSearch.abortController) {
    try { state.realmSearch.abortController.abort(); } catch {}
    state.realmSearch.abortController = null;
  }
  if (state.realmSearch.loadMoreAbortController) {
    try { state.realmSearch.loadMoreAbortController.abort(); } catch {}
    state.realmSearch.loadMoreAbortController = null;
  }
}

function resetRealmSearch(opts = {}) {
  cancelPendingRealmSearchTimer();
  state.realmSearch.seq += 1;
  abortInFlightRealmSearch();
  state.realmSearch.items = [];
  state.realmSearch.highlights = {};
  state.realmSearch.nextCursor = null;
  state.realmSearch.hasMore = false;
  state.realmSearch.status = "idle";
  state.realmSearch.error = null;
  state.realmSearch.executedQuery = "";
  state.realmSearch.executedSignature = "";
  state.realmSearch.syncedChangeGen = -1;
  state.realmSearch.targetKey = null;
  if (!opts.silent && typeof activeRealmSearchUpdater === "function") {
    activeRealmSearchUpdater({ animate: Boolean(opts.animate), reason: "reset" });
  }
}

function scheduleRealmSearch(opts = {}) {
  cancelPendingRealmSearchTimer();
  const reqSeq = ++state.realmSearch.seq;
  abortInFlightRealmSearch();

  const q = String(state.entrySearchFilter || "").trim();
  const realmPath = state.activeRealmPath;
  if (!q) {
    resetRealmSearch({ animate: Boolean(opts.animate) });
    return;
  }
  if (!opts.allowSingleChar && !meetsAutoSearchMinQuery(q)) {
    resetRealmSearch();
    return;
  }

  state.realmSearch.status = "loading";
  state.realmSearch.error = null;
  state.realmSearch.targetKey = realmPath;
  if (typeof activeRealmSearchUpdater === "function") {
    activeRealmSearchUpdater({
      delayedLoading: opts.delayedLoading !== undefined
        ? Boolean(opts.delayedLoading)
        : !opts.background && !opts.fromRetry,
      reason: "loading",
    });
  }

  const execute = async () => {
    if (reqSeq !== state.realmSearch.seq || state.activeRealmPath !== realmPath) return;
    const curQ = String(state.entrySearchFilter || "").trim();
    if (!curQ) return;
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    state.realmSearch.abortController = ac;

    try {
      let res = null;
      let committedSig = "";
      let committedGen = state.serverChangeGen;
      for (let attempt = 0; attempt < 4; attempt++) {
        committedGen = state.serverChangeGen;
        committedSig = buildRealmSearchSignature(realmPath);
        const params = {
          in: realmPath,
          kind: state.entryKindFilter && state.entryKindFilter !== "all" ? state.entryKindFilter : undefined,
          history: state.showLedgerHistory ? true : undefined,
          limit: 25,
        };
        const isBgReval = Boolean(opts.background) || attempt > 0;
        res = await client.search(curQ, params, {
          ...(ac ? { signal: ac.signal } : {}),
          ...(isBgReval ? { revalidate: true } : {}),
        });
        if (reqSeq !== state.realmSearch.seq || state.activeRealmPath !== realmPath) return;
        if (state.serverChangeGen === committedGen) {
          if (buildRealmSearchSignature(realmPath) !== committedSig) return;
          break;
        }
        res = null;
      }
      if (!res) return;
      if (state.realmSearch.abortController === ac) state.realmSearch.abortController = null;
      state.realmSearch.items = Array.isArray(res?.items) ? res.items : [];
      state.realmSearch.highlights = res?.highlights && typeof res.highlights === "object"
        ? { ...res.highlights }
        : {};
      state.realmSearch.nextCursor = res?.nextCursor || null;
      state.realmSearch.hasMore = Boolean(state.realmSearch.nextCursor);
      state.realmSearch.executedQuery = curQ;
      state.realmSearch.executedSignature = committedSig;
      state.realmSearch.syncedChangeGen = committedGen;
      state.realmSearch.status = "done";
      state.realmSearch.error = null;
      if (typeof activeRealmSearchUpdater === "function") {
        activeRealmSearchUpdater({
          animate: !opts.background && !opts.fromRetry && !opts.fromLoadMoreRestart,
          reason: "done",
        });
      }
    } catch (err) {
      if (err?.name === "AbortError" || reqSeq !== state.realmSearch.seq || state.activeRealmPath !== realmPath) return;
      if (state.realmSearch.abortController === ac) state.realmSearch.abortController = null;
      if (
        isSearchServerStale(state.realmSearch) ||
        (typeof isRealmSearchStale === "function" && isRealmSearchStale(realmPath))
      ) {
        state.realmSearch.items = [];
        state.realmSearch.highlights = {};
        state.realmSearch.nextCursor = null;
        state.realmSearch.hasMore = false;
        state.realmSearch.executedSignature = "";
        state.realmSearch.syncedChangeGen = -1;
      }
      state.realmSearch.status = "error";
      state.realmSearch.error = err?.message || st("searchFailed");
      if (typeof activeRealmSearchUpdater === "function") {
        activeRealmSearchUpdater({ animate: false, reason: "error" });
      }
    }
  };

  if (opts.immediate) {
    void execute();
  } else {
    const timer = setTimeout(() => {
      if (realmSearchDebounceTimer === timer) realmSearchDebounceTimer = null;
      if (state.realmSearch.debounceTimer === timer) state.realmSearch.debounceTimer = null;
      void execute();
    }, 220);
    realmSearchDebounceTimer = timer;
    state.realmSearch.debounceTimer = timer;
  }
}

function runRealmEntriesSearch(opts = {}) {
  scheduleRealmSearch(opts);
}

async function loadMoreRealmEntriesSearch() {
  const realmPath = state.activeRealmPath;
  if (
    !state.realmSearch.hasMore ||
    !state.realmSearch.nextCursor ||
    state.realmSearch.status === "loading" ||
    state.realmSearch.status === "loading-more" ||
    isRealmSearchStale(realmPath)
  ) {
    return;
  }
  const q = String(state.realmSearch.executedQuery || state.entrySearchFilter || "").trim();
  if (!q) return;

  const reqSeq = state.realmSearch.seq;
  const reqSig = buildRealmSearchSignature(realmPath);
  const startGen = state.serverChangeGen;
  const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
  state.realmSearch.loadMoreAbortController = ac;
  state.realmSearch.status = "loading-more";
  state.realmSearch.error = null;
  if (typeof activeRealmSearchUpdater === "function") activeRealmSearchUpdater({ preserveScroll: true });

  try {
    const params = {
      in: realmPath,
      kind: state.entryKindFilter && state.entryKindFilter !== "all" ? state.entryKindFilter : undefined,
      history: state.showLedgerHistory ? true : undefined,
      limit: 25,
      cursor: state.realmSearch.nextCursor,
    };
    const res = await client.search(q, params, ac ? { signal: ac.signal } : {});
    if (reqSeq !== state.realmSearch.seq || state.activeRealmPath !== realmPath) return;
    if (state.serverChangeGen !== startGen) {
      scheduleRealmSearch({ immediate: true, allowSingleChar: true, fromLoadMoreRestart: true });
      return;
    }
    if (buildRealmSearchSignature(realmPath) !== reqSig) return;
    if (state.realmSearch.loadMoreAbortController === ac) state.realmSearch.loadMoreAbortController = null;

    const seenIds = new Set(state.realmSearch.items.map((x) => x.id));
    for (const item of res?.items || []) {
      if (item && item.id && !seenIds.has(item.id)) {
        seenIds.add(item.id);
        state.realmSearch.items.push(item);
      }
    }
    if (res?.highlights && typeof res.highlights === "object") {
      state.realmSearch.highlights = { ...state.realmSearch.highlights, ...res.highlights };
    }
    state.realmSearch.nextCursor = res?.nextCursor || null;
    state.realmSearch.hasMore = Boolean(state.realmSearch.nextCursor);
    state.realmSearch.status = "done";
    state.realmSearch.error = null;
    if (typeof activeRealmSearchUpdater === "function") activeRealmSearchUpdater({ preserveScroll: true });
  } catch (err) {
    if (err?.name === "AbortError" || reqSeq !== state.realmSearch.seq || state.activeRealmPath !== realmPath) return;
    if (state.realmSearch.loadMoreAbortController === ac) state.realmSearch.loadMoreAbortController = null;
    if (
      isSearchServerStale(state.realmSearch) ||
      (typeof isRealmSearchStale === "function" && isRealmSearchStale(realmPath))
    ) {
      state.realmSearch.items = [];
      state.realmSearch.highlights = {};
      state.realmSearch.nextCursor = null;
      state.realmSearch.hasMore = false;
      state.realmSearch.executedSignature = "";
      state.realmSearch.syncedChangeGen = -1;
      state.realmSearch.status = "error";
    } else {
      state.realmSearch.status = "done";
    }
    state.realmSearch.error = err?.message || st("loadMoreFailed");
    if (typeof activeRealmSearchUpdater === "function") activeRealmSearchUpdater({ preserveScroll: true });
  }
}

/* ---- Scoped Server Search: Object Page Record Stream ---- */

function buildObjectStreamSearchSignature(objRef) {
  return [
    String(state.objectStreamSearchQuery || "").trim(),
    objRef || "",
    state.objectEntryKindFilter || "all",
    state.objectShowHistory ? "1" : "0",
    String(state?.serverChangeGen ?? 0),
  ].join("|");
}

function isObjectStreamSearchStale(objRef) {
  const os = state.objectStreamSearch;
  if (!os || !Array.isArray(os.items) || os.items.length === 0) return false;
  return os.executedSignature !== buildObjectStreamSearchSignature(objRef);
}

function cancelPendingObjectStreamSearchTimer() {
  if (objectStreamSearchDebounceTimer) {
    clearTimeout(objectStreamSearchDebounceTimer);
    objectStreamSearchDebounceTimer = null;
  }
  if (state.objectStreamSearch.debounceTimer) {
    clearTimeout(state.objectStreamSearch.debounceTimer);
    state.objectStreamSearch.debounceTimer = null;
  }
}

function abortInFlightObjectStreamSearch() {
  if (state.objectStreamSearch.abortController) {
    try { state.objectStreamSearch.abortController.abort(); } catch {}
    state.objectStreamSearch.abortController = null;
  }
  if (state.objectStreamSearch.loadMoreAbortController) {
    try { state.objectStreamSearch.loadMoreAbortController.abort(); } catch {}
    state.objectStreamSearch.loadMoreAbortController = null;
  }
}

function resetObjectStreamSearch(opts = {}) {
  cancelPendingObjectStreamSearchTimer();
  state.objectStreamSearch.seq += 1;
  abortInFlightObjectStreamSearch();
  if (opts.closeInput) {
    state.objectStreamSearchOpen = false;
    state.objectStreamSearchQuery = "";
  }
  state.objectStreamSearch.items = [];
  state.objectStreamSearch.highlights = {};
  state.objectStreamSearch.nextCursor = null;
  state.objectStreamSearch.hasMore = false;
  state.objectStreamSearch.status = "idle";
  state.objectStreamSearch.error = null;
  state.objectStreamSearch.executedQuery = "";
  state.objectStreamSearch.executedSignature = "";
  state.objectStreamSearch.syncedChangeGen = -1;
  state.objectStreamSearch.targetKey = null;
  if (!opts.silent && typeof activeObjectStreamSearchUpdater === "function") {
    activeObjectStreamSearchUpdater({ animate: Boolean(opts.animate), reason: "reset" });
  }
}

function scheduleObjectStreamSearch(objRef, opts = {}) {
  cancelPendingObjectStreamSearchTimer();
  const reqSeq = ++state.objectStreamSearch.seq;
  abortInFlightObjectStreamSearch();

  const q = String(state.objectStreamSearchQuery || "").trim();
  if (!q || !objRef) {
    resetObjectStreamSearch({ animate: Boolean(opts.animate) });
    return;
  }
  if (!opts.allowSingleChar && !meetsAutoSearchMinQuery(q)) {
    resetObjectStreamSearch();
    return;
  }

  state.objectStreamSearch.status = "loading";
  state.objectStreamSearch.error = null;
  state.objectStreamSearch.targetKey = objRef;
  if (typeof activeObjectStreamSearchUpdater === "function") {
    activeObjectStreamSearchUpdater({
      delayedLoading: opts.delayedLoading !== undefined
        ? Boolean(opts.delayedLoading)
        : !opts.background && !opts.fromRetry,
      reason: "loading",
    });
  }

  const execute = async () => {
    if (reqSeq !== state.objectStreamSearch.seq || state.selectedObject?.ref !== objRef) return;
    const curQ = String(state.objectStreamSearchQuery || "").trim();
    if (!curQ) return;
    const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
    state.objectStreamSearch.abortController = ac;

    try {
      let res = null;
      let committedSig = "";
      let committedGen = state.serverChangeGen;
      for (let attempt = 0; attempt < 4; attempt++) {
        committedGen = state.serverChangeGen;
        committedSig = buildObjectStreamSearchSignature(objRef);
        const params = {
          about: objRef,
          kind: state.objectEntryKindFilter && state.objectEntryKindFilter !== "all"
            ? state.objectEntryKindFilter
            : undefined,
          history: state.objectShowHistory ? true : undefined,
          limit: 25,
        };
        const isBgReval = Boolean(opts.background) || attempt > 0;
        res = await client.search(curQ, params, {
          ...(ac ? { signal: ac.signal } : {}),
          ...(isBgReval ? { revalidate: true } : {}),
        });
        if (reqSeq !== state.objectStreamSearch.seq || state.selectedObject?.ref !== objRef) return;
        if (state.serverChangeGen === committedGen) {
          if (buildObjectStreamSearchSignature(objRef) !== committedSig) return;
          break;
        }
        res = null;
      }
      if (!res) return;
      if (state.objectStreamSearch.abortController === ac) state.objectStreamSearch.abortController = null;
      state.objectStreamSearch.items = Array.isArray(res?.items) ? res.items : [];
      state.objectStreamSearch.highlights = res?.highlights && typeof res.highlights === "object"
        ? { ...res.highlights }
        : {};
      state.objectStreamSearch.nextCursor = res?.nextCursor || null;
      state.objectStreamSearch.hasMore = Boolean(state.objectStreamSearch.nextCursor);
      state.objectStreamSearch.executedQuery = curQ;
      state.objectStreamSearch.executedSignature = committedSig;
      state.objectStreamSearch.syncedChangeGen = committedGen;
      state.objectStreamSearch.status = "done";
      state.objectStreamSearch.error = null;
      if (typeof activeObjectStreamSearchUpdater === "function") {
        activeObjectStreamSearchUpdater({
          animate: !opts.background && !opts.fromRetry && !opts.fromLoadMoreRestart,
          reason: "done",
        });
      }
    } catch (err) {
      if (err?.name === "AbortError" || reqSeq !== state.objectStreamSearch.seq || state.selectedObject?.ref !== objRef) return;
      if (state.objectStreamSearch.abortController === ac) state.objectStreamSearch.abortController = null;
      if (
        isSearchServerStale(state.objectStreamSearch) ||
        (typeof isObjectStreamSearchStale === "function" && isObjectStreamSearchStale(objRef))
      ) {
        state.objectStreamSearch.items = [];
        state.objectStreamSearch.highlights = {};
        state.objectStreamSearch.nextCursor = null;
        state.objectStreamSearch.hasMore = false;
        state.objectStreamSearch.executedSignature = "";
        state.objectStreamSearch.syncedChangeGen = -1;
      }
      state.objectStreamSearch.status = "error";
      state.objectStreamSearch.error = err?.message || st("searchFailed");
      if (typeof activeObjectStreamSearchUpdater === "function") {
        activeObjectStreamSearchUpdater({ animate: false, reason: "error" });
      }
    }
  };

  if (opts.immediate) {
    void execute();
  } else {
    const timer = setTimeout(() => {
      if (objectStreamSearchDebounceTimer === timer) objectStreamSearchDebounceTimer = null;
      if (state.objectStreamSearch.debounceTimer === timer) state.objectStreamSearch.debounceTimer = null;
      void execute();
    }, 220);
    objectStreamSearchDebounceTimer = timer;
    state.objectStreamSearch.debounceTimer = timer;
  }
}

function runObjectStreamSearch(objRef, opts = {}) {
  scheduleObjectStreamSearch(objRef, opts);
}

async function loadMoreObjectStreamSearch(objRef) {
  if (
    !objRef ||
    !state.objectStreamSearch.hasMore ||
    !state.objectStreamSearch.nextCursor ||
    state.objectStreamSearch.status === "loading" ||
    state.objectStreamSearch.status === "loading-more" ||
    isObjectStreamSearchStale(objRef)
  ) {
    return;
  }
  const q = String(state.objectStreamSearch.executedQuery || state.objectStreamSearchQuery || "").trim();
  if (!q) return;

  const reqSeq = state.objectStreamSearch.seq;
  const reqSig = buildObjectStreamSearchSignature(objRef);
  const startGen = state.serverChangeGen;
  const ac = typeof AbortController !== "undefined" ? new AbortController() : null;
  state.objectStreamSearch.loadMoreAbortController = ac;
  state.objectStreamSearch.status = "loading-more";
  state.objectStreamSearch.error = null;
  if (typeof activeObjectStreamSearchUpdater === "function") activeObjectStreamSearchUpdater({ preserveScroll: true });

  try {
    const params = {
      about: objRef,
      kind: state.objectEntryKindFilter && state.objectEntryKindFilter !== "all"
        ? state.objectEntryKindFilter
        : undefined,
      history: state.objectShowHistory ? true : undefined,
      limit: 25,
      cursor: state.objectStreamSearch.nextCursor,
    };
    const res = await client.search(q, params, ac ? { signal: ac.signal } : {});
    if (reqSeq !== state.objectStreamSearch.seq || state.selectedObject?.ref !== objRef) return;
    if (state.serverChangeGen !== startGen) {
      scheduleObjectStreamSearch(objRef, { immediate: true, allowSingleChar: true, fromLoadMoreRestart: true });
      return;
    }
    if (buildObjectStreamSearchSignature(objRef) !== reqSig) return;
    if (state.objectStreamSearch.loadMoreAbortController === ac) state.objectStreamSearch.loadMoreAbortController = null;

    const seenIds = new Set(state.objectStreamSearch.items.map((x) => x.id));
    for (const item of res?.items || []) {
      if (item && item.id && !seenIds.has(item.id)) {
        seenIds.add(item.id);
        state.objectStreamSearch.items.push(item);
      }
    }
    if (res?.highlights && typeof res.highlights === "object") {
      state.objectStreamSearch.highlights = { ...state.objectStreamSearch.highlights, ...res.highlights };
    }
    state.objectStreamSearch.nextCursor = res?.nextCursor || null;
    state.objectStreamSearch.hasMore = Boolean(state.objectStreamSearch.nextCursor);
    state.objectStreamSearch.status = "done";
    state.objectStreamSearch.error = null;
    if (typeof activeObjectStreamSearchUpdater === "function") activeObjectStreamSearchUpdater({ preserveScroll: true });
  } catch (err) {
    if (err?.name === "AbortError" || reqSeq !== state.objectStreamSearch.seq || state.selectedObject?.ref !== objRef) return;
    if (state.objectStreamSearch.loadMoreAbortController === ac) state.objectStreamSearch.loadMoreAbortController = null;
    if (
      isSearchServerStale(state.objectStreamSearch) ||
      (typeof isObjectStreamSearchStale === "function" && isObjectStreamSearchStale(objRef))
    ) {
      state.objectStreamSearch.items = [];
      state.objectStreamSearch.highlights = {};
      state.objectStreamSearch.nextCursor = null;
      state.objectStreamSearch.hasMore = false;
      state.objectStreamSearch.executedSignature = "";
      state.objectStreamSearch.syncedChangeGen = -1;
      state.objectStreamSearch.status = "error";
    } else {
      state.objectStreamSearch.status = "done";
    }
    state.objectStreamSearch.error = err?.message || st("loadMoreFailed");
    if (typeof activeObjectStreamSearchUpdater === "function") activeObjectStreamSearchUpdater({ preserveScroll: true });
  }
}

function getOrgId() {
  return state.whoami?.org?.id || state.whoami?.organization?.id || "default";
}

function getOrgName() {
  return state.whoami?.org?.name || state.whoami?.organization?.name || "Workspace";
}

function collapsedStorageKey(orgId) {
  return "meru-studio-collapsed-realms:" + String(orgId || "default");
}

function ensureCollapsedRealmsLoaded() {
  const orgId = getOrgId();
  if (state.collapsedLoadedForOrgId === orgId) return;
  state.collapsedLoadedForOrgId = orgId;
  const next = new Set();
  try {
    const raw = localStorage.getItem(collapsedStorageKey(orgId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const id of parsed) {
          if (typeof id === "string" && id.trim()) next.add(id);
        }
      }
    }
  } catch {
    // ignore corrupt localStorage entry
  }
  state.collapsedRealmIds = next;
}

function persistCollapsedRealms() {
  const orgId = getOrgId();
  try {
    localStorage.setItem(
      collapsedStorageKey(orgId),
      JSON.stringify(Array.from(state.collapsedRealmIds)),
    );
  } catch {
    // ignore storage quota errors
  }
}

function expandedObjectKindsStorageKey(orgId) {
  return "meru-studio-expanded-object-kinds:" + String(orgId || "default");
}

function ensureExpandedObjectKindsLoaded() {
  const orgId = getOrgId();
  if (state.expandedObjectKindsLoadedForOrgId === orgId) return;
  state.expandedObjectKindsLoadedForOrgId = orgId;
  const next = new Set();
  try {
    const raw = localStorage.getItem(expandedObjectKindsStorageKey(orgId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const k of parsed) {
          if (typeof k === "string" && k.trim()) next.add(k.trim().toLowerCase());
        }
      }
    }
  } catch {
    // ignore corrupt localStorage entry
  }
  state.expandedObjectKinds = next;
}

function persistExpandedObjectKinds() {
  const orgId = getOrgId();
  try {
    localStorage.setItem(
      expandedObjectKindsStorageKey(orgId),
      JSON.stringify(Array.from(state.expandedObjectKinds)),
    );
  } catch {
    // ignore storage quota errors
  }
}

function toggleRealmCollapsed(realmId) {
  if (!realmId) return;
  ensureCollapsedRealmsLoaded();
  if (state.collapsedRealmIds.has(realmId)) {
    state.collapsedRealmIds.delete(realmId);
  } else {
    state.collapsedRealmIds.add(realmId);
  }
  persistCollapsedRealms();
  const isCollapsed = state.collapsedRealmIds.has(realmId);
  const itemEl = document.querySelector(
    '.studio-sidebar [data-realm-item="' + CSS.escape(realmId) + '"]',
  );
  const found = findRealmTreeNodeById(realmId);
  if (!itemEl || !found) {
    replaceSidebarInPlace();
    return;
  }
  const activeRealmSet = getActiveRealmPathSet();
  const rowEl = itemEl.querySelector(":scope > .realm-row");
  if (rowEl) {
    const chev = rowEl.querySelector('[data-ui="realm-chevron"]');
    if (chev) {
      chev.setAttribute("aria-expanded", String(!isCollapsed));
      const chevLabel = (isCollapsed ? st("expandRealm") : st("collapseRealm")) + ": " + found.node.realm.path;
      chev.title = chevLabel;
      chev.setAttribute("aria-label", chevLabel);
    }
    const selectBtn = rowEl.querySelector(".realm-select-btn");
    if (selectBtn) {
      populateRealmRowRightMeta(selectBtn, found.node, isCollapsed, activeRealmSet);
    }
  }
  patchSubtree(
    itemEl,
    "realm:" + realmId,
    !isCollapsed,
    () => {
      const frag = document.createDocumentFragment();
      for (const child of found.node.children || []) {
        frag.appendChild(buildRealmTreeItem(child, found.effectiveDepth + 1, activeRealmSet));
      }
      return frag;
    },
    countRealmDescendants(found.node) > SUBTREE_LARGE_THRESHOLD,
  );
}

function getEffectiveRealmTree() {
  if (Array.isArray(state.realmTree) && state.realmTree.length > 0) {
    return state.realmTree;
  }
  const byId = new Map();
  for (const r of state.realms || []) {
    byId.set(r.id, { realm: r, counts: state.realmCounts[r.path] || {}, children: [] });
  }
  const roots = [];
  for (const node of byId.values()) {
    const pid = node.realm.parentId;
    if (pid && byId.has(pid)) {
      byId.get(pid).children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

function expandAncestorsForPath(targetPath) {
  if (!targetPath) return;
  ensureCollapsedRealmsLoaded();
  const ancestors = [];
  function walk(nodes, chain) {
    for (const node of nodes || []) {
      if (node.realm?.path === targetPath) {
        for (const id of chain) ancestors.push(id);
        return true;
      }
      if (Array.isArray(node.children) && node.children.length > 0) {
        if (walk(node.children, [...chain, node.realm.id])) return true;
      }
    }
    return false;
  }
  walk(getEffectiveRealmTree(), []);
  let changed = false;
  for (const id of ancestors) {
    if (state.collapsedRealmIds.has(id)) {
      state.collapsedRealmIds.delete(id);
      changed = true;
    }
  }
  if (changed) persistCollapsedRealms();
}

function collectActiveDescendantPaths(node, activeSet, out = []) {
  for (const child of node.children || []) {
    if (child.realm?.path && activeSet.has(child.realm.path)) {
      out.push(child.realm.path);
    }
    collectActiveDescendantPaths(child, activeSet, out);
  }
  return out;
}

function flattenRealmTreeCounts(nodes, out = {}) {
  if (!Array.isArray(nodes)) return out;
  for (const n of nodes) {
    if (n?.realm?.path) {
      out[n.realm.path] = n.counts || {};
    }
    if (Array.isArray(n?.children)) {
      flattenRealmTreeCounts(n.children, out);
    }
  }
  return out;
}

function normalizeTabParam(rawTab) {
  if (rawTab === "overview" || rawTab === "conclusions" || rawTab === "entries") return "entries";
  if (rawTab === "objects" || rawTab === "rules" || rawTab === "inbox" || rawTab === "unfiled") return rawTab;
  return null;
}

const OBJECT_KIND_ORDER = [
  "project",
  "service",
  "repo",
  "person",
  "env",
  "database",
  "cluster",
  "domain",
  "vendor",
  "account",
  "team",
  "channel",
  "workflow",
  "model",
  "agent",
  "incident",
  "tool",
  "doc",
  "queue",
  "storage",
  "network",
  "key",
  "metric",
  "app",
  "feature",
  "region",
];
const SAFE_OBJ_KIND_RE = /^[a-z][a-z0-9_-]*$/;

function flattenObjectTreeNodes(nodes, out = []) {
  if (!Array.isArray(nodes)) return out;
  for (const n of nodes) {
    if (n && n.object) {
      out.push(n.object);
    }
    if (Array.isArray(n?.children) && n.children.length > 0) {
      flattenObjectTreeNodes(n.children, out);
    }
  }
  return out;
}

function countObjectSubtree(node) {
  if (!node || !node.object) return 0;
  let total = 1;
  if (Array.isArray(node.children)) {
    for (const ch of node.children) {
      total += countObjectSubtree(ch);
    }
  }
  return total;
}

function isSimpleRoundTrippableObject(kind, name) {
  const k = String(kind || "").toLowerCase();
  const n = String(name || "");
  if (!SAFE_OBJ_KIND_RE.test(k) || k === "file") return false;
  if (!n || /\s/.test(n) || /[\x00-\x1f\x7f]/.test(n) || n.includes("//") || n.endsWith("/")) {
    return false;
  }
  return true;
}

function rebuildVisibleObjectIndexes(objectTree, flatObjects, opts = {}) {
  state.objectTree = Array.isArray(objectTree) ? objectTree : [];
  const rawFlat = Array.isArray(flatObjects) && flatObjects.length > 0
    ? flatObjects
    : flattenObjectTreeNodes(state.objectTree);

  const realmPathById = new Map();
  for (const r of state.realms || []) {
    if (r?.id && r?.path) realmPathById.set(r.id, r.path);
  }

  const keyRealms = new Map();
  for (const obj of rawFlat) {
    if (!obj || !obj.kind || !obj.name) continue;
    const key = String(obj.kind).toLowerCase() + ":" + String(obj.name).toLowerCase();
    let set = keyRealms.get(key);
    if (!set) {
      set = new Set();
      keyRealms.set(key, set);
    }
    set.add(obj.realmId || "");
  }
  const dupKeys = new Set();
  for (const [k, set] of keyRealms.entries()) {
    if (set.size >= 2) dupKeys.add(k);
  }

  if (!(state.objectScopeSeqById instanceof Map)) state.objectScopeSeqById = new Map();
  if (!(state.objectAliasesSeqById instanceof Map)) state.objectAliasesSeqById = new Map();
  const treeMetaSeq =
    typeof opts?.metaSeq === "number"
      ? opts.metaSeq
      : (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
  state.objectMetaFloorSeq = Math.max(state.objectMetaFloorSeq || 0, treeMetaSeq);

  const refById = new Map();
  const liveIds = new Set();
  const enriched = [];
  for (const obj of rawFlat) {
    if (!obj || !obj.id) continue;
    liveIds.add(obj.id);
    const realmPath = realmPathById.get(obj.realmId) || obj.realmPath || "/";
    const key = String(obj.kind || "").toLowerCase() + ":" + String(obj.name || "").toLowerCase();
    let canonicalRef = obj.id;
    if (isSimpleRoundTrippableObject(obj.kind, obj.name)) {
      if (dupKeys.has(key)) {
        const prefix = realmPath === "/" ? "" : realmPath;
        canonicalRef = prefix + "/" + obj.kind + ":" + obj.name;
      } else {
        canonicalRef = obj.kind + ":" + obj.name;
      }
    }
    refById.set(obj.id, canonicalRef);

    const hasExplicitScope = Object.prototype.hasOwnProperty.call(obj, "scope");
    const prevScopeSeq = state.objectScopeSeqById.get(obj.id) || 0;
    let scopeVal = "";
    if (hasExplicitScope) {
      if (prevScopeSeq <= treeMetaSeq) {
        state.objectScopeSeqById.set(obj.id, treeMetaSeq);
        scopeVal = typeof obj.scope === "string" ? obj.scope : "";
        if (scopeVal) state.objectScopeCache.set(obj.id, scopeVal);
        else state.objectScopeCache.delete(obj.id);
      } else {
        scopeVal = state.objectScopeCache.get(obj.id) || "";
      }
    } else if (prevScopeSeq > treeMetaSeq) {
      scopeVal = state.objectScopeCache.get(obj.id) || "";
    } else {
      state.objectScopeCache.delete(obj.id);
      scopeVal = "";
    }

    const prevAliasesSeq = state.objectAliasesSeqById.get(obj.id) || 0;
    let aliasesVal = [];
    if (prevAliasesSeq <= treeMetaSeq) {
      state.objectAliasesSeqById.set(obj.id, treeMetaSeq);
      aliasesVal = Array.isArray(obj.aliases) ? obj.aliases.map(String) : [];
      if (aliasesVal.length > 0) state.objectAliasesCache.set(obj.id, aliasesVal);
      else state.objectAliasesCache.delete(obj.id);
    } else {
      aliasesVal = state.objectAliasesCache.get(obj.id) || [];
    }

    enriched.push({
      ...obj,
      realmPath,
      canonicalRef,
      scope: scopeVal,
      aliases: aliasesVal,
    });
  }
  for (const cachedId of Array.from(state.objectScopeCache.keys())) {
    if (!liveIds.has(cachedId)) state.objectScopeCache.delete(cachedId);
  }
  for (const cachedId of Array.from(state.objectAliasesCache.keys())) {
    if (!liveIds.has(cachedId)) state.objectAliasesCache.delete(cachedId);
  }
  for (const cachedId of Array.from(state.objectScopeSeqById.keys())) {
    if (!liveIds.has(cachedId)) state.objectScopeSeqById.delete(cachedId);
  }
  for (const cachedId of Array.from(state.objectAliasesSeqById.keys())) {
    if (!liveIds.has(cachedId)) state.objectAliasesSeqById.delete(cachedId);
  }
  state.objectCanonicalRefById = refById;
  state.visibleObjects = enriched;
}

function invalidateObjectMetadataCaches() {
  const floorSeq = (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
  state.objectMetaFloorSeq = Math.max(state.objectMetaFloorSeq || 0, floorSeq);
  if (state.objectScopeCache instanceof Map) state.objectScopeCache.clear();
  if (state.objectAliasesCache instanceof Map) state.objectAliasesCache.clear();
  for (const obj of state.visibleObjects || []) {
    if (obj) {
      obj.scope = "";
      obj.aliases = [];
    }
  }
}

function applyObjectMetaUpdate(objId, patch, opts = {}) {
  if (!objId || !patch) return false;
  if (typeof opts.sourceGen === "number" && opts.sourceGen !== (state.serverChangeGen ?? 0)) {
    return false;
  }
  const reqSeq =
    typeof opts.reqSeq === "number"
      ? opts.reqSeq
      : (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
  if (!(state.objectScopeSeqById instanceof Map)) state.objectScopeSeqById = new Map();
  if (!(state.objectAliasesSeqById instanceof Map)) state.objectAliasesSeqById = new Map();
  const floorSeq = state.objectMetaFloorSeq || 0;
  let updated = false;
  let nextScope;
  let hasScopePatch = false;
  if (Object.prototype.hasOwnProperty.call(patch, "scope")) {
    const minScopeSeq = Math.max(floorSeq, state.objectScopeSeqById.get(objId) || 0);
    if (reqSeq >= minScopeSeq) {
      state.objectScopeSeqById.set(objId, reqSeq);
      nextScope = typeof patch.scope === "string" ? patch.scope : "";
      if (nextScope) state.objectScopeCache.set(objId, nextScope);
      else state.objectScopeCache.delete(objId);
      hasScopePatch = true;
      updated = true;
    }
  }
  let nextAliases;
  let hasAliasesPatch = false;
  if (Object.prototype.hasOwnProperty.call(patch, "aliases")) {
    const minAliasesSeq = Math.max(floorSeq, state.objectAliasesSeqById.get(objId) || 0);
    if (reqSeq >= minAliasesSeq) {
      state.objectAliasesSeqById.set(objId, reqSeq);
      nextAliases = Array.isArray(patch.aliases) ? patch.aliases.map(String) : [];
      if (nextAliases.length > 0) state.objectAliasesCache.set(objId, nextAliases);
      else state.objectAliasesCache.delete(objId);
      hasAliasesPatch = true;
      updated = true;
    }
  }
  if (updated && Array.isArray(state.visibleObjects) && state.visibleObjects.length > 0) {
    for (const obj of state.visibleObjects) {
      if (!obj || obj.id !== objId) continue;
      if (hasScopePatch) obj.scope = nextScope;
      if (hasAliasesPatch) obj.aliases = nextAliases;
    }
  }
  return updated;
}

function getCanonicalRefForObject(obj) {
  if (!obj) return "";
  if (obj.canonicalRef) return obj.canonicalRef;
  if (obj.ref) return obj.ref;
  if (obj.id && state.objectCanonicalRefById.has(obj.id)) {
    return state.objectCanonicalRefById.get(obj.id);
  }
  if (obj.kind && obj.name) return String(obj.kind) + ":" + String(obj.name);
  return String(obj.id || "");
}

function groupObjectForestByKind() {
  const byKind = new Map();
  for (const rootNode of state.objectTree || []) {
    if (!rootNode || !rootNode.object) continue;
    const kind = String(rootNode.object.kind || "object").toLowerCase();
    let arr = byKind.get(kind);
    if (!arr) {
      arr = [];
      byKind.set(kind, arr);
    }
    arr.push(rootNode);
  }
  const groups = [];
  for (const [kind, roots] of byKind.entries()) {
    const sortedRoots = roots.slice().sort((a, b) =>
      String(a.object?.name || "").localeCompare(String(b.object?.name || ""), undefined, { sensitivity: "base" }),
    );
    let totalCount = 0;
    for (const r of sortedRoots) totalCount += countObjectSubtree(r);
    groups.push({ kind, roots: sortedRoots, totalCount });
  }
  groups.sort((a, b) => {
    const ia = OBJECT_KIND_ORDER.indexOf(a.kind);
    const ib = OBJECT_KIND_ORDER.indexOf(b.kind);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.kind.localeCompare(b.kind);
  });
  return groups;
}

function revealObjectInSidebar(card, opts = {}) {
  if (!card) return;
  ensureExpandedObjectKindsLoaded();
  const targetId = card.object?.id || null;
  const targetRef = card.ref || null;
  const fallbackKind = card.object?.kind ? String(card.object.kind).toLowerCase() : null;

  let matchedRootKind = null;
  const ancestorIds = [];

  function walk(nodes, chain, rootKind) {
    for (const node of nodes || []) {
      if (!node || !node.object) continue;
      const rk = rootKind || String(node.object.kind || "object").toLowerCase();
      const canonicalRef = getCanonicalRefForObject(node.object);
      if (
        (targetId && node.object.id === targetId) ||
        (targetRef && canonicalRef === targetRef)
      ) {
        matchedRootKind = rk;
        for (const aid of chain) ancestorIds.push(aid);
        return true;
      }
      if (Array.isArray(node.children) && node.children.length > 0) {
        if (walk(node.children, [...chain, node.object.id], rk)) return true;
      }
    }
    return false;
  }

  walk(state.objectTree || [], [], null);

  let kindsChanged = false;
  if (matchedRootKind && !state.expandedObjectKinds.has(matchedRootKind)) {
    state.expandedObjectKinds.add(matchedRootKind);
    kindsChanged = true;
  } else if (!matchedRootKind && fallbackKind && !state.expandedObjectKinds.has(fallbackKind)) {
    state.expandedObjectKinds.add(fallbackKind);
    kindsChanged = true;
  }
  if (kindsChanged) {
    persistExpandedObjectKinds();
  }
  for (const aid of ancestorIds) {
    state.expandedObjectNodeIds.add(aid);
  }
  if (opts.scrollIntoView !== false) {
    state.pendingScrollActiveObjectIntoView = true;
  }
}

function toggleObjectKindExpanded(kind) {
  ensureExpandedObjectKindsLoaded();
  const k = String(kind || "").toLowerCase();
  if (state.expandedObjectKinds.has(k)) {
    state.expandedObjectKinds.delete(k);
  } else {
    state.expandedObjectKinds.add(k);
  }
  persistExpandedObjectKinds();
  const isExpanded = state.expandedObjectKinds.has(k);
  const groupEl = document.querySelector(
    '.studio-sidebar [data-object-kind-group="' + CSS.escape(k) + '"]',
  );
  const grp = groupObjectForestByKind().find((g) => g.kind === k);
  if (!groupEl || !grp) {
    replaceSidebarInPlace();
    return;
  }
  const grpBtn = groupEl.querySelector(':scope > [data-ui="sidebar-object-kind"]');
  if (grpBtn) {
    grpBtn.classList.toggle("expanded", isExpanded);
    grpBtn.setAttribute("aria-expanded", String(isExpanded));
    const grpLabel = objectKindLabel(grp.kind);
    const grpTitle =
      (isExpanded ? st("collapseObjectKind") : st("expandObjectKind")) +
      ": " +
      grpLabel +
      (grpLabel.toLowerCase() !== grp.kind ? (" (" + grp.kind + ")") : "");
    grpBtn.title = grpTitle;
  }
  const activeObjRef = state.selectedObject?.ref || state.previousObject?.ref || null;
  patchSubtree(
    groupEl,
    "kind:" + k,
    isExpanded,
    () => buildObjectKindSubtreeInner(grp, activeObjRef),
    grp.totalCount > SUBTREE_LARGE_THRESHOLD,
  );
}

function toggleObjectNodeExpanded(objectId) {
  if (!objectId) return;
  if (state.expandedObjectNodeIds.has(objectId)) {
    state.expandedObjectNodeIds.delete(objectId);
  } else {
    state.expandedObjectNodeIds.add(objectId);
  }
  const isExpanded = state.expandedObjectNodeIds.has(objectId);
  const itemEl = document.querySelector(
    '.studio-sidebar [data-object-item="' + CSS.escape(objectId) + '"]',
  );
  const found = findObjectTreeNodeById(objectId);
  if (!itemEl || !found) {
    replaceSidebarInPlace();
    return;
  }
  const rowEl = itemEl.querySelector(":scope > .obj-forest-row");
  const children = Array.isArray(found.node.children) ? found.node.children : [];
  if (rowEl) {
    const chev = rowEl.querySelector('[data-ui="object-node-chevron"]');
    if (chev) {
      chev.setAttribute("aria-expanded", String(isExpanded));
      const canonicalRef = getCanonicalRefForObject(found.node.object);
      const chevLbl =
        (isExpanded ? st("collapseObjectChildren") : st("expandObjectChildren")) +
        ": " +
        canonicalRef;
      chev.title = chevLbl;
      chev.setAttribute("aria-label", chevLbl);
    }
    const selectBtn = rowEl.querySelector(".obj-forest-select-btn");
    if (selectBtn) {
      populateObjectRowRightMeta(selectBtn, children.length > 0, isExpanded, children.length);
    }
  }
  const activeObjRef = state.selectedObject?.ref || state.previousObject?.ref || null;
  patchSubtree(
    itemEl,
    "obj:" + objectId,
    isExpanded,
    () => {
      const frag = document.createDocumentFragment();
      const sortedKids = children.slice().sort((a, b) =>
        String(a.object?.name || "").localeCompare(String(b.object?.name || ""), undefined, { sensitivity: "base" }),
      );
      for (const ch of sortedKids) {
        frag.appendChild(buildObjectForestItem(ch, found.effectiveDepth + 1, activeObjRef));
      }
      return frag;
    },
    countObjectSubtree(found.node) - 1 > SUBTREE_LARGE_THRESHOLD,
  );
}

function cacheObjectScopesFromBriefAndRealm(opts = {}) {
  if (typeof opts.sourceGen === "number" && opts.sourceGen !== (state.serverChangeGen ?? 0)) {
    return;
  }
  const reqSeq =
    typeof opts.reqSeq === "number"
      ? opts.reqSeq
      : (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
  const metaOpts = { sourceGen: opts.sourceGen, reqSeq };
  if (opts.includeRealmObjects !== false) {
    for (const o of (opts.realmObjects ?? state.realmObjects ?? [])) {
      if (!o?.id) continue;
      applyObjectMetaUpdate(o.id, { scope: typeof o.scope === "string" ? o.scope : "" }, metaOpts);
    }
  }
  if (opts.includeBrief !== false) {
    const briefObj = opts.brief !== undefined ? opts.brief : state.brief;
    for (const grp of briefObj?.objectIndex || []) {
      for (const item of grp?.items || []) {
        if (!item?.id) continue;
        applyObjectMetaUpdate(item.id, { scope: typeof item.scope === "string" ? item.scope : "" }, metaOpts);
      }
    }
  }
}

/* ==================== Motion Intent, Elastic Tab Ink & Pulse Drawer (v0.8.15) ==================== */

let pendingNav = null;
let tabInkMemory = { realmPath: null, tabId: null };
let activeTabInkAnim = null;
let activePresenceDrawerAnim = null;
let workspaceNavProgressTimer = null;
let lastRenderedNavEpoch = -1;
let activeEntranceEl = null;
let activeEntranceTimer = null;
let deferredRenderPending = false;

function normalizeActorKey(raw) {
  return String(raw || "").trim().normalize("NFC").toLowerCase();
}

/* ==================== Smooth Slot Controller (Single-Layer Luminance Continuity) ==================== */

const SmoothSlots = (() => {
  const registry = new Set();

  function isReducedMotion() {
    return (
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    );
  }

  function readCssEnterCeiling() {
    if (
      typeof window !== "undefined" &&
      typeof window.getComputedStyle === "function" &&
      typeof document !== "undefined" &&
      document.documentElement
    ) {
      try {
        const raw = window.getComputedStyle(document.documentElement).getPropertyValue("--meru-slot-enter-from");
        const parsed = Number.parseFloat(raw);
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
          return parsed;
        }
      } catch {
        // ignore in mock DOM
      }
    }
    return 0.8;
  }

  function sanitizeStaleSubtree(node) {
    if (!node || typeof node !== "object") return;
    if (node.dataset && node.dataset.ui) {
      const prevUi = node.dataset.ui;
      if (typeof node.setAttribute === "function") {
        node.setAttribute("data-stale-ui", prevUi);
      } else {
        node.dataset.staleUi = prevUi;
      }
      if (typeof node.removeAttribute === "function") {
        node.removeAttribute("data-ui");
      }
      delete node.dataset.ui;
    } else if (typeof node.getAttribute === "function") {
      const prevUi = node.getAttribute("data-ui");
      if (prevUi) {
        if (typeof node.setAttribute === "function") node.setAttribute("data-stale-ui", prevUi);
        if (typeof node.removeAttribute === "function") node.removeAttribute("data-ui");
      }
    }
    if (typeof node.removeAttribute === "function") {
      node.removeAttribute("data-entry-id");
      node.removeAttribute("data-list-entry-id");
      node.removeAttribute("id");
    }
    if (node.dataset) {
      if ("entryId" in node.dataset) delete node.dataset.entryId;
      if ("listEntryId" in node.dataset) delete node.dataset.listEntryId;
    }
    if ("id" in node && node.id) {
      node.id = "";
    }
    if ("tabIndex" in node && typeof node.tabIndex === "number" && node.tabIndex >= 0) {
      node.tabIndex = -1;
    }
    const tag = String(node.tagName || "").toUpperCase();
    if (tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
      node.disabled = true;
      if (typeof node.setAttribute === "function") node.setAttribute("disabled", "");
    }
    if (node.classList) {
      node.classList.remove("meru-panel-enter");
      node.classList.remove("meru-slot-enter");
    }
    if (node.style && typeof node.style.removeProperty === "function") {
      node.style.removeProperty("--meru-slot-from");
    }
    const kids = Array.from(node.children || node.childNodes || []);
    for (const child of kids) {
      sanitizeStaleSubtree(child);
    }
  }

  function applySlotEnter(el, fromOpacity) {
    if (!el || !el.classList) return;
    el.classList.remove("meru-panel-enter");
    el.classList.remove("meru-slot-enter");
    if (isReducedMotion()) {
      if (el.style && typeof el.style.removeProperty === "function") {
        el.style.removeProperty("--meru-slot-from");
      }
      return;
    }
    const ceiling = readCssEnterCeiling();
    if (ceiling >= 0.98) {
      if (el.style && typeof el.style.removeProperty === "function") {
        el.style.removeProperty("--meru-slot-from");
      }
      return;
    }
    const clampedFrom =
      typeof fromOpacity === "number" && Number.isFinite(fromOpacity)
        ? Math.max(0.45, Math.min(fromOpacity, ceiling))
        : ceiling;
    if (el.style && typeof el.style.setProperty === "function") {
      el.style.setProperty("--meru-slot-from", String(Number(clampedFrom.toFixed(3))));
    }
    void el.offsetWidth;
    el.classList.add("meru-panel-enter");
    el.classList.add("meru-slot-enter");
  }

  function pruneDisconnected() {
    for (const ctrl of Array.from(registry)) {
      if (!ctrl || !ctrl.slotEl || ctrl.slotEl.isConnected === false) {
        if (ctrl && typeof ctrl.clearImmediate === "function") {
          ctrl.clearImmediate();
        }
        registry.delete(ctrl);
      }
    }
  }

  function failClosedAll() {
    for (const ctrl of Array.from(registry)) {
      if (!ctrl || !ctrl.slotEl) {
        registry.delete(ctrl);
        continue;
      }
      ctrl.clearImmediate();
      registry.delete(ctrl);
    }
  }

  function create(slotEl, config = {}) {
    pruneDisconnected();
    if (slotEl && slotEl._meruSmoothSlot) {
      if (typeof config.onRelease === "function") slotEl._meruSmoothSlot._onRelease = config.onRelease;
      return slotEl._meruSmoothSlot;
    }

    const ctrl = {
      slotEl,
      _onRelease: typeof config.onRelease === "function" ? config.onRelease : null,

      getStaleEl() {
        if (!slotEl) return null;
        const kids = Array.from(slotEl.children || slotEl.childNodes || []);
        for (const k of kids) {
          if (k && ((k.dataset && k.dataset.meruStale === "1") || (typeof k.getAttribute === "function" && k.getAttribute("data-meru-stale") === "1"))) {
            return k;
          }
        }
        return null;
      },

      hasStale() {
        return Boolean(this.getStaleEl());
      },

      readStaleOpacity() {
        const staleEl = this.getStaleEl();
        if (!staleEl) return 1;
        if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
          try {
            const raw = window.getComputedStyle(staleEl).opacity;
            const parsed = Number.parseFloat(raw);
            if (Number.isFinite(parsed) && parsed > 0 && parsed <= 1) {
              return parsed;
            }
          } catch {
            // ignore in fake DOM
          }
        }
        return 1;
      },

      freeze() {
        if (!slotEl) return null;
        const existing = this.getStaleEl();
        if (existing) return existing;

        const kids = Array.from(slotEl.children || slotEl.childNodes || []);
        const contentKids = kids.filter((k) => {
          if (!k) return false;
          const ui = (k.dataset && k.dataset.ui) || (typeof k.getAttribute === "function" ? k.getAttribute("data-ui") : "") || "";
          const isLoadingMarker =
            (k.dataset && k.dataset.meruSlotLoading === "1") ||
            ui === "realm-entries-loading" ||
            ui === "realm-search-loading" ||
            ui === "object-stream-loading" ||
            ui === "object-search-loading" ||
            ui === "actor-history-loading" ||
            ui === "realm-entries-error" ||
            ui === "realm-search-error" ||
            ui === "object-stream-error" ||
            ui === "object-search-error" ||
            ui === "actor-history-error";
          return !isLoadingMarker;
        });
        if (contentKids.length === 0) {
          if (this._onRelease) registry.add(ctrl);
          return null;
        }

        let liveOpacity = 1;
        if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
          for (const child of contentKids) {
            try {
              const raw = window.getComputedStyle(child).opacity;
              const parsed = Number.parseFloat(raw);
              if (Number.isFinite(parsed) && parsed > 0 && parsed < liveOpacity) {
                liveOpacity = parsed;
              }
            } catch {
              // ignore in fake DOM
            }
          }
        }
        liveOpacity = Math.max(0.45, Math.min(1, liveOpacity));

        if (slotEl.classList) slotEl.classList.add("meru-slot-host");
        const staleWrap = document.createElement("div");
        staleWrap.className = "meru-slot-stale";
        staleWrap.dataset.meruStale = "1";
        staleWrap.inert = true;
        if (liveOpacity < 0.99 && staleWrap.style && typeof staleWrap.style.setProperty === "function") {
          staleWrap.style.setProperty("--meru-stale-start", String(Number(liveOpacity.toFixed(3))));
        }
        if (typeof staleWrap.setAttribute === "function") {
          staleWrap.setAttribute("inert", "");
          staleWrap.setAttribute("aria-hidden", "true");
        }
        for (const child of contentKids) {
          if (typeof slotEl.removeChild === "function" && child.parentNode === slotEl) {
            slotEl.removeChild(child);
          }
          const frozenNode = typeof child.cloneNode === "function" ? child.cloneNode(true) : child;
          sanitizeStaleSubtree(frozenNode);
          staleWrap.appendChild(frozenNode);
        }
        slotEl.appendChild(staleWrap);
        registry.add(ctrl);
        return staleWrap;
      },

      showLoading(loadingEl) {
        if (!slotEl || !loadingEl) return;
        const staleEl = this.getStaleEl();
        const kids = Array.from(slotEl.children || slotEl.childNodes || []);
        for (const k of kids) {
          if (k !== staleEl && typeof slotEl.removeChild === "function") {
            slotEl.removeChild(k);
          }
        }
        loadingEl.dataset.meruSlotLoading = "1";
        if (staleEl && loadingEl.classList) {
          loadingEl.classList.add("meru-slot-loading-overlay");
        }
        slotEl.appendChild(loadingEl);
        registry.add(ctrl);
      },

      commit(nodes, commitOpts = {}) {
        pruneDisconnected();
        if (!slotEl) return null;
        const mode = commitOpts.mode || "silent"; // "replace" | "append" | "silent"
        const scrollEl = commitOpts.scrollEl || null;
        const fromOpacity = this.readStaleOpacity();
        const keepTop =
          commitOpts.prevScrollTop !== undefined && commitOpts.prevScrollTop !== null
            ? commitOpts.prevScrollTop
            : (scrollEl ? scrollEl.scrollTop : null);

        // Step 1-2: Mount rows + pagination footer while minHeight hold is STILL active
        clearEl(slotEl);
        const listNodes = Array.isArray(nodes) ? nodes.filter(Boolean) : (nodes ? [nodes] : []);
        for (const n of listNodes) {
          slotEl.appendChild(n);
        }

        // Step 3: Remove from active registry, release height/busy hold & strip residual enter classes
        registry.delete(ctrl);
        if (this._onRelease) {
          this._onRelease();
        }
        const target = commitOpts.enterTarget || listNodes[0] || null;
        if (slotEl.classList) {
          slotEl.classList.remove("meru-panel-enter");
          slotEl.classList.remove("meru-slot-enter");
        }
        if (target && target.classList) {
          target.classList.remove("meru-panel-enter");
          target.classList.remove("meru-slot-enter");
        }

        // Step 4: Align or restore scroll on untransformed geometry BEFORE any enter class
        if (mode === "replace" && scrollEl) {
          if (
            typeof slotEl.getBoundingClientRect === "function" &&
            typeof scrollEl.getBoundingClientRect === "function"
          ) {
            const slotTop = slotEl.getBoundingClientRect().top;
            const vpTop = scrollEl.getBoundingClientRect().top;
            if (slotTop < vpTop) {
              scrollEl.scrollTop = Math.max(0, scrollEl.scrollTop + (slotTop - vpTop));
            }
          }
        } else if (scrollEl && keepTop !== null && (mode === "append" || commitOpts.prevScrollTop !== undefined)) {
          scrollEl.scrollTop = keepTop;
        }

        // Step 5: Apply enter animation LAST (replace only)
        if (mode === "replace" && target) {
          applySlotEnter(target, fromOpacity);
        }
        return target;
      },

      clearImmediate() {
        registry.delete(ctrl);
        if (!slotEl) return;
        const staleEl = this.getStaleEl();
        if (staleEl && typeof slotEl.removeChild === "function" && staleEl.parentNode === slotEl) {
          slotEl.removeChild(staleEl);
        }
        const kids = Array.from(slotEl.children || slotEl.childNodes || []);
        for (const k of kids) {
          if (k && k.dataset && k.dataset.meruSlotLoading === "1" && typeof slotEl.removeChild === "function") {
            slotEl.removeChild(k);
          }
        }
        if (this._onRelease) {
          this._onRelease();
        }
      },
    };

    if (slotEl) {
      slotEl._meruSmoothSlot = ctrl;
    }
    return ctrl;
  }

  return {
    create,
    failClosedAll,
    pruneDisconnected,
    isReducedMotion,
    readCssEnterCeiling,
    activeCount: () => registry.size,
  };
})();

function createSmoothSlotController(slotEl, config) {
  return SmoothSlots.create(slotEl, config);
}

function advanceNavEpoch() {
  state.navEpoch += 1;
  if (typeof SmoothSlots !== "undefined" && SmoothSlots) {
    SmoothSlots.failClosedAll();
  }
  if (typeof invalidateAttachmentPreview === "function") {
    invalidateAttachmentPreview();
  }
  stopWorkspaceNavProgress();
  return state.navEpoch;
}

function clearActiveEntrance() {
  if (activeEntranceTimer) {
    clearTimeout(activeEntranceTimer);
    activeEntranceTimer = null;
  }
  activeEntranceEl = null;
}

function cancelActiveTabInkAnim(rootEl = typeof document !== "undefined" ? document : null) {
  if (activeTabInkAnim) {
    try {
      activeTabInkAnim.cancel();
    } catch {
      // ignore cancel errors
    }
    activeTabInkAnim = null;
  }
  const ink = rootEl ? rootEl.querySelector('.tab-bar [data-ui="tab-ink"]') : null;
  if (ink && typeof ink.getAnimations === "function") {
    try {
      for (const a of ink.getAnimations()) {
        try { a.cancel(); } catch {}
      }
    } catch {
      // ignore mock DOM
    }
  }
}

function prefersReducedMotion() {
  return Boolean(
    typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
}

function renderWithNav(nav) {
  pendingNav = nav || null;
  render();
}

let workspaceNavProgressToken = 0;

function startWorkspaceNavProgress() {
  const token = ++workspaceNavProgressToken;
  if (workspaceNavProgressTimer) {
    clearTimeout(workspaceNavProgressTimer);
    workspaceNavProgressTimer = null;
  }
  workspaceNavProgressTimer = setTimeout(() => {
    workspaceNavProgressTimer = null;
    if (token !== workspaceNavProgressToken) return;
    state.navProgressActive = true;
    const bar = document.querySelector('[data-ui="workspace-nav-progress"]');
    if (bar) bar.classList.add("is-loading");
  }, 140);
  return token;
}

function stopWorkspaceNavProgress(token) {
  if (token !== undefined && token !== null && token !== workspaceNavProgressToken) {
    return;
  }
  workspaceNavProgressToken += 1;
  if (workspaceNavProgressTimer) {
    clearTimeout(workspaceNavProgressTimer);
    workspaceNavProgressTimer = null;
  }
  state.navProgressActive = false;
  const bar = document.querySelector('[data-ui="workspace-nav-progress"]');
  if (bar) bar.classList.remove("is-loading");
}

function isTabInkAnimationRunning() {
  return Boolean(activeTabInkAnim && activeTabInkAnim.playState === "running");
}

function flushDeferredRenderIfIdle() {
  if (!deferredRenderPending) return;
  if ((activeEntranceEl && activeEntranceEl.isConnected) || isTabInkAnimationRunning()) {
    return;
  }
  deferredRenderPending = false;
  render();
}

function captureActiveTabInkTransform() {
  if (!activeTabInkAnim) return null;
  let captured = null;
  try {
    const existingInk = document.querySelector('.tab-bar [data-ui="tab-ink"]');
    if (existingInk && typeof getComputedStyle === "function" && typeof DOMMatrix !== "undefined") {
      const tf = getComputedStyle(existingInk).transform;
      if (tf && tf !== "none") {
        const m = new DOMMatrix(tf);
        if (Number.isFinite(m.m41) && Number.isFinite(m.m11) && m.m11 > 0) {
          captured = {
            realmPath: tabInkMemory.realmPath,
            left: m.m41,
            width: m.m11,
          };
        }
      }
    }
  } catch {
    // ignore DOMMatrix/computed style errors in mock DOM
  }
  try {
    activeTabInkAnim.cancel();
  } catch {
    // ignore cancel errors
  }
  activeTabInkAnim = null;
  return captured;
}

function computeElasticTabInkKeyframes(fromLeft, fromWidth, toLeft, toWidth) {
  const fL = Number.isFinite(Number(fromLeft)) ? Number(fromLeft) : 0;
  const fW = Math.max(1, Number(fromWidth) || 1);
  const tL = Math.max(0, Number(toLeft) || 0);
  const tW = Math.max(1, Number(toWidth) || 1);
  const fR = fL + fW;
  const tR = tL + tW;
  const movingRight = tL >= fL;
  const travel = Math.abs(tL - fL);
  const overshoot = Math.min(4, Math.max(2, Math.round(travel * 0.035)));

  if (movingRight) {
    const stretchLeft = fL + (tL - fL) * 0.12;
    const stretchWidth = Math.max(tW, (tR + 2) - stretchLeft);
    const overLeft = tL + overshoot;
    const overWidth = Math.max(10, tW - Math.min(3, overshoot * 0.75));
    return [
      {
        transform: "translateX(" + fL + "px) scaleX(" + fW + ")",
        offset: 0,
      },
      {
        transform: "translateX(" + stretchLeft.toFixed(2) + "px) scaleX(" + stretchWidth.toFixed(2) + ")",
        offset: 0.38,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
      {
        transform: "translateX(" + overLeft.toFixed(2) + "px) scaleX(" + overWidth.toFixed(2) + ")",
        offset: 0.76,
        easing: "cubic-bezier(0.16, 1, 0.3, 1)",
      },
      {
        transform: "translateX(" + tL + "px) scaleX(" + tW + ")",
        offset: 1,
        easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      },
    ];
  }

  const stretchLeft = tL - 2;
  const stretchRight = fR - (fR - tR) * 0.12;
  const stretchWidth = Math.max(tW, stretchRight - stretchLeft);
  const overLeft = tL - overshoot;
  const overWidth = Math.max(10, tW - Math.min(3, overshoot * 0.75));
  return [
    {
      transform: "translateX(" + fL + "px) scaleX(" + fW + ")",
      offset: 0,
    },
    {
      transform: "translateX(" + stretchLeft.toFixed(2) + "px) scaleX(" + stretchWidth.toFixed(2) + ")",
      offset: 0.38,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    },
    {
      transform: "translateX(" + overLeft.toFixed(2) + "px) scaleX(" + overWidth.toFixed(2) + ")",
      offset: 0.76,
      easing: "cubic-bezier(0.16, 1, 0.3, 1)",
    },
    {
      transform: "translateX(" + tL + "px) scaleX(" + tW + ")",
      offset: 1,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    },
  ];
}

function snapTabInkBarSilently(rootEl = document) {
  cancelActiveTabInkAnim(rootEl);
  const tabs = rootEl ? rootEl.querySelector(".tab-bar") : null;
  if (!tabs) return;
  const ink = tabs.querySelector('[data-ui="tab-ink"]');
  const activeBtn = tabs.querySelector(".tab-btn.active");
  if (!ink || !activeBtn) return;
  const w = activeBtn.offsetWidth || 0;
  if (w <= 0) return;
  const l = activeBtn.offsetLeft || 0;
  tabs.classList.add("has-ink");
  ink.style.transform = "translateX(" + l + "px) scaleX(" + w + ")";
}

function syncTabInkBar(shellEl, nav, interruptedFrom) {
  const tabs = shellEl ? shellEl.querySelector(".tab-bar") : null;
  if (!tabs) return;
  const ink = tabs.querySelector('[data-ui="tab-ink"]');
  const activeBtn = tabs.querySelector(".tab-btn.active");
  if (!ink || !activeBtn) return;

  const targetW = activeBtn.offsetWidth || 0;
  const targetL = activeBtn.offsetLeft || 0;
  const prevRealm = tabInkMemory.realmPath;
  const prevTabId = tabInkMemory.tabId;
  tabInkMemory = { realmPath: state.activeRealmPath, tabId: state.activeTab };

  if (targetW <= 0) {
    return;
  }

  tabs.classList.add("has-ink");
  ink.style.transform = "translateX(" + targetL + "px) scaleX(" + targetW + ")";

  const shouldAnimate = Boolean(
    !prefersReducedMotion() &&
      nav &&
      nav.kind === "tab" &&
      prevRealm === state.activeRealmPath &&
      prevTabId &&
      prevTabId !== state.activeTab &&
      typeof ink.animate === "function",
  );
  if (!shouldAnimate) return;

  let fromL = null;
  let fromW = null;
  if (
    interruptedFrom &&
    interruptedFrom.realmPath === state.activeRealmPath &&
    interruptedFrom.width > 0
  ) {
    fromL = interruptedFrom.left;
    fromW = interruptedFrom.width;
  } else {
    const prevBtn = tabs.querySelector('.tab-btn[data-tab="' + CSS.escape(prevTabId) + '"]');
    if (prevBtn && (prevBtn.offsetWidth || 0) > 0) {
      fromL = prevBtn.offsetLeft || 0;
      fromW = prevBtn.offsetWidth || 0;
    }
  }

  if (fromL === null || fromW === null || (fromL === targetL && fromW === targetW)) {
    return;
  }

  const keyframes = computeElasticTabInkKeyframes(fromL, fromW, targetL, targetW);
  const anim = ink.animate(keyframes, {
    duration: 380,
    fill: "none",
  });
  activeTabInkAnim = anim;
  const clearRef = () => {
    if (activeTabInkAnim === anim) {
      activeTabInkAnim = null;
      flushDeferredRenderIfIdle();
    }
  };
  if (anim && typeof anim.addEventListener === "function") {
    anim.addEventListener("finish", clearRef, { once: true });
    anim.addEventListener("cancel", clearRef, { once: true });
  }
}

let lastActiveRealmFadePath = null;
function syncRealmActiveFade(shellEl) {
  const realmList = shellEl ? shellEl.querySelector(".sidebar-realm-list") : null;
  if (!realmList) return;
  const activeRow = realmList.querySelector(".realm-row.active");
  const curPath = activeRow ? state.activeRealmPath : null;
  if (
    activeRow &&
    !prefersReducedMotion() &&
    lastActiveRealmFadePath &&
    curPath &&
    lastActiveRealmFadePath !== curPath
  ) {
    activeRow.classList.remove("is-realm-fade-in");
    void activeRow.offsetWidth;
    activeRow.classList.add("is-realm-fade-in");
  }
  lastActiveRealmFadePath = curPath;
}

function applyWorkspaceNavTransition(shellEl, nav) {
  if (!shellEl || !nav || prefersReducedMotion()) return;
  let target = null;
  let cls = null;
  if (nav.kind === "tab") {
    const scroll = shellEl.querySelector(".workspace-scroll");
    target = scroll ? scroll.firstElementChild : null;
    cls = nav.dir < 0 ? "meru-tab-enter-left" : "meru-tab-enter-right";
  } else if (nav.kind === "reader-enter") {
    target = shellEl.querySelector(".reader-canvas");
    cls = "meru-view-enter";
  } else if (nav.kind === "object-enter") {
    target = shellEl.querySelector(".object-page-canvas");
    cls = "meru-view-enter";
  } else if (nav.kind === "actor-enter") {
    target = shellEl.querySelector(".actor-page-canvas");
    cls = "meru-view-enter";
  } else if (nav.kind === "view-enter") {
    target =
      shellEl.querySelector(".canvas-search-body") ||
      shellEl.querySelector(".workspace-scroll")?.firstElementChild ||
      null;
    cls = "meru-view-enter";
  } else if (nav.kind === "reader-exit") {
    target =
      shellEl.querySelector(".actor-page-canvas") ||
      shellEl.querySelector(".object-page-canvas") ||
      shellEl.querySelector(".workspace-scroll")?.firstElementChild ||
      null;
    cls = "meru-view-fade";
  }
  if (!target || !cls) return;
  clearActiveEntrance();
  activeEntranceEl = target;
  target.classList.add(cls);
  let finished = false;
  const finishEntrance = () => {
    if (finished) return;
    finished = true;
    target.classList.remove(cls);
    if (activeEntranceEl === target) {
      clearActiveEntrance();
      flushDeferredRenderIfIdle();
    }
  };
  target.addEventListener(
    "animationend",
    (ev) => {
      if (ev && ev.target !== target) return;
      finishEntrance();
    },
  );
  activeEntranceTimer = setTimeout(finishEntrance, 260);
}

function presencePaneClassName() {
  const effectiveCollapsed = Boolean(state.presenceCollapsed && !state.presenceDrawerOpen);
  return (
    "presence-pane" +
    (effectiveCollapsed ? " collapsed" : "") +
    (state.presenceDrawerOpen ? " is-drawer" : "")
  );
}

function isPresencePaneHovered() {
  if (state.presenceDrawerOpen) return false;
  if (typeof document !== "undefined") {
    const pane = document.querySelector('[data-ui="presence-pane"]');
    if (pane && typeof pane.matches === "function") {
      try {
        return pane.matches(":hover");
      } catch {
        // fall through to cached flag
      }
    }
  }
  return Boolean(state.presenceHovered);
}

function syncPresenceDrawerSiblingInert(sidebarBodyEl) {
  if (!sidebarBodyEl) return;
  const open = Boolean(state.presenceDrawerOpen);
  const realmScroll = sidebarBodyEl.querySelector(".sidebar-scroll");
  if (realmScroll) {
    realmScroll.inert = open;
    realmScroll.setAttribute("aria-hidden", String(open));
  }
  const unfiledBar = sidebarBodyEl.querySelector(".sidebar-unfiled-bar");
  if (unfiledBar) {
    unfiledBar.inert = open;
    unfiledBar.setAttribute("aria-hidden", String(open));
  }
}

function ensurePresenceDrawerSpacer(sidebarBodyEl, paneEl, heightPx) {
  if (!sidebarBodyEl || !paneEl) return null;
  let spacer = sidebarBodyEl.querySelector('[data-ui="presence-drawer-spacer"]');
  if (!spacer) {
    spacer = document.createElement("div");
    spacer.className = "presence-drawer-spacer";
    spacer.dataset.ui = "presence-drawer-spacer";
    spacer.setAttribute("aria-hidden", "true");
    sidebarBodyEl.insertBefore(spacer, paneEl);
  }
  const safeH = Math.max(36, Math.round(Number(heightPx) || 36));
  spacer.style.height = safeH + "px";
  return spacer;
}

function removePresenceDrawerSpacer(sidebarBodyEl) {
  if (!sidebarBodyEl) return;
  const spacer = sidebarBodyEl.querySelector('[data-ui="presence-drawer-spacer"]');
  if (spacer && typeof spacer.remove === "function") spacer.remove();
}

function togglePresenceDrawer(forceOpen = null, opts = {}) {
  const nextOpen = typeof forceOpen === "boolean" ? forceOpen : !state.presenceDrawerOpen;
  if (nextOpen === state.presenceDrawerOpen) return;

  if (activePresenceDrawerAnim) {
    try {
      activePresenceDrawerAnim.cancel();
    } catch {
      // ignore cancel errors
    }
    activePresenceDrawerAnim = null;
  }

  closePopover();
  const pane = typeof document !== "undefined" ? document.querySelector('[data-ui="presence-pane"]') : null;
  const sidebarBody = pane ? pane.closest('[data-ui="sidebar-body"]') : null;

  if (!pane || !sidebarBody) {
    if (nextOpen) {
      if (state.presenceCollapsed) {
        state.presenceDrawerRestoreCollapsed = true;
        state.presenceCollapsed = false;
      }
      state.presenceDrawerOpen = true;
      state.presenceDrawerSpacerHeight = 36;
    } else {
      state.presenceDrawerOpen = false;
      if (state.presenceDrawerRestoreCollapsed) {
        state.presenceCollapsed = true;
        state.presenceDrawerRestoreCollapsed = false;
      }
      state.presenceDrawerSpacerHeight = 0;
    }
    updatePresencePanel();
    return;
  }

  const reduced = Boolean(opts.immediate) || prefersReducedMotion() || typeof pane.animate !== "function";
  const realmScroll = sidebarBody.querySelector(".sidebar-scroll");
  const savedRealmScrollTop = realmScroll ? realmScroll.scrollTop : 0;

  if (nextOpen) {
    const beforeRect = pane.getBoundingClientRect();
    let marginTop = 0;
    try {
      if (typeof getComputedStyle === "function") {
        marginTop = parseFloat(getComputedStyle(pane).marginTop) || 0;
      }
    } catch {
      marginTop = 0;
    }
    const restHeight = Math.max(
      36,
      Math.round((beforeRect.height || (state.presenceCollapsed ? 36 : 180)) + marginTop),
    );
    if (state.presenceCollapsed) {
      state.presenceDrawerRestoreCollapsed = true;
      state.presenceCollapsed = false;
    } else {
      state.presenceDrawerRestoreCollapsed = false;
    }
    state.presenceDrawerOpen = true;
    state.presenceDrawerSpacerHeight = restHeight;

    ensurePresenceDrawerSpacer(sidebarBody, pane, restHeight);
    updatePresencePanel();
    syncPresenceDrawerSiblingInert(sidebarBody);
    if (realmScroll && savedRealmScrollTop > 0) {
      realmScroll.scrollTop = savedRealmScrollTop;
    }

    if (!reduced) {
      const afterRect = pane.getBoundingClientRect();
      const dy = Math.round(beforeRect.top - afterRect.top);
      if (Math.abs(dy) > 2) {
        pane.style.transformOrigin = "50% 100%";
        const anim = pane.animate(
          [
            { transform: "translateY(" + dy + "px) scaleX(0.94) scaleY(1.06)", offset: 0, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
            { transform: "translateY(-7px) scaleX(0.985) scaleY(1.025)", offset: 0.56, easing: "cubic-bezier(0.34, 1.4, 0.64, 1)" },
            { transform: "translateY(2.5px) scaleX(1.015) scaleY(0.985)", offset: 0.80, easing: "ease-out" },
            { transform: "translateY(0) scaleX(1) scaleY(1)", offset: 1 },
          ],
          {
            duration: 320,
            easing: "linear",
            fill: "none",
          },
        );
        activePresenceDrawerAnim = anim;
        const done = () => {
          if (activePresenceDrawerAnim === anim) activePresenceDrawerAnim = null;
        };
        anim.addEventListener("finish", done, { once: true });
        anim.addEventListener("cancel", done, { once: true });
      }
    }
    if (state.pendingPulsePatch) {
      const pending = state.pendingPulsePatch;
      applyPulsePayload(pending, false);
      updatePresencePanel();
    }
    return;
  }

  // Closing drawer: smoothly slide back down to resting top before dropping absolute overlay
  const openRect = pane.getBoundingClientRect();
  const restoreCollapsed = Boolean(state.presenceDrawerRestoreCollapsed);
  state.presenceDrawerOpen = false;
  state.presenceDrawerRestoreCollapsed = false;
  if (restoreCollapsed) {
    state.presenceCollapsed = true;
  }

  if (reduced) {
    state.presenceDrawerSpacerHeight = 0;
    removePresenceDrawerSpacer(sidebarBody);
    syncPresenceDrawerSiblingInert(sidebarBody);
    updatePresencePanel();
    if (realmScroll && savedRealmScrollTop > 0) {
      realmScroll.scrollTop = savedRealmScrollTop;
    }
    return;
  }

  // Temporarily measure resting position in the same frame before painting
  removePresenceDrawerSpacer(sidebarBody);
  pane.className = presencePaneClassName();
  const targetRect = pane.getBoundingClientRect();
  let targetMarginTop = 0;
  try {
    if (typeof getComputedStyle === "function") {
      targetMarginTop = parseFloat(getComputedStyle(pane).marginTop) || 0;
    }
  } catch {
    targetMarginTop = 0;
  }
  const dy = Math.round(targetRect.top - openRect.top);

  if (Math.abs(dy) <= 2) {
    state.presenceDrawerSpacerHeight = 0;
    syncPresenceDrawerSiblingInert(sidebarBody);
    updatePresencePanel();
    if (realmScroll && savedRealmScrollTop > 0) {
      realmScroll.scrollTop = savedRealmScrollTop;
    }
    return;
  }

  ensurePresenceDrawerSpacer(
    sidebarBody,
    pane,
    Math.max(36, Math.round((targetRect.height || 36) + targetMarginTop)),
  );
  pane.classList.add("is-drawer");
  if (restoreCollapsed) {
    pane.classList.remove("collapsed");
  }
  if (realmScroll && savedRealmScrollTop > 0) {
    realmScroll.scrollTop = savedRealmScrollTop;
  }

  const finishClose = () => {
    state.presenceDrawerSpacerHeight = 0;
    removePresenceDrawerSpacer(sidebarBody);
    syncPresenceDrawerSiblingInert(sidebarBody);
    updatePresencePanel();
    if (realmScroll && savedRealmScrollTop > 0) {
      realmScroll.scrollTop = savedRealmScrollTop;
    }
    if (!reduced && typeof pane.animate === "function") {
      pane.style.transformOrigin = "50% 100%";
      pane.animate(
        [
          { transform: "scaleX(1.035) scaleY(0.91)", offset: 0, easing: "cubic-bezier(0.22, 1.35, 0.36, 1)" },
          { transform: "scaleX(0.988) scaleY(1.035)", offset: 0.55, easing: "ease-out" },
          { transform: "scaleX(1) scaleY(1)", offset: 1 },
        ],
        { duration: 170, easing: "linear", fill: "none" },
      );
    }
  };

  pane.style.transformOrigin = "50% 100%";
  const anim = pane.animate(
    [
      { transform: "translateY(0) scaleX(1) scaleY(1)", offset: 0, easing: "cubic-bezier(0.45, 0, 0.8, 0.25)" },
      { transform: "translateY(" + Math.round(dy * 0.58) + "px) scaleX(0.945) scaleY(1.06)", offset: 0.48, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      { transform: "translateY(" + (dy + 4) + "px) scaleX(1.02) scaleY(0.96)", offset: 0.86, easing: "ease-out" },
      { transform: "translateY(" + dy + "px) scaleX(1) scaleY(1)", offset: 1 },
    ],
    {
      duration: 240,
      easing: "linear",
      fill: "none",
    },
  );
  activePresenceDrawerAnim = anim;
  let settled = false;
  const onDone = () => {
    if (settled) return;
    settled = true;
    if (activePresenceDrawerAnim === anim) activePresenceDrawerAnim = null;
    if (!state.presenceDrawerOpen) {
      finishClose();
    }
  };
  anim.addEventListener("finish", onDone, { once: true });
  anim.addEventListener("cancel", onDone, { once: true });
}

/* ==================== URL as Single Source of Truth ==================== */

function isReservedShellPath(pathname) {
  return pathname === "/_meru/shell" || pathname === "/_meru/shell/";
}

function normalizeRealmPathname(rawPath) {
  if (!rawPath || rawPath === "/" || rawPath === "/index.html") return "/";
  const trimmed = rawPath.replace(/\/+$/, "");
  return trimmed.startsWith("/") ? trimmed : "/" + trimmed;
}

function parseUrlState() {
  const loc = window.location;
  const sp = new URLSearchParams(loc.search);
  const onShell = isReservedShellPath(loc.pathname);
  const realmPath = onShell
    ? normalizeRealmPathname(sp.get("realm") || "/")
    : normalizeRealmPathname(loc.pathname);
  const tab = normalizeTabParam(sp.get("tab") || "");
  const entryId = sp.get("entry") || null;
  const objectRef = sp.get("object") || null;
  const actorId = (sp.get("actor") || "").trim() || null;
  const rawView = sp.get("view") || "";
  const view = (rawView === "md" || rawView === "raw" || rawView === "html") ? rawView : null;
  const searchQuery = sp.get("q") || "";
  const rawSearchScope = sp.get("searchScope") || "all";
  const searchScope = (rawSearchScope === "realm" || rawSearchScope === "object") ? rawSearchScope : "all";
  const rawSearchKind = sp.get("searchKind") || "all";
  const searchKind = ["rule", "decision", "finding", "proposal"].includes(rawSearchKind)
    ? rawSearchKind
    : "all";
  const searchHistory = sp.get("searchHistory") === "1" || sp.get("searchHistory") === "true";
  const searchSeabed = sp.get("searchSeabed") === "1" || sp.get("searchSeabed") === "true";
  const entryDive = sp.get("entryDive") === "1" || sp.get("entryDive") === "true";
  return {
    realmPath,
    tab,
    entryId,
    objectRef,
    actorId,
    view,
    searchQuery,
    searchScope,
    searchKind,
    searchHistory,
    searchSeabed,
    entryDive,
  };
}

function buildUrlFromState() {
  const onShell = isReservedShellPath(window.location.pathname);
  const basePath = onShell ? "/_meru/shell" : (state.activeRealmPath || "/");
  const sp = new URLSearchParams();
  if (onShell && state.activeRealmPath && state.activeRealmPath !== "/") {
    sp.set("realm", state.activeRealmPath);
  }
  const activeObjRef =
    (state.canvasSearch?.active && state.canvasSearch.scope === "object"
      ? (state.canvasSearch.targetObjectRef || state.canvasSearch.scopedObjectRef || null)
      : null) ||
    state.selectedObject?.ref ||
    state.previousObject?.ref ||
    null;
  const activeActorId = !state.canvasSearch?.active && !activeObjRef && state.actorActivity?.actorId
    ? String(state.actorActivity.actorId).trim()
    : null;
  const defaultTab = state.activeRealmPath === "/inbox" ? "inbox" : "entries";
  if (!state.canvasSearch?.active) {
    if (!activeObjRef && !activeActorId && state.unfiledTriageOpen) {
      sp.set("tab", "unfiled");
    } else if (!activeObjRef && !activeActorId && state.activeTab && state.activeTab !== defaultTab) {
      sp.set("tab", state.activeTab);
    }
  }
  if (activeObjRef) {
    sp.set("object", activeObjRef);
  } else if (activeActorId) {
    sp.set("actor", activeActorId);
  }
  if (state.canvasSearch?.active && String(state.canvasSearch.q || "").trim()) {
    sp.set("q", String(state.canvasSearch.q || "").trim());
    const effScope = getEffectiveSearchScope(state.canvasSearch);
    if (effScope !== "all") {
      sp.set("searchScope", effScope);
    }
    if (state.canvasSearch.kind && state.canvasSearch.kind !== "all") {
      sp.set("searchKind", state.canvasSearch.kind);
    }
    if (state.canvasSearch.history) {
      sp.set("searchHistory", "1");
    }
    if (state.canvasSearch.seabed) {
      sp.set("searchSeabed", "1");
    }
  }
  if (state.openEntry?.id) {
    sp.set("entry", state.openEntry.id);
    if (state.openEntry.includeDescendantSeabed === true) {
      sp.set("entryDive", "1");
    }
    if (state.readerView && state.readerView !== "md") {
      sp.set("view", state.readerView);
    }
  }
  const qs = sp.toString();
  return qs ? (basePath + "?" + qs) : basePath;
}

function syncUrlFromState(replace = false) {
  try {
    const nextUrl = buildUrlFromState();
    const currentUrl = window.location.pathname + window.location.search;
    if (nextUrl === currentUrl) return;
    if (replace) {
      window.history.replaceState({ meru: true }, "", nextUrl);
    } else {
      window.history.pushState({ meru: true }, "", nextUrl);
    }
  } catch {
    // ignore history API errors in restricted contexts
  }
}

function getFilteredRealmEntries() {
  const base = state.realmEntries.filter((x) => !isRuleAsset(x));
  const q = state.entrySearchFilter.trim().toLowerCase();
  const activeKind = String(state.entryKindFilter || "all").toLowerCase();
  return base.filter((item) => {
    if (activeKind !== "all") {
      if (String(item.kind || "").toLowerCase() !== activeKind) return false;
    }
    if (q) {
      const hay = [item.title, item.snippet, item.body, item.authorId, item.authorDisplayName]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function getVisibleListEntries() {
  const searchStale = (s) => typeof isSearchServerStale === "function" && isSearchServerStale(s);
  if (state.canvasSearch?.active) {
    return searchStale(state.canvasSearch) ? [] : (state.canvasSearch.items || []);
  }
  if (state.selectedObject || state.previousObject) {
    const activeObjRef = state.selectedObject?.ref || state.previousObject?.ref || "";
    if (state.objectRevalidating) return [];
    if (state.objectStreamSearchQuery.trim()) {
      const objSearchStale =
        searchStale(state.objectStreamSearch) ||
        state.objectStreamSearch?.status === "error" ||
        (typeof isObjectStreamSearchStale === "function" &&
          isObjectStreamSearchStale(activeObjRef));
      return objSearchStale ? [] : (state.objectStreamSearch.items || []);
    }
    if (
      state.objectEntriesLoading ||
      state.objectEntriesError ||
      state.objectLoadError ||
      (state.objectEntriesLoadedKind !== undefined &&
        state.objectEntriesLoadedKind !== (state.objectEntryKindFilter || "all")) ||
      (state.objectEntriesLoadedRef &&
        activeObjRef &&
        state.objectEntriesLoadedRef !== activeObjRef)
    ) {
      return [];
    }
    return state.objectEntries || [];
  }
  if (state.actorActivity) {
    return getFilteredActorActivityItems();
  }
  if (state.unfiledTriageOpen) {
    return state.unfiledEntriesRealmPath === state.activeRealmPath
      ? (state.unfiledEntries || [])
      : [];
  }
  if (state.activeTab === "entries") {
    if (state.realmEntriesRevalidating) return [];
    if (state.entrySearchFilter.trim()) {
      const realmSearchStale =
        searchStale(state.realmSearch) ||
        state.realmSearch?.status === "error" ||
        (typeof isRealmSearchStale === "function" &&
          isRealmSearchStale(state.activeRealmPath));
      return realmSearchStale ? [] : (state.realmSearch.items || []);
    }
    if (
      state.realmEntriesLoading ||
      state.realmEntriesError ||
      (state.realmEntriesLoadedKind !== undefined &&
        state.realmEntriesLoadedKind !== (state.entryKindFilter || "all"))
    ) {
      return [];
    }
    return getFilteredRealmEntries();
  }
  if (state.activeTab === "rules") {
    return state.brief?.middleMind?.rules?.items || [];
  }
  if (state.activeTab === "inbox") {
    return state.inboxEntries || [];
  }
  return [];
}

function isPulseServerStale() {
  return state.pulseSyncedChangeGen !== state.serverChangeGen;
}

function applyPulsePayload(pulseRes, deferIfHovered = false, syncedGen = undefined, appliedRefreshSeq = undefined) {
  if (!pulseRes || !Array.isArray(pulseRes.pulses)) return { deferred: false, revokedOrShrank: false };
  if (typeof syncedGen === "number") {
    state.pulseSyncedChangeGen = syncedGen;
  }
  const incomingById = new Map();
  for (const p of pulseRes.pulses) {
    if (p && p.sessionId) incomingById.set(p.sessionId, p);
  }
  state.latestAuthoritativePulseById = incomingById;
  state.pulseApplySeq = (state.pulseApplySeq || 0) + 1;
  if (
    typeof appliedRefreshSeq === "number" &&
    appliedRefreshSeq > (state.pulseAppliedRefreshSeq || 0)
  ) {
    state.pulseAppliedRefreshSeq = appliedRefreshSeq;
  }
  const hovered = typeof isPresencePaneHovered === "function"
    ? isPresencePaneHovered()
    : Boolean(state.presenceHovered);
  if (deferIfHovered && (hovered || Boolean(state.popover))) {
    state.pendingPulsePatch = pulseRes;
    const nowMs = Date.now();
    recomputePulseFreshness(pulseRes.pulses, nowMs);
    if (Array.isArray(pulseRes.inFlight)) {
      for (const w of pulseRes.inFlight) {
        recomputePulseFreshness(w?.participants, nowMs);
      }
    }

    const trailSig = (ti) => [
      ti?.realmId || "",
      ti?.at || "",
      ti?.kind || "",
      ti?.targetRef || "",
      ti?.summary || "",
    ].join("\0");
    const didPulseShrinkOrRedact = (prev, next) => {
      if (!prev || !next) return false;
      if (prev.cursor && !next.cursor) return true;
      if (prev.cursor?.targetRef && !next.cursor?.targetRef) return true;
      if (prev.lastWrite && !next.lastWrite) return true;
      if (
        prev.lastWrite &&
        next.lastWrite &&
        prev.lastWrite.at === next.lastWrite.at &&
        (prev.lastWrite.summary !== next.lastWrite.summary ||
          prev.lastWrite.targetRef !== next.lastWrite.targetRef ||
          prev.lastWrite.realmId !== next.lastWrite.realmId)
      ) {
        return true;
      }
      if (prev.note && !next.note) return true;
      if (prev.activity && !next.activity) return true;
      if (prev.online && !next.online) return true;
      if (prev.heartbeat && !next.heartbeat) return true;
      const prevKeys = Array.isArray(prev.keys) ? prev.keys : [];
      const nextKeySet = new Set(Array.isArray(next.keys) ? next.keys : []);
      if (prevKeys.some((k) => !nextKeySet.has(k))) return true;
      const prevFocus = Array.isArray(prev.focus) ? prev.focus : [];
      const nextFocusSet = new Set(Array.isArray(next.focus) ? next.focus : []);
      if (prevFocus.some((f) => !nextFocusSet.has(f))) return true;
      const prevTrail = Array.isArray(prev.trail) ? prev.trail : [];
      const nextTrail = Array.isArray(next.trail) ? next.trail : [];
      if (nextTrail.length < prevTrail.length) return true;
      if (prevTrail.length > 0) {
        const nextTrailSet = new Set(nextTrail.map(trailSig));
        const oldestNextAt = nextTrail[nextTrail.length - 1]?.at || "";
        for (const item of prevTrail) {
          const itemAt = item?.at || "";
          if (itemAt >= oldestNextAt && !nextTrailSet.has(trailSig(item))) {
            return true;
          }
        }
      }
      return false;
    };

    // Never hold back removals or redactions while hovered/popover-open: preserve existing row
    // order while immediately dropping vanished sessions and applying shrinkage in place.
    const prevPulses = Array.isArray(state.pulses) ? state.pulses : [];
    const nextPulses = [];
    let revokedOrShrank = false;
    let selfUpdated = false;
    let selfFoundInExisting = false;

    for (const existing of prevPulses) {
      if (!existing || !existing.sessionId) continue;
      const incoming = incomingById.get(existing.sessionId);
      if (!incoming) {
        revokedOrShrank = true;
        continue;
      }
      if (state.selfPulseSessionId && existing.sessionId === state.selfPulseSessionId) {
        selfFoundInExisting = true;
        selfUpdated = true;
        if (didPulseShrinkOrRedact(existing, incoming)) {
          revokedOrShrank = true;
        }
        nextPulses.push(incoming);
      } else if (didPulseShrinkOrRedact(existing, incoming)) {
        revokedOrShrank = true;
        nextPulses.push(incoming);
      } else {
        nextPulses.push(existing);
      }
    }
    if (state.selfPulseSessionId && !selfFoundInExisting) {
      const selfEntry = incomingById.get(state.selfPulseSessionId);
      if (selfEntry) {
        nextPulses.unshift(selfEntry);
        selfUpdated = true;
      }
    }
    if (revokedOrShrank || selfUpdated) {
      state.pulses = nextPulses;
    }

    const nextById = new Map();
    for (const p of nextPulses) {
      if (p && p.sessionId) nextById.set(p.sessionId, p);
    }

    if (typeof reconcileSelectedObjectActivePeers === "function") {
      if (reconcileSelectedObjectActivePeers(incomingById)) {
        revokedOrShrank = true;
      }
    }

    if (Array.isArray(state.inFlight) && state.inFlight.length > 0) {
      const incomingInFlightByKey = new Map();
      if (Array.isArray(pulseRes.inFlight)) {
        for (const w of pulseRes.inFlight) {
          if (w && w.key) incomingInFlightByKey.set(w.key, w);
        }
      }
      const nextInFlight = [];
      let inFlightChanged = false;
      for (const w of state.inFlight) {
        if (!w || !w.key) continue;
        const incomingW = incomingInFlightByKey.get(w.key);
        if (!incomingW) {
          inFlightChanged = true;
          revokedOrShrank = true;
          continue;
        }
        const prevParticipants = Array.isArray(w.participants) ? w.participants : [];
        const incomingParticipantsById = new Map();
        if (Array.isArray(incomingW.participants)) {
          for (const p of incomingW.participants) {
            if (p && p.sessionId) incomingParticipantsById.set(p.sessionId, p);
          }
        }
        let groupChanged = false;
        const nextParticipants = [];
        for (const p of prevParticipants) {
          if (!p || !p.sessionId) continue;
          const incP = incomingParticipantsById.get(p.sessionId);
          if (!incP || !nextById.has(p.sessionId)) {
            groupChanged = true;
            inFlightChanged = true;
            revokedOrShrank = true;
            continue;
          }
          if (didPulseShrinkOrRedact(p, incP)) {
            groupChanged = true;
            inFlightChanged = true;
            revokedOrShrank = true;
            nextParticipants.push(incP);
          } else {
            nextParticipants.push(p);
          }
        }
        if (prevParticipants.length > 0 && nextParticipants.length === 0) {
          inFlightChanged = true;
          revokedOrShrank = true;
          continue;
        }
        if (groupChanged) {
          nextInFlight.push({ ...incomingW, participants: nextParticipants });
        } else {
          nextInFlight.push(w);
        }
      }
      if (inFlightChanged) {
        state.inFlight = nextInFlight;
      }
    }

    let closedAndFlushed = false;
    if (revokedOrShrank && state.popover) {
      if (state.popover.kind === "member-card" || state.popover.kind === "member-menu") {
        const targetSessionId = state.popover.pulse?.sessionId || null;
        const targetActorId = state.popover.group?.actorId || state.popover.pulse?.actorId || null;
        if (targetActorId || targetSessionId) {
          const targetActorLower = targetActorId ? String(targetActorId).toLowerCase() : "";
          const actorSessions = targetActorLower
            ? nextPulses.filter((p) => String(p.actorId || "").toLowerCase() === targetActorLower)
            : (targetSessionId && nextById.has(targetSessionId) ? [nextById.get(targetSessionId)] : []);
          const singleSessionVanished = Boolean(
            state.popover.singleSession && targetSessionId && !nextById.has(targetSessionId),
          );
          if (singleSessionVanished || actorSessions.length === 0) {
            if (typeof closePopover === "function") {
              closePopover();
              closedAndFlushed = state.pendingPulsePatch === null;
            }
          } else {
            const freshGroup = typeof groupPulsesByActor === "function"
              ? (groupPulsesByActor(actorSessions)[0] || null)
              : {
                  actorId: actorSessions[0].actorId,
                  actorDisplayName: actorSessions[0].actorDisplayName || null,
                  actorKind: actorSessions[0].actorKind || "agent",
                  online: actorSessions.some((s) => Boolean(s.online)),
                  active: actorSessions.some((s) => Boolean(s.active)),
                  sessions: actorSessions,
                };
            if (freshGroup) {
              state.popover.group = freshGroup;
              state.popover.pulse =
                (targetSessionId && nextById.get(targetSessionId)) ||
                freshGroup.sessions[0] ||
                null;
              if (typeof renderPopoverLayer === "function") {
                renderPopoverLayer(true);
              }
            }
          }
        }
      } else if (state.popover.kind === "work-card" && state.popover.work?.key) {
        const freshWork = (state.inFlight || []).find((w) => w && w.key === state.popover.work.key) || null;
        if (!freshWork) {
          if (typeof closePopover === "function") {
            closePopover();
            closedAndFlushed = state.pendingPulsePatch === null;
          }
        } else {
          state.popover.work = freshWork;
          if (typeof renderPopoverLayer === "function") {
            renderPopoverLayer(true);
          }
        }
      }
    }

    if (revokedOrShrank) {
      if (!closedAndFlushed && typeof updatePresencePanel === "function") {
        updatePresencePanel();
      }
      if (typeof updateActorLiveSectionInPlace === "function") {
        updateActorLiveSectionInPlace();
      }
      if (typeof updateContextualPeerViewsInPlace === "function") {
        updateContextualPeerViewsInPlace();
      }
    } else if (selfUpdated) {
      if (typeof updateActorLiveSectionInPlace === "function" && state.actorActivity && !state.openEntry) {
        updateActorLiveSectionInPlace();
      }
      if (typeof updateContextualPeerViewsInPlace === "function") {
        updateContextualPeerViewsInPlace();
      }
    }
    return { deferred: true, revokedOrShrank };
  }
  state.pendingPulsePatch = null;
  state.pulses = pulseRes.pulses;
  state.inFlight = Array.isArray(pulseRes.inFlight) ? pulseRes.inFlight : [];
  state.unkeyedCount = typeof pulseRes.unkeyedCount === "number" ? pulseRes.unkeyedCount : 0;
  recomputeLocalPulseFreshness(Date.now());
  if (typeof reconcileSelectedObjectActivePeers === "function") {
    reconcileSelectedObjectActivePeers();
  }
  if (!state.presenceModeInitialized && !state.presenceModeUserSet) {
    state.presenceMode = state.inFlight.length > 0 ? "in-flight" : "people";
    state.presenceModeInitialized = true;
  }
  if (typeof updateContextualPeerViewsInPlace === "function") {
    updateContextualPeerViewsInPlace();
  }
  return { deferred: false, revokedOrShrank: false };
}

/* ==================== Data Loading ==================== */

async function loadRealmEntries(realmPath, reset = true, opts = {}) {
  const reqRealm = realmPath;
  const reqToken = ++state.entriesReqSeq;
  const startNavEpoch = state.navEpoch;
  const startServerGen = state.serverChangeGen;
  if (reset) {
    state.realmEntriesLoadMoreSeq = (state.realmEntriesLoadMoreSeq || 0) + 1;
    state.realmEntriesLoadingMore = false;
  }
  const targetKind = state.entryKindFilter || "all";
  const targetHistory = Boolean(state.showLedgerHistory);
  const apiKind = targetKind !== "all" ? targetKind : undefined;
  const isStaleReq = () =>
    state.activeRealmPath !== reqRealm ||
    reqToken !== state.entriesReqSeq ||
    state.navEpoch !== startNavEpoch ||
    state.serverChangeGen !== startServerGen ||
    (state.entryKindFilter || "all") !== targetKind ||
    Boolean(state.showLedgerHistory) !== targetHistory;
  if (reset && opts.preserveLoadedCount) {
    const targetCount = Math.max(25, state.realmEntriesDesiredCount || 25, state.realmEntries.length);
    const collected = [];
    const seen = new Set();
    let cursor = undefined;
    let lastTotal = null;
    let lastNextCursor = null;
    try {
      while (true) {
        const pageLimit = Math.min(200, Math.max(25, targetCount - collected.length));
        const res = await client.ls({
          ref: realmPath,
          only: "entries",
          limit: pageLimit,
          cursor,
          kind: apiKind,
          history: targetHistory ? "true" : undefined,
        });
        if (isStaleReq()) {
          return { ok: false, stale: true };
        }
        const batch = Array.isArray(res?.items) ? res.items : [];
        for (const item of batch) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            collected.push(item);
          }
        }
        if (typeof res?.totalMatched === "number") lastTotal = res.totalMatched;
        else if (typeof res?.total === "number") lastTotal = res.total;
        lastNextCursor = res?.nextCursor || null;
        if (!lastNextCursor || collected.length >= targetCount) break;
        cursor = lastNextCursor;
      }
    } catch (err) {
      if (isStaleReq()) {
        return { ok: false, stale: true, error: err };
      }
      state.realmEntriesLoading = false;
      state.realmEntriesLoadingMore = false;
      const kindMismatch =
        state.realmEntriesLoadedKind !== undefined &&
        state.realmEntriesLoadedKind !== targetKind;
      const historyMismatch =
        state.realmEntriesLoadedHistory !== undefined &&
        Boolean(state.realmEntriesLoadedHistory) !== targetHistory;
      if (
        opts.clearOnFailure ||
        kindMismatch ||
        historyMismatch ||
        state.realmEntriesRevalidating ||
        state.realmSyncedChangeGen !== state.serverChangeGen
      ) {
        state.realmEntries = [];
        state.realmEntriesTotal = null;
        state.realmEntriesCursor = null;
        state.realmEntriesHasMore = false;
        state.realmEntriesRevalidating = false;
        state.realmEntriesError = err?.message || st("loadEntriesFailed");
      }
      return { ok: false, stale: false, error: err };
    }
    if (isStaleReq()) {
      return { ok: false, stale: true };
    }
    state.realmEntries = collected;
    state.realmEntriesLoadedKind = targetKind;
    state.realmEntriesLoadedHistory = targetHistory;
    state.realmEntriesLoading = false;
    state.realmEntriesLoadingMore = false;
    state.realmEntriesTotal = lastTotal;
    state.realmEntriesCursor = lastNextCursor;
    state.realmEntriesHasMore = Boolean(lastNextCursor);
    state.realmEntriesDesiredCount = Math.max(25, targetCount, collected.length);
    state.realmEntriesRevalidating = false;
    state.realmEntriesError = null;
    return { ok: true, stale: false };
  }

  let res;
  try {
    res = await client.ls({
      ref: realmPath,
      only: "entries",
      limit: 25,
      cursor: reset ? undefined : (state.realmEntriesCursor || undefined),
      kind: apiKind,
      history: targetHistory ? "true" : undefined,
    });
  } catch (err) {
    if (isStaleReq()) {
      return { ok: false, stale: true, error: err };
    }
    if (reset) {
      state.realmEntriesLoading = false;
      state.realmEntriesLoadingMore = false;
      const kindMismatch =
        state.realmEntriesLoadedKind !== undefined &&
        state.realmEntriesLoadedKind !== targetKind;
      const historyMismatch =
        state.realmEntriesLoadedHistory !== undefined &&
        Boolean(state.realmEntriesLoadedHistory) !== targetHistory;
      if (
        opts.clearOnFailure ||
        kindMismatch ||
        historyMismatch ||
        state.realmEntriesRevalidating ||
        state.realmSyncedChangeGen !== state.serverChangeGen
      ) {
        state.realmEntries = [];
        state.realmEntriesTotal = null;
        state.realmEntriesCursor = null;
        state.realmEntriesHasMore = false;
        state.realmEntriesRevalidating = false;
        state.realmEntriesError = err?.message || st("loadEntriesFailed");
      }
    }
    return { ok: false, stale: false, error: err };
  }
  if (isStaleReq()) {
    return { ok: false, stale: true };
  }
  const batch = Array.isArray(res?.items) ? res.items : [];
  if (reset) {
    state.realmEntries = batch;
    state.realmEntriesDesiredCount = Math.max(25, batch.length);
    state.realmEntriesLoadingMore = false;
  } else {
    const seen = new Set(state.realmEntries.map((x) => x.id));
    for (const item of batch) {
      if (!seen.has(item.id)) state.realmEntries.push(item);
    }
    state.realmEntriesDesiredCount = Math.max(25, state.realmEntriesDesiredCount || 25, state.realmEntries.length);
  }
  state.realmEntriesLoadedKind = targetKind;
  state.realmEntriesLoadedHistory = targetHistory;
  state.realmEntriesLoading = false;
  state.realmEntriesTotal = typeof res?.totalMatched === "number"
    ? res.totalMatched
    : (typeof res?.total === "number" ? res.total : null);
  state.realmEntriesCursor = res?.nextCursor || null;
  state.realmEntriesHasMore = Boolean(state.realmEntriesCursor);
  state.realmEntriesRevalidating = false;
  state.realmEntriesError = null;
  return { ok: true, stale: false };
}

function isRealmArchivedInTree(realmPath) {
  const realms = state.realms || [];
  const byId = new Map(realms.map((r) => [r.id, r]));
  let cur = realms.find((r) => r.path === realmPath);
  while (cur) {
    if (cur.archivedAt || cur.status === "archived") return true;
    cur = cur.parentId ? byId.get(cur.parentId) : null;
  }
  return false;
}

function isPulseRealmWritable(candidatePath) {
  if (!candidatePath) return false;
  if (isRealmArchivedInTree(candidatePath)) return false;
  const orgPolicy = state.whoami?.org?.policy || state.whoami?.read?.policy || "tree";
  const boundPath = state.whoami?.bound?.realmPath || "/";
  if (orgPolicy === "open") {
    return true;
  }
  // Studio Cookie sessions always downgrade writeScope to "self" (never "subtree")
  return candidatePath === boundPath;
}

let selfCursorSyncSeq = 0;
let pendingCursorSyncPromise = null;

function buildStudioCursorPayload(preferredRealmPath) {
  if (state.modal === "search" || (state.canvasSearch?.active && !state.openEntry)) {
    return {
      realmRef: preferredRealmPath || state.activeRealmPath || "/",
      cursorRef: null,
    };
  }
  if (state.openEntry?.id) {
    return {
      realmRef: state.openEntry.realmPath || preferredRealmPath || state.activeRealmPath || "/",
      cursorRef: state.openEntry.id,
    };
  }
  if (state.selectedObject?.ref) {
    return {
      realmRef: state.selectedObject.realmPath || preferredRealmPath || state.activeRealmPath || "/",
      cursorRef: state.selectedObject.ref,
    };
  }
  return {
    realmRef: preferredRealmPath || state.activeRealmPath || "/",
    cursorRef: null,
  };
}

function mergeSelfPulseEntry(selfPulse) {
  if (!selfPulse || typeof selfPulse !== "object" || !selfPulse.sessionId) return false;
  state.selfPulseSessionId = selfPulse.sessionId;
  const nextPulses = Array.isArray(state.pulses) ? state.pulses.slice() : [];
  const idx = nextPulses.findIndex((p) => p && p.sessionId === selfPulse.sessionId);
  if (idx >= 0) {
    nextPulses[idx] = selfPulse;
  } else {
    nextPulses.unshift(selfPulse);
  }
  state.pulses = nextPulses;
  if (state.pendingPulsePatch && Array.isArray(state.pendingPulsePatch.pulses)) {
    const pendingPulses = state.pendingPulsePatch.pulses.slice();
    const pIdx = pendingPulses.findIndex((p) => p && p.sessionId === selfPulse.sessionId);
    if (pIdx >= 0) {
      pendingPulses[pIdx] = selfPulse;
    } else {
      pendingPulses.unshift(selfPulse);
    }
    state.pendingPulsePatch = { ...state.pendingPulsePatch, pulses: pendingPulses };
  }
  if (typeof recomputeLocalPulseFreshness === "function") {
    recomputeLocalPulseFreshness(Date.now());
  }
  return true;
}

async function syncStudioSelfCursor(opts = {}) {
  if (!state.whoami || state.whoami.noPulse === true) return null;
  const myCursorSeq = ++selfCursorSyncSeq;
  const { realmRef, cursorRef } = buildStudioCursorPayload(opts.preferredRealmPath);
  const reqPromise = client.pulse.setCursor(realmRef, cursorRef, "browser", myCursorSeq).catch(() => null);
  pendingCursorSyncPromise = reqPromise;
  const selfPulse = await reqPromise;
  if (pendingCursorSyncPromise === reqPromise) {
    pendingCursorSyncPromise = null;
  }
  if (myCursorSeq !== selfCursorSyncSeq) return selfPulse;
  if (selfPulse?.sessionId) {
    mergeSelfPulseEntry(selfPulse);
    if (typeof updateActorLiveSectionInPlace === "function") {
      updateActorLiveSectionInPlace();
    }
    if (typeof updateContextualPeerViewsInPlace === "function") {
      updateContextualPeerViewsInPlace();
    }
    const hovered = typeof isPresencePaneHovered === "function"
      ? isPresencePaneHovered()
      : Boolean(state.presenceHovered);
    if (!hovered && !state.popover && typeof updatePresencePanel === "function") {
      updatePresencePanel();
    }
  }
  if (opts.refreshList) {
    const pulseReqSeq = ++state.pulseListSeq;
    const pulseStartGen = state.serverChangeGen;
    const pulseRes = await client.pulse.list().catch(() => null);
    if (pulseRes?.pulses && pulseReqSeq === state.pulseListSeq) {
      applyPulsePayload(pulseRes, Boolean(opts.deferIfHovered), pulseStartGen);
      const hovered = typeof isPresencePaneHovered === "function"
        ? isPresencePaneHovered()
        : Boolean(state.presenceHovered);
      if ((!opts.deferIfHovered || (!hovered && !state.popover)) && typeof updatePresencePanel === "function") {
        updatePresencePanel();
      }
      if (typeof updateActorLiveSectionInPlace === "function") {
        updateActorLiveSectionInPlace();
      }
    }
  }
  return selfPulse;
}

async function selectRealm(realmPath, preferredTab, opts = {}) {
  const isBg = Boolean(opts.background);
  let myFgSeq = state.selectRealmSeq;
  let myBgSeq = state.bgRefreshSeq;
  if (!isBg) {
    myFgSeq = ++state.selectRealmSeq;
    state.bgRefreshSeq += 1;
    state.foregroundRealmInFlight += 1;
  } else {
    myBgSeq = ++state.bgRefreshSeq;
  }
  const prevRealm = state.activeRealmPath;
  if (!isBg && !opts.preserveNavEpoch) {
    advanceNavEpoch();
  }
  const myNavEpoch = state.navEpoch;
  const isStaleRealm = () =>
    isBg
      ? (myBgSeq !== state.bgRefreshSeq || myFgSeq !== state.selectRealmSeq || state.foregroundRealmInFlight > 0)
      : (myFgSeq !== state.selectRealmSeq || (!opts.preserveNavEpoch && state.navEpoch !== myNavEpoch));
  if (!isBg && prevRealm !== realmPath) {
    cancelActiveTabInkAnim();
  }
  const showProgress = !isBg && !opts.silent;
  const progressToken = showProgress ? startWorkspaceNavProgress() : null;
  try {
    state.activeRealmPath = realmPath;
    expandAncestorsForPath(realmPath);
    if (!isBg) {
      state.mobileNavOpen = false;
      closePopover();
      if (!opts.keepSearch) {
        invalidateSearchGeneration(state.canvasSearch);
        state.canvasSearch.active = false;
        activeCanvasSearchUpdater = null;
      }
    }
    if (prevRealm !== realmPath) {
      state.objectFilter = "";
      state.objectKindFilter = "all";
      state.entryKindFilter = "all";
      state.realmEntriesLoadedKind = "all";
      state.realmEntriesLoadedHistory = Boolean(state.showLedgerHistory);
      state.realmEntriesLoading = false;
      state.entrySearchFilter = "";
      resetRealmSearch({ silent: true });
      state.rulesBannerExpanded = false;
      state.realmMethodologies = [];
      state.realmGovernanceStats = null;
      state.realmGuidanceTab = "binding";
      state.realmEntriesTotal = null;
      state.realmEntriesLoadingMore = false;
      state.realmEntriesDesiredCount = 25;
      state.realmEntriesRevalidating = false;
      state.realmEntriesError = null;
      state.unfiledReqSeq += 1;
      state.objectEntriesReqSeq += 1;
      state.objectMentionsReqSeq += 1;
      state.unfiledEntries = [];
      state.unfiledEntriesRealmPath = null;
      state.unfiledTotal = 0;
      state.unfiledHasMore = false;
      state.unfiledCursor = null;
      state.unfiledLoading = false;
      state.unfiledLoadingMore = false;
      state.unfiledSelectedIds = new Set();
      state.unfiledItemStatus = new Map();
      state.unfiledTargetObjectRefs = new Set();
      state.unfiledIncludeImported = false;
      state.unfiledDeclaredNone = false;
      state.unfiledImportedCount = 0;
      state.readerObjectError = null;
    }
    const keepReaderNow = isBg ? Boolean(state.openEntry) : Boolean(opts.keepReader);
    if (!keepReaderNow) {
      if (!isBg && typeof invalidateAttachmentPreview === "function") {
        invalidateAttachmentPreview();
      }
      teardownStudioReader();
      state.openEntry = null;
      state.railCliCommand = null;
      if (!opts.keepObject && !isBg) {
        state.focusedEntryId = null;
        state.focusedEntry = null;
        state.focusedObjectRef = null;
        state.selectedChain = null;
        state.selectedObject = null;
        state.selectedObjectActivePeers = [];
        state.objectMethodologies = [];
        state.objectGovernanceStats = null;
        state.objectGuidanceTab = "binding";
        state.objectRulesExpanded = false;
        state.previousObject = null;
        if (!opts.keepActor) {
          state.actorActivity = null;
        }
        state.objectEntries = [];
        state.objectEntriesLoadedRef = null;
        state.objectEntriesLoadedKind = "all";
        state.objectEntriesLoadedHistory = false;
        state.objectSyncedChangeGen = -1;
        state.objectSyncedRef = null;
        state.objectEntriesLoading = false;
        state.objectEntriesError = null;
        state.objectEntriesTotal = null;
        state.objectEntriesHasMore = false;
        state.objectEntriesCursor = null;
        state.objectEntriesLoadingMore = false;
        state.objectEntriesDesiredCount = 25;
        state.objectRevalidating = false;
        state.objectLoadError = null;
        state.objectEntryKindFilter = "all";
        resetObjectStreamSearch({ closeInput: true, silent: true });
        if (prevRealm !== realmPath) {
          state.savedListScrollTop = 0;
        }
        if (!state.inspectorPinned) {
          state.inspectorOpen = false;
        }
      } else if (prevRealm !== realmPath) {
        if (typeof invalidateAttachmentPreview === "function") {
          invalidateAttachmentPreview();
        }
        state.focusedEntryId = null;
        state.focusedEntry = null;
        state.focusedObjectRef = null;
        state.selectedChain = null;
        state.selectedObject = null;
        state.selectedObjectActivePeers = [];
        state.objectMethodologies = [];
        state.objectGovernanceStats = null;
        state.objectGuidanceTab = "binding";
        state.objectRulesExpanded = false;
        state.previousObject = null;
        state.objectSyncedChangeGen = -1;
        state.objectSyncedRef = null;
        if (!opts.keepActor) {
          state.actorActivity = null;
        }
        state.savedListScrollTop = 0;
        if (!state.inspectorPinned) {
          state.inspectorOpen = false;
        }
      }
    }
    const normalizedPreferred = preferredTab ? normalizeTabParam(preferredTab) : null;
    if (normalizedPreferred === "unfiled") {
      state.unfiledTriageOpen = true;
      state.activeTab = "entries";
    } else if (normalizedPreferred) {
      state.unfiledTriageOpen = false;
      state.activeTab = normalizedPreferred;
    } else if (isBg && prevRealm === realmPath) {
      // preserve current foreground tab / unfiled mode on background refresh of same realm
    } else if (opts.keepUnfiled && state.unfiledTriageOpen && prevRealm === realmPath) {
      // stay in unfiled triage on background refresh of same realm
    } else if (realmPath === "/inbox") {
      state.unfiledTriageOpen = false;
      state.activeTab = "inbox";
    } else {
      state.unfiledTriageOpen = false;
      state.activeTab = "entries";
    }

    const shouldCheckOpenEntry = Boolean(
      !opts.skipEntryRevalidate && keepReaderNow && state.openEntry && prevRealm === realmPath,
    );
    const openEntryIdBefore = shouldCheckOpenEntry ? state.openEntry.id : null;
    const openEntryDiveBefore = shouldCheckOpenEntry ? Boolean(state.openEntry?.includeDescendantSeabed) : false;
    const shouldCheckFocusedEntry = Boolean(
      !opts.skipEntryRevalidate && isBg && !shouldCheckOpenEntry && !state.openEntry && state.focusedEntry?.id && prevRealm === realmPath,
    );
    const focusedEntryIdBefore = shouldCheckFocusedEntry ? state.focusedEntry.id : null;
    const focusedEntryDiveBefore = shouldCheckFocusedEntry ? Boolean(state.focusedEntry?.includeDescendantSeabed) : false;

    let showRes = null;
    let briefErr = null;
    let objRes = null;
    let inboxRes = null;
    let openEntryCheck = null;
    let focusedEntryCheck = null;
    let entriesRes = null;
    let syncedGen = state.serverChangeGen;
    let realmMetaReqSeq = 0;
    let startFocusedRevalGen = state.focusedRevalGen || 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      syncedGen = state.serverChangeGen;
      realmMetaReqSeq = (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
      startFocusedRevalGen = state.focusedRevalGen || 0;
      briefErr = null;
      [showRes, objRes, inboxRes, openEntryCheck, focusedEntryCheck] = await Promise.all([
        client.brief(realmPath).catch((err) => ({ __briefError: err })),
        client.ls({ ref: realmPath, only: "objects", limit: 120 }).catch(() => ({ objects: [] })),
        realmPath === "/inbox"
          ? client.ls({ ref: "/inbox", only: "entries", limit: 50 }).catch(() => ({ items: [] }))
          : Promise.resolve(null),
        openEntryIdBefore
          ? fetchFlatEntry(openEntryIdBefore, {
              revalidate: true,
              includeDescendantSeabed: openEntryDiveBefore,
            }).catch((err) => ({
              notFound: err?.status === 404 || err?.status === 403,
              error: err,
            }))
          : Promise.resolve(null),
        focusedEntryIdBefore
          ? fetchFlatEntry(focusedEntryIdBefore, {
              revalidate: true,
              includeDescendantSeabed: focusedEntryDiveBefore,
            }).catch((err) => ({
              notFound: err?.status === 404 || err?.status === 403,
              error: err,
            }))
          : Promise.resolve(null),
      ]);
      if (isStaleRealm()) return;
      if (showRes && showRes.__briefError) {
        briefErr = showRes.__briefError;
        showRes = null;
        break;
      }

      entriesRes = await loadRealmEntries(realmPath, true, {
        preserveLoadedCount: Boolean(opts.preserveLoadedCount),
        clearOnFailure: prevRealm !== realmPath || Boolean(state.realmEntriesRevalidating),
      });
      if (isStaleRealm()) return;
      if (
        state.serverChangeGen === syncedGen &&
        (
          openEntryCheck?.notFound ||
          focusedEntryCheck?.notFound ||
          !shouldCheckFocusedEntry ||
          (state.focusedRevalGen || 0) === startFocusedRevalGen
        )
      ) break;
    }

    let briefDirtiedRealm = false;
    if (briefErr) {
      if (
        state.realmEntriesRevalidating ||
        state.realmEntriesLoading ||
        state.realmSyncedChangeGen !== state.serverChangeGen
      ) {
        state.realmEntries = [];
        state.realmEntriesLoading = false;
        state.realmEntriesLoadingMore = false;
        state.realmEntriesTotal = null;
        state.realmEntriesCursor = null;
        state.realmEntriesHasMore = false;
        state.realmEntriesRevalidating = false;
        state.realmEntriesError = briefErr?.message || st("loadEntryFailed");
        state.realmSyncedChangeGen = -1;
        state.realmMethodologies = [];
        state.realmGovernanceStats = null;
        if (state.brief) {
          state.brief = {
            ...state.brief,
            governanceStats: null,
            applicableGuidance: null,
            middleMind: state.brief.middleMind
              ? {
                  ...state.brief.middleMind,
                  rules: state.brief.middleMind.rules
                    ? { ...state.brief.middleMind.rules, items: [] }
                    : { items: [], totalCount: 0, omittedCount: 0 },
                  realmRules: [],
                  scopedObjectRules: [],
                  methodologies: [],
                }
              : state.brief.middleMind,
          };
        }
        if (
          !state.openEntry &&
          !state.selectedObject &&
          !state.actorActivity &&
          !state.canvasSearch?.active &&
          typeof activeRealmSearchUpdater === "function"
        ) {
          activeRealmSearchUpdater({ animate: false, reason: "error" });
        }
        briefDirtiedRealm = true;
      }
    } else {
      state.brief = showRes?.refType === "realm" ? showRes.brief : null;
      state.realmMethodologies = Array.isArray(state.brief?.middleMind?.methodologies)
        ? state.brief.middleMind.methodologies
        : (Array.isArray(state.brief?.applicableGuidance?.methodologies)
          ? state.brief.applicableGuidance.methodologies
          : []);
      state.realmGovernanceStats = state.brief?.governanceStats || null;
      state.realmObjects = (objRes?.objects || objRes?.items || []).filter((o) => o.kind !== "category");
      cacheObjectScopesFromBriefAndRealm({ sourceGen: syncedGen, reqSeq: realmMetaReqSeq });
      if (inboxRes) state.inboxEntries = inboxRes.items || [];
      if (entriesRes && entriesRes.ok) {
        state.realmSyncedChangeGen = syncedGen;
      }
      if (state.unfiledTriageOpen) {
        await loadUnfiledEntries(realmPath, true, { preserveStatus: isBg });
        if (isStaleRealm()) return;
      }
      state.lastSyncedAt = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

      if (!isBg && !opts.skipCursorSync && state.whoami?.noPulse !== true) {
        await syncStudioSelfCursor({ refreshList: false, preferredRealmPath: realmPath });
        if (isStaleRealm()) return;
      }
      const pulseReqSeq = ++state.pulseListSeq;
      const pulseStartGen = state.serverChangeGen;
      const pulseTargetRefreshSeq = state.pumpPulseRefreshSeq || 0;
      const pulseRes = await client.pulse.list().catch(() => null);
      if (isStaleRealm()) return;
      if (pulseRes?.pulses && pulseReqSeq === state.pulseListSeq) {
        applyPulsePayload(pulseRes, isBg, pulseStartGen, pulseTargetRefreshSeq);
      }
      if (!opts.skipUrlSync) {
        syncUrlFromState(Boolean(opts.replaceUrl));
      }
    }

    if (progressToken !== null) {
      stopWorkspaceNavProgress(progressToken);
    }

    const chainSig = (chain) => (
      typeof entryChainSignature === "function"
        ? entryChainSignature(chain)
        : (!chain || !Array.isArray(chain.nodes)
            ? ""
            : JSON.stringify({
                currentHeadId: chain.currentHeadId || null,
                orphanSuperseded: Boolean(chain.orphanSuperseded),
                nodes: chain.nodes.map((n) => [
                  n?.id || "",
                  n?.status || "",
                  n?.redactedAt || "",
                  n?.title || "",
                  Number.isInteger(n?.attachmentCount) && n.attachmentCount > 0 ? n.attachmentCount : 0,
                ]),
              }))
    );
    const clearChainCounts = (chain) => (
      typeof stripChainAttachmentCounts === "function"
        ? stripChainAttachmentCounts(chain)
        : (chain && Array.isArray(chain.nodes)
            ? {
                ...chain,
                nodes: chain.nodes.map((n) => {
                  if (!n || !("attachmentCount" in n)) return n;
                  const next = { ...n };
                  delete next.attachmentCount;
                  return next;
                }),
              }
            : chain)
    );

    let entryRevalMutated = false;
    if (shouldCheckOpenEntry && state.openEntry && state.openEntry.id === openEntryIdBefore) {
      const alreadyVerifiedForGen = Boolean(
        !state.readerRevalidatingError &&
        state.readerSyncedEntryId === openEntryIdBefore &&
        (state.readerSyncedChangeGen ?? -1) >= syncedGen,
      );
      if (state.serverChangeGen !== syncedGen) {
        if (!briefErr) replaceSidebarInPlace();
        else if (briefDirtiedRealm) render();
        return;
      }
      const readerMounted = document.querySelector(
        '[data-ui="center-doc-reader"] .reader-canvas[data-entry-id="' + CSS.escape(openEntryIdBefore) + '"]',
      );
      if (openEntryCheck?.notFound) {
        closeReaderToList({ silent: true });
        return;
      }
      const nextFlat = openEntryCheck?.flat || null;
      if (!nextFlat) {
        if (alreadyVerifiedForGen) {
          if (!briefErr) replaceSidebarInPlace();
          else if (briefDirtiedRealm) render();
          return;
        }
        if (openEntryCheck?.error) {
          if (typeof closeAttachmentPreviewIfStale === "function") {
            closeAttachmentPreviewIfStale(openEntryIdBefore);
          }
          state.readerRevalidatingError = openEntryCheck.error?.message || st("loadEntryFailed");
          state.openEntry = {
            ...state.openEntry,
            title: "",
            body: "",
            snippet: "",
            attachments: [],
          };
          state.focusedEntry = state.openEntry;
          state.selectedChain = clearChainCounts(state.selectedChain);
          entryRevalMutated = true;
        } else {
          if (!briefErr) replaceSidebarInPlace();
          else if (briefDirtiedRealm) render();
          return;
        }
      } else {
        const entryUnchanged = Boolean(
          readerMounted &&
          !state.readerRevalidatingError &&
          nextFlat.body === state.openEntry.body &&
          nextFlat.title === state.openEntry.title &&
          nextFlat.status === state.openEntry.status &&
          nextFlat.redactedAt === state.openEntry.redactedAt &&
          nextFlat.updatedAt === state.openEntry.updatedAt &&
          entryObjectLinkSignature(nextFlat) === entryObjectLinkSignature(state.openEntry) &&
          (typeof entryAttachmentsSignature !== "function" ||
            entryAttachmentsSignature(nextFlat) === entryAttachmentsSignature(state.openEntry)),
        );
        const chainChanged = chainSig(openEntryCheck.chainRes) !== chainSig(state.selectedChain);
        state.readerSyncedChangeGen = syncedGen;
        state.readerSyncedEntryId = openEntryIdBefore;
        state.readerRevalidatingError = null;
        if (entryUnchanged && !chainChanged) {
          if (!briefErr) replaceSidebarInPlace();
          else if (briefDirtiedRealm) render();
          return;
        }
        if (!entryUnchanged) {
          if ((nextFlat.redactedAt || nextFlat.status === "retracted") && typeof closeAttachmentPreviewIfStale === "function") {
            closeAttachmentPreviewIfStale(openEntryIdBefore);
          }
          state.openEntry = nextFlat;
          state.focusedEntry = nextFlat;
        }
        state.selectedChain = openEntryCheck.chainRes;
        entryRevalMutated = true;
      }
    } else if (
      shouldCheckFocusedEntry &&
      !state.openEntry &&
      state.focusedEntry &&
      state.focusedEntry.id === focusedEntryIdBefore
    ) {
      const focusedAlreadyVerified = Boolean(
        !state.focusedRevalidatingError &&
        state.focusedSyncedEntryId === focusedEntryIdBefore &&
        (state.focusedSyncedChangeGen ?? -1) >= syncedGen,
      );
      if (state.serverChangeGen !== syncedGen) {
        if (!briefErr) replaceSidebarInPlace();
        else if (briefDirtiedRealm) render();
        return;
      }
      if (focusedEntryCheck?.notFound) {
        if (typeof closeAttachmentPreviewIfStale === "function") {
          closeAttachmentPreviewIfStale(focusedEntryIdBefore);
        }
        state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;
        state.focusedRevalidatingError = null;
        state.focusedEntry = null;
        state.focusedEntryId = null;
        state.selectedChain = null;
        entryRevalMutated = true;
      } else if ((state.focusedRevalGen || 0) !== startFocusedRevalGen) {
        if (!briefErr) replaceSidebarInPlace();
        else if (briefDirtiedRealm) render();
        return;
      } else if (focusedEntryCheck?.flat) {
        const nextFocused = focusedEntryCheck.flat;
        const isRedacted = Boolean(nextFocused.redactedAt) || nextFocused.status === "retracted";
        if (
          (isRedacted ||
            (typeof entryAttachmentsSignature === "function" &&
              entryAttachmentsSignature(nextFocused) !== entryAttachmentsSignature(state.focusedEntry))) &&
          typeof closeAttachmentPreviewIfStale === "function"
        ) {
          closeAttachmentPreviewIfStale(focusedEntryIdBefore);
        }
        state.focusedSyncedChangeGen = syncedGen;
        state.focusedSyncedEntryId = focusedEntryIdBefore;
        state.focusedRevalidatingError = null;
        state.focusedEntry = isRedacted ? { ...nextFocused, attachments: [] } : nextFocused;
        state.selectedChain = focusedEntryCheck.chainRes;
        entryRevalMutated = true;
      } else if (focusedEntryCheck?.error) {
        if (focusedAlreadyVerified) {
          if (!briefErr) replaceSidebarInPlace();
          else if (briefDirtiedRealm) render();
          return;
        }
        if (typeof closeAttachmentPreviewIfStale === "function") {
          closeAttachmentPreviewIfStale(focusedEntryIdBefore);
        }
        state.focusedRevalidatingError = focusedEntryCheck.error?.message || st("loadEntryFailed");
        state.focusedEntry = {
          ...state.focusedEntry,
          title: "",
          body: "",
          snippet: "",
          attachments: [],
        };
        state.selectedChain = clearChainCounts(state.selectedChain);
        entryRevalMutated = true;
      }
    } else if (briefErr) {
      if (briefDirtiedRealm) render();
      return;
    } else if (isBg && (state.openEntry || state.canvasSearch.active)) {
      replaceSidebarInPlace();
      return;
    }
    if (briefErr && !entryRevalMutated && !briefDirtiedRealm) {
      return;
    }
    if (isBg && state.actorActivity && !state.openEntry && !state.selectedObject) {
      const actorMounted = typeof document !== "undefined"
        ? document.querySelector('[data-ui="center-actor-page"]')
        : null;
      if (actorMounted) {
        replaceSidebarInPlace();
        return;
      }
    }
    if (isBg && state.selectedObject && !state.openEntry) {
      const objMounted = typeof document !== "undefined"
        ? document.querySelector('[data-ui="center-object-page"]')
        : null;
      if (objMounted) {
        replaceSidebarInPlace();
        return;
      }
    }
    if (!isBg && opts.navKind && !state.openEntry && !state.selectedObject && !state.actorActivity) {
      renderWithNav({ kind: opts.navKind });
    } else if (!isBg && prevRealm !== realmPath && !state.openEntry && !state.selectedObject && !state.actorActivity) {
      renderWithNav({ kind: "view-enter" });
    } else {
      render();
    }
  } catch (err) {
    if (
      !isStaleRealm() &&
      (state.realmEntriesRevalidating ||
        state.realmEntriesLoading ||
        state.realmSyncedChangeGen !== state.serverChangeGen)
    ) {
      state.realmEntries = [];
      state.realmEntriesLoading = false;
      state.realmEntriesLoadingMore = false;
      state.realmEntriesTotal = null;
      state.realmEntriesCursor = null;
      state.realmEntriesHasMore = false;
      state.realmEntriesRevalidating = false;
      state.realmEntriesError = err?.message || st("loadEntryFailed");
      state.realmSyncedChangeGen = -1;
      if (
        !state.openEntry &&
        !state.selectedObject &&
        !state.actorActivity &&
        !state.canvasSearch?.active &&
        typeof activeRealmSearchUpdater === "function"
      ) {
        activeRealmSearchUpdater({ animate: false, reason: "error" });
      }
      render();
    }
  } finally {
    if (!isBg) {
      state.foregroundRealmInFlight = Math.max(0, state.foregroundRealmInFlight - 1);
    }
    if (progressToken !== null) {
      stopWorkspaceNavProgress(progressToken);
    }
  }
}

async function loadUnfiledEntries(realmPath, reset = true, opts = {}) {
  const reqRealmPath = realmPath;
  const reqToken = ++state.unfiledReqSeq;
  if (reset) {
    state.unfiledLoading = true;
    if (state.unfiledEntriesRealmPath !== reqRealmPath) {
      state.unfiledEntries = [];
      state.unfiledEntriesRealmPath = null;
      state.unfiledTotal = 0;
      state.unfiledCursor = null;
      state.unfiledHasMore = false;
      state.unfiledSelectedIds = new Set();
      state.unfiledItemStatus = new Map();
    } else if (!opts.preserveStatus) {
      state.unfiledSelectedIds = new Set();
      state.unfiledItemStatus = new Map();
    }
  }
  let res;
  try {
    const lsOpts = {
      mode: "unfiled",
      limit: 50,
      cursor: reset ? undefined : (state.unfiledCursor || undefined),
    };
    if (state.unfiledDeclaredNone) {
      lsOpts.declaredNone = true;
    } else if (state.unfiledIncludeImported) {
      lsOpts.includeImported = true;
    }
    res = await client.ls(reqRealmPath, lsOpts);
  } catch (err) {
    if (reqToken !== state.unfiledReqSeq || reqRealmPath !== state.activeRealmPath) {
      return { ok: false, stale: true, error: err };
    }
    state.unfiledLoading = false;
    if (reset) {
      state.unfiledEntries = [];
      state.unfiledEntriesRealmPath = reqRealmPath;
      state.unfiledTotal = 0;
      state.unfiledCursor = null;
      state.unfiledHasMore = false;
      state.unfiledSelectedIds = new Set();
    }
    return { ok: false, stale: false, error: err };
  }
  if (reqToken !== state.unfiledReqSeq || reqRealmPath !== state.activeRealmPath) {
    return { ok: false, stale: true };
  }
  state.unfiledLoading = false;
  const batch = Array.isArray(res?.items) ? res.items : [];
  if (reset || state.unfiledEntriesRealmPath !== reqRealmPath) {
    state.unfiledEntries = batch;
  } else {
    const seen = new Set(state.unfiledEntries.map((x) => x.id));
    for (const item of batch) {
      if (!seen.has(item.id)) state.unfiledEntries.push(item);
    }
  }
  state.unfiledEntriesRealmPath = reqRealmPath;
  if (!state.unfiledDeclaredNone) {
    state.unfiledImportedCount =
      typeof res?.importedUnfiledCount === "number" ? res.importedUnfiledCount : 0;
  }
  // Strictly intersect selected IDs with currently loaded visible entries for this realm
  const visibleIds = new Set(state.unfiledEntries.map((x) => x.id));
  for (const sid of Array.from(state.unfiledSelectedIds)) {
    if (!visibleIds.has(sid)) {
      state.unfiledSelectedIds.delete(sid);
    }
  }
  state.unfiledTotal = typeof res?.totalMatched === "number" ? res.totalMatched : state.unfiledEntries.length;
  state.unfiledCursor = res?.nextCursor || null;
  state.unfiledHasMore = Boolean(state.unfiledCursor);
  return { ok: true, stale: false };
}

async function openUnfiledTriageView(opts = {}) {
  advanceNavEpoch();
  if (typeof invalidateAttachmentPreview === "function") invalidateAttachmentPreview();
  teardownStudioReader();
  state.mobileNavOpen = false;
  closePopover();
  state.openEntry = null;
  state.selectedObject = null;
  state.selectedObjectActivePeers = [];
  state.objectMethodologies = [];
  state.objectGovernanceStats = null;
  state.objectGuidanceTab = "binding";
  state.objectRulesExpanded = false;
  state.previousObject = null;
  state.objectSyncedChangeGen = -1;
  state.objectSyncedRef = null;
  state.actorActivity = null;
  state.focusedEntryId = null;
  state.focusedEntry = null;
  state.focusedObjectRef = null;
  state.selectedChain = null;
  state.railCliCommand = null;
  invalidateSearchGeneration(state.canvasSearch);
  state.canvasSearch.active = false;
  activeCanvasSearchUpdater = null;
  state.unfiledTriageOpen = true;
  if (state.unfiledEntriesRealmPath !== state.activeRealmPath) {
    state.unfiledEntries = [];
    state.unfiledEntriesRealmPath = null;
    state.unfiledTotal = 0;
    state.unfiledHasMore = false;
    state.unfiledCursor = null;
    state.unfiledSelectedIds = new Set();
    state.unfiledItemStatus = new Map();
    state.unfiledLoading = true;
  }
  if (!state.inspectorPinned) {
    state.inspectorOpen = false;
  }
  if (!opts.skipUrlSync) {
    syncUrlFromState(Boolean(opts.replaceUrl));
  }
  renderWithNav({ kind: "view-enter" });
  await loadUnfiledEntries(state.activeRealmPath, true);
  render();
}

/**
 * Single-item bounded-concurrency object linking (concurrency <= 4, zero bulk endpoint).
 * Supports linking each entry to one or multiple target object refs (N×M).
 * Surfaces per-item results so Cookie 403 / permission failures on any single item never
 * block valid items in the same batch.
 */
async function runBatchObjectLink(entryIds, targetObjectRefs, onItemUpdate) {
  const MAX_CONCURRENCY = 4;
  const queue = Array.from(entryIds).filter(Boolean);
  const refs = (Array.isArray(targetObjectRefs) ? targetObjectRefs : [targetObjectRefs])
    .map((r) => String(r || "").trim())
    .filter(Boolean);
  const results = [];
  let idx = 0;
  if (queue.length > 0 && refs.length > 0) {
    state.objectSyncedChangeGen = -1;
    state.objectSyncedRef = null;
    if (state.actorActivity) {
      state.actorActivity.syncDirty = true;
    }
  }
  async function worker() {
    while (idx < queue.length) {
      const current = queue[idx++];
      if (onItemUpdate) onItemUpdate(current, { status: "pending" });
      let firstError = null;
      let failedRefs = [];
      for (const targetObjectRef of refs) {
        try {
          await client.objects.link(targetObjectRef, current);
        } catch (err) {
          failedRefs.push(targetObjectRef);
          if (!firstError) {
            firstError = {
              statusCode: err?.status || 0,
              code: err?.code || "",
              message: formatApiErrorByCode(err, "linkFailed"),
              cliCommand: extractErrorTryCmd(err),
              targetRef: targetObjectRef,
            };
          }
        }
      }
      if (!firstError) {
        const okRes = { entryId: current, ok: true };
        results.push(okRes);
        if (onItemUpdate) onItemUpdate(current, { status: "ok" });
      } else {
        const msgWithTarget = refs.length > 1
          ? (firstError.message + " (" + failedRefs.join(", ") + ")")
          : firstError.message;
        const failRes = {
          entryId: current,
          ok: false,
          statusCode: firstError.statusCode,
          message: msgWithTarget,
          cliCommand: firstError.cliCommand,
        };
        results.push(failRes);
        if (onItemUpdate) {
          onItemUpdate(current, {
            status: "error",
            statusCode: failRes.statusCode,
            message: failRes.message,
            cliCommand: failRes.cliCommand,
          });
        }
      }
    }
  }
  const workerCount = Math.min(MAX_CONCURRENCY, queue.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}

async function batchLinkSelectedUnfiled() {
  if (state.unfiledBatchLinking) return;
  const originRealmPath = state.activeRealmPath;
  const targetRefs = Array.from(state.unfiledTargetObjectRefs)
    .map((r) => String(r || "").trim())
    .filter(Boolean);
  const visibleEntries =
    state.unfiledEntriesRealmPath === originRealmPath ? state.unfiledEntries : [];
  const visibleIdSet = new Set(visibleEntries.map((x) => x.id));
  const ids = Array.from(state.unfiledSelectedIds).filter((id) => visibleIdSet.has(id));
  if (targetRefs.length === 0 || ids.length === 0) return;

  if (!isPulseRealmWritable(originRealmPath)) {
    const lines = [];
    for (const id of ids) {
      for (const ref of targetRefs) {
        lines.push(buildObjectLinkCli(id, ref));
      }
    }
    await copyText(lines.join("\n"), st("unfiledCopiedCliToast", lines.length));
    return;
  }

  const titleById = new Map(visibleEntries.map((x) => [x.id, x.title || x.id]));
  const localItemStatus = new Map();
  state.unfiledBatchLinking = true;
  state.unfiledMarkingNone = false;
  render();

  const results = await runBatchObjectLink(ids, targetRefs, (entryId, patch) => {
    const info = {
      ...patch,
      title: titleById.get(entryId) || entryId,
    };
    localItemStatus.set(entryId, info);
    if (state.activeRealmPath === originRealmPath) {
      state.unfiledItemStatus.set(entryId, info);
    }
  });

  state.unfiledBatchLinking = false;
  const succeeded = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  if (state.activeRealmPath === originRealmPath) {
    for (const ok of succeeded) {
      state.unfiledSelectedIds.delete(ok.entryId);
    }
  }

  // Keep per-item errors visible while refreshing brief count + unfiled entries
  const retainedErrors = new Map();
  for (const f of failed) {
    retainedErrors.set(f.entryId, localItemStatus.get(f.entryId));
  }

  if (state.activeRealmPath === originRealmPath) {
    const briefStartGen = state.serverChangeGen;
    const briefMetaSeq = (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
    const [briefRes] = await Promise.all([
      client.brief(originRealmPath).catch(() => null),
      loadUnfiledEntries(originRealmPath, true, { preserveStatus: true }),
      loadRealmEntries(originRealmPath, true, { preserveLoadedCount: true }).catch(() => null),
    ]);
    if (state.activeRealmPath === originRealmPath) {
      if (briefRes?.refType === "realm") {
        state.brief = briefRes.brief;
        state.realmMethodologies = Array.isArray(state.brief?.middleMind?.methodologies)
          ? state.brief.middleMind.methodologies
          : (Array.isArray(state.brief?.applicableGuidance?.methodologies)
            ? state.brief.applicableGuidance.methodologies
            : []);
        state.realmGovernanceStats = state.brief?.governanceStats || null;
        cacheObjectScopesFromBriefAndRealm({
          sourceGen: briefStartGen,
          reqSeq: briefMetaSeq,
          includeRealmObjects: false,
        });
      }
      state.unfiledItemStatus = retainedErrors;
    }
  }

  if (failed.length === 0 && succeeded.length > 0) {
    if (targetRefs.length === 1) {
      showToast(st("unfiledLinkedToast", succeeded.length, targetRefs[0]));
    } else {
      showToast(st("unfiledLinkedMultiToast", succeeded.length, targetRefs.length));
    }
  } else if (failed.length > 0) {
    showToast(st("unfiledPartialToast", succeeded.length, failed.length));
  }
  render();
}

async function batchMarkSelectedUnfiledNone() {
  if (state.unfiledBatchLinking) return;
  const originRealmPath = state.activeRealmPath;
  const visibleEntries =
    state.unfiledEntriesRealmPath === originRealmPath ? state.unfiledEntries : [];
  const visibleIdSet = new Set(visibleEntries.map((x) => x.id));
  const ids = Array.from(state.unfiledSelectedIds).filter((id) => visibleIdSet.has(id));
  if (ids.length === 0) return;

  if (!isPulseRealmWritable(originRealmPath)) {
    const lines = ids.map((id) => buildObjectLinkCli(id, "none"));
    await copyText(lines.join("\n"), st("unfiledCopiedNoneCliToast", lines.length));
    return;
  }

  const titleById = new Map(visibleEntries.map((x) => [x.id, x.title || x.id]));
  const localItemStatus = new Map();
  state.unfiledBatchLinking = true;
  state.unfiledMarkingNone = true;
  render();

  const results = await runBatchObjectLink(ids, ["none"], (entryId, patch) => {
    const info = {
      ...patch,
      title: titleById.get(entryId) || entryId,
    };
    localItemStatus.set(entryId, info);
    if (state.activeRealmPath === originRealmPath) {
      state.unfiledItemStatus.set(entryId, info);
    }
  });

  state.unfiledBatchLinking = false;
  state.unfiledMarkingNone = false;
  const succeeded = results.filter((r) => r.ok);
  const failed = results.filter((r) => !r.ok);

  if (state.activeRealmPath === originRealmPath) {
    for (const ok of succeeded) {
      state.unfiledSelectedIds.delete(ok.entryId);
    }
  }

  const retainedErrors = new Map();
  for (const f of failed) {
    retainedErrors.set(f.entryId, localItemStatus.get(f.entryId));
  }

  if (state.activeRealmPath === originRealmPath) {
    const briefStartGen = state.serverChangeGen;
    const briefMetaSeq = (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
    const [briefRes] = await Promise.all([
      client.brief(originRealmPath).catch(() => null),
      loadUnfiledEntries(originRealmPath, true, { preserveStatus: true }),
      loadRealmEntries(originRealmPath, true, { preserveLoadedCount: true }).catch(() => null),
    ]);
    if (state.activeRealmPath === originRealmPath) {
      if (briefRes?.refType === "realm") {
        state.brief = briefRes.brief;
        state.realmMethodologies = Array.isArray(state.brief?.middleMind?.methodologies)
          ? state.brief.middleMind.methodologies
          : (Array.isArray(state.brief?.applicableGuidance?.methodologies)
            ? state.brief.applicableGuidance.methodologies
            : []);
        state.realmGovernanceStats = state.brief?.governanceStats || null;
        cacheObjectScopesFromBriefAndRealm({
          sourceGen: briefStartGen,
          reqSeq: briefMetaSeq,
          includeRealmObjects: false,
        });
      }
      state.unfiledItemStatus = retainedErrors;
    }
  }

  if (failed.length === 0 && succeeded.length > 0) {
    showToast(st("unfiledMarkedNoneToast", succeeded.length));
  } else if (failed.length > 0) {
    showToast(st("unfiledMarkNonePartialToast", succeeded.length, failed.length));
  }
  render();
}

async function loadObjectMentions(objRef) {
  const reqToken = ++state.objectMentionsReqSeq;
  state.objectMentionsLoading = true;
  render();
  try {
    const res = await client.ls(objRef, { mode: "mentions", limit: 50 });
    if (reqToken !== state.objectMentionsReqSeq || state.selectedObject?.ref !== objRef) return;
    state.objectMentionsLoading = false;
    state.objectMentionsItems = Array.isArray(res?.items) ? res.items : [];
    state.objectMentionsTotal = typeof res?.totalMatched === "number"
      ? res.totalMatched
      : state.objectMentionsItems.length;
    state.objectMentionsSkippedAliases = Array.isArray(res?.skippedGenericAliases)
      ? res.skippedGenericAliases
      : (Array.isArray(state.selectedObject?.skippedGenericAliases) ? state.selectedObject.skippedGenericAliases : []);
    state.objectMentionsApproximate = Boolean(res?.approximate || state.selectedObject?.unfiledMentionsApproximate);
    render();
  } catch (err) {
    if (reqToken !== state.objectMentionsReqSeq) return;
    state.objectMentionsLoading = false;
    showToast(err?.message || st("loadEntryFailed"));
    render();
  }
}

async function loadObjectEntries(objRef, reset = true, opts = {}) {
  const deferCommit = Boolean(reset && opts.deferCommit);
  const reqToken = ++state.objectEntriesReqSeq;
  if (reset && !deferCommit) {
    state.objectEntriesLoadMoreSeq = (state.objectEntriesLoadMoreSeq || 0) + 1;
    state.objectEntriesLoadingMore = false;
  }
  const startNavEpoch = state.navEpoch;
  const startServerGen = state.serverChangeGen;
  const hasExplicitKind = opts && opts.kind !== undefined;
  const targetKind = hasExplicitKind
    ? (opts.kind || "all")
    : (state.objectEntryKindFilter || "all");
  const hasExplicitHistory = opts && opts.history !== undefined;
  const targetHistory = hasExplicitHistory
    ? Boolean(opts.history)
    : Boolean(state.objectShowHistory);
  const apiKind = targetKind !== "all" ? targetKind : undefined;
  const isStaleReq = () =>
    reqToken !== state.objectEntriesReqSeq ||
    state.navEpoch !== startNavEpoch ||
    state.serverChangeGen !== startServerGen ||
    (!deferCommit && Boolean(state.selectedObject?.ref) && state.selectedObject.ref !== objRef) ||
    (!hasExplicitKind && (state.objectEntryKindFilter || "all") !== targetKind) ||
    (!hasExplicitHistory && Boolean(state.objectShowHistory) !== targetHistory);
  if (reset && opts.preserveLoadedCount) {
    const targetCount = Math.max(25, state.objectEntriesDesiredCount || 25, state.objectEntries.length);
    const collected = [];
    const seen = new Set();
    let cursor = undefined;
    let lastTotal = null;
    let lastNextCursor = null;
    try {
      while (true) {
        const pageLimit = Math.min(200, Math.max(25, targetCount - collected.length));
        const res = await client.ls({
          ref: objRef,
          limit: pageLimit,
          cursor,
          kind: apiKind,
          history: targetHistory ? "true" : undefined,
        });
        if (isStaleReq()) {
          return { ok: false, stale: true };
        }
        const batch = Array.isArray(res?.items) ? res.items : [];
        for (const item of batch) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            collected.push(item);
          }
        }
        if (typeof res?.totalMatched === "number") lastTotal = res.totalMatched;
        else if (typeof res?.total === "number") lastTotal = res.total;
        lastNextCursor = res?.nextCursor || null;
        if (!lastNextCursor || collected.length >= targetCount) break;
        cursor = lastNextCursor;
      }
    } catch (err) {
      if (isStaleReq()) {
        return { ok: false, stale: true, error: err };
      }
      if (deferCommit) {
        return { ok: false, stale: false, error: err, deferred: true, objectRef: objRef };
      }
      state.objectEntriesLoading = false;
      state.objectEntriesLoadingMore = false;
      const kindMismatch =
        state.objectEntriesLoadedKind !== undefined &&
        state.objectEntriesLoadedKind !== targetKind;
      const historyMismatch =
        state.objectEntriesLoadedHistory !== undefined &&
        Boolean(state.objectEntriesLoadedHistory) !== targetHistory;
      if (
        opts.clearOnFailure ||
        kindMismatch ||
        historyMismatch ||
        state.objectRevalidating ||
        state.objectSyncedChangeGen !== state.serverChangeGen
      ) {
        state.objectEntries = [];
        state.objectEntriesLoadedRef = null;
        state.objectEntriesTotal = null;
        state.objectEntriesCursor = null;
        state.objectEntriesHasMore = false;
        state.objectEntriesError = err?.message || st("loadEntriesFailed");
      }
      return { ok: false, stale: false, error: err };
    }
    if (isStaleReq()) {
      return { ok: false, stale: true };
    }
    const desiredCount = Math.max(25, targetCount, collected.length);
    if (deferCommit) {
      return {
        ok: true,
        stale: false,
        deferred: true,
        objectRef: objRef,
        items: collected,
        total: lastTotal,
        nextCursor: lastNextCursor,
        desiredCount,
        kind: targetKind,
        history: targetHistory,
      };
    }
    state.objectEntries = collected;
    state.objectEntriesLoadedRef = objRef;
    state.objectEntriesLoadedKind = targetKind;
    state.objectEntriesLoadedHistory = targetHistory;
    state.objectEntriesLoading = false;
    state.objectEntriesLoadingMore = false;
    state.objectEntriesError = null;
    state.objectEntriesTotal = lastTotal;
    state.objectEntriesCursor = lastNextCursor;
    state.objectEntriesHasMore = Boolean(lastNextCursor);
    state.objectEntriesDesiredCount = desiredCount;
    return { ok: true, stale: false };
  }

  let res;
  try {
    res = await client.ls({
      ref: objRef,
      limit: 25,
      cursor: reset ? undefined : (state.objectEntriesCursor || undefined),
      kind: apiKind,
      history: targetHistory ? "true" : undefined,
    });
  } catch (err) {
    if (isStaleReq()) {
      return { ok: false, stale: true, error: err };
    }
    if (deferCommit) {
      return { ok: false, stale: false, error: err, deferred: true, objectRef: objRef };
    }
    if (reset) {
      state.objectEntriesLoading = false;
      state.objectEntriesLoadingMore = false;
      const kindMismatch =
        state.objectEntriesLoadedKind !== undefined &&
        state.objectEntriesLoadedKind !== targetKind;
      const historyMismatch =
        state.objectEntriesLoadedHistory !== undefined &&
        Boolean(state.objectEntriesLoadedHistory) !== targetHistory;
      if (
        opts.clearOnFailure ||
        kindMismatch ||
        historyMismatch ||
        state.objectRevalidating ||
        state.objectSyncedChangeGen !== state.serverChangeGen
      ) {
        state.objectEntries = [];
        state.objectEntriesLoadedRef = null;
        state.objectEntriesTotal = null;
        state.objectEntriesCursor = null;
        state.objectEntriesHasMore = false;
        state.objectEntriesError = err?.message || st("loadEntriesFailed");
      }
    }
    return { ok: false, stale: false, error: err };
  }
  if (isStaleReq()) {
    return { ok: false, stale: true };
  }
  const batch = Array.isArray(res?.items) ? res.items : [];
  const totalVal = typeof res?.totalMatched === "number"
    ? res.totalMatched
    : (typeof res?.total === "number" ? res.total : null);
  const nextCursorVal = res?.nextCursor || null;
  if (deferCommit) {
    return {
      ok: true,
      stale: false,
      deferred: true,
      objectRef: objRef,
      items: batch,
      total: totalVal,
      nextCursor: nextCursorVal,
      desiredCount: Math.max(25, batch.length),
      kind: targetKind,
      history: targetHistory,
    };
  }
  if (reset) {
    state.objectEntries = batch;
    state.objectEntriesDesiredCount = Math.max(25, batch.length);
    state.objectEntriesLoadingMore = false;
  } else {
    if (state.objectEntriesLoadedRef && state.objectEntriesLoadedRef !== objRef) {
      return { ok: false, stale: true };
    }
    const seen = new Set(state.objectEntries.map((x) => x.id));
    for (const item of batch) {
      if (!seen.has(item.id)) state.objectEntries.push(item);
    }
    state.objectEntriesDesiredCount = Math.max(25, state.objectEntriesDesiredCount || 25, state.objectEntries.length);
  }
  state.objectEntriesLoadedRef = objRef;
  state.objectEntriesLoadedKind = targetKind;
  state.objectEntriesLoadedHistory = targetHistory;
  state.objectEntriesLoading = false;
  state.objectEntriesError = null;
  state.objectEntriesTotal = totalVal;
  state.objectEntriesCursor = nextCursorVal;
  state.objectEntriesHasMore = Boolean(state.objectEntriesCursor);
  return { ok: true, stale: false };
}

async function selectObjectByRef(objRef, openInspector = false, opts = {}) {
  const isSilentRefresh = Boolean(opts.silent && opts.expectedNavEpoch === undefined);
  const myNavEpoch = opts.expectedNavEpoch !== undefined
    ? opts.expectedNavEpoch
    : (isSilentRefresh ? state.navEpoch : advanceNavEpoch());
  const prevRef = state.selectedObject?.ref || null;
  const isSameObject = Boolean(prevRef && prevRef === objRef);
  const isStaleNav = () =>
    myNavEpoch !== state.navEpoch ||
    (isSilentRefresh && isSameObject && state.selectedObject?.ref !== objRef);
  const showProgress = Boolean(opts.showProgress) || ((!opts.silent || Boolean(opts.revalidating)) && !opts.skipRender);
  const progressToken = showProgress ? startWorkspaceNavProgress() : null;
  try {
    let res = null;
    let streamRes = null;
    let syncedGen = state.serverChangeGen;
    let objMetaReqSeq = 0;
    let showStartPulseRefreshSeq = state.pumpPulseRefreshSeq || 0;
    let showStartPulseApplySeq = state.pulseApplySeq || 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      syncedGen = state.serverChangeGen;
      objMetaReqSeq = (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
      showStartPulseRefreshSeq = state.pumpPulseRefreshSeq || 0;
      showStartPulseApplySeq = state.pulseApplySeq || 0;
      [res, streamRes] = await Promise.all([
        client.show(
          objRef,
          {},
          Boolean(opts.background) || Boolean(opts.revalidating) || attempt > 0
            ? { revalidate: true }
            : undefined,
        ),
        loadObjectEntries(objRef, true, {
          preserveLoadedCount: Boolean(opts.preserveLoadedCount && isSameObject),
          clearOnFailure: !isSameObject || Boolean(opts.revalidating),
          deferCommit: !isSameObject,
          kind: !isSameObject ? "all" : undefined,
          history: !isSameObject ? false : undefined,
        }),
      ]);
      if (isStaleNav()) return false;
      if (state.serverChangeGen === syncedGen) break;
      res = null;
      streamRes = null;
    }
    if (!res) return false;
    if (progressToken !== null) stopWorkspaceNavProgress(progressToken);
    if (res?.refType === "object" && res.card) {
      const canonicalChanged = !prevRef || prevRef !== res.card.ref;
      if (!opts.keepSearch) {
        invalidateSearchGeneration(state.canvasSearch);
        state.canvasSearch.active = false;
        activeCanvasSearchUpdater = null;
      }
      if (!opts.keepReader) {
        if (typeof invalidateAttachmentPreview === "function") invalidateAttachmentPreview();
        teardownStudioReader();
        state.openEntry = null;
        state.focusedEntryId = null;
        state.focusedEntry = null;
        state.selectedChain = null;
        state.previousObject = null;
        state.actorActivity = null;
        state.unfiledTriageOpen = false;
      } else {
        teardownObjectNarrativeMarkdown();
      }
      state.selectedObject = res.card;
      state.objectMethodologies = Array.isArray(res.card.methodologies)
        ? res.card.methodologies
        : (Array.isArray(res.card.applicableGuidance?.methodologies)
          ? res.card.applicableGuidance.methodologies
          : []);
      state.objectGovernanceStats = res.card.governanceStats || null;
      const canonicalObjRef = res.card.ref || objRef;
      if (canonicalChanged) {
        state.objectEntriesReqSeq = (state.objectEntriesReqSeq || 0) + 1;
      }
      if (streamRes?.deferred && streamRes.ok && !streamRes.stale) {
        state.objectEntries = Array.isArray(streamRes.items) ? streamRes.items : [];
        state.objectEntriesLoadedRef = canonicalObjRef;
        state.objectEntriesLoadedKind = streamRes.kind || "all";
        state.objectEntriesLoadedHistory = Boolean(streamRes.history);
        state.objectEntriesTotal = streamRes.total ?? null;
        state.objectEntriesCursor = streamRes.nextCursor || null;
        state.objectEntriesHasMore = Boolean(streamRes.nextCursor);
        state.objectEntriesDesiredCount = Math.max(25, streamRes.desiredCount || state.objectEntries.length);
        state.objectEntriesLoadingMore = false;
        state.objectEntriesLoadMoreSeq = (state.objectEntriesLoadMoreSeq || 0) + 1;
      } else if (streamRes && streamRes.ok && !streamRes.stale) {
        state.objectEntriesLoadedRef = canonicalObjRef;
      } else if (canonicalChanged) {
        state.objectEntries = [];
        state.objectEntriesLoadedRef = null;
        state.objectEntriesTotal = null;
        state.objectEntriesCursor = null;
        state.objectEntriesHasMore = false;
      }
      state.selectedObjectActivePeers = Array.isArray(res.activePeers) ? res.activePeers : [];
      const pulseRefreshArrivedDuringShow =
        (state.pumpPulseRefreshSeq || 0) !== showStartPulseRefreshSeq;
      const pulseListAppliedDuringShow =
        (state.pulseApplySeq || 0) !== showStartPulseApplySeq;
      if (
        pulseRefreshArrivedDuringShow &&
        (state.pulseAppliedRefreshSeq || 0) < (state.pumpPulseRefreshSeq || 0)
      ) {
        // A WS pulse_refresh revocation arrived while /v1/show was in flight and its follow-up
        // GET /v1/pulse has not landed yet: fail closed so pre-revocation res.activePeers cannot
        // resurrect a revoked peer. The in-flight GET /v1/pulse will repopulate authorized peers.
        state.selectedObjectActivePeers = [];
      } else if (pulseRefreshArrivedDuringShow || pulseListAppliedDuringShow) {
        if (typeof reconcileSelectedObjectActivePeers === "function") {
          reconcileSelectedObjectActivePeers(state.latestAuthoritativePulseById || undefined);
        }
      }
      state.focusedObjectRef = res.card.ref || objRef;
      state.railCliCommand = null;
      revealObjectInSidebar(res.card, { scrollIntoView: canonicalChanged || !opts.silent });
      if (res.card.object?.id) {
        const oid = res.card.object.id;
        const nextScope = typeof res.card.object.scope === "string" ? res.card.object.scope : "";
        const nextAliases = Array.isArray(res.card.aliases) ? res.card.aliases.map(String) : [];
        if (typeof applyObjectMetaUpdate === "function") {
          applyObjectMetaUpdate(
            oid,
            { scope: nextScope, aliases: nextAliases },
            { sourceGen: syncedGen, reqSeq: objMetaReqSeq },
          );
        } else if (syncedGen === (state.serverChangeGen ?? 0)) {
          if (nextScope) state.objectScopeCache.set(oid, nextScope);
          else state.objectScopeCache.delete(oid);
          if (nextAliases.length > 0) state.objectAliasesCache.set(oid, nextAliases);
          else state.objectAliasesCache.delete(oid);
          for (const obj of state.visibleObjects || []) {
            if (obj && obj.id === oid) {
              obj.scope = nextScope;
              obj.aliases = nextAliases;
            }
          }
        }
      }
      if (canonicalChanged) {
        state.objectRulesExpanded = false;
        state.objectGuidanceTab = "binding";
        state.objectPeersExpanded = false;
        state.objectDecisionsExpanded = false;
        state.objectStaleCardExpanded = false;
        state.objectStaleCardLoading = false;
        state.objectStaleCardHistoricMd = null;
        state.objectStaleCardHistoricCardId = null;
        state.objectEntriesLoadingMore = false;
        state.objectEntriesDesiredCount = Math.max(25, state.objectEntries.length);
        state.objectShowHistory = false;
        state.objectEntryKindFilter = "all";
        resetObjectStreamSearch({ closeInput: true, silent: true });
        state.objectMentionsExpanded = false;
        state.objectMentionsLoading = false;
        state.objectMentionsItems = [];
        state.objectMentionsTotal = 0;
        state.objectMentionsSkippedAliases = Array.isArray(res.card.skippedGenericAliases)
          ? res.card.skippedGenericAliases
          : [];
        state.objectMentionsApproximate = Boolean(res.card.unfiledMentionsApproximate);
        state.objectMentionsItemStatus = new Map();
      } else if (
        res.card.cardFreshness?.status !== "hard_stale" ||
        (res.card.narrativeCard?.id || null) !== state.objectStaleCardHistoricCardId
      ) {
        state.objectStaleCardExpanded = false;
        state.objectStaleCardHistoricMd = null;
        state.objectStaleCardHistoricCardId = null;
      }
      // If initial loadObjectEntries was superseded (stale) or failed on a non-canonical ref, retry with canonical ref
      if (
        streamRes &&
        (!streamRes.ok || streamRes.stale) &&
        (streamRes.stale || (res.card.ref && res.card.ref !== objRef))
      ) {
        streamRes = await loadObjectEntries(canonicalObjRef, true, {
          clearOnFailure: true,
          kind: canonicalChanged ? "all" : undefined,
          history: canonicalChanged ? false : undefined,
        });
        if (isStaleNav()) return false;
      }
      state.objectRevalidating = false;
      state.objectEntriesLoading = false;
      if (streamRes && !streamRes.ok && !streamRes.stale) {
        state.objectEntries = [];
        state.objectEntriesLoadedRef = null;
        state.objectEntriesTotal = null;
        state.objectEntriesCursor = null;
        state.objectEntriesHasMore = false;
        state.objectLoadError = streamRes.error?.message || st("loadObjectFailed");
        state.objectEntriesError = streamRes.error?.message || st("loadEntriesFailed");
        state.objectSyncedChangeGen = -1;
        state.objectSyncedRef = null;
      } else if (
        (!streamRes || (streamRes.ok && !streamRes.stale)) &&
        state.serverChangeGen === syncedGen
      ) {
        state.objectLoadError = null;
        state.objectEntriesError = null;
        state.objectSyncedChangeGen = syncedGen;
        state.objectSyncedRef = canonicalObjRef;
      } else {
        state.objectLoadError = null;
        state.objectEntriesError = null;
        state.objectSyncedChangeGen = -1;
        state.objectSyncedRef = null;
      }
      if (openInspector) {
        state.inspectorOpen = true;
      } else if (!state.inspectorPinned) {
        state.inspectorOpen = false;
      }
      if (!opts.skipUrlSync) syncUrlFromState(Boolean(opts.replaceUrl));
      if (!opts.skipRender) {
        if (!opts.silent && canonicalChanged) {
          renderWithNav({ kind: "object-enter" });
        } else {
          render();
        }
        if (!opts.silent && !opts.skipCursorSync) {
          void syncStudioSelfCursor({ refreshList: true });
        }
      }
      return !(streamRes && !streamRes.ok && !streamRes.stale);
    }
  } catch (err) {
    if (!isStaleNav()) {
      const wasStaleOrReval = Boolean(
        opts.revalidating ||
          state.objectRevalidating ||
          state.objectEntriesLoading ||
          state.objectSyncedChangeGen !== state.serverChangeGen,
      );
      if (wasStaleOrReval && state.selectedObject?.ref === objRef) {
        const errMsg = err?.message || st("loadObjectFailed");
        state.selectedObject = {
          ...state.selectedObject,
          rules: [],
          methodologies: [],
          governanceStats: null,
          applicableGuidance: null,
          activeDecisions: { items: [], totalCount: 0 },
          recentProposals: { items: [], totalCount: 0, olderCount: 0 },
          pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
          narrativeCard: null,
        };
        state.objectMethodologies = [];
        state.objectGovernanceStats = null;
        state.objectRevalidating = false;
        state.objectEntriesLoading = false;
        state.objectEntriesLoadingMore = false;
        state.objectEntries = [];
        state.objectEntriesLoadedRef = null;
        state.objectEntriesTotal = null;
        state.objectEntriesCursor = null;
        state.objectEntriesHasMore = false;
        state.objectMentionsItems = [];
        state.objectMentionsExpanded = false;
        state.objectLoadError = errMsg;
        state.objectEntriesError = errMsg;
        state.objectSyncedChangeGen = -1;
        state.objectSyncedRef = null;
        if (!opts.skipRender) {
          if (typeof activeObjectStreamSearchUpdater === "function") {
            activeObjectStreamSearchUpdater({ animate: false, reason: "error" });
          }
          render();
        }
      } else if (!opts.silent) {
        showToast(err?.message || st("loadObjectFailed"));
      }
    }
  } finally {
    if (progressToken !== null) {
      stopWorkspaceNavProgress(progressToken);
    }
  }
  return false;
}

async function fetchFlatEntry(entryId, opts = {}) {
  const showReqOpts = opts && opts.revalidate === true ? { revalidate: true } : undefined;
  const includeDescendantSeabed = Boolean(opts && opts.includeDescendantSeabed);
  const showParams = includeDescendantSeabed
    ? { full: true, include_descendant_seabed: "true" }
    : { full: true };
  const showPromise = client.show(entryId, showParams, showReqOpts);
  const chainPromise = entryId.startsWith("rec_")
    ? client.chain(entryId).catch(() => null)
    : Promise.resolve(null);
  if (typeof closeAttachmentPreviewIfStale === "function") {
    void showPromise.then(
      (res) => {
        const isMissing = !res || (res.refType !== "entry" && res.refType !== "attachment");
        const rec = res?.refType === "entry" && res.entry?.kind === "record" ? res.entry.record : null;
        const sb = res?.refType === "entry" && res.entry?.kind === "seabed" ? res.entry.seabed : null;
        const isRedacted = Boolean(
          rec?.redactedAt ||
          rec?.status === "retracted" ||
          sb?.redactedAt ||
          sb?.status === "retracted" ||
          (res?.refType === "attachment" && res.attachment?.redactedAt),
        );
        if (isMissing || isRedacted) {
          closeAttachmentPreviewIfStale(entryId);
        }
      },
      (err) => {
        if (err?.status === 403 || err?.status === 404 || opts?.revalidate === true) {
          closeAttachmentPreviewIfStale(entryId);
        }
      },
    );
  }
  const [showRes, chainRes] = await Promise.all([showPromise, chainPromise]);
  if (showRes?.refType === "attachment" && showRes.attachment) {
    const a = showRes.attachment;
    const captionText = String(showRes.content || "");
    return {
      flat: {
        id: a.id,
        kind: "attachment",
        sourceType: "attachment",
        status: "active",
        title: a.filename || a.id,
        body: captionText,
        realmPath: a.realmPath || "/",
        createdAt: a.createdAt || null,
        authorId: a.createdBy || null,
        parentEntryId: a.entryId || null,
        ...(includeDescendantSeabed ? { includeDescendantSeabed: true } : {}),
        objectIds: [],
        objectRefs: [],
        resourceTags: [],
        aboutExplicitNone: false,
        attachments: [
          {
            id: a.id,
            filename: a.filename,
            mime: a.mime,
            bytes: a.bytes,
            caption: captionText,
            previewMode: a.previewMode,
          },
        ],
      },
      chainRes: null,
    };
  }
  if (showRes?.refType !== "entry") return null;
  const e = showRes.entry;
  const rawAttachments = Array.isArray(showRes.attachments)
    ? showRes.attachments
    : (Array.isArray(e.attachments) ? e.attachments : []);
  const linkedMeta = {
    objectIds: Array.isArray(e.objectIds) ? e.objectIds : [],
    objectRefs: Array.isArray(e.objectRefs) ? e.objectRefs : [],
    resourceTags: Array.isArray(e.resourceTags) ? e.resourceTags : [],
    attachments: rawAttachments,
    ...(includeDescendantSeabed ? { includeDescendantSeabed: true } : {}),
  };
  const flat = e.kind === "record"
    ? {
        ...e.record,
        ...linkedMeta,
        sourceType: "record",
        aboutExplicitNone: Boolean(e.record?.aboutExplicitNone),
        realmPath: e.realmPath,
        body: showRes.content,
      }
    : e.kind === "seabed"
      ? {
          ...e.seabed,
          ...linkedMeta,
          sourceType: "seabed",
          aboutExplicitNone: false,
          realmPath: e.realmPath,
          title: e.seabed.kind + ":" + e.seabed.id,
          body: showRes.content,
        }
      : {
          id: entryId,
          title: entryId,
          ...linkedMeta,
          sourceType: e.kind || "other",
          aboutExplicitNone: false,
          body: showRes.content,
        };
  return { flat, chainRes };
}

async function refreshAfterEntryObjectMutation(entryId, originRealmPath) {
  state.objectSyncedChangeGen = -1;
  state.objectSyncedRef = null;
  if (state.actorActivity) {
    state.actorActivity.syncDirty = true;
  }
  const shouldRefreshUnfiled =
    state.unfiledTriageOpen || state.unfiledEntriesRealmPath === originRealmPath;
  const briefStartGen = state.serverChangeGen;
  const briefMetaSeq = (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
  const [fetched, briefRes] = await Promise.all([
    fetchFlatEntry(entryId, { revalidate: true }).catch(() => null),
    client.brief(originRealmPath).catch(() => null),
    loadRealmEntries(originRealmPath, true, { preserveLoadedCount: true }).catch(() => null),
    shouldRefreshUnfiled
      ? loadUnfiledEntries(originRealmPath, true, { preserveStatus: true }).catch(() => null)
      : Promise.resolve(null),
  ]);
  if (fetched?.flat && state.openEntry?.id === entryId) {
    state.openEntry = fetched.flat;
    if (state.focusedEntryId === entryId) {
      state.focusedEntry = fetched.flat;
      state.selectedChain = fetched.chainRes;
    }
  }
  if (briefRes?.refType === "realm" && state.activeRealmPath === originRealmPath) {
    state.brief = briefRes.brief;
    state.realmMethodologies = Array.isArray(state.brief?.middleMind?.methodologies)
      ? state.brief.middleMind.methodologies
      : (Array.isArray(state.brief?.applicableGuidance?.methodologies)
        ? state.brief.applicableGuidance.methodologies
        : []);
    state.realmGovernanceStats = state.brief?.governanceStats || null;
    cacheObjectScopesFromBriefAndRealm({
      sourceGen: briefStartGen,
      reqSeq: briefMetaSeq,
      includeRealmObjects: false,
    });
  }
  render();
  if (!state.openEntry && state.selectedObject?.ref && typeof selectObjectByRef === "function") {
    void selectObjectByRef(state.selectedObject.ref, false, {
      silent: true,
      skipUrlSync: true,
      preserveLoadedCount: true,
      revalidating: true,
    });
  } else if (!state.openEntry && state.actorActivity && typeof requestActorActivitySync === "function") {
    void requestActorActivitySync(state.actorActivity, { immediate: true, forceFullWindow: true });
  }
  if (
    state.popover &&
    state.popover.kind === "reader-object-picker" &&
    state.popover.entryId === entryId &&
    typeof state.popover.syncPopover === "function"
  ) {
    state.popover.syncPopover();
  }
}

async function unlinkReaderEntryObject(entryId, objectRef) {
  const key = entryId + "|" + objectRef.toLowerCase();
  if (state.readerObjectMutatingRefs.has(key)) return;
  const originRealmPath = state.activeRealmPath;
  state.readerObjectMutatingRefs.add(key);
  state.objectSyncedChangeGen = -1;
  state.objectSyncedRef = null;
  if (state.actorActivity) {
    state.actorActivity.syncDirty = true;
  }
  state.readerObjectError = null;
  render();
  try {
    await client.objects.unlink(objectRef, entryId);
    await refreshAfterEntryObjectMutation(entryId, originRealmPath);
    showToast(st("unlinkedObjectToast", objectRef));
  } catch (err) {
    const msg = formatApiErrorByCode(err, "unlinkFailed");
    const cliCommand = extractErrorTryCmd(err);
    if (state.openEntry?.id === entryId) {
      state.readerObjectError = { entryId, message: msg, cliCommand };
    }
    showToast(msg);
  } finally {
    state.readerObjectMutatingRefs.delete(key);
    render();
    if (
      state.popover &&
      state.popover.kind === "reader-object-picker" &&
      state.popover.entryId === entryId &&
      typeof state.popover.syncPopover === "function"
    ) {
      state.popover.syncPopover();
    }
  }
}

async function toggleReaderEntryObject(entryId, objectRef, currentlyLinked) {
  const key = entryId + "|" + objectRef.toLowerCase();
  if (state.readerObjectMutatingRefs.has(key)) return;
  const originRealmPath = state.activeRealmPath;
  state.readerObjectMutatingRefs.add(key);
  state.objectSyncedChangeGen = -1;
  state.objectSyncedRef = null;
  if (state.actorActivity) {
    state.actorActivity.syncDirty = true;
  }
  state.readerObjectError = null;
  if (state.popover?.kind === "reader-object-picker" && typeof state.popover.syncPopover === "function") {
    state.popover.syncPopover();
  }
  try {
    if (currentlyLinked) {
      await client.objects.unlink(objectRef, entryId);
    } else {
      await client.objects.link(objectRef, entryId);
    }
    await refreshAfterEntryObjectMutation(entryId, originRealmPath);
    showToast(currentlyLinked ? st("unlinkedObjectToast", objectRef) : st("linkedObjectToast", objectRef));
  } catch (err) {
    const msg = formatApiErrorByCode(err, currentlyLinked ? "unlinkFailed" : "linkFailed");
    const cliCommand = extractErrorTryCmd(err);
    if (state.openEntry?.id === entryId) {
      state.readerObjectError = { entryId, message: msg, cliCommand };
    }
    showToast(msg);
  } finally {
    state.readerObjectMutatingRefs.delete(key);
    render();
    if (
      state.popover &&
      state.popover.kind === "reader-object-picker" &&
      state.popover.entryId === entryId &&
      typeof state.popover.syncPopover === "function"
    ) {
      state.popover.syncPopover();
    }
  }
}

async function markReaderEntryNoObject(entryId) {
  const key = entryId + "|none";
  if (state.readerObjectMutatingRefs.has(key)) return;
  const originRealmPath = state.activeRealmPath;
  state.readerObjectMutatingRefs.add(key);
  state.objectSyncedChangeGen = -1;
  state.objectSyncedRef = null;
  if (state.actorActivity) {
    state.actorActivity.syncDirty = true;
  }
  state.readerObjectError = null;
  try {
    await client.objects.link("none", entryId);
    closePopover();
    await refreshAfterEntryObjectMutation(entryId, originRealmPath);
    showToast(st("markedNoObjectToast"));
  } catch (err) {
    const msg = formatApiErrorByCode(err, "linkFailed");
    const cliCommand = extractErrorTryCmd(err);
    if (state.openEntry?.id === entryId) {
      state.readerObjectError = { entryId, message: msg, cliCommand };
    }
    showToast(msg);
  } finally {
    state.readerObjectMutatingRefs.delete(key);
    render();
    if (
      state.popover &&
      state.popover.kind === "reader-object-picker" &&
      state.popover.entryId === entryId &&
      typeof state.popover.syncPopover === "function"
    ) {
      state.popover.syncPopover();
    }
  }
}

function pickInitialReaderView(flat, requestedView) {
  const rawBody = String(flat?.body || flat?.snippet || "");
  const payloadIdx = rawBody.indexOf("\n## Payload\n");
  const mainBody = payloadIdx >= 0 ? rawBody.slice(0, payloadIdx).trim() : rawBody;
  const isHtmlDoc = looksLikeHtmlDoc(mainBody, flat?.sourceRef);
  if (requestedView === "raw") return "raw";
  if (requestedView === "html" && isHtmlDoc) return "html";
  if (requestedView === "md") return "md";
  return isHtmlDoc ? "html" : "md";
}

async function openEntryInCenter(entryId, opts = {}) {
  if (entryId && state.openEntry?.id !== entryId && state.focusedEntryId !== entryId && typeof invalidateAttachmentPreview === "function") {
    invalidateAttachmentPreview();
  }
  const myNavEpoch = opts.expectedNavEpoch !== undefined
    ? opts.expectedNavEpoch
    : (opts.silent ? state.navEpoch : advanceNavEpoch());
  const showProgress = Boolean(opts.showProgress) || !opts.silent;
  const progressToken = showProgress ? startWorkspaceNavProgress() : null;
  try {
    if (opts.fromSearch && pendingCursorSyncPromise) {
      await pendingCursorSyncPromise;
      if (state.navEpoch !== myNavEpoch) return;
    }
    if (!state.openEntry) {
      const wsScroll = document.querySelector(".workspace-scroll");
      if (wsScroll) state.savedListScrollTop = wsScroll.scrollTop;
    }
    let fetched = null;
    let fetchedGen = state.serverChangeGen;
    const includeDescendantSeabed = Boolean(opts.includeDescendantSeabed);
    for (let attempt = 0; attempt < 5; attempt++) {
      fetchedGen = state.serverChangeGen;
      fetched = await fetchFlatEntry(entryId, {
        revalidate: attempt > 0,
        includeDescendantSeabed,
      });
      if (state.navEpoch !== myNavEpoch) return;
      if (state.serverChangeGen === fetchedGen) break;
      // Intervening WS server change arrived while /v1/show was in flight: discard stale payload and re-fetch authoritative state.
      fetched = null;
    }
    if (progressToken !== null) stopWorkspaceNavProgress(progressToken);
    if (!fetched) return;
    const { flat, chainRes } = fetched;
    const activeObj = state.selectedObject || state.previousObject;
    if (opts.fromActor) {
      state.previousObject = null;
    } else if (opts.fromObject === false) {
      state.previousObject = null;
      if (!opts.keepActor) {
        state.actorActivity = null;
      }
    } else if ((opts.fromObject || state.selectedObject) && activeObj) {
      state.previousObject = activeObj;
      state.actorActivity = null;
    } else if (!state.previousObject) {
      state.previousObject = null;
    }
    state.selectedObject = null;
    state.focusedObjectRef = null;
    if (state.openEntry?.id && state.openEntry.id !== flat.id && typeof invalidateAttachmentPreview === "function") {
      invalidateAttachmentPreview();
    }
    state.openEntry = flat;
    state.readerSyncedChangeGen = fetchedGen;
    state.readerSyncedEntryId = flat.id;
    state.readerRevalidatingError = null;
    state.focusedEntryId = flat.id;
    state.focusedEntry = flat;
    state.selectedChain = chainRes;
    state.railCliCommand = null;
    state.readerObjectError = null;
    state.readerView = pickInitialReaderView(flat, opts.requestedView || null);
    if (window.innerWidth > 1120) {
      state.inspectorOpen = true;
    }
    if (flat.realmPath && state.realms.some((r) => r.path === flat.realmPath)) {
      expandAncestorsForPath(flat.realmPath);
    }
    if (!opts.skipUrlSync) {
      syncUrlFromState(Boolean(opts.replaceUrl));
    }
    if (opts.silent) {
      render();
    } else {
      renderWithNav({ kind: "reader-enter" });
      if (!opts.skipCursorSync) {
        void syncStudioSelfCursor({ refreshList: true });
      }
    }
  } catch (err) {
    if (state.navEpoch !== myNavEpoch) return;
    if (progressToken !== null) stopWorkspaceNavProgress(progressToken);
    showToast(err?.message || st("loadEntryFailed"));
  } finally {
    if (progressToken !== null) stopWorkspaceNavProgress(progressToken);
  }
}

function closeReaderToList(opts = {}) {
  if (!opts.preserveNavEpoch) {
    advanceNavEpoch();
  }
  if (!state.openEntry) return;
  if (typeof invalidateAttachmentPreview === "function") invalidateAttachmentPreview();
  teardownStudioReader();
  const returnObj = opts.ignorePreviousObject ? null : state.previousObject;
  state.previousObject = null;
  if (opts.ignorePreviousActor) {
    state.actorActivity = null;
  }
  const returnActor = !returnObj ? state.actorActivity : null;
  const hasPendingLocalMutation = Boolean(
    (state.readerObjectMutatingRefs && state.readerObjectMutatingRefs.size > 0) ||
    state.writeSubmitting,
  );
  const canReuseReturnActor = Boolean(
    returnActor &&
    returnActor.actorId &&
    !hasPendingLocalMutation &&
    returnActor.status === "done" &&
    !returnActor.error &&
    !returnActor.revalidating &&
    !returnActor.syncDirty &&
    !returnActor.syncInFlight &&
    returnActor.syncedChangeGen === state.serverChangeGen &&
    (returnActor.syncedKind || "all") === (returnActor.kindFilter || "all") &&
    Array.isArray(returnActor.items),
  );
  if (returnActor) {
    returnActor.pendingFilterAnimate = false;
    returnActor.pendingDelayedLoading = false;
    if (!canReuseReturnActor) {
      // Physically clear cached rows while preserving loaded depth so failed or held revalidation can never redisplay redacted records.
      returnActor.desiredCount = Math.max(
        ACTOR_ACTIVITY_PAGE_SIZE,
        returnActor.desiredCount || ACTOR_ACTIVITY_PAGE_SIZE,
        returnActor.items.length,
      );
      returnActor.items = [];
      returnActor.nextCursor = null;
      returnActor.hasMore = false;
      returnActor.revalidating = true;
      returnActor.status = "loading";
      returnActor.error = null;
    }
  }
  state.openEntry = null;
  state.readerRevalidatingError = null;
  state.readerSyncedChangeGen = -1;
  state.readerSyncedEntryId = null;
  state.focusedEntryId = null;
  state.focusedEntry = null;
  state.selectedChain = null;
  state.railCliCommand = null;
  state.readerObjectError = null;
  const hasActiveCanvasSearch = Boolean(
    !returnActor && state.canvasSearch?.active && String(state.canvasSearch.q || "").trim(),
  );
  const hasActiveObjSearch = Boolean(
    !hasActiveCanvasSearch && returnObj && String(state.objectStreamSearchQuery || "").trim(),
  );
  const hasActiveRealmSearch = Boolean(
    !returnObj && !returnActor && !state.canvasSearch?.active && String(state.entrySearchFilter || "").trim(),
  );
  const canReuseReturnObj = Boolean(
    returnObj &&
    returnObj.ref &&
    !hasPendingLocalMutation &&
    !hasActiveCanvasSearch &&
    !hasActiveObjSearch &&
    state.objectSyncedRef === returnObj.ref &&
    state.objectSyncedChangeGen === state.serverChangeGen &&
    (!state.objectEntriesLoadedRef || state.objectEntriesLoadedRef === returnObj.ref) &&
    !state.objectRevalidating &&
    !state.objectLoadError &&
    !state.objectEntriesLoading &&
    !state.objectEntriesError &&
    !state.objectEntriesLoadingMore &&
    (state.objectEntriesLoadedKind || "all") === (state.objectEntryKindFilter || "all") &&
    Boolean(state.objectEntriesLoadedHistory) === Boolean(state.objectShowHistory) &&
    !state.objectMentionsExpanded &&
    !state.objectMentionsLoading &&
    !state.objectStaleCardExpanded &&
    !state.objectStaleCardLoading,
  );
  if (hasActiveCanvasSearch) {
    if (returnObj) {
      state.selectedObject = {
        ...returnObj,
        rules: [],
        methodologies: [],
        governanceStats: null,
        applicableGuidance: null,
        activeDecisions: { items: [], totalCount: 0 },
        recentProposals: { items: [], totalCount: 0, olderCount: 0 },
        pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
        narrativeCard: null,
      };
      state.objectMethodologies = [];
      state.objectGovernanceStats = null;
      state.focusedObjectRef = returnObj.ref || null;
      state.objectEntries = [];
      state.objectEntriesLoadedRef = null;
      state.objectEntriesCursor = null;
      state.objectEntriesHasMore = false;
      state.objectMentionsItems = [];
      state.objectMentionsExpanded = false;
      state.objectSyncedChangeGen = -1;
      state.objectSyncedRef = null;
    }
    invalidateSearchGeneration(state.canvasSearch);
    state.canvasSearch.items = [];
    state.canvasSearch.highlights = {};
    state.canvasSearch.scopeSummary = null;
    state.canvasSearch.nextCursor = null;
    state.canvasSearch.hasMore = false;
    state.canvasSearch.executedSignature = "";
    state.canvasSearch.syncedChangeGen = -1;
    state.canvasSearch.status = "loading";
    state.canvasSearch.error = null;
  } else if (returnObj) {
    if (canReuseReturnObj) {
      state.selectedObject = returnObj;
      state.objectMethodologies = Array.isArray(returnObj.methodologies)
        ? returnObj.methodologies
        : (Array.isArray(returnObj.applicableGuidance?.methodologies)
          ? returnObj.applicableGuidance.methodologies
          : []);
      state.objectGovernanceStats = returnObj.governanceStats || null;
      state.focusedObjectRef = returnObj.ref || null;
      state.objectRevalidating = false;
      state.objectLoadError = null;
    } else {
      state.objectEntriesDesiredCount = Math.max(
        25,
        state.objectEntriesDesiredCount || 25,
        state.objectEntries.length,
      );
      // Keep only non-entry shell identity while revalidating; never flash stale rules/decisions/proposals/narrative/stream rows.
      state.selectedObject = {
        ...returnObj,
        rules: [],
        methodologies: [],
        governanceStats: null,
        applicableGuidance: null,
        activeDecisions: { items: [], totalCount: 0 },
        recentProposals: { items: [], totalCount: 0, olderCount: 0 },
        pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
        narrativeCard: null,
      };
      state.objectMethodologies = [];
      state.objectGovernanceStats = null;
      state.focusedObjectRef = returnObj.ref || null;
      state.objectEntries = [];
      state.objectEntriesLoadedRef = null;
      state.objectEntriesCursor = null;
      state.objectEntriesHasMore = false;
      state.objectMentionsItems = [];
      state.objectMentionsExpanded = false;
      state.objectRevalidating = true;
      state.objectLoadError = null;
      state.objectSyncedChangeGen = -1;
      state.objectSyncedRef = null;
      if (hasActiveObjSearch) {
        cancelPendingObjectStreamSearchTimer();
        state.objectStreamSearch.seq += 1;
        abortInFlightObjectStreamSearch();
        state.objectStreamSearch.items = [];
        state.objectStreamSearch.highlights = {};
        state.objectStreamSearch.nextCursor = null;
        state.objectStreamSearch.hasMore = false;
        state.objectStreamSearch.executedSignature = "";
        state.objectStreamSearch.syncedChangeGen = -1;
        state.objectStreamSearch.status = "loading";
        state.objectStreamSearch.error = null;
      }
    }
  } else if (!returnActor) {
    if (hasActiveRealmSearch) {
      cancelPendingRealmSearchTimer();
      state.realmSearch.seq += 1;
      abortInFlightRealmSearch();
      state.realmSearch.items = [];
      state.realmSearch.highlights = {};
      state.realmSearch.nextCursor = null;
      state.realmSearch.hasMore = false;
      state.realmSearch.executedSignature = "";
      state.realmSearch.syncedChangeGen = -1;
      state.realmSearch.status = "loading";
      state.realmSearch.error = null;
    }
    if (hasPendingLocalMutation || state.realmSyncedChangeGen !== state.serverChangeGen) {
      state.realmEntriesDesiredCount = Math.max(
        25,
        state.realmEntriesDesiredCount || 25,
        state.realmEntries.length,
      );
      state.realmEntries = [];
      state.realmEntriesCursor = null;
      state.realmEntriesHasMore = false;
      state.realmEntriesRevalidating = true;
      state.realmEntriesError = null;
    }
  }
  state.restoreListScrollPending = true;
  if (!state.inspectorPinned) {
    state.inspectorOpen = false;
  }
  if (!opts.skipUrlSync) {
    syncUrlFromState(Boolean(opts.replaceUrl));
  }
  if (opts.silent) {
    render();
  } else {
    renderWithNav({ kind: "reader-exit" });
    if (!opts.skipCursorSync) {
      void syncStudioSelfCursor({ refreshList: true });
    }
  }
  if (returnActor && !canReuseReturnActor && state.actorActivity === returnActor) {
    const progressToken = opts.silent ? null : startWorkspaceNavProgress();
    void requestActorActivitySync(returnActor, { immediate: true, forceFullWindow: true }).finally(() => {
      if (progressToken !== null) stopWorkspaceNavProgress(progressToken);
    });
  } else if (hasActiveCanvasSearch) {
    runCanvasSearch({ immediate: true, allowSingleChar: true });
  } else if (returnObj && !canReuseReturnObj && state.selectedObject?.ref === returnObj.ref) {
    if (hasActiveObjSearch) {
      runObjectStreamSearch(returnObj.ref, { immediate: true, allowSingleChar: true });
    }
    void selectObjectByRef(returnObj.ref, false, {
      silent: true,
      skipUrlSync: true,
      preserveLoadedCount: true,
      revalidating: true,
    });
  } else if (!returnActor) {
    if (hasActiveRealmSearch) {
      runRealmEntriesSearch({ immediate: true, allowSingleChar: true });
    }
    if (state.realmEntriesRevalidating) {
      void selectRealm(state.activeRealmPath, undefined, {
        background: true,
        skipUrlSync: true,
        preserveLoadedCount: true,
      });
    }
  }
}

function getActorLivePulses(actorId) {
  if (!actorId) return [];
  const needle = normalizeActorKey(actorId);
  const source = Array.isArray(state.pendingPulsePatch?.pulses)
    ? state.pendingPulsePatch.pulses
    : (state.pulses || []);
  return source
    .filter((p) => p && normalizeActorKey(p.actorId) === needle)
    .slice()
    .sort(comparePulsesByActionTime);
}

function actorActivityItemFilterKey(item) {
  if (!item) return "entry";
  if (item.sourceType === "seabed") return "raw";
  return kindMeta(item.kind).key;
}

function getFilteredActorActivityItems() {
  const aa = state.actorActivity;
  if (!aa || aa.revalidating || !Array.isArray(aa.items)) return [];
  const kf = aa.kindFilter || "all";
  if (kf === "all") return aa.items;
  return aa.items.filter((item) => actorActivityItemFilterKey(item) === kf);
}

const ACTOR_ACTIVITY_PAGE_SIZE = 30;
const ACTOR_ACTIVITY_REFRESH_PAGE_SIZE = 50;
const ACTOR_ACTIVITY_DEEP_DEBOUNCE_MS = 120;

function isActorActivityActiveCenterView(aa) {
  return Boolean(
    aa &&
      state.actorActivity === aa &&
      !state.openEntry &&
      !state.selectedObject &&
      !state.canvasSearch.active,
  );
}

function commitActorActivityUiIfVisible(aa) {
  if (!isActorActivityActiveCenterView(aa)) return;
  if (!hydrateActorActivityPageInPlace()) {
    render();
  }
}

function requestActorActivitySync(aa, opts = {}) {
  if (!aa || state.actorActivity !== aa) return Promise.resolve(false);
  aa.syncDirty = true;
  const forceFull = Boolean(opts.forceFullWindow);
  if (forceFull) {
    aa.forceFullWindowNext = true;
  }
  if (aa.syncDebounceTimer) {
    clearTimeout(aa.syncDebounceTimer);
    aa.syncDebounceTimer = null;
  }
  if (forceFull) {
    const reqSeq = (state.actorActivityReqSeq = (state.actorActivityReqSeq || 0) + 1);
    return runActorActivitySync(aa, { ...opts, reqSeq });
  }
  if (aa.syncInFlight && aa.syncPromise) {
    return aa.syncPromise;
  }
  const immediate = opts.immediate !== false;
  const reqSeq = (state.actorActivityReqSeq = (state.actorActivityReqSeq || 0) + 1);
  if (!immediate && !aa.syncInFlight && (aa.desiredCount || 0) > ACTOR_ACTIVITY_REFRESH_PAGE_SIZE) {
    return new Promise((resolve) => {
      aa.syncDebounceTimer = setTimeout(() => {
        aa.syncDebounceTimer = null;
        if (state.actorActivity !== aa || reqSeq !== (state.actorActivityReqSeq || 0)) {
          resolve(false);
          return;
        }
        void runActorActivitySync(aa, { ...opts, reqSeq }).then(resolve);
      }, ACTOR_ACTIVITY_DEEP_DEBOUNCE_MS);
    });
  }
  return runActorActivitySync(aa, { ...opts, reqSeq });
}

function runActorActivitySync(aa, opts = {}) {
  if (!aa || state.actorActivity !== aa) return Promise.resolve(false);
  if (!opts.forceFullWindow && aa.syncInFlight && aa.syncPromise) return aa.syncPromise;
  const myReqSeq =
    typeof opts.reqSeq === "number"
      ? opts.reqSeq
      : (state.actorActivityReqSeq = (state.actorActivityReqSeq || 0) + 1);
  const isSuperseded = () =>
    state.actorActivity !== aa || myReqSeq !== (state.actorActivityReqSeq || 0);
  aa.syncInFlight = true;
  const p = (async () => {
    let lastOk = true;
    try {
      while (!isSuperseded() && aa.syncDirty) {
        aa.syncDirty = false;
        const forceFull = Boolean(opts.forceFullWindow || aa.forceFullWindowNext);
        aa.forceFullWindowNext = false;
        const startGen = state.serverChangeGen;
        const startKind = aa.kindFilter || "all";
        const kindParam = startKind !== "all" ? { kind: startKind } : {};
        const desired = Math.max(ACTOR_ACTIVITY_PAGE_SIZE, aa.desiredCount || ACTOR_ACTIVITY_PAGE_SIZE, aa.items.length);
        const canFastAppend = Boolean(
          !forceFull &&
            !aa.revalidating &&
            aa.items.length > 0 &&
            aa.items.length < desired &&
            aa.nextCursor &&
            aa.syncedChangeGen === startGen &&
            aa.syncedKind === startKind,
        );

        if (canFastAppend) {
          aa.status = "loading-more";
          try {
            const stepLimit = Math.min(50, Math.max(ACTOR_ACTIVITY_PAGE_SIZE, desired - aa.items.length));
            const res = await client.actors.activity(aa.actorId, {
              limit: stepLimit,
              cursor: aa.nextCursor,
              ...kindParam,
            });
            if (isSuperseded()) return false;
            if (state.serverChangeGen !== startGen || (aa.kindFilter || "all") !== startKind) {
              aa.syncDirty = true;
              continue;
            }
            if (res?.actor) {
              if (res.actor.id) aa.actorId = res.actor.id;
              if (res.actor.displayName) aa.displayName = res.actor.displayName;
              if (res.actor.kind === "human" || res.actor.kind === "agent") aa.actorKind = res.actor.kind;
            }
            const batch = Array.isArray(res?.items) ? res.items : [];
            const seen = new Set(aa.items.map((x) => x.id));
            for (const item of batch) {
              if (!seen.has(item.id)) aa.items.push(item);
            }
            aa.nextCursor = res?.nextCursor || null;
            aa.hasMore = Boolean(aa.nextCursor);
            aa.status = "done";
            aa.error = null;
            lastOk = true;
            if (aa.items.length < (aa.desiredCount || 0) && aa.nextCursor) {
              aa.syncDirty = true;
            }
            commitActorActivityUiIfVisible(aa);
          } catch (err) {
            if (isSuperseded()) return false;
            if (state.serverChangeGen !== startGen || (aa.kindFilter || "all") !== startKind) {
              aa.syncDirty = true;
              continue;
            }
            aa.status = "done";
            aa.error = err?.message || st("actorActivityLoadFailed");
            lastOk = false;
            commitActorActivityUiIfVisible(aa);
          }
          continue;
        }

        // Authoritative full-window sync across the entire loaded depth (zero arbitrary page cap)
        const collected = [];
        const seen = new Set();
        let cursor = undefined;
        let lastNextCursor = null;
        let resolvedActor = null;
        let abortedForNewerChange = false;
        try {
          while (!isSuperseded()) {
            const currentDesired = Math.max(
              ACTOR_ACTIVITY_PAGE_SIZE,
              aa.desiredCount || ACTOR_ACTIVITY_PAGE_SIZE,
              aa.revalidating ? 0 : aa.items.length,
            );
            const pageSize = currentDesired > ACTOR_ACTIVITY_PAGE_SIZE
              ? ACTOR_ACTIVITY_REFRESH_PAGE_SIZE
              : ACTOR_ACTIVITY_PAGE_SIZE;
            const res = await client.actors.activity(aa.actorId, {
              limit: pageSize,
              cursor,
              ...kindParam,
            });
            if (isSuperseded()) return false;
            if (state.serverChangeGen !== startGen || (aa.kindFilter || "all") !== startKind) {
              abortedForNewerChange = true;
              aa.syncDirty = true;
              break;
            }
            if (res?.actor) {
              if (!resolvedActor) {
                resolvedActor = { ...res.actor };
              } else {
                if (res.actor.displayName && !resolvedActor.displayName) {
                  resolvedActor.displayName = res.actor.displayName;
                }
                if ((res.actor.kind === "human" || res.actor.kind === "agent") && !resolvedActor.kind) {
                  resolvedActor.kind = res.actor.kind;
                }
              }
            }
            const batch = Array.isArray(res?.items) ? res.items : [];
            for (const item of batch) {
              if (!seen.has(item.id)) {
                seen.add(item.id);
                collected.push(item);
              }
            }
            lastNextCursor = res?.nextCursor || null;
            if (!lastNextCursor) break;
            const updatedDesired = Math.max(
              ACTOR_ACTIVITY_PAGE_SIZE,
              aa.desiredCount || ACTOR_ACTIVITY_PAGE_SIZE,
              aa.revalidating ? 0 : aa.items.length,
            );
            if (collected.length >= updatedDesired) break;
            cursor = lastNextCursor;
          }
          if (isSuperseded()) return false;
          if (abortedForNewerChange || state.serverChangeGen !== startGen || (aa.kindFilter || "all") !== startKind) {
            aa.syncDirty = true;
            continue;
          }
          const prevMeta = (aa.actorId || "") + "|" + (aa.displayName || "") + "|" + (aa.actorKind || "");
          if (resolvedActor) {
            if (resolvedActor.id) aa.actorId = resolvedActor.id;
            if (resolvedActor.displayName) {
              aa.displayName = resolvedActor.displayName;
            } else if (collected.length === 0 && getActorLivePulses(aa.actorId).length === 0) {
              aa.displayName = null;
            }
            if (resolvedActor.kind === "human" || resolvedActor.kind === "agent") {
              aa.actorKind = resolvedActor.kind;
            } else if (collected.length === 0 && getActorLivePulses(aa.actorId).length === 0) {
              aa.actorKind = null;
            }
          }
          const nextMeta = (aa.actorId || "") + "|" + (aa.displayName || "") + "|" + (aa.actorKind || "");
          const prevSig = actorActivityItemsSignature(aa.items);
          const nextSig = actorActivityItemsSignature(collected);
          const prevCursor = aa.nextCursor || null;
          const wasLoading = aa.status !== "done" || Boolean(aa.revalidating);
          aa.items = collected;
          aa.nextCursor = lastNextCursor;
          aa.hasMore = Boolean(lastNextCursor);
          aa.syncedChangeGen = startGen;
          aa.syncedKind = startKind;
          aa.revalidating = false;
          aa.status = "done";
          aa.error = null;
          lastOk = true;
          if (wasLoading || prevSig !== nextSig || prevCursor !== lastNextCursor || prevMeta !== nextMeta) {
            commitActorActivityUiIfVisible(aa);
          }
        } catch (err) {
          if (isSuperseded()) return false;
          if (state.serverChangeGen !== startGen || (aa.kindFilter || "all") !== startKind) {
            aa.syncDirty = true;
            continue;
          }
          const cacheIsStale = Boolean(aa.revalidating || aa.syncedChangeGen !== state.serverChangeGen);
          aa.revalidating = false;
          if (cacheIsStale) {
            aa.items = [];
            aa.nextCursor = null;
            aa.hasMore = false;
          }
          aa.status = aa.items.length === 0 ? "error" : "done";
          aa.error = err?.message || st("actorActivityLoadFailed");
          lastOk = false;
          commitActorActivityUiIfVisible(aa);
        }
        opts = {};
      }
    } finally {
      if (aa.syncPromise === p) {
        aa.syncInFlight = false;
        aa.syncPromise = null;
        if (!isSuperseded() && aa.status === "loading-more") {
          aa.status = "done";
          commitActorActivityUiIfVisible(aa);
        }
      }
    }
    return lastOk;
  })();
  aa.syncPromise = p;
  return p;
}

async function openActorActivityInCenter(actorId, opts = {}) {
  const cleanId = String(actorId || "").trim();
  if (!cleanId) return false;
  closePopover();
  if (state.pendingPulsePatch) {
    const pending = state.pendingPulsePatch;
    applyPulsePayload(pending, false);
  }
  if (typeof window !== "undefined" && window.innerWidth <= 780) {
    if (state.presenceDrawerOpen && typeof togglePresenceDrawer === "function") {
      togglePresenceDrawer(false, { immediate: true });
    }
    if (state.mobileNavOpen) {
      closeMobileNav({ returnFocus: false });
    }
  }
  const cleanKey = normalizeActorKey(cleanId);
  const myNavEpoch = opts.expectedNavEpoch !== undefined
    ? opts.expectedNavEpoch
    : (opts.silent ? state.navEpoch : advanceNavEpoch());
  const sameActor = Boolean(
    state.actorActivity &&
      normalizeActorKey(state.actorActivity.actorId) === cleanKey &&
      !state.openEntry &&
      !state.selectedObject &&
      !state.canvasSearch.active,
  );

  invalidateSearchGeneration(state.canvasSearch);
  state.canvasSearch.active = false;
  activeCanvasSearchUpdater = null;
  if (!opts.keepReader) {
    if (typeof invalidateAttachmentPreview === "function") invalidateAttachmentPreview();
    teardownStudioReader();
    state.openEntry = null;
  }
  teardownObjectNarrativeMarkdown();
  state.selectedObject = null;
  state.selectedObjectActivePeers = [];
  state.objectMethodologies = [];
  state.objectGovernanceStats = null;
  state.objectGuidanceTab = "binding";
  state.objectRulesExpanded = false;
  state.previousObject = null;
  state.objectSyncedChangeGen = -1;
  state.objectSyncedRef = null;
  state.unfiledTriageOpen = false;
  state.focusedEntryId = null;
  state.focusedEntry = null;
  state.focusedObjectRef = null;
  state.selectedChain = null;
  state.railCliCommand = null;
  if (!state.inspectorPinned && !opts.keepReader) {
    state.inspectorOpen = false;
  }

  const liveMatches = getActorLivePulses(cleanId);
  const hintDisplayName =
    opts.displayName ||
    liveMatches.find((p) => p.actorDisplayName)?.actorDisplayName ||
    (normalizeActorKey(state.whoami?.actor?.id) === cleanKey
      ? (state.whoami.actor.displayName || null)
      : null) ||
    (sameActor ? state.actorActivity?.displayName : null) ||
    null;
  const hintKind =
    opts.actorKind ||
    liveMatches[0]?.actorKind ||
    (normalizeActorKey(state.whoami?.actor?.id) === cleanKey
      ? (state.whoami.actor.kind || null)
      : null) ||
    (sameActor ? state.actorActivity?.actorKind : null) ||
    null;

  if (state.actorActivity?.syncDebounceTimer) {
    clearTimeout(state.actorActivity.syncDebounceTimer);
  }
  const prevItems = sameActor && Array.isArray(state.actorActivity?.items)
    ? state.actorActivity.items
    : [];
  const prevDesired = sameActor
    ? Math.max(ACTOR_ACTIVITY_PAGE_SIZE, state.actorActivity?.desiredCount || ACTOR_ACTIVITY_PAGE_SIZE, prevItems.length)
    : ACTOR_ACTIVITY_PAGE_SIZE;
  const prevKind = sameActor ? (state.actorActivity?.kindFilter || "all") : "all";
  const aa = {
    actorId: liveMatches[0]?.actorId || cleanId,
    displayName: hintDisplayName,
    actorKind: hintKind === "human" || hintKind === "agent" ? hintKind : null,
    focusSessionId: opts.focusSessionId || null,
    items: prevItems,
    nextCursor: sameActor ? (state.actorActivity?.nextCursor || null) : null,
    hasMore: sameActor ? Boolean(state.actorActivity?.hasMore) : false,
    kindFilter: prevKind,
    syncedKind: sameActor ? (state.actorActivity?.syncedKind || prevKind) : "all",
    status: prevItems.length > 0 ? "done" : "loading",
    revalidating: false,
    error: null,
    desiredCount: prevDesired,
    syncedChangeGen: -1,
    syncInFlight: false,
    syncPromise: null,
    syncDirty: false,
    forceFullWindowNext: false,
    syncDebounceTimer: null,
  };
  state.actorActivityReqSeq = (state.actorActivityReqSeq || 0) + 1;
  state.actorActivity = aa;

  if (!opts.skipUrlSync) {
    syncUrlFromState(Boolean(opts.replaceUrl));
  }
  if (!opts.skipRender) {
    if (opts.silent || sameActor) {
      if (!hydrateActorActivityPageInPlace()) {
        render();
      }
    } else {
      renderWithNav({ kind: "actor-enter" });
    }
  }

  if (state.whoami) {
    const pulseReqSeq = ++state.pulseListSeq;
    const pulseStartGen = state.serverChangeGen;
    void client.pulse.list().then((pulseRes) => {
      if (pulseRes?.pulses && pulseReqSeq === state.pulseListSeq) {
        applyPulsePayload(pulseRes, false, pulseStartGen);
        if (typeof updateActorLiveSectionInPlace === "function") {
          updateActorLiveSectionInPlace();
        }
        if (typeof updatePresencePanel === "function") {
          updatePresencePanel();
        }
      }
    }).catch(() => {});
  }

  const showProgress = Boolean(opts.showProgress) || (!opts.silent && !opts.skipRender);
  const progressToken = showProgress ? startWorkspaceNavProgress() : null;
  try {
    return await requestActorActivitySync(aa, { immediate: true, forceFullWindow: true });
  } finally {
    if (progressToken !== null) {
      stopWorkspaceNavProgress(progressToken);
    }
  }
}

function closeActorActivityView(opts = {}) {
  if (!opts.preserveNavEpoch) {
    advanceNavEpoch();
  }
  if (!state.actorActivity) return;
  if (state.actorActivity.syncDebounceTimer) {
    clearTimeout(state.actorActivity.syncDebounceTimer);
  }
  state.actorActivity = null;
  const triggerUnderlyingRevalidate = !opts.skipRender && typeof prepareUnderlyingSurfaceRevalidationIfStale === "function"
    ? prepareUnderlyingSurfaceRevalidationIfStale()
    : null;
  if (!opts.skipUrlSync) {
    syncUrlFromState(Boolean(opts.replaceUrl));
  }
  if (!opts.skipRender) {
    if (opts.silent) {
      render();
    } else {
      renderWithNav({ kind: "reader-exit" });
    }
    if (typeof triggerUnderlyingRevalidate === "function") {
      triggerUnderlyingRevalidate();
    }
  }
}

function actorActivityItemsSignature(items) {
  return (items || [])
    .map((x) => [x.id, x.status, x.title || "", x.snippet || "", x.realmPath || "", (x.about || []).join("|")].join(":"))
    .join("\n");
}

async function refreshActorActivityBackground() {
  const aa = state.actorActivity;
  if (!aa || !aa.actorId) return;
  await requestActorActivitySync(aa, { immediate: false });
}

async function focusEntryInList(entryId, summaryHint = null) {
  if (state.focusedEntryId !== entryId && typeof invalidateAttachmentPreview === "function") {
    invalidateAttachmentPreview();
  }
  state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;
  state.focusedEntryId = entryId;
  state.selectedObject = null;
  state.objectMethodologies = [];
  state.objectGovernanceStats = null;
  state.objectGuidanceTab = "binding";
  state.objectRulesExpanded = false;
  state.focusedObjectRef = null;
  state.objectSyncedChangeGen = -1;
  state.objectSyncedRef = null;
  state.railCliCommand = null;
  if (summaryHint) {
    state.focusedEntry = summaryHint;
  }
  if (window.innerWidth > 1120) {
    state.inspectorOpen = true;
  }
  render();
  requestAnimationFrame(() => {
    const rowEl = document.querySelector('[data-list-entry-id="' + CSS.escape(entryId) + '"]');
    if (rowEl && typeof rowEl.scrollIntoView === "function") {
      rowEl.scrollIntoView({ block: "nearest" });
    }
  });
  try {
    let fetched = null;
    let fetchStartGen = state.serverChangeGen;
    let fetchStartRevalGen = state.focusedRevalGen || 0;
    const includeDescendantSeabed = Boolean(summaryHint?.includeDescendantSeabed);
    for (let attempt = 0; attempt < 3; attempt++) {
      fetchStartGen = state.serverChangeGen;
      fetchStartRevalGen = state.focusedRevalGen || 0;
      fetched = await fetchFlatEntry(entryId, {
        revalidate: attempt > 0,
        includeDescendantSeabed,
      });
      if (state.focusedEntryId !== entryId) return;
      if (
        state.serverChangeGen === fetchStartGen &&
        (state.focusedRevalGen || 0) === fetchStartRevalGen
      ) break;
      fetched = null;
    }
    if (
      !fetched ||
      state.focusedEntryId !== entryId ||
      state.serverChangeGen !== fetchStartGen ||
      (state.focusedRevalGen || 0) !== fetchStartRevalGen
    ) return;
    const nextFlat = fetched.flat;
    const isRedacted = Boolean(nextFlat.redactedAt) || nextFlat.status === "retracted";
    state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;
    state.focusedEntry = isRedacted ? { ...nextFlat, attachments: [] } : nextFlat;
    state.selectedChain = fetched.chainRes;
    render();
  } catch {
    // keep summary hint if full fetch fails quietly
  }
}

async function selectEntryById(entryId, _openInspector = true, fromObject = false) {
  await openEntryInCenter(entryId, { fromObject });
}

async function revalidateFocusedEntryOnWsChange(entryId) {
  if (!entryId || state.openEntry || state.focusedEntry?.id !== entryId) return;
  const reqSeq = ++state.focusedRevalidateSeq;
  state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;
  const includeDescendantSeabed = Boolean(state.focusedEntry?.includeDescendantSeabed);
  let startGen = state.serverChangeGen;
  try {
    let fetched = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      startGen = state.serverChangeGen;
      fetched = await fetchFlatEntry(entryId, {
        revalidate: true,
        includeDescendantSeabed,
      });
      if (reqSeq !== state.focusedRevalidateSeq || state.openEntry || state.focusedEntry?.id !== entryId) return;
      if (state.serverChangeGen === startGen) break;
      fetched = null;
    }
    if (reqSeq !== state.focusedRevalidateSeq || state.openEntry || state.focusedEntry?.id !== entryId) return;
    if (!fetched?.flat) {
      if (typeof closeAttachmentPreviewIfStale === "function") {
        closeAttachmentPreviewIfStale(entryId);
      }
      state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;
      state.focusedEntry = null;
      state.focusedEntryId = null;
      state.selectedChain = null;
      render();
      return;
    }
    const nextFlat = fetched.flat;
    const isRedacted = Boolean(nextFlat.redactedAt) || nextFlat.status === "retracted";
    const chainSig = (chain) => (
      typeof entryChainSignature === "function"
        ? entryChainSignature(chain)
        : (!chain || !Array.isArray(chain.nodes)
            ? ""
            : JSON.stringify({
                currentHeadId: chain.currentHeadId || null,
                orphanSuperseded: Boolean(chain.orphanSuperseded),
                nodes: chain.nodes.map((n) => [
                  n?.id || "",
                  n?.status || "",
                  n?.redactedAt || "",
                  n?.title || "",
                  Number.isInteger(n?.attachmentCount) && n.attachmentCount > 0 ? n.attachmentCount : 0,
                ]),
              }))
    );
    const changed =
      Boolean(state.focusedRevalidatingError) ||
      nextFlat.body !== state.focusedEntry.body ||
      nextFlat.title !== state.focusedEntry.title ||
      nextFlat.status !== state.focusedEntry.status ||
      nextFlat.redactedAt !== state.focusedEntry.redactedAt ||
      nextFlat.updatedAt !== state.focusedEntry.updatedAt ||
      entryObjectLinkSignature(nextFlat) !== entryObjectLinkSignature(state.focusedEntry) ||
      (typeof entryAttachmentsSignature === "function" &&
        entryAttachmentsSignature(nextFlat) !== entryAttachmentsSignature(state.focusedEntry));
    const chainChanged = chainSig(fetched.chainRes) !== chainSig(state.selectedChain);
    state.focusedSyncedChangeGen = startGen;
    state.focusedSyncedEntryId = entryId;
    state.focusedRevalidatingError = null;
    if (changed || isRedacted || chainChanged) {
      if (changed || isRedacted) {
        if (
          (isRedacted ||
            (typeof entryAttachmentsSignature === "function" &&
              entryAttachmentsSignature(nextFlat) !== entryAttachmentsSignature(state.focusedEntry))) &&
          typeof closeAttachmentPreviewIfStale === "function"
        ) {
          closeAttachmentPreviewIfStale(entryId);
        }
        state.focusedEntry = isRedacted ? { ...nextFlat, attachments: [] } : nextFlat;
      }
      state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;
      state.selectedChain = fetched.chainRes;
      render();
    }
  } catch (err) {
    if (reqSeq !== state.focusedRevalidateSeq || state.openEntry || state.focusedEntry?.id !== entryId) return;
    if (err?.status === 404 || err?.status === 403) {
      if (typeof closeAttachmentPreviewIfStale === "function") {
        closeAttachmentPreviewIfStale(entryId);
      }
      state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;
      state.focusedEntry = null;
      state.focusedEntryId = null;
      state.selectedChain = null;
      render();
      return;
    }
    if (state.focusedSyncedEntryId === entryId && (state.focusedSyncedChangeGen ?? -1) >= startGen) return;
    if (typeof closeAttachmentPreviewIfStale === "function") {
      closeAttachmentPreviewIfStale(entryId);
    }
    state.focusedRevalGen = (state.focusedRevalGen || 0) + 1;
    const clearChainCounts = (chain) => (
      typeof stripChainAttachmentCounts === "function"
        ? stripChainAttachmentCounts(chain)
        : (chain && Array.isArray(chain.nodes)
            ? {
                ...chain,
                nodes: chain.nodes.map((n) => {
                  if (!n || !("attachmentCount" in n)) return n;
                  const next = { ...n };
                  delete next.attachmentCount;
                  return next;
                }),
              }
            : chain)
    );
    state.focusedRevalidatingError = err?.message || st("loadEntryFailed");
    state.focusedEntry = {
      ...state.focusedEntry,
      title: "",
      body: "",
      snippet: "",
      attachments: [],
    };
    state.selectedChain = clearChainCounts(state.selectedChain);
    render();
  }
}

async function revalidateOpenEntryOnWsChange(entryId) {
  if (!entryId || state.openEntry?.id !== entryId) return;
  const reqSeq = ++state.readerRevalidateSeq;
  const includeDescendantSeabed = Boolean(state.openEntry?.includeDescendantSeabed);
  let startGen = state.serverChangeGen;
  try {
    let fetched = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      startGen = state.serverChangeGen;
      fetched = await fetchFlatEntry(entryId, {
        revalidate: true,
        includeDescendantSeabed,
      });
      if (reqSeq !== state.readerRevalidateSeq || state.openEntry?.id !== entryId) return;
      if (state.serverChangeGen === startGen) break;
      fetched = null;
    }
    if (reqSeq !== state.readerRevalidateSeq || state.openEntry?.id !== entryId) return;
    if (!fetched?.flat) {
      closeReaderToList({ silent: true });
      return;
    }
    const nextFlat = fetched.flat;
    const chainSig = (chain) => (
      typeof entryChainSignature === "function"
        ? entryChainSignature(chain)
        : (!chain || !Array.isArray(chain.nodes)
            ? ""
            : JSON.stringify({
                currentHeadId: chain.currentHeadId || null,
                orphanSuperseded: Boolean(chain.orphanSuperseded),
                nodes: chain.nodes.map((n) => [
                  n?.id || "",
                  n?.status || "",
                  n?.redactedAt || "",
                  n?.title || "",
                  Number.isInteger(n?.attachmentCount) && n.attachmentCount > 0 ? n.attachmentCount : 0,
                ]),
              }))
    );
    const changed =
      Boolean(state.readerRevalidatingError) ||
      nextFlat.body !== state.openEntry.body ||
      nextFlat.title !== state.openEntry.title ||
      nextFlat.status !== state.openEntry.status ||
      nextFlat.redactedAt !== state.openEntry.redactedAt ||
      nextFlat.updatedAt !== state.openEntry.updatedAt ||
      entryObjectLinkSignature(nextFlat) !== entryObjectLinkSignature(state.openEntry) ||
      (typeof entryAttachmentsSignature === "function" &&
        entryAttachmentsSignature(nextFlat) !== entryAttachmentsSignature(state.openEntry));
    const chainChanged = chainSig(fetched.chainRes) !== chainSig(state.selectedChain);
    state.readerSyncedChangeGen = startGen;
    state.readerSyncedEntryId = entryId;
    state.readerRevalidatingError = null;
    if (changed || chainChanged) {
      if (changed) {
        if (
          (nextFlat.redactedAt ||
            nextFlat.status === "retracted" ||
            (typeof entryAttachmentsSignature === "function" &&
              entryAttachmentsSignature(nextFlat) !== entryAttachmentsSignature(state.openEntry))) &&
          typeof closeAttachmentPreviewIfStale === "function"
        ) {
          closeAttachmentPreviewIfStale(entryId);
        }
        state.openEntry = nextFlat;
        state.focusedEntry = nextFlat;
      }
      state.selectedChain = fetched.chainRes;
      render();
    }
  } catch (err) {
    if (reqSeq !== state.readerRevalidateSeq || state.openEntry?.id !== entryId) return;
    if (err?.status === 404 || err?.status === 403) {
      closeReaderToList({ silent: true });
      return;
    }
    if (!state.readerRevalidatingError && state.readerSyncedEntryId === entryId && (state.readerSyncedChangeGen ?? -1) >= startGen) return;
    // Revalidation failed after WS change (e.g. 503): strip unverified title/body/attachments and cached chain counts so redacted state cannot persist.
    if (typeof closeAttachmentPreviewIfStale === "function") {
      closeAttachmentPreviewIfStale(entryId);
    }
    const clearChainCounts = (chain) => (
      typeof stripChainAttachmentCounts === "function"
        ? stripChainAttachmentCounts(chain)
        : (chain && Array.isArray(chain.nodes)
            ? {
                ...chain,
                nodes: chain.nodes.map((n) => {
                  if (!n || !("attachmentCount" in n)) return n;
                  const next = { ...n };
                  delete next.attachmentCount;
                  return next;
                }),
              }
            : chain)
    );
    state.readerRevalidatingError = err?.message || st("loadEntryFailed");
    state.openEntry = {
      ...state.openEntry,
      title: "",
      body: "",
      snippet: "",
      attachments: [],
    };
    state.focusedEntry = state.openEntry;
    state.selectedChain = clearChainCounts(state.selectedChain);
    render();
  }
}

async function refreshAll(opts = {}) {
  if (!opts.background && typeof SmoothSlots !== "undefined" && SmoothSlots) {
    SmoothSlots.failClosedAll();
  }
  const startSeq = state.selectRealmSeq;
  ensureCollapsedRealmsLoaded();
  ensureExpandedObjectKindsLoaded();
  const pulseReqSeq = ++state.pulseListSeq;
  const pulseStartGen = state.serverChangeGen;
  const pulseTargetRefreshSeq = state.pumpPulseRefreshSeq || 0;
  // Decouple MindPulse refresh from /v1/tree in BOTH directions so neither a slow/failing /v1/tree
  // nor a slow/stalled /v1/pulse can block the other channel from committing fresh state.
  void client.pulse
    .list()
    .then((pulseRes) => {
      if (pulseRes?.pulses && pulseReqSeq === state.pulseListSeq) {
        applyPulsePayload(pulseRes, Boolean(opts.background), pulseStartGen, pulseTargetRefreshSeq);
        updatePresencePanel();
        updateActorLiveSectionInPlace();
        if (typeof updateContextualPeerViewsInPlace === "function") {
          updateContextualPeerViewsInPlace();
        }
      }
      return pulseRes;
    })
    .catch(() => null);
  const myTreeReqSeq = (state.treeReqSeq = (state.treeReqSeq || 0) + 1);
  const treeStartGen = state.serverChangeGen ?? 0;
  const treeStartMetaSeq = (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
  let treeRes = null;
  try {
    treeRes = await client.tree({ ref: "/", depth: "all", objects: true });
  } catch (treeErr) {
    if (myTreeReqSeq !== (state.treeReqSeq || 0)) {
      if (!opts.background) throw treeErr;
      return;
    }
    const errMsg = treeErr?.message || st("loadEntryFailed");
    const isColdBootFailure =
      !opts.background &&
      (state.realms || []).length === 0 &&
      !state.selectedObject &&
      !state.actorActivity &&
      !state.realmEntriesLoading &&
      !state.objectEntriesLoading &&
      !state.canvasSearch?.active;
    if (!isColdBootFailure && (state.serverChangeGen ?? 0) === treeStartGen) {
      state.treeSyncedChangeGen = -1;
      state.treeSyncError = errMsg;
      if (state.modal === "search" && typeof activeSearchModalUpdater === "function") {
        activeSearchModalUpdater();
      }
      if (!state.openEntry && state.canvasSearch?.active && typeof activeCanvasSearchUpdater === "function") {
        activeCanvasSearchUpdater();
      }
    }
    if (opts.background && (state.selectRealmSeq !== startSeq || state.foregroundRealmInFlight > 0)) {
      return;
    }
    if (!state.openEntry && !isColdBootFailure) {
      if (state.canvasSearch?.active) {
        if (typeof activeCanvasSearchUpdater === "function") {
          activeCanvasSearchUpdater();
        }
        if (typeof render === "function") render();
      } else if (state.selectedObject) {
        const hasObjQ = Boolean(String(state.objectStreamSearchQuery || "").trim());
        const objSearchStale = Boolean(
          hasObjQ &&
            (state.objectStreamSearch?.status === "loading" ||
              (typeof isSearchServerStale === "function" && isSearchServerStale(state.objectStreamSearch))),
        );
        const objNeedsFailClosed = Boolean(
          state.objectSyncedChangeGen !== state.serverChangeGen ||
            state.objectEntriesLoading ||
            state.objectRevalidating ||
            objSearchStale,
        );
        if (objNeedsFailClosed) {
          state.selectedObject = {
            ...state.selectedObject,
            rules: [],
            methodologies: [],
            governanceStats: null,
            applicableGuidance: null,
            activeDecisions: { items: [], totalCount: 0 },
            recentProposals: { items: [], totalCount: 0, olderCount: 0 },
            pendingDecisions: { items: [], totalCount: 0, olderCount: 0 },
            narrativeCard: null,
          };
          state.objectMethodologies = [];
          state.objectGovernanceStats = null;
          state.objectEntries = [];
          state.objectEntriesLoadedRef = null;
          state.objectEntriesTotal = null;
          state.objectEntriesCursor = null;
          state.objectEntriesHasMore = false;
          state.objectEntriesLoading = false;
          state.objectEntriesLoadingMore = false;
          state.objectRevalidating = false;
          state.objectEntriesError = errMsg;
          state.objectLoadError = errMsg;
          state.objectSyncedChangeGen = -1;
          state.objectSyncedRef = null;
          state.objectMentionsItems = [];
          state.objectMentionsExpanded = false;
          if (objSearchStale && state.objectStreamSearch) {
            state.objectStreamSearch.items = [];
            state.objectStreamSearch.highlights = {};
            state.objectStreamSearch.nextCursor = null;
            state.objectStreamSearch.hasMore = false;
            state.objectStreamSearch.executedSignature = "";
            state.objectStreamSearch.syncedChangeGen = -1;
            state.objectStreamSearch.status = "error";
            state.objectStreamSearch.error = errMsg;
          }
          if (typeof activeObjectStreamSearchUpdater === "function") {
            activeObjectStreamSearchUpdater({ animate: false, reason: "error" });
          }
          if (typeof render === "function") render();
        }
      } else if (state.actorActivity) {
        const aa = state.actorActivity;
        if (
          aa.syncDirty ||
          aa.revalidating ||
          aa.status === "loading" ||
          aa.syncedChangeGen !== state.serverChangeGen
        ) {
          state.actorActivityReqSeq = (state.actorActivityReqSeq || 0) + 1;
          aa.items = [];
          aa.nextCursor = null;
          aa.hasMore = false;
          aa.syncDirty = false;
          aa.revalidating = false;
          aa.status = "error";
          aa.error = errMsg;
          aa.syncedChangeGen = -1;
          aa.pendingFilterAnimate = false;
          aa.pendingDelayedLoading = false;
          if (typeof commitActorActivityUiIfVisible === "function") {
            commitActorActivityUiIfVisible(aa);
          } else if (typeof render === "function") {
            render();
          }
        }
      } else {
        const hasRealmQ = Boolean(String(state.entrySearchFilter || "").trim());
        const realmSearchStale = Boolean(
          hasRealmQ &&
            (state.realmSearch?.status === "loading" ||
              (typeof isSearchServerStale === "function" && isSearchServerStale(state.realmSearch))),
        );
        const realmNeedsFailClosed = Boolean(
          state.realmSyncedChangeGen !== state.serverChangeGen ||
            state.realmEntriesLoading ||
            state.realmEntriesRevalidating ||
            realmSearchStale,
        );
        if (realmNeedsFailClosed) {
          state.realmEntries = [];
          state.realmEntriesTotal = null;
          state.realmEntriesCursor = null;
          state.realmEntriesHasMore = false;
          state.realmEntriesLoading = false;
          state.realmEntriesLoadingMore = false;
          state.realmEntriesRevalidating = false;
          state.realmEntriesError = errMsg;
          state.realmSyncedChangeGen = -1;
          state.realmMethodologies = [];
          state.realmGovernanceStats = null;
          if (state.brief) {
            state.brief = {
              ...state.brief,
              governanceStats: null,
              applicableGuidance: null,
              middleMind: state.brief.middleMind
                ? {
                    ...state.brief.middleMind,
                    rules: state.brief.middleMind.rules
                      ? { ...state.brief.middleMind.rules, items: [] }
                      : { items: [], totalCount: 0, omittedCount: 0 },
                    realmRules: [],
                    scopedObjectRules: [],
                    methodologies: [],
                  }
                : state.brief.middleMind,
            };
          }
          if (state.activeTab === "inbox") {
            state.inboxEntries = [];
          }
          if (state.unfiledTriageOpen) {
            state.unfiledEntries = [];
          }
          if (realmSearchStale && state.realmSearch) {
            state.realmSearch.items = [];
            state.realmSearch.highlights = {};
            state.realmSearch.nextCursor = null;
            state.realmSearch.hasMore = false;
            state.realmSearch.executedSignature = "";
            state.realmSearch.syncedChangeGen = -1;
            state.realmSearch.status = "error";
            state.realmSearch.error = errMsg;
          }
          if (typeof activeRealmSearchUpdater === "function") {
            activeRealmSearchUpdater({ animate: false, reason: "error" });
          }
          if (typeof render === "function") render();
        }
      }
    }
    if (!opts.background) throw treeErr;
    return;
  }
  if (
    myTreeReqSeq !== (state.treeReqSeq || 0) ||
    (state.serverChangeGen ?? 0) !== treeStartGen
  ) {
    return;
  }
  state.realms = treeRes.realms || [];
  state.realmTree = Array.isArray(treeRes.realmTree) ? treeRes.realmTree : [];
  state.realmCounts = flattenRealmTreeCounts(state.realmTree);
  rebuildVisibleObjectIndexes(treeRes.objectTree, treeRes.objects, { metaSeq: treeStartMetaSeq });
  state.treeSyncedChangeGen = treeStartGen;
  state.treeSyncError = null;
  state.hasInboxRealm = state.realms.some((r) => r.path === "/inbox");
  if (state.canvasSearch?.active && !state.openEntry && typeof activeCanvasSearchUpdater === "function") {
    activeCanvasSearchUpdater();
  }
  if (state.modal === "search" && typeof activeSearchModalUpdater === "function") {
    activeSearchModalUpdater();
  }
  if (opts.background && (state.selectRealmSeq !== startSeq || state.foregroundRealmInFlight > 0)) {
    return;
  }
  if (state.hasInboxRealm) {
    const lsInbox = await client.ls({ ref: "/inbox", only: "entries", limit: 50 }).catch(() => ({ items: [] }));
    if (opts.background && (state.selectRealmSeq !== startSeq || state.foregroundRealmInFlight > 0)) return;
    state.inboxEntries = lsInbox.items || [];
  } else {
    state.inboxEntries = [];
  }
  const desiredRealm = opts.realmPath || state.activeRealmPath;
  const targetPath = state.realms.some((r) => r.path === desiredRealm)
    ? desiredRealm
    : (state.realms[0]?.path || "/");
  const keepCount = Boolean(
    opts.preserveLoadedCount ?? (
      targetPath === state.activeRealmPath &&
      Math.max(state.realmEntriesDesiredCount || 25, state.realmEntries.length) > 25
    ),
  );
  await selectRealm(
    targetPath,
    opts.background ? opts.tab : (opts.tab || (state.unfiledTriageOpen ? "unfiled" : state.activeTab)),
    {
      keepReader: opts.background ? Boolean(state.openEntry) : Boolean(opts.keepReader ?? state.openEntry),
      keepObject: opts.background ? Boolean(state.selectedObject) : Boolean(opts.keepObject ?? state.selectedObject),
      keepActor: opts.background ? Boolean(state.actorActivity) : Boolean(opts.keepActor ?? state.actorActivity),
      keepSearch: Boolean(state.canvasSearch?.active),
      keepUnfiled: Boolean(state.unfiledTriageOpen),
      preserveLoadedCount: keepCount,
      preserveNavEpoch: true,
      skipUrlSync: Boolean(opts.skipUrlSync),
      replaceUrl: Boolean(opts.replaceUrl),
      background: Boolean(opts.background),
      skipEntryRevalidate: Boolean(opts.skipEntryRevalidate),
    },
  );
  if (opts.background && state.foregroundRealmInFlight > 0) return;
  const liveObjRef = state.selectedObject?.ref || null;
  const canvasForeground = Boolean(!state.openEntry && state.canvasSearch?.active);
  if (liveObjRef && !state.openEntry) {
    await selectObjectByRef(liveObjRef, false, {
      keepSearch: canvasForeground,
      skipRender: canvasForeground,
      skipUrlSync: true,
      preserveLoadedCount: Math.max(state.objectEntriesDesiredCount || 25, state.objectEntries.length) > 25,
      silent: true,
      background: Boolean(opts.background),
    });
    if (
      state.selectedObject?.ref === liveObjRef &&
      !state.openEntry &&
      !state.canvasSearch?.active &&
      String(state.objectStreamSearchQuery || "").trim() &&
      isSearchServerStale(state.objectStreamSearch)
    ) {
      runObjectStreamSearch(liveObjRef, {
        immediate: true,
        allowSingleChar: true,
        background: Boolean(opts.background),
      });
    }
  } else if (state.actorActivity) {
    await refreshActorActivityBackground();
  } else if (
    !state.openEntry &&
    !state.canvasSearch?.active &&
    state.activeTab === "entries" &&
    String(state.entrySearchFilter || "").trim() &&
    isSearchServerStale(state.realmSearch)
  ) {
    runRealmEntriesSearch({
      immediate: true,
      allowSingleChar: true,
      background: Boolean(opts.background),
    });
  }
  if (
    !state.openEntry &&
    state.canvasSearch?.active &&
    String(state.canvasSearch.q || "").trim() &&
    state.canvasSearch.status !== "loading" &&
    isSearchServerStale(state.canvasSearch)
  ) {
    runCanvasSearch({ immediate: true, allowSingleChar: true, background: Boolean(opts.background) });
  }
  if (
    state.modal === "search" &&
    !state.search.objectOnly &&
    String(state.search.q || "").trim() &&
    state.search.status !== "loading" &&
    isSearchServerStale(state.search)
  ) {
    scheduleGlobalSearch({
      immediate: true,
      allowSingleChar: true,
      background: Boolean(opts.background),
    });
  }
}

function openWriteModal(opts = {}) {
  closePopover();
  state.writeError = null;
  if (opts && Array.isArray(opts.supersedes) && opts.supersedes.length > 0) {
    state.writeTargetRealmPath = opts.realmPath || state.activeRealmPath;
    state.writeKind = (opts.kind === "finding" || opts.kind === "decision") ? opts.kind : "decision";
    state.writeSupersedes = opts.supersedes.filter(Boolean).map(String);
    state.writeSupersedesMeta = opts.supersedesMeta || {
      id: state.writeSupersedes[0],
      title: "",
    };
    state.writeAbout = Array.isArray(opts.about)
      ? opts.about.filter(Boolean).map(String)
      : [];
  } else {
    state.writeTargetRealmPath = null;
    state.writeSupersedes = [];
    state.writeSupersedesMeta = null;
    state.writeAbout = [];
  }
  state.modal = "write";
  renderModalLayer();
  const inp = document.getElementById("composer-title-input");
  if (inp) inp.focus();
}

function buildCreateObjectCliCommand(realmPath, rawKind, rawName, rawParent) {
  const stripCtrl = (val) =>
    String(val)
      .replace(/[\t\n\r\u2028\u2029]+/g, " ")
      .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
  const posixShellQuote = (val) => {
    const cleaned = stripCtrl(val);
    if (/^[A-Za-z0-9._:/@-]+$/.test(cleaned) && !cleaned.startsWith("-")) {
      return cleaned;
    }
    return "'" + cleaned.replaceAll("'", "'\\''") + "'";
  };
  const r = stripCtrl(realmPath || "/").trim() || "/";
  const k = stripCtrl(rawKind || "").trim().toLowerCase() || "service";
  const n = stripCtrl(rawName || "").trim() || "my-object";
  const p = stripCtrl(rawParent || "").trim();
  const fmtFlag = (flag, val) => {
    const cleaned = stripCtrl(val);
    const quoted = posixShellQuote(cleaned);
    return cleaned.startsWith("-") ? (flag + "=" + quoted) : (flag + " " + quoted);
  };
  let cmd =
    "meru-mind object create " +
    fmtFlag("--in", r) + " " +
    fmtFlag("--kind", k) + " " +
    fmtFlag("--name", n);
  if (p) cmd += " " + fmtFlag("--parent", p);
  return cmd;
}

function openCreateObjectModal(prefillKind = "") {
  closePopover();
  const normalizedPrefill = String(prefillKind || "").trim().toLowerCase();
  if (normalizedPrefill && normalizedPrefill !== "all" && SAFE_OBJ_KIND_RE.test(normalizedPrefill) && normalizedPrefill !== "file") {
    state.createObjectKind = normalizedPrefill;
  } else if (!state.createObjectKind) {
    state.createObjectKind = "service";
  }
  state.createObjectError = null;
  state.createObjectSubmitting = false;
  state.modal = "create-object";
  renderModalLayer();
  requestAnimationFrame(() => {
    const nameInp = document.getElementById("create-object-name-input");
    const kindInp = document.getElementById("create-object-kind-input");
    if (normalizedPrefill && nameInp) {
      nameInp.focus();
    } else if (kindInp) {
      kindInp.focus();
    }
  });
}

async function submitCreateObject() {
  if (state.createObjectSubmitting) return;
  if (!isPulseRealmWritable(state.activeRealmPath)) return;
  const kind = String(state.createObjectKind || "").trim().toLowerCase();
  const name = String(state.createObjectName || "").trim();
  const parentRef = String(state.createObjectParent || "").trim();
  if (!kind || !SAFE_OBJ_KIND_RE.test(kind) || kind === "file") {
    state.createObjectError = st("newObjectKindInvalid");
    renderModalLayer(true);
    return;
  }
  if (!name) {
    state.createObjectError = st("newObjectNameRequired");
    renderModalLayer(true);
    return;
  }
  state.createObjectSubmitting = true;
  state.createObjectError = null;
  renderModalLayer(true);
  try {
    const res = await client.objects.create({
      in: state.activeRealmPath,
      kind,
      name,
      parentRef: parentRef || undefined,
    });
    const createdObj = res?.object || null;
    const targetRef = createdObj?.id || (kind + ":" + name);
    state.createObjectName = "";
    state.createObjectParent = "";
    state.createObjectSubmitting = false;
    state.createObjectError = null;
    closeModal();
    showToast(st("newObjectCreatedToast", kind + ":" + name));
    await refreshAll({ realmPath: state.activeRealmPath, tab: "objects", keepObject: false, skipUrlSync: true });
    const resolvedRef = createdObj?.id ? (state.objectCanonicalRefById.get(createdObj.id) || (kind + ":" + name)) : targetRef;
    await selectObjectByRef(resolvedRef, false);
  } catch (err) {
    state.createObjectSubmitting = false;
    state.createObjectError = err?.message || st("newObjectCreateFailed");
    renderModalLayer(true);
  }
}

/* ==================== Clean Studio Entry Row Builder ==================== */

function buildStudioEntryRow(item, opts = {}) {
  const isRedacted = Boolean(item.redactedAt) || item.status === "retracted";
  const km = typeof recordKindMeta === "function" ? recordKindMeta(item) : kindMeta(item);
  const sm = statusMeta(item.status, isRedacted);
  const isSelected = state.focusedEntryId === item.id;

  const isDisabled = Boolean(opts.disabled);
  const row = document.createElement("div");
  row.setAttribute("role", "button");
  row.tabIndex = isDisabled ? -1 : 0;
  row.className = "studio-entry-row" +
    (isSelected ? " selected" : "") +
    (isRedacted ? " redacted" : "") +
    (opts.compact ? " compact" : "") +
    (isDisabled ? " is-stale-row" : "");
  if (isDisabled) {
    row.setAttribute("aria-disabled", "true");
  }
  row.dataset.listEntryId = item.id;
  row.dataset.ui = "studio-entry-row";

  const iconCol = document.createElement("span");
  iconCol.className = "studio-entry-icon kind-" + km.key;
  iconCol.title = km.label;
  iconCol.setAttribute("aria-label", km.label);
  iconCol.appendChild(km.icon(15));
  row.appendChild(iconCol);

  const mainCol = document.createElement("div");
  mainCol.className = "studio-entry-main";

  const headLine = document.createElement("div");
  headLine.className = "studio-entry-head";

  const titleEl = document.createElement("span");
  titleEl.className = "studio-entry-title";
  if (!isRedacted && opts.highlights?.titleRanges?.length) {
    titleEl.appendChild(applyHighlightRanges(String(item.title || st("kindEntry")), opts.highlights.titleRanges));
  } else {
    titleEl.textContent = isRedacted ? st("redactedTitle") : String(item.title || st("kindEntry"));
  }
  headLine.appendChild(titleEl);

  if (sm.notable) {
    const statusPill = document.createElement("span");
    statusPill.className = "studio-entry-status status-" + sm.key;
    statusPill.textContent = sm.label;
    headLine.appendChild(statusPill);
  }
  mainCol.appendChild(headLine);

  const excerptRaw = isRedacted
    ? ""
    : String(item.snippet ?? item.body ?? item.payload?.body ?? item.text ?? "").replace(/\s+/g, " ").trim();
  if (excerptRaw) {
    const excerpt = document.createElement("p");
    excerpt.className = "studio-entry-excerpt";
    if (!isRedacted && opts.highlights?.snippetRanges?.length && item.snippet) {
      excerpt.appendChild(applyHighlightRanges(String(item.snippet), opts.highlights.snippetRanges));
    } else {
      excerpt.textContent = excerptRaw;
    }
    mainCol.appendChild(excerpt);
  }

  const metaLine = document.createElement("div");
  metaLine.className = "studio-entry-meta";

  const kindText = document.createElement("span");
  kindText.textContent = km.label;
  metaLine.appendChild(kindText);

  if (opts.showRealmTag && item.realmPath) {
    const sepRealm = document.createElement("span");
    sepRealm.className = "meta-sep";
    sepRealm.setAttribute("aria-hidden", "true");
    sepRealm.textContent = "·";
    const realmTag = document.createElement("span");
    realmTag.className = "entry-realm-tag";
    realmTag.dataset.ui = "entry-realm-tag";
    realmTag.textContent = String(item.realmPath);
    metaLine.appendChild(sepRealm);
    metaLine.appendChild(realmTag);
  }

  const authorName = formatAuthorName(item);
  if (authorName) {
    const sep1 = document.createElement("span");
    sep1.className = "meta-sep";
    sep1.setAttribute("aria-hidden", "true");
    sep1.textContent = "·";
    const authEl = document.createElement("span");
    authEl.textContent = authorName;
    metaLine.appendChild(sep1);
    metaLine.appendChild(authEl);
  }

  const tsIso = item.occurredAt || item.createdAt || "";
  if (tsIso) {
    const sep2 = document.createElement("span");
    sep2.className = "meta-sep";
    sep2.setAttribute("aria-hidden", "true");
    sep2.textContent = "·";
    const timeEl = document.createElement("time");
    timeEl.setAttribute("datetime", String(tsIso));
    timeEl.title = formatStamp(tsIso);
    timeEl.textContent = formatRelativeTime(tsIso);
    metaLine.appendChild(sep2);
    metaLine.appendChild(timeEl);
  }

  if (!isRedacted && typeof buildAttachmentCountBadge === "function") {
    const attBadge = buildAttachmentCountBadge(item.attachmentCount);
    if (attBadge) {
      metaLine.appendChild(attBadge);
    }
  }

  const objChips = !isRedacted ? getEntryObjectChips(item) : [];
  if (objChips.length > 0) {
    const chipsWrap = document.createElement("span");
    chipsWrap.className = "entry-object-chips";
    for (const chip of objChips.slice(0, 4)) {
      const chipBtn = document.createElement("button");
      chipBtn.type = "button";
      chipBtn.className = "entry-object-chip";
      chipBtn.dataset.ui = "entry-object-chip";
      chipBtn.dataset.objectRef = chip.ref;
      chipBtn.textContent = chip.label;
      chipBtn.title = chip.ref;
      chipBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void selectObjectByRef(chip.ref, false);
      });
      chipsWrap.appendChild(chipBtn);
    }
    metaLine.appendChild(chipsWrap);
  }

  mainCol.appendChild(metaLine);

  const matchedAtts = !isRedacted && Array.isArray(item.matchedAttachments)
    ? item.matchedAttachments.filter((a) => a && typeof a.filename === "string" && a.filename.trim())
    : [];
  if (matchedAtts.length > 0) {
    const hintLine = document.createElement("div");
    hintLine.className = "search-matched-attachment";
    hintLine.dataset.ui = "search-matched-attachment";
    hintLine.dataset.matchCount = String(matchedAtts.length);
    const matchFieldLabel = (matchedIn) => {
      if (matchedIn === "both") return st("attachmentMatchedInBoth");
      if (matchedIn === "caption") return st("attachmentMatchedInCaption");
      return st("attachmentMatchedInFilename");
    };
    const sep = state.lang === "zh-CN" ? "、" : ", ";
    const details = matchedAtts
      .map((a) => String(a.filename).trim() + " (" + matchFieldLabel(a.matchedIn) + ")")
      .join(sep);
    const fullHint = st("attachmentMatchedHint", details);
    hintLine.title = fullHint;
    hintLine.setAttribute("aria-label", fullHint);
    hintLine.appendChild(ICONS.paperclip(11));
    const nameSpan = document.createElement("span");
    nameSpan.className = "search-matched-attachment-name";
    nameSpan.textContent = String(matchedAtts[0].filename).trim();
    hintLine.appendChild(nameSpan);
    if (matchedAtts.length > 1) {
      const moreSpan = document.createElement("span");
      moreSpan.className = "search-matched-attachment-more";
      moreSpan.textContent = "+" + String(matchedAtts.length - 1);
      hintLine.appendChild(moreSpan);
    }
    mainCol.appendChild(hintLine);
  }

  row.appendChild(mainCol);

  const openRow = () => {
    if (isDisabled) return;
    if (typeof row.closest === "function" && row.closest('[data-meru-stale="1"]')) return;
    const sel = typeof window !== "undefined" && window.getSelection ? window.getSelection() : null;
    if (sel && String(sel).trim().length > 0) return;
    void openEntryInCenter(item.id, { fromObject: Boolean(opts.fromObject) });
  };
  row.addEventListener("click", openRow);
  row.addEventListener("keydown", (ev) => {
    if (isDisabled) return;
    if (ev.target !== row) return;
    if (ev.key === "Enter" || ev.key === " ") {
      ev.preventDefault();
      openRow();
    }
  });

  return row;
}

/* ==================== Component Builders ==================== */

function renderAuthScreen() {
  clearEl(app);
  if (typeof SmoothSlots !== "undefined" && SmoothSlots && typeof SmoothSlots.pruneDisconnected === "function") {
    SmoothSlots.pruneDisconnected();
  }
  const screen = document.createElement("main");
  screen.className = "auth-screen";
  const card = document.createElement("section");
  card.className = "auth-card";

  const brand = document.createElement("div");
  brand.className = "brand-identity";
  const mark = document.createElement("span");
  mark.className = "brand-mark";
  mark.appendChild(ICONS.logo());
  const word = document.createElement("span");
  word.className = "brand-wordmark";
  word.textContent = "Meru Mind";
  brand.appendChild(mark);
  brand.appendChild(word);
  card.appendChild(brand);

  const h1 = document.createElement("h1");
  h1.className = "auth-title";
  h1.textContent = state.oidcEnabled ? st("authTitleSso") : st("authTitleCli");
  card.appendChild(h1);

  if (state.oidcEnabled) {
    const pSso = document.createElement("p");
    pSso.className = "auth-desc";
    pSso.textContent = st("authSsoDesc");
    card.appendChild(pSso);

    const returnTo = window.location.pathname + window.location.search;
    const ssoUrl = (state.oidcLoginUrl || "/_meru/oidc/login") +
      "?return_to=" + encodeURIComponent(returnTo || "/");
    const ssoBtn = document.createElement("a");
    ssoBtn.className = "meru-btn primary auth-sso-btn";
    ssoBtn.dataset.ui = "sso-login-btn";
    ssoBtn.href = ssoUrl;
    ssoBtn.textContent = st("authSsoBtn");
    card.appendChild(ssoBtn);

    const div = document.createElement("div");
    div.className = "auth-divider";
    const span = document.createElement("span");
    span.textContent = st("authOrCli");
    div.appendChild(span);
    card.appendChild(div);
  }

  const p = document.createElement("p");
  p.className = "auth-desc";
  p.textContent = state.oidcEnabled ? st("authCliDescSso") : st("authCliDescLocal");
  card.appendChild(p);

  const cmdText = state.oidcEnabled
    ? ("meru-mind login --url " + window.location.origin)
    : ("meru-mind ui login --url " + window.location.origin);
  const cmdRow = document.createElement("div");
  cmdRow.className = "cli-cmd-row";
  const code = document.createElement("code");
  code.className = "cli-cmd-text";
  code.textContent = cmdText;
  cmdRow.appendChild(code);
  cmdRow.appendChild(makeIconBtn(ICONS.copy(), st("copyLoginCmd"), () => copyText(cmdText)));
  card.appendChild(cmdRow);

  screen.appendChild(card);
  app.appendChild(screen);
}

function buildPresencePane() {
  let inFlight = [];
  let sortedPulses = [];
  let unkeyedPulses = [];
  let actorGroups = [];
  let actorGroupById = new Map();
  let allBucketCounts = new Map();

  function recomputePresenceData() {
    recomputeLocalPulseFreshness(Date.now());
    inFlight = state.inFlight || [];
    sortedPulses = (state.pulses || []).slice().sort(comparePulsesByActionTime);
    unkeyedPulses = sortedPulses.filter((p) => !p.keys || p.keys.length === 0);
    actorGroups = groupPulsesByActor(sortedPulses);
    actorGroupById = new Map(actorGroups.map((g) => [g.actorId, g]));
    allBucketCounts = countSessionClientBuckets(sortedPulses);
  }
  recomputePresenceData();

  const computePaneClass = () => {
    const effCollapsed = Boolean(state.presenceCollapsed && !state.presenceDrawerOpen);
    return (
      "presence-pane" +
      (effCollapsed ? " collapsed" : "") +
      (state.presenceDrawerOpen ? " is-drawer" : "")
    );
  };

  const presencePane = document.createElement("section");
  presencePane.className = computePaneClass();
  presencePane.dataset.ui = "presence-pane";
  presencePane.addEventListener("mouseenter", () => {
    state.presenceHovered = true;
  });
  presencePane.addEventListener("mouseleave", () => {
    state.presenceHovered = false;
    if (state.pendingPulsePatch && !state.popover) {
      const pending = state.pendingPulsePatch;
      applyPulsePayload(pending, false);
      updatePresencePanel();
    }
  });

  const presenceHeader = document.createElement("div");
  presenceHeader.className = "presence-header";

  const toggleSectionBtn = document.createElement("button");
  toggleSectionBtn.type = "button";
  toggleSectionBtn.className = "presence-collapse-btn";
  toggleSectionBtn.dataset.ui = "presence-section-toggle";
  toggleSectionBtn.setAttribute("aria-expanded", String(!(state.presenceCollapsed && !state.presenceDrawerOpen)));
  toggleSectionBtn.appendChild(ICONS.chevronRight(14));
  const pLbl = document.createElement("span");
  pLbl.textContent = st("presence");
  toggleSectionBtn.appendChild(pLbl);
  let totalCnt = null;
  if (state.pulses.length > 0 || state.presenceCollapsed) {
    totalCnt = document.createElement("span");
    totalCnt.className = "realm-count-muted";
    totalCnt.dataset.ui = "presence-total-count";
    totalCnt.textContent = String(state.pulses.length);
    toggleSectionBtn.appendChild(totalCnt);
  }
  toggleSectionBtn.addEventListener("click", () => {
    if (state.presenceDrawerOpen && typeof togglePresenceDrawer === "function") {
      togglePresenceDrawer(false);
      return;
    }
    state.presenceCollapsed = !state.presenceCollapsed;
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem("meru-studio-presence-collapsed", state.presenceCollapsed ? "true" : "false");
      }
    } catch {
      // ignore storage errors
    }
    closePopover();
    updatePresencePanel();
  });
  presenceHeader.appendChild(toggleSectionBtn);

  const presenceHeaderActions = document.createElement("div");
  presenceHeaderActions.className = "presence-header-actions";

  const modeSwitchSlot = document.createElement("div");
  modeSwitchSlot.className = "presence-mode-slot";
  presenceHeaderActions.appendChild(modeSwitchSlot);

  const drawerBtn = document.createElement("button");
  drawerBtn.type = "button";
  drawerBtn.className = "presence-drawer-btn";
  drawerBtn.dataset.ui = "presence-drawer-toggle";
  const syncDrawerBtnMeta = () => {
    const isOpen = Boolean(state.presenceDrawerOpen);
    const tip = isOpen ? st("collapsePresenceDrawer") : st("expandPresenceDrawer");
    drawerBtn.title = tip;
    drawerBtn.setAttribute("aria-label", tip);
    drawerBtn.setAttribute("aria-expanded", String(isOpen));
  };
  drawerBtn.appendChild(ICONS.drawerUp(13));
  syncDrawerBtnMeta();
  drawerBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (typeof togglePresenceDrawer === "function") {
      togglePresenceDrawer();
    }
  });
  presenceHeaderActions.appendChild(drawerBtn);
  presenceHeader.appendChild(presenceHeaderActions);

  let pScroll = !(state.presenceCollapsed && !state.presenceDrawerOpen) ? document.createElement("div") : null;
  if (pScroll) {
    pScroll.className = "presence-scroll";
    pScroll.dataset.ui = "presence-scroll";
  }

  function makeFallbackGroup(s) {
    return {
      actorId: s.actorId || "unknown",
      actorDisplayName: (typeof s.actorDisplayName === "string" && s.actorDisplayName.trim()) ? s.actorDisplayName.trim() : null,
      actorKind: s.actorKind || "agent",
      online: Boolean(s.online && !isTurnEndedSession(s)),
      active: Boolean(s.active),
      sessions: [s],
    };
  }

  function buildUnifiedSessionRow(s, group, opts = {}) {
    const resolvedGroup = group || actorGroupById.get(s.actorId) || makeFallbackGroup(s);
    const rawActionKind = getSessionActionKind(s);
    const actionKind = rawActionKind === "idle" && isBrowserSession(s) ? "browser" : rawActionKind;
    const actionMeta = pulseActionMeta(actionKind);
    const primaryText = getSessionPrimaryText(s, { nested: Boolean(opts.nested) });
    const actionTs = getSessionActionTimestamp(s);
    const compactTime = formatCompactActionTime(actionTs);

    const activeActorId = state.actorActivity?.actorId
      ? String(state.actorActivity.actorId).trim().toLowerCase()
      : "";
    const activeFocusSessionId = state.actorActivity?.focusSessionId || "";
    const isSessionSelected = Boolean(
      activeActorId &&
        !state.openEntry &&
        !state.selectedObject &&
        !state.canvasSearch?.active &&
        String(s.actorId || "").trim().toLowerCase() === activeActorId &&
        (activeFocusSessionId ? s.sessionId === activeFocusSessionId : !opts.nested),
    );
    const row = document.createElement("button");
    row.type = "button";
    row.className =
      "presence-session-row" +
      (opts.nested ? " is-nested" : "") +
      (opts.isPreview ? " is-preview" : "") +
      (isSessionSelected ? " active" : "");
    row.dataset.ui = opts.isPreview ? "actor-collapsed-preview" : "presence-session-row";
    row.dataset.sessionId = s.sessionId || "";
    row.dataset.actorId = s.actorId || "";
    row.dataset.actionKind = actionMeta.kind;
    if (isSessionSelected) {
      row.setAttribute("aria-current", "page");
    }

    if (!opts.isPreview) {
      const sDot = document.createElement("span");
      sDot.className = sessionDotClass(s);
      sDot.title = sessionDotTitle(s);
      sDot.setAttribute("aria-label", sDot.title);
      row.appendChild(sDot);
    }

    const iconWrap = document.createElement("span");
    iconWrap.className = "presence-action-icon" + (actionMeta.isWrite ? " is-write" : "");
    iconWrap.dataset.actionKind = actionMeta.kind;
    iconWrap.title = actionMeta.label;
    iconWrap.setAttribute("aria-label", actionMeta.label);
    iconWrap.appendChild(actionMeta.icon(12));
    row.appendChild(iconWrap);

    const primaryEl = document.createElement("span");
    primaryEl.className = "presence-session-primary";
    primaryEl.dataset.ui = "presence-session-primary";
    primaryEl.textContent = primaryText;
    row.appendChild(primaryEl);

    if (compactTime) {
      const timeEl = document.createElement("span");
      timeEl.className = "presence-session-time";
      timeEl.dataset.ui = "presence-session-time";
      timeEl.textContent = compactTime;
      if (actionTs) {
        timeEl.title = formatStamp(actionTs);
      }
      row.appendChild(timeEl);
    }

    const sessionLbl = formatSessionDisplayLabel(s, opts.bucketCounts || allBucketCounts, { showActor: !opts.nested });
    const latestTrailSummary =
      pulseItemText(Array.isArray(s?.trail) && s.trail.length > 0 ? s.trail[0] : null) ||
      pulseItemText(s?.lastWrite) ||
      "";
    const trailTip = latestTrailSummary && latestTrailSummary !== primaryText ? latestTrailSummary : "";
    row.title = dedupTooltipParts([
      sessionLbl,
      formatHumanRealmPath(s.realmPath || "/"),
      primaryText,
      trailTip,
      sessionDotTitle(s),
      actionTs ? formatRelativeTime(actionTs) : "",
    ]);

    row.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (typeof openActorActivityInCenter === "function") {
        void openActorActivityInCenter(s.actorId, {
          focusSessionId: s.sessionId || null,
          displayName: resolvedGroup.actorDisplayName || null,
          actorKind: resolvedGroup.actorKind || null,
        });
        return;
      }
      state.popover = {
        kind: "member-card",
        anchorRect: rectOf(row),
        placement: "right",
        group: resolvedGroup,
        pulse: s,
        singleSession: true,
      };
      renderPopoverLayer();
    });
    row.addEventListener("contextmenu", (ev) => {
      ev.preventDefault();
      state.popover = {
        kind: "member-menu",
        anchorRect: pointRect(ev.clientX, ev.clientY),
        placement: "right",
        group: resolvedGroup,
        pulse: s,
      };
      renderPopoverLayer();
    });
    return row;
  }

  let scrollLoadBound = false;
  function populatePresenceScroll(animate) {
    if (!pScroll) return;
    pScroll.textContent = "";
    pScroll.classList.remove("meru-panel-enter");
    if (animate) {
      void pScroll.offsetWidth;
      pScroll.classList.add("meru-panel-enter");
    }

    if (state.presenceMode === "in-flight") {
      if (inFlight.length === 0 && unkeyedPulses.length === 0) {
        const empty = document.createElement("div");
        empty.className = "presence-empty";
        empty.textContent = st("noActiveTasks");
        pScroll.appendChild(empty);
      } else {
        for (const w of inFlight.slice(0, 12)) {
          const sortedParticipants = (w.participants || []).slice().sort(comparePulsesByActionTime);
          const leadParticipant = sortedParticipants[0] || null;
          const workTime = leadParticipant ? formatCompactActionTime(getSessionActionTimestamp(leadParticipant)) : "";

          const row = document.createElement("div");
          row.className = "member-row work-flight-row" + (w.hasCollision ? " has-collision" : "");
          row.dataset.workKey = w.key;
          row.tabIndex = 0;

          const left = document.createElement("div");
          left.className = "member-left";
          const av = document.createElement("span");
          av.className = "member-avatar" + (w.hasCollision ? " collision" : "");
          av.appendChild(w.hasCollision ? ICONS.collision() : ICONS.work());
          const nm = document.createElement("span");
          nm.className = "member-name";
          nm.textContent = w.label;
          const dot = document.createElement("span");
          dot.className = workGroupDotClass(w, sortedParticipants);
          const dotLabel = workGroupDotTitle(w, sortedParticipants);
          const tip = dedupTooltipParts([
            w.key,
            w.hasCollision ? (w.workingRoots + " " + st("collisionNote")) : (sortedParticipants.length + " " + (sortedParticipants.length === 1 ? st("sessionSingle") : st("sessionsPlural"))),
            w.realms.join(", "),
            leadParticipant ? getSessionPrimaryText(leadParticipant) : "",
          ]);
          row.title = tip;
          dot.title = dotLabel;
          dot.setAttribute("aria-label", dotLabel);
          left.appendChild(av);
          left.appendChild(nm);
          left.appendChild(dot);

          const rightWrap = document.createElement("div");
          rightWrap.className = "member-right";
          if (sortedParticipants.length > 1) {
            const cnt = document.createElement("span");
            cnt.className = "realm-count-muted";
            cnt.textContent = String(sortedParticipants.length);
            cnt.title = sortedParticipants.length + " " + st("sessionsPlural");
            rightWrap.appendChild(cnt);
          } else if (workTime) {
            const tm = document.createElement("span");
            tm.className = "presence-session-time";
            tm.textContent = workTime;
            rightWrap.appendChild(tm);
          }
          const dotsBtn = document.createElement("button");
          dotsBtn.type = "button";
          dotsBtn.className = "row-dots-btn";
          dotsBtn.title = st("inspectWork");
          dotsBtn.setAttribute("aria-label", st("inspectWork") + " " + w.label);
          dotsBtn.appendChild(ICONS.dots());
          dotsBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.popover = {
              kind: "work-card",
              anchorRect: rectOf(dotsBtn),
              placement: "right",
              work: w,
            };
            renderPopoverLayer();
          });
          rightWrap.appendChild(dotsBtn);

          row.appendChild(left);
          row.appendChild(rightWrap);
          row.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.popover = {
              kind: "work-card",
              anchorRect: rectOf(row),
              placement: "right",
              work: w,
            };
            renderPopoverLayer();
          });
          row.addEventListener("contextmenu", (ev) => {
            ev.preventDefault();
            state.popover = {
              kind: "work-card",
              anchorRect: pointRect(ev.clientX, ev.clientY),
              placement: "right",
              work: w,
            };
            renderPopoverLayer();
          });
          pScroll.appendChild(row);
        }

        if (unkeyedPulses.length > 0) {
          if (inFlight.length > 0) {
            const divider = document.createElement("div");
            divider.className = "presence-section-divider";
            divider.dataset.ui = "presence-unkeyed-section";
            divider.textContent = st("unkeyedSection") + " · " + unkeyedPulses.length;
            pScroll.appendChild(divider);
          }
          const unkeyedList = document.createElement("div");
          unkeyedList.className = "presence-session-list";
          unkeyedList.dataset.ui = "presence-unkeyed-list";
          for (const s of unkeyedPulses) {
            unkeyedList.appendChild(
              buildUnifiedSessionRow(s, actorGroupById.get(s.actorId), {
                nested: false,
                bucketCounts: allBucketCounts,
              }),
            );
          }
          pScroll.appendChild(unkeyedList);
        }
      }
    } else {
      if (actorGroups.length === 0) {
        const empty = document.createElement("div");
        empty.className = "presence-empty";
        empty.textContent = st("noPresence");
        pScroll.appendChild(empty);
      } else {
        const expandableActorsWithMore = [];
        for (const g of actorGroups) {
          const isActorCollapsed = state.collapsedActorIds.has(g.actorId);
          const visibleLimit = state.actorVisibleCounts.get(g.actorId) || ACTOR_SESSION_PAGE_SIZE;
          const bucketCounts = countSessionClientBuckets(g.sessions);
          const latestSession = g.sessions[0] || null;

          const groupEl = document.createElement("div");
          groupEl.className = "presence-actor-group" + (isActorCollapsed ? " is-collapsed" : "");
          groupEl.dataset.actorGroup = g.actorId;

          const activeActorId = state.actorActivity?.actorId
            ? String(state.actorActivity.actorId).trim().toLowerCase()
            : "";
          const isActorSelected = Boolean(
            activeActorId &&
              !state.openEntry &&
              !state.selectedObject &&
              !state.canvasSearch?.active &&
              String(g.actorId || "").trim().toLowerCase() === activeActorId,
          );
          const row = document.createElement("div");
          row.className = "member-row presence-actor-row" + (isActorSelected ? " active" : "");
          row.dataset.ui = "presence-actor-row";
          row.dataset.actorId = g.actorId;
          row.tabIndex = 0;
          if (isActorSelected) {
            row.setAttribute("aria-current", "page");
          }

          const left = document.createElement("div");
          left.className = "member-left";

          const actorLabel = formatActorLabel(g);
          const actorTitleIdentity = actorLabel && actorLabel !== g.actorId
            ? (actorLabel + " (@" + g.actorId + ")")
            : g.actorId;

          const chev = document.createElement("button");
          chev.type = "button";
          chev.className = "realm-chevron-btn";
          chev.dataset.ui = "actor-chevron";
          chev.dataset.actorId = g.actorId;
          chev.setAttribute("aria-expanded", String(!isActorCollapsed));
          chev.title = (isActorCollapsed ? st("expandActor") : st("collapseActor")) + " " + actorLabel;
          chev.setAttribute("aria-label", chev.title);
          chev.appendChild(ICONS.chevronRight(14));
          chev.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.presenceScrollTop = pScroll.scrollTop;
            if (state.collapsedActorIds.has(g.actorId)) {
              state.collapsedActorIds.delete(g.actorId);
            } else {
              state.collapsedActorIds.add(g.actorId);
            }
            populatePresenceScroll(false);
          });

          const av = document.createElement("span");
          av.className = "member-avatar";
          av.appendChild(ICONS.user());
          const nm = document.createElement("span");
          nm.className = "member-name";
          nm.textContent = actorLabel;
          const dot = document.createElement("span");
          dot.className = groupDotClass(g);
          const countLabel = g.sessions.length + " " + (g.sessions.length === 1 ? st("sessionSingle") : st("sessionsPlural"));
          const actorKindLabel = g.actorKind === "human" ? st("actorHumanMember") : st("actorAgent");
          const tip = dedupTooltipParts([
            actorTitleIdentity,
            actorKindLabel,
            countLabel,
            latestSession ? getSessionPrimaryText(latestSession) : "",
          ]);
          dot.title = groupDotTitle(g);
          dot.setAttribute("aria-label", dot.title);
          row.title = tip;
          left.appendChild(chev);
          left.appendChild(av);
          left.appendChild(nm);
          left.appendChild(dot);

          const rightWrap = document.createElement("div");
          rightWrap.className = "member-right";
          if (g.sessions.length > 1) {
            const cnt = document.createElement("span");
            cnt.className = "presence-session-count";
            cnt.dataset.ui = "actor-session-count";
            cnt.textContent = countLabel;
            cnt.title = countLabel;
            rightWrap.appendChild(cnt);
          }
          const dotsBtn = document.createElement("button");
          dotsBtn.type = "button";
          dotsBtn.className = "row-dots-btn";
          dotsBtn.title = st("memberActions");
          dotsBtn.setAttribute("aria-label", st("memberActions") + " " + actorLabel);
          dotsBtn.appendChild(ICONS.dots());
          dotsBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.popover = {
              kind: "member-menu",
              anchorRect: rectOf(dotsBtn),
              placement: "right",
              group: g,
              pulse: latestSession,
            };
            renderPopoverLayer();
          });
          rightWrap.appendChild(dotsBtn);

          row.appendChild(left);
          row.appendChild(rightWrap);

          row.addEventListener("click", (ev) => {
            ev.stopPropagation();
            if (typeof openActorActivityInCenter === "function") {
              void openActorActivityInCenter(g.actorId, {
                displayName: g.actorDisplayName || null,
                actorKind: g.actorKind || null,
              });
              return;
            }
            state.popover = {
              kind: "member-card",
              anchorRect: rectOf(row),
              placement: "right",
              group: g,
              pulse: latestSession,
              singleSession: false,
            };
            renderPopoverLayer();
          });
          row.addEventListener("keydown", (ev) => {
            if (
              ev.target &&
              ev.target !== row &&
              typeof ev.target.closest === "function" &&
              ev.target.closest("button, a, input")
            ) {
              return;
            }
            if (ev.key === "Enter" || ev.key === " ") {
              ev.preventDefault();
              ev.stopPropagation();
              if (typeof openActorActivityInCenter === "function") {
                void openActorActivityInCenter(g.actorId, {
                  displayName: g.actorDisplayName || null,
                  actorKind: g.actorKind || null,
                });
              }
            }
          });
          row.addEventListener("contextmenu", (ev) => {
            ev.preventDefault();
            state.popover = {
              kind: "member-menu",
              anchorRect: pointRect(ev.clientX, ev.clientY),
              placement: "right",
              group: g,
              pulse: latestSession,
            };
            renderPopoverLayer();
          });
          groupEl.appendChild(row);

          if (isActorCollapsed && latestSession) {
            const previewWrap = document.createElement("div");
            previewWrap.className = "presence-actor-preview-wrap";
            previewWrap.appendChild(
              buildUnifiedSessionRow(latestSession, g, {
                nested: true,
                isPreview: true,
                bucketCounts,
              }),
            );
            groupEl.appendChild(previewWrap);
          } else if (!isActorCollapsed) {
            const sessList = document.createElement("div");
            sessList.className = "presence-actor-sessions";
            sessList.dataset.actorSessions = g.actorId;
            const visibleSessions = g.sessions.slice(0, visibleLimit);
            for (const s of visibleSessions) {
              sessList.appendChild(
                buildUnifiedSessionRow(s, g, {
                  nested: true,
                  bucketCounts,
                }),
              );
            }

            const remaining = g.sessions.length - visibleSessions.length;
            if (remaining > 0) {
              expandableActorsWithMore.push(g.actorId);
              const moreBtn = document.createElement("button");
              moreBtn.type = "button";
              moreBtn.className = "presence-load-more-btn";
              moreBtn.dataset.ui = "presence-load-more";
              moreBtn.dataset.actorId = g.actorId;
              moreBtn.textContent = st("loadMoreSessions") + " (+" + remaining + ")";
              moreBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                state.presenceScrollTop = pScroll.scrollTop;
                state.actorVisibleCounts.set(g.actorId, visibleLimit + ACTOR_SESSION_PAGE_SIZE);
                populatePresenceScroll(false);
              });
              sessList.appendChild(moreBtn);
            }
            groupEl.appendChild(sessList);
          }

          pScroll.appendChild(groupEl);
        }

        if (expandableActorsWithMore.length > 0 && !scrollLoadBound) {
          scrollLoadBound = true;
          pScroll.addEventListener("scroll", () => {
            state.presenceScrollTop = pScroll.scrollTop;
            const nearBottom = pScroll.scrollTop + pScroll.clientHeight >= pScroll.scrollHeight - 24;
            if (!nearBottom) return;
            for (const g of actorGroups) {
              if (state.collapsedActorIds.has(g.actorId)) continue;
              const cur = state.actorVisibleCounts.get(g.actorId) || ACTOR_SESSION_PAGE_SIZE;
              if (g.sessions.length > cur) {
                state.actorVisibleCounts.set(g.actorId, cur + ACTOR_SESSION_PAGE_SIZE);
                populatePresenceScroll(false);
                break;
              }
            }
          });
        }
      }
    }
  }

  let segEl = null;
  let segLang = state.lang;
  let segMode = state.presenceMode;

  function buildModeSwitchEl() {
    return createIconSwitch({
      uiId: "presence-mode-switch",
      ariaLabel: st("presenceGrouping"),
      options: [
        { key: "in-flight", label: st("inFlight"), icon: ICONS.work },
        { key: "people", label: st("people"), icon: ICONS.users },
      ],
      activeKey: state.presenceMode,
      datasetKey: "presenceMode",
      onChange: (mKey) => {
        state.presenceMode = mKey;
        state.presenceModeInitialized = true;
        state.presenceModeUserSet = true;
        state.presenceScrollTop = 0;
        segMode = mKey;
        closePopover();
        if (presencePane.isConnected) {
          populatePresenceScroll(true);
          if (pScroll) pScroll.scrollTop = 0;
        }
      },
    });
  }

  if (!(state.presenceCollapsed && !state.presenceDrawerOpen)) {
    segEl = buildModeSwitchEl();
    modeSwitchSlot.appendChild(segEl);
  }
  presencePane.appendChild(presenceHeader);

  if (pScroll) {
    populatePresenceScroll(false);
    presencePane.appendChild(pScroll);
    if (state.presenceScrollTop > 0) {
      pScroll.scrollTop = state.presenceScrollTop;
    }
  }

  presencePane._syncPresence = function syncPresenceInPlace() {
    if (pScroll) {
      state.presenceScrollTop = pScroll.scrollTop || 0;
    }
    recomputePresenceData();
    const effCollapsed = Boolean(state.presenceCollapsed && !state.presenceDrawerOpen);
    presencePane.className = computePaneClass();
    toggleSectionBtn.setAttribute("aria-expanded", String(!effCollapsed));
    pLbl.textContent = st("presence");
    syncDrawerBtnMeta();

    const showCount = state.pulses.length > 0 || effCollapsed;
    if (showCount) {
      if (!totalCnt) {
        totalCnt = document.createElement("span");
        totalCnt.className = "realm-count-muted";
        totalCnt.dataset.ui = "presence-total-count";
        toggleSectionBtn.appendChild(totalCnt);
      }
      totalCnt.textContent = String(state.pulses.length);
    } else if (totalCnt) {
      if (typeof totalCnt.remove === "function") totalCnt.remove();
      totalCnt = null;
    }

    if (effCollapsed) {
      modeSwitchSlot.textContent = "";
      segEl = null;
      if (pScroll && typeof pScroll.remove === "function") pScroll.remove();
      pScroll = null;
      scrollLoadBound = false;
    } else {
      if (!segEl || segLang !== state.lang || segMode !== state.presenceMode) {
        modeSwitchSlot.textContent = "";
        segLang = state.lang;
        segMode = state.presenceMode;
        segEl = buildModeSwitchEl();
        modeSwitchSlot.appendChild(segEl);
      }
      if (!pScroll) {
        pScroll = document.createElement("div");
        pScroll.className = "presence-scroll";
        pScroll.dataset.ui = "presence-scroll";
        scrollLoadBound = false;
        presencePane.appendChild(pScroll);
      }
      populatePresenceScroll(false);
      if (state.presenceScrollTop > 0) {
        pScroll.scrollTop = state.presenceScrollTop;
      }
    }
  };

  return presencePane;
}

function updatePresencePanel() {
  const existing = document.querySelector('[data-ui="presence-pane"]');
  if (!existing) return;
  if (typeof existing._syncPresence === "function") {
    existing._syncPresence();
    return;
  }
  const prevScroll = existing.querySelector(".presence-scroll")?.scrollTop || 0;
  state.presenceScrollTop = prevScroll;
  const next = buildPresencePane();
  existing.replaceWith(next);
  const nextScroll = next.querySelector(".presence-scroll");
  if (nextScroll && prevScroll > 0) nextScroll.scrollTop = prevScroll;
}

const activeSubtreeAnims = new Map();

function cancelAllSubtreeAnimations() {
  for (const anim of activeSubtreeAnims.values()) {
    try {
      anim.cancel();
    } catch {
      // ignore cleanup errors
    }
  }
  activeSubtreeAnims.clear();
  state.sidebarAnimatingCount = 0;
  state.pendingSidebarRefresh = false;
}

function flushPendingSidebarRefresh() {
  if (!state.pendingSidebarRefresh) return;
  if (state.sidebarAnimatingCount > 0 || state.sidebarResizing) return;
  state.pendingSidebarRefresh = false;
  replaceSidebarInPlace();
}

function buildSubtreeWrapper(subtreeKey, contentEl, opts = {}) {
  const sub = document.createElement("div");
  sub.className =
    "nav-subtree" +
    (opts.isLarge ? " is-large" : "") +
    (opts.open ? " is-open" : "") +
    (opts.noAnim ? " no-anim" : "");
  sub.dataset.subtreeKey = subtreeKey;
  const inner = document.createElement("div");
  inner.className = "nav-subtree-inner";
  if (contentEl) inner.appendChild(contentEl);
  sub.appendChild(inner);
  return sub;
}

function patchSubtree(hostEl, subtreeKey, shouldOpen, buildContentFn, isLarge = false) {
  if (!hostEl) return;
  const prevAnim = activeSubtreeAnims.get(subtreeKey);
  if (prevAnim) {
    prevAnim.cancel();
  }

  const reducedMotion = Boolean(
    typeof window !== "undefined" &&
      window.matchMedia &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches,
  );
  const existing = hostEl.querySelector(
    ':scope > .nav-subtree[data-subtree-key="' + CSS.escape(subtreeKey) + '"]',
  );

  if (shouldOpen) {
    const sub = existing || buildSubtreeWrapper(subtreeKey, buildContentFn(), {
      open: reducedMotion,
      noAnim: reducedMotion,
      isLarge,
    });
    if (!existing) {
      hostEl.appendChild(sub);
    } else {
      sub.classList.remove("no-anim");
    }
    if (reducedMotion) {
      sub.classList.add("is-open");
      return;
    }

    let settled = false;
    let fallbackTimer = 0;
    const expectedProp = sub.classList.contains("is-large") ? "opacity" : "grid-template-rows";
    const finalize = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      sub.removeEventListener("transitionend", onEnd);
      activeSubtreeAnims.delete(subtreeKey);
      state.sidebarAnimatingCount = Math.max(0, state.sidebarAnimatingCount - 1);
      flushPendingSidebarRefresh();
    };
    const onEnd = (ev) => {
      if (ev.target !== sub || ev.propertyName !== expectedProp) return;
      finalize();
    };
    const cancel = () => {
      if (settled) return;
      settled = true;
      clearTimeout(fallbackTimer);
      sub.removeEventListener("transitionend", onEnd);
      activeSubtreeAnims.delete(subtreeKey);
      state.sidebarAnimatingCount = Math.max(0, state.sidebarAnimatingCount - 1);
    };

    void sub.offsetHeight;
    state.sidebarAnimatingCount += 1;
    activeSubtreeAnims.set(subtreeKey, { cancel });
    sub.addEventListener("transitionend", onEnd);
    fallbackTimer = setTimeout(finalize, SUBTREE_FALLBACK_MS);
    sub.classList.add("is-open");
    return;
  }

  if (!existing) return;
  if (reducedMotion) {
    existing.remove();
    return;
  }

  let settled = false;
  let fallbackTimer = 0;
  const expectedProp = existing.classList.contains("is-large") ? "opacity" : "grid-template-rows";
  const finalize = () => {
    if (settled) return;
    settled = true;
    clearTimeout(fallbackTimer);
    existing.removeEventListener("transitionend", onEnd);
    activeSubtreeAnims.delete(subtreeKey);
    existing.remove();
    state.sidebarAnimatingCount = Math.max(0, state.sidebarAnimatingCount - 1);
    flushPendingSidebarRefresh();
  };
  const onEnd = (ev) => {
    if (ev.target !== existing || ev.propertyName !== expectedProp) return;
    finalize();
  };
  const cancel = () => {
    if (settled) return;
    settled = true;
    clearTimeout(fallbackTimer);
    existing.removeEventListener("transitionend", onEnd);
    activeSubtreeAnims.delete(subtreeKey);
    state.sidebarAnimatingCount = Math.max(0, state.sidebarAnimatingCount - 1);
  };

  existing.classList.remove("no-anim");
  void existing.offsetHeight;
  state.sidebarAnimatingCount += 1;
  activeSubtreeAnims.set(subtreeKey, { cancel });
  existing.addEventListener("transitionend", onEnd);
  fallbackTimer = setTimeout(finalize, SUBTREE_FALLBACK_MS);
  existing.classList.remove("is-open");
}

function getActiveRealmPathSet() {
  const activeRealmSet = new Set();
  for (const p of state.pulses || []) {
    if (!p.active || p.sessionId === state.selfPulseSessionId) continue;
    if (p.realmPath) activeRealmSet.add(p.realmPath);
  }
  return activeRealmSet;
}

function countRealmDescendants(node) {
  if (!node || !Array.isArray(node.children)) return 0;
  let total = 0;
  for (const child of node.children) {
    total += 1 + countRealmDescendants(child);
  }
  return total;
}

function findRealmTreeNodeById(realmId, nodes = getEffectiveRealmTree(), depth = 0) {
  for (const node of nodes || []) {
    if (!node || !node.realm) continue;
    const effectiveDepth = node.realm.path === "/inbox" ? 0 : Math.min(depth, 5);
    if (node.realm.id === realmId) {
      return { node, effectiveDepth };
    }
    if (Array.isArray(node.children) && node.children.length > 0) {
      const hit = findRealmTreeNodeById(realmId, node.children, effectiveDepth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function findObjectTreeNodeById(objectId, nodes = state.objectTree, depth = 0) {
  for (const node of nodes || []) {
    if (!node || !node.object) continue;
    const effectiveDepth = Math.min(depth, 4);
    if (node.object.id === objectId) {
      return { node, effectiveDepth };
    }
    if (Array.isArray(node.children) && node.children.length > 0) {
      const hit = findObjectTreeNodeById(objectId, node.children, effectiveDepth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function populateRealmRowRightMeta(selectBtn, node, isCollapsed, activeRealmSet) {
  const r = node.realm;
  const prevRight = selectBtn.querySelector(":scope > .realm-row-right");
  if (prevRight) prevRight.remove();

  const rightMeta = document.createElement("span");
  rightMeta.className = "realm-row-right";
  const directActive = activeRealmSet.has(r.path);
  const activeDescendants = isCollapsed
    ? collectActiveDescendantPaths(node, activeRealmSet)
    : [];
  if (directActive || activeDescendants.length > 0) {
    const liveDot = document.createElement("span");
    liveDot.className = "status-dot realm-live-dot";
    liveDot.dataset.ui = "realm-live-dot";
    if (!directActive && activeDescendants.length > 0) {
      liveDot.dataset.inherited = "true";
      liveDot.title = st("activeInChildren") + ": " + activeDescendants.join(", ");
    } else {
      liveDot.title = st("activeHere");
    }
    rightMeta.appendChild(liveDot);
  }

  const rc = state.realmCounts[r.path] || node.counts;
  if (r.path === "/inbox" && state.inboxEntries.length > 0) {
    const cnt = document.createElement("span");
    cnt.className = "queue-count";
    cnt.textContent = String(state.inboxEntries.length);
    rightMeta.appendChild(cnt);
  } else if (rc && (rc.subtreeConclusions || rc.directConclusions)) {
    const cnt = document.createElement("span");
    cnt.className = "realm-count-muted";
    cnt.textContent = fmtNum(
      r.path === "/" || isCollapsed
        ? (rc.subtreeConclusions || rc.directConclusions)
        : (rc.directConclusions || rc.subtreeConclusions),
    );
    rightMeta.appendChild(cnt);
  }
  if (rightMeta.childNodes.length > 0) {
    selectBtn.appendChild(rightMeta);
  }
}

function buildRealmTreeItem(node, depth, activeRealmSet) {
  const r = node.realm;
  if (!r) return document.createDocumentFragment();
  const children = Array.isArray(node.children) ? node.children : [];
  const hasChildren = children.length > 0;
  const isCollapsed = hasChildren && state.collapsedRealmIds.has(r.id);
  const effectiveDepth = r.path === "/inbox" ? 0 : Math.min(depth, 5);

  const item = document.createElement("div");
  item.className = "nav-tree-item";
  item.dataset.realmItem = r.id;

  const row = document.createElement("div");
  const isRealmActive =
    r.path === state.activeRealmPath &&
    !state.selectedObject &&
    !state.actorActivity &&
    !state.unfiledTriageOpen;
  row.className = "realm-row realm-depth-" + effectiveDepth + (isRealmActive ? " active" : "");
  row.dataset.realmPath = r.path;
  row.dataset.realmId = r.id;

  if (hasChildren) {
    const chev = document.createElement("button");
    chev.type = "button";
    chev.className = "realm-chevron-btn";
    chev.dataset.ui = "realm-chevron";
    chev.dataset.realmId = r.id;
    chev.dataset.realmPath = r.path;
    chev.setAttribute("aria-expanded", String(!isCollapsed));
    const chevLabel = (isCollapsed ? st("expandRealm") : st("collapseRealm")) + ": " + r.path;
    chev.title = chevLabel;
    chev.setAttribute("aria-label", chevLabel);
    chev.appendChild(ICONS.chevronRight(14));
    chev.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleRealmCollapsed(r.id);
    });
    row.appendChild(chev);
  } else {
    const spacer = document.createElement("span");
    spacer.className = "realm-chevron-spacer";
    spacer.setAttribute("aria-hidden", "true");
    row.appendChild(spacer);
  }

  const selectBtn = document.createElement("button");
  selectBtn.type = "button";
  selectBtn.className = "realm-select-btn";
  selectBtn.dataset.realmPath = r.path;

  const left = document.createElement("span");
  left.className = "realm-row-left";
  const ico = document.createElement("span");
  ico.className = "realm-icon";
  ico.appendChild(r.path === "/inbox" ? ICONS.inbox(16) : ICONS.realm(16));
  const name = document.createElement("span");
  name.className = "realm-label";
  if (r.path === "/") {
    name.textContent = st("rootRealm") + " (/)";
  } else if (r.path === "/inbox") {
    name.textContent = st("tabInbox");
  } else if (pathDepth(r.path) >= 2) {
    name.textContent = r.slug || r.path.split("/").pop();
  } else {
    name.textContent = r.path;
  }
  name.title = r.path === "/inbox" ? st("inboxTooltip") : ((r.name || r.path) + " (" + r.path + ")");
  if (r.path === "/inbox") {
    selectBtn.title = st("inboxTooltip");
  }
  left.appendChild(ico);
  left.appendChild(name);
  selectBtn.appendChild(left);

  populateRealmRowRightMeta(selectBtn, node, isCollapsed, activeRealmSet);

  selectBtn.addEventListener("click", () => { void selectRealm(r.path); });
  row.appendChild(selectBtn);
  item.appendChild(row);

  if (hasChildren && !isCollapsed) {
    const kidsFrag = document.createDocumentFragment();
    for (const child of children) {
      kidsFrag.appendChild(buildRealmTreeItem(child, effectiveDepth + 1, activeRealmSet));
    }
    const sub = buildSubtreeWrapper("realm:" + r.id, kidsFrag, {
      open: true,
      noAnim: true,
      isLarge: countRealmDescendants(node) > SUBTREE_LARGE_THRESHOLD,
    });
    item.appendChild(sub);
  }
  return item;
}

function populateObjectRowRightMeta(btn, hasChildren, nodeExpanded, childCount) {
  const prevRight = btn.querySelector(":scope > .realm-row-right");
  if (prevRight) prevRight.remove();
  if (hasChildren && !nodeExpanded) {
    const rightMeta = document.createElement("span");
    rightMeta.className = "realm-row-right";
    const cnt = document.createElement("span");
    cnt.className = "realm-count-muted";
    cnt.textContent = fmtNum(childCount);
    rightMeta.appendChild(cnt);
    btn.appendChild(rightMeta);
  }
}

function buildObjectForestItem(node, depth, activeObjRef) {
  const obj = node?.object;
  if (!obj) return document.createDocumentFragment();
  const children = Array.isArray(node.children) ? node.children : [];
  const hasChildren = children.length > 0;
  const nodeExpanded = hasChildren && state.expandedObjectNodeIds.has(obj.id);
  const canonicalRef = getCanonicalRefForObject(obj);
  const effDepth = Math.min(depth, 4);

  const item = document.createElement("div");
  item.className = "nav-tree-item";
  item.dataset.objectItem = obj.id;

  const row = document.createElement("div");
  row.className = "obj-forest-row obj-depth-" + effDepth + (activeObjRef && activeObjRef === canonicalRef ? " active" : "");
  row.dataset.ui = "sidebar-object-row";
  row.dataset.objectId = obj.id;
  row.dataset.objectRef = canonicalRef;

  if (hasChildren) {
    const chev = document.createElement("button");
    chev.type = "button";
    chev.className = "realm-chevron-btn";
    chev.dataset.ui = "object-node-chevron";
    chev.dataset.objectId = obj.id;
    chev.setAttribute("aria-expanded", String(nodeExpanded));
    const chevLbl = (nodeExpanded ? st("collapseObjectChildren") : st("expandObjectChildren")) + ": " + canonicalRef;
    chev.title = chevLbl;
    chev.setAttribute("aria-label", chevLbl);
    chev.appendChild(ICONS.chevronRight(14));
    chev.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleObjectNodeExpanded(obj.id);
    });
    row.appendChild(chev);
  } else {
    const spacer = document.createElement("span");
    spacer.className = "realm-chevron-spacer";
    spacer.setAttribute("aria-hidden", "true");
    row.appendChild(spacer);
  }

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "realm-select-btn obj-forest-select-btn";
  btn.dataset.objectRef = canonicalRef;

  const left = document.createElement("span");
  left.className = "realm-row-left";
  const objIco = document.createElement("span");
  objIco.className = "realm-icon obj-forest-icon";
  objIco.appendChild(iconForObjectKind(obj.kind, 16));
  const nm = document.createElement("span");
  nm.className = "realm-label";
  nm.textContent = String(obj.name || canonicalRef);
  nm.title = canonicalRef;
  left.appendChild(objIco);
  left.appendChild(nm);
  btn.appendChild(left);

  populateObjectRowRightMeta(btn, hasChildren, nodeExpanded, children.length);

  btn.addEventListener("click", () => {
    state.mobileNavOpen = false;
    state.unfiledTriageOpen = false;
    void selectObjectByRef(canonicalRef, false);
  });
  row.appendChild(btn);
  item.appendChild(row);

  if (hasChildren && nodeExpanded) {
    const kidsFrag = document.createDocumentFragment();
    const sortedKids = children.slice().sort((a, b) =>
      String(a.object?.name || "").localeCompare(String(b.object?.name || ""), undefined, { sensitivity: "base" }),
    );
    for (const ch of sortedKids) {
      kidsFrag.appendChild(buildObjectForestItem(ch, effDepth + 1, activeObjRef));
    }
    const sub = buildSubtreeWrapper("obj:" + obj.id, kidsFrag, {
      open: true,
      noAnim: true,
      isLarge: countObjectSubtree(node) - 1 > SUBTREE_LARGE_THRESHOLD,
    });
    item.appendChild(sub);
  }

  return item;
}

function buildObjectKindSubtreeInner(grp, activeObjRef) {
  const listWrap = document.createElement("div");
  listWrap.className = "obj-kind-children";
  listWrap.dataset.ui = "sidebar-object-kind-children";
  listWrap.dataset.objectKind = grp.kind;
  for (const rootObjNode of grp.roots) {
    listWrap.appendChild(buildObjectForestItem(rootObjNode, 0, activeObjRef));
  }
  return listWrap;
}

function captureSidebarFocusKey(sidebarEl) {
  const active = document.activeElement;
  if (!active || !(active instanceof HTMLElement) || !sidebarEl.contains(active)) {
    return null;
  }
  return {
    ui: active.dataset.ui || "",
    realmId: active.dataset.realmId || "",
    realmPath: active.dataset.realmPath || "",
    objectKind: active.dataset.objectKind || "",
    objectId: active.dataset.objectId || "",
    objectRef: active.dataset.objectRef || "",
    actorId: active.dataset.actorId || "",
    sessionId: active.dataset.sessionId || "",
    workKey: active.dataset.workKey || "",
  };
}

function restoreSidebarFocusKey(sidebarEl, snap) {
  if (!snap || !sidebarEl) return;
  const parts = [];
  if (snap.ui) parts.push('[data-ui="' + CSS.escape(snap.ui) + '"]');
  if (snap.realmId) parts.push('[data-realm-id="' + CSS.escape(snap.realmId) + '"]');
  else if (snap.realmPath) parts.push('[data-realm-path="' + CSS.escape(snap.realmPath) + '"]');
  if (snap.objectKind) parts.push('[data-object-kind="' + CSS.escape(snap.objectKind) + '"]');
  if (snap.objectId) parts.push('[data-object-id="' + CSS.escape(snap.objectId) + '"]');
  else if (snap.objectRef) parts.push('[data-object-ref="' + CSS.escape(snap.objectRef) + '"]');
  if (snap.sessionId) parts.push('[data-session-id="' + CSS.escape(snap.sessionId) + '"]');
  else if (snap.actorId) parts.push('[data-actor-id="' + CSS.escape(snap.actorId) + '"]');
  if (snap.workKey) parts.push('[data-work-key="' + CSS.escape(snap.workKey) + '"]');
  if (parts.length === 0) return;
  const target = sidebarEl.querySelector(parts.join(""));
  if (target && typeof target.focus === "function") {
    try {
      target.focus({ preventScroll: true });
    } catch {
      target.focus();
    }
  }
}

function replaceSidebarInPlace() {
  if (state.sidebarAnimatingCount > 0 || state.sidebarResizing) {
    state.pendingSidebarRefresh = true;
    return;
  }
  const existing = document.querySelector(".studio-sidebar");
  if (!existing) return;
  const focusSnap = captureSidebarFocusKey(existing);
  const realmTop = existing.querySelector(".sidebar-scroll")?.scrollTop || 0;
  const presenceTop = existing.querySelector(".presence-scroll")?.scrollTop || 0;
  state.presenceScrollTop = presenceTop;
  const next = buildSidebar();
  existing.replaceWith(next);
  const nextRealmScroll = next.querySelector(".sidebar-scroll");
  if (nextRealmScroll) nextRealmScroll.scrollTop = realmTop;
  const nextPresenceScroll = next.querySelector(".presence-scroll");
  if (nextPresenceScroll) nextPresenceScroll.scrollTop = presenceTop;
  syncSidebarAccessibility();
  restoreSidebarFocusKey(next, focusSnap);
}

function buildSidebarResizeHandle(shell) {
  const handle = document.createElement("div");
  handle.className = "sidebar-resize-handle";
  handle.dataset.ui = "sidebar-resize-handle";
  handle.setAttribute("role", "separator");
  handle.setAttribute("aria-orientation", "vertical");
  handle.setAttribute("aria-label", st("resizeSidebar"));
  handle.title = st("resizeSidebarTooltip");

  let activePointerId = null;
  let startX = 0;
  let startWidth = SIDEBAR_DEFAULT_W;
  let pendingWidth = SIDEBAR_DEFAULT_W;
  let rafId = 0;

  const flushWidth = () => {
    rafId = 0;
    applySidebarWidthVar(pendingWidth);
  };

  const finishResize = (ev, persist) => {
    if (activePointerId === null || (ev && ev.pointerId !== activePointerId)) return;
    const pid = activePointerId;
    activePointerId = null;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    const finalW = applySidebarWidthVar(pendingWidth);
    handle.classList.remove("is-dragging");
    shell.classList.remove("is-resizing");
    state.sidebarResizing = false;
    try {
      if (handle.hasPointerCapture && handle.hasPointerCapture(pid)) {
        handle.releasePointerCapture(pid);
      }
    } catch {
      // ignore pointer capture errors
    }
    if (persist) {
      try {
        localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(finalW));
      } catch {
        // ignore storage errors
      }
    }
    flushPendingSidebarRefresh();
  };

  handle.addEventListener("pointerdown", (ev) => {
    if (ev.button !== 0 || window.innerWidth <= 780 || state.sidebarCollapsed) return;
    ev.preventDefault();
    activePointerId = ev.pointerId;
    startX = ev.clientX;
    const asideEl = shell.querySelector(".studio-sidebar");
    const measured = asideEl ? asideEl.getBoundingClientRect().width : 0;
    startWidth = clampSidebarWidth(measured || loadSavedSidebarWidth());
    pendingWidth = startWidth;
    state.sidebarResizing = true;
    handle.classList.add("is-dragging");
    shell.classList.add("is-resizing");
    try {
      handle.setPointerCapture(ev.pointerId);
    } catch {
      // ignore pointer capture errors
    }
  });

  handle.addEventListener("pointermove", (ev) => {
    if (activePointerId === null || ev.pointerId !== activePointerId) return;
    pendingWidth = clampSidebarWidth(startWidth + (ev.clientX - startX));
    if (!rafId) {
      rafId = requestAnimationFrame(flushWidth);
    }
  });

  handle.addEventListener("pointerup", (ev) => finishResize(ev, true));
  handle.addEventListener("pointercancel", (ev) => finishResize(ev, true));
  handle.addEventListener("lostpointercapture", (ev) => finishResize(ev, true));

  handle.addEventListener("dblclick", (ev) => {
    ev.preventDefault();
    applySidebarWidthVar(SIDEBAR_DEFAULT_W);
    try {
      localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(SIDEBAR_DEFAULT_W));
    } catch {
      // ignore storage errors
    }
  });

  return handle;
}

function syncSidebarAccessibility(shellEl = null, opts = {}) {
  const root = shellEl || (typeof document !== "undefined" ? document.querySelector(".studio-shell") : null);
  if (!root) return;
  const isMobile = typeof window !== "undefined" && window.innerWidth <= 780;
  const isVisible = isMobile ? Boolean(state.mobileNavOpen) : !state.sidebarCollapsed;
  const aside = root.querySelector(".studio-sidebar");
  const toggleBtn = root.querySelector('[data-ui="sidebar-toggle-btn"]');
  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  const focusInsideAside = Boolean(aside && activeEl && typeof aside.contains === "function" && aside.contains(activeEl));

  if (aside) {
    aside.inert = !isVisible;
    aside.setAttribute("aria-hidden", String(!isVisible));
  }
  if (toggleBtn) {
    const tip = isVisible ? st("collapseSidebarTooltip") : st("expandSidebarTooltip");
    toggleBtn.title = tip;
    toggleBtn.setAttribute("aria-label", tip);
    toggleBtn.setAttribute("aria-expanded", String(isVisible));
  }
  if (
    !isVisible &&
    (opts.returnFocus ||
      focusInsideAside ||
      (opts.wasMobileDrawer && (!activeEl || activeEl === document.body)))
  ) {
    if (toggleBtn && typeof toggleBtn.focus === "function") {
      try { toggleBtn.focus(); } catch {}
    }
  }
}

function closeMobileNav(opts = {}) {
  if (!state.mobileNavOpen) return false;
  const shell = typeof document !== "undefined" ? document.querySelector(".studio-shell") : null;
  const aside = shell ? shell.querySelector(".studio-sidebar") : null;
  const activeEl = typeof document !== "undefined" ? document.activeElement : null;
  const focusWasInAsideOrBody = Boolean(
    !activeEl ||
      activeEl === document.body ||
      (aside && typeof aside.contains === "function" && aside.contains(activeEl)),
  );
  state.mobileNavOpen = false;
  if (shell) {
    shell.classList.remove("mobile-nav-open");
    syncSidebarAccessibility(shell, {
      returnFocus: opts.returnFocus !== false && focusWasInAsideOrBody,
      wasMobileDrawer: true,
    });
  }
  return true;
}

function toggleSidebarCollapsed() {
  if (!state.whoami) return;
  if (window.innerWidth <= 780) {
    if (state.mobileNavOpen) {
      closeMobileNav({ returnFocus: true });
      return;
    }
    state.mobileNavOpen = true;
    const shell = document.querySelector(".studio-shell");
    if (shell) {
      shell.classList.add("mobile-nav-open");
      syncSidebarAccessibility(shell);
      return;
    }
    render();
    return;
  }
  state.sidebarCollapsed = !state.sidebarCollapsed;
  persistSidebarCollapsed(state.sidebarCollapsed);
  closePopover();
  const shell = document.querySelector(".studio-shell");
  if (shell) {
    shell.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
    syncSidebarAccessibility(shell);
    return;
  }
  render();
}

function buildSidebar() {
  const aside = document.createElement("aside");
  aside.className = "studio-sidebar";

  const brandBar = document.createElement("div");
  brandBar.className = "brand-bar";

  const identity = document.createElement("div");
  identity.className = "brand-identity";
  const mark = document.createElement("span");
  mark.className = "brand-mark";
  mark.appendChild(ICONS.logo());
  const word = document.createElement("span");
  word.className = "brand-wordmark";
  word.textContent = "Meru Mind";
  const lamp = document.createElement("span");
  lamp.className = "ws-lamp";
  lamp.dataset.ui = "ws-connection-status";
  lamp.dataset.status = state.pumpStatus;
  lamp.title = st("realtimeStatusPrefix") + ": " + realtimeStatusLabel(state.pumpStatus);
  identity.appendChild(mark);
  identity.appendChild(word);
  identity.appendChild(lamp);
  brandBar.appendChild(identity);
  aside.appendChild(brandBar);

  const sidebarBody = document.createElement("div");
  sidebarBody.className = "sidebar-body";
  sidebarBody.dataset.ui = "sidebar-body";

  const scroll = document.createElement("div");
  scroll.className = "sidebar-scroll sidebar-realms-scroll";

  ensureCollapsedRealmsLoaded();
  ensureExpandedObjectKindsLoaded();
  const activeRealmSet = getActiveRealmPathSet();

  const realmsSection = document.createElement("div");
  realmsSection.className = "sidebar-nav-section";

  const realmLabel = document.createElement("div");
  realmLabel.className = "nav-group-label";
  realmLabel.textContent = st("realms");
  realmsSection.appendChild(realmLabel);

  const realmList = document.createElement("div");
  realmList.className = "sidebar-realm-list";
  for (const rootNode of getEffectiveRealmTree()) {
    realmList.appendChild(buildRealmTreeItem(rootNode, 0, activeRealmSet));
  }
  realmsSection.appendChild(realmList);
  scroll.appendChild(realmsSection);

  // Collapsible Root-kind Object Forest (populated strictly from tree.objectTree; default collapsed, lazy-rendered)
  const objectKindGroups = groupObjectForestByKind();
  if (objectKindGroups.length > 0) {
    const objectsSection = document.createElement("div");
    objectsSection.className = "sidebar-nav-section sidebar-objects-section";

    const objLabelRow = document.createElement("div");
    objLabelRow.className = "nav-group-label-row nav-group-label-objects";
    const objLabel = document.createElement("div");
    objLabel.className = "nav-group-label";
    objLabel.dataset.ui = "sidebar-object-forest-label";
    objLabel.textContent = st("objectsForest");
    objLabelRow.appendChild(objLabel);
    const objActions = document.createElement("div");
    objActions.className = "nav-group-actions";

    const searchObjBtn = makeIconBtn(
      ICONS.search(13),
      st("sidebarQuickFindObjects"),
      () => openSearchModal({ objectOnly: true, openerEl: searchObjBtn }),
      "nav-group-add-btn nav-group-search-btn",
    );
    searchObjBtn.dataset.ui = "sidebar-search-objects-btn";
    objActions.appendChild(searchObjBtn);

    const addObjBtn = makeIconBtn(
      ICONS.plus(),
      st("newObjectTooltip"),
      () => openCreateObjectModal(),
      "nav-group-add-btn",
    );
    addObjBtn.dataset.ui = "sidebar-new-object-btn";
    objActions.appendChild(addObjBtn);
    objLabelRow.appendChild(objActions);
    objectsSection.appendChild(objLabelRow);

    const activeObjRef = state.selectedObject?.ref || state.previousObject?.ref || null;

    const forestWrap = document.createElement("div");
    forestWrap.className = "sidebar-object-forest";
    forestWrap.dataset.ui = "sidebar-object-forest";
    objectsSection.appendChild(forestWrap);

    for (const grp of objectKindGroups) {
      const isExpanded = state.expandedObjectKinds.has(grp.kind);
      const groupWrap = document.createElement("div");
      groupWrap.className = "obj-kind-group";
      groupWrap.dataset.objectKindGroup = grp.kind;

      const grpRow = document.createElement("button");
      grpRow.type = "button";
      grpRow.className = "obj-kind-group-btn" + (isExpanded ? " expanded" : "");
      grpRow.dataset.ui = "sidebar-object-kind";
      grpRow.dataset.objectKind = grp.kind;
      grpRow.setAttribute("aria-expanded", String(isExpanded));
      const grpLabel = objectKindLabel(grp.kind);
      const grpTitle = (isExpanded ? st("collapseObjectKind") : st("expandObjectKind")) + ": " + grpLabel + (grpLabel.toLowerCase() !== grp.kind ? (" (" + grp.kind + ")") : "");
      grpRow.title = grpTitle;

      const chevSpan = document.createElement("span");
      chevSpan.className = "obj-kind-chev";
      chevSpan.appendChild(ICONS.chevronRight(14));

      const icoSpan = document.createElement("span");
      icoSpan.className = "realm-icon";
      icoSpan.appendChild(iconForObjectKind(grp.kind, 16));

      const lblSpan = document.createElement("span");
      lblSpan.className = "obj-kind-label";
      lblSpan.textContent = grpLabel;

      const cntSpan = document.createElement("span");
      cntSpan.className = "realm-count-muted obj-kind-count";
      cntSpan.textContent = fmtNum(grp.totalCount);

      grpRow.appendChild(chevSpan);
      grpRow.appendChild(icoSpan);
      grpRow.appendChild(lblSpan);
      grpRow.appendChild(cntSpan);
      grpRow.addEventListener("click", () => {
        toggleObjectKindExpanded(grp.kind);
      });
      groupWrap.appendChild(grpRow);

      // Lazy render: child object rows are mounted ONLY when this root-kind group is expanded
      if (isExpanded) {
        const listWrap = buildObjectKindSubtreeInner(grp, activeObjRef);
        const sub = buildSubtreeWrapper("kind:" + grp.kind, listWrap, {
          open: true,
          noAnim: true,
          isLarge: grp.totalCount > SUBTREE_LARGE_THRESHOLD,
        });
        groupWrap.appendChild(sub);
      }
      forestWrap.appendChild(groupWrap);
    }
    scroll.appendChild(objectsSection);
  }

  sidebarBody.appendChild(scroll);

  // Sidebar Bottom Unfiled Triage Entry (strictly hidden when unfiledCount === 0 or unavailable)
  const unfiledCount = typeof state.brief?.unfiledCount === "number" ? state.brief.unfiledCount : 0;
  if (unfiledCount > 0) {
    const countText = state.brief?.unfiledCountDisplay
      ? String(state.brief.unfiledCountDisplay)
      : String(unfiledCount);
    const unfiledBar = document.createElement("div");
    unfiledBar.className = "sidebar-unfiled-bar";

    const unfiledBtn = document.createElement("button");
    unfiledBtn.type = "button";
    unfiledBtn.className = "sidebar-unfiled-btn" + (state.unfiledTriageOpen ? " active" : "");
    unfiledBtn.dataset.ui = "sidebar-unfiled-entry";
    unfiledBtn.title = st("unfiledTooltip", state.activeRealmPath, countText);

    const uLeft = document.createElement("span");
    uLeft.className = "realm-row-left";
    const uIco = document.createElement("span");
    uIco.className = "realm-icon";
    uIco.appendChild(ICONS.unfiledTray(16));
    const uLbl = document.createElement("span");
    uLbl.className = "realm-label";
    uLbl.textContent = st("unfiledNav");
    uLeft.appendChild(uIco);
    uLeft.appendChild(uLbl);

    const uBadge = document.createElement("span");
    uBadge.className = "queue-count";
    uBadge.dataset.ui = "sidebar-unfiled-count";
    uBadge.textContent = countText;

    unfiledBtn.appendChild(uLeft);
    unfiledBtn.appendChild(uBadge);
    unfiledBtn.addEventListener("click", () => {
      void openUnfiledTriageView();
    });
    unfiledBar.appendChild(unfiledBtn);
    sidebarBody.appendChild(unfiledBar);
  }

  if (state.presenceDrawerOpen) {
    const spacer = document.createElement("div");
    spacer.className = "presence-drawer-spacer";
    spacer.dataset.ui = "presence-drawer-spacer";
    spacer.setAttribute("aria-hidden", "true");
    spacer.style.height = Math.max(36, Math.round(state.presenceDrawerSpacerHeight || 180)) + "px";
    sidebarBody.appendChild(spacer);
  }

  sidebarBody.appendChild(buildPresencePane());
  syncPresenceDrawerSiblingInert(sidebarBody);
  aside.appendChild(sidebarBody);

  const dock = document.createElement("div");
  dock.className = "utility-dock";
  dock.dataset.ui = "utility-dock";

  const profileBtn = document.createElement("button");
  profileBtn.type = "button";
  profileBtn.className = "profile-trigger";
  profileBtn.dataset.ui = "profile-trigger";
  const isStealth = state.whoami.actor.kind === "human" && state.whoami.pulseVisibility === "private";
  profileBtn.title = isStealth
    ? (st("profileTooltip") + " · " + st("privateBrowsingLabel"))
    : st("profileTooltip");
  const myDisplayName = state.whoami.actor.displayName || state.whoami.actor.id;
  const avWrap = document.createElement("span");
  avWrap.className = "avatar-wrap";
  const avCircle = document.createElement("span");
  avCircle.className = "avatar-circle";
  avCircle.textContent = String(myDisplayName || "U").slice(0, 1).toUpperCase();
  avWrap.appendChild(avCircle);
  if (isStealth) {
    const badge = document.createElement("span");
    badge.className = "dock-stealth-badge";
    badge.dataset.ui = "dock-stealth-badge";
    badge.title = st("privateBrowsingLabel");
    badge.setAttribute("aria-label", st("privateBrowsingLabel"));
    badge.appendChild(ICONS.eyeOff(9));
    avWrap.appendChild(badge);
  }
  const actorLabel = document.createElement("span");
  actorLabel.className = "actor-label";
  actorLabel.textContent = myDisplayName;
  profileBtn.appendChild(avWrap);
  profileBtn.appendChild(actorLabel);
  profileBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (state.popover && state.popover.kind === "profile") {
      closePopover();
      return;
    }
    state.popover = {
      kind: "profile",
      anchorRect: rectOf(profileBtn),
      placement: "above",
    };
    renderPopoverLayer();
  });

  const gearBtn = makeIconBtn(ICONS.settings(), st("settingsTooltip"), () => {
    closePopover();
    state.modal = "settings";
    renderModalLayer();
  });
  gearBtn.dataset.ui = "settings-trigger";

  dock.appendChild(profileBtn);
  dock.appendChild(gearBtn);
  aside.appendChild(dock);

  return aside;
}

function syncDockStealthBadge() {
  if (typeof document === "undefined") return;
  const trigger = document.querySelector('[data-ui="profile-trigger"]');
  if (!trigger) return;
  const isStealth = Boolean(
    state.whoami?.actor?.kind === "human" && state.whoami?.pulseVisibility === "private",
  );
  trigger.title = isStealth
    ? (st("profileTooltip") + " · " + st("privateBrowsingLabel"))
    : st("profileTooltip");
  const avWrap =
    trigger.querySelector(".avatar-wrap") ||
    trigger.querySelector(".avatar-circle")?.parentElement;
  if (!avWrap) return;
  const existing = avWrap.querySelector('[data-ui="dock-stealth-badge"]');
  if (isStealth) {
    if (!existing) {
      const badge = document.createElement("span");
      badge.className = "dock-stealth-badge";
      badge.dataset.ui = "dock-stealth-badge";
      badge.title = st("privateBrowsingLabel");
      badge.setAttribute("aria-label", st("privateBrowsingLabel"));
      badge.appendChild(ICONS.eyeOff(9));
      avWrap.appendChild(badge);
    } else {
      existing.title = st("privateBrowsingLabel");
      existing.setAttribute("aria-label", st("privateBrowsingLabel"));
    }
  } else if (existing) {
    existing.remove();
  }
}

function buildTopbarScopeCrumb() {
  const nav = document.createElement("nav");
  nav.className = "scope-crumb";
  nav.dataset.ui = "scope-crumb";
  nav.setAttribute("aria-label", "Breadcrumb");

  const visiblePaths = new Set((state.realms || []).map((r) => r.path));
  const activePath = state.activeRealmPath || "/";
  const hasSubViewOpen = Boolean(
    state.openEntry ||
    state.selectedObject ||
    state.actorActivity?.open ||
    state.canvasSearch?.active,
  );

  const appendSep = () => {
    const sep = document.createElement("span");
    sep.className = "scope-crumb-sep";
    sep.setAttribute("aria-hidden", "true");
    sep.textContent = "/";
    nav.appendChild(sep);
  };

  const appendItem = (label, targetPath, opts = {}) => {
    const canNav = Boolean(targetPath && visiblePaths.has(targetPath) && !opts.plainText);
    if (canNav) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "scope-crumb-btn" + (opts.isCurrent ? " is-current" : "");
      btn.dataset.ui = "scope-crumb-btn";
      btn.dataset.realmPath = targetPath;
      btn.title = targetPath;
      btn.textContent = label;
      if (opts.isCurrent && !hasSubViewOpen) {
        btn.setAttribute("aria-current", "page");
      }
      btn.addEventListener("click", () => {
        void selectRealm(targetPath);
      });
      nav.appendChild(btn);
      return;
    }
    const seg = document.createElement("span");
    seg.className = "scope-crumb-text" + (opts.isCurrent ? " is-current" : "");
    seg.textContent = label;
    nav.appendChild(seg);
  };

  // Org root segment: on "/" render org name as plain text to avoid a duplicate "/" tab stop
  if (activePath === "/") {
    appendItem(getOrgName(), null, { plainText: true });
    appendSep();
    appendItem(st("rootRealm"), "/", { isCurrent: true });
    return nav;
  }

  appendItem(getOrgName(), "/");

  const isSlashPath = activePath.startsWith("/");
  const segments = (isSlashPath ? activePath.slice(1) : activePath)
    .split("/")
    .filter(Boolean);
  let acc = "";
  for (let i = 0; i < segments.length; i += 1) {
    const part = segments[i];
    acc = isSlashPath ? acc + "/" + part : (acc ? acc + "/" + part : part);
    appendSep();
    appendItem(part, acc, { isCurrent: i === segments.length - 1 });
  }
  return nav;
}

function buildTopbar() {
  const header = document.createElement("header");
  header.className = "studio-topbar";

  const left = document.createElement("div");
  left.className = "topbar-left";

  const isMobileViewport = typeof window !== "undefined" && window.innerWidth <= 780;
  const sidebarIsVisible = isMobileViewport ? Boolean(state.mobileNavOpen) : !state.sidebarCollapsed;
  const sidebarToggleTip = sidebarIsVisible ? st("collapseSidebarTooltip") : st("expandSidebarTooltip");
  const menuBtn = makeIconBtn(ICONS.panelLeft(), sidebarToggleTip, () => {
    toggleSidebarCollapsed();
  }, "mobile-menu-btn");
  menuBtn.dataset.ui = "sidebar-toggle-btn";
  menuBtn.setAttribute("aria-expanded", String(sidebarIsVisible));
  left.appendChild(menuBtn);

  left.appendChild(buildTopbarScopeCrumb());

  const searchBtn = document.createElement("button");
  searchBtn.type = "button";
  searchBtn.className = "search-trigger";
  searchBtn.dataset.ui = "global-search-trigger";
  const shortcutLabel = isMacPlatform() ? "⌘K" : "Ctrl K";
  searchBtn.title = st("searchPrompt") + " (" + shortcutLabel + ")";
  searchBtn.setAttribute("aria-label", st("searchPrompt"));
  searchBtn.setAttribute("aria-keyshortcuts", "Meta+K Control+K");
  const sLeft = document.createElement("span");
  sLeft.className = "search-trigger-left";
  sLeft.appendChild(ICONS.search(15));
  const sText = document.createElement("span");
  sText.textContent = st("searchPrompt");
  sLeft.appendChild(sText);
  const kbd = document.createElement("span");
  kbd.className = "kbd-hint";
  kbd.textContent = shortcutLabel;
  searchBtn.appendChild(sLeft);
  searchBtn.appendChild(kbd);
  searchBtn.addEventListener("click", () => {
    openSearchModal({ openerEl: searchBtn });
  });

  const actions = document.createElement("div");
  actions.className = "topbar-actions";
  const newBtn = makeIconBtn(ICONS.plus(), st("newEntryTooltip"), () => {
    openWriteModal();
  });
  newBtn.dataset.ui = "new-entry-trigger";
  actions.appendChild(newBtn);

  actions.appendChild(makeIconBtn(ICONS.refresh(), st("refreshTooltip"), () => {
    void refreshAll();
  }));

  const isLiquidGlass = getCurrentSurface() === "liquid-glass";
  const surfaceBtn = makeIconBtn(
    ICONS.liquidGlass(),
    st("surfaceToggleTooltip", isLiquidGlass),
    () => {
      const next = getCurrentSurface() === "liquid-glass" ? "standard" : "liquid-glass";
      applySurface(next);
      showToast(next === "liquid-glass" ? st("surfaceLiquidGlass") : st("surfaceStandard"));
    },
    isLiquidGlass ? "active" : "",
  );
  surfaceBtn.dataset.ui = "surface-toggle";
  surfaceBtn.setAttribute("aria-label", st("surfaceLiquidGlass"));
  surfaceBtn.setAttribute("aria-pressed", String(isLiquidGlass));
  actions.appendChild(surfaceBtn);

  const inspectorBtn = makeIconBtn(
    ICONS.panelRight(),
    state.inspectorOpen ? st("hideInspectorTooltip") : st("showInspectorTooltip"),
    () => {
      state.inspectorOpen = !state.inspectorOpen;
      state.inspectorPinned = state.inspectorOpen;
      render();
    },
    state.inspectorOpen ? "active" : "",
  );
  inspectorBtn.dataset.ui = "inspector-toggle";
  actions.appendChild(inspectorBtn);

  header.appendChild(left);
  header.appendChild(searchBtn);
  header.appendChild(actions);
  return header;
}

/* ==================== Workspace Tab Sections ==================== */

function buildRulesWhisperBanner(rules) {
  const bindingRules = Array.isArray(rules) ? rules : [];
  const briefPath = state.brief?.realm?.path;
  const briefMatchesRealm = Boolean(
    state.brief && (!briefPath || !state.activeRealmPath || briefPath === state.activeRealmPath),
  );
  const stats = state.realmGovernanceStats || (briefMatchesRealm ? (state.brief?.governanceStats || null) : null);
  const methodologies = Array.isArray(state.realmMethodologies) && state.realmMethodologies.length > 0
    ? state.realmMethodologies
    : (briefMatchesRealm
      ? (Array.isArray(state.brief?.middleMind?.methodologies)
        ? state.brief.middleMind.methodologies
        : (Array.isArray(state.brief?.applicableGuidance?.methodologies)
          ? state.brief.applicableGuidance.methodologies
          : []))
      : []);
  const digest = briefMatchesRealm ? (state.brief?.applicableGuidance?.digest || null) : null;
  const realmRulesRaw = briefMatchesRealm && Array.isArray(state.brief?.middleMind?.realmRules)
    ? state.brief.middleMind.realmRules
    : null;
  const scopedObjectRulesRaw = briefMatchesRealm && Array.isArray(state.brief?.middleMind?.scopedObjectRules)
    ? state.brief.middleMind.scopedObjectRules
    : null;

  const bindingCount = typeof stats?.bindingCount === "number" ? stats.bindingCount : bindingRules.length;
  const methodologyCount = typeof stats?.methodologyCount === "number" ? stats.methodologyCount : methodologies.length;
  const pendingProposalsCount = typeof stats?.pendingProposalsCount === "number" ? stats.pendingProposalsCount : 0;
  const staleProposalsCount = typeof stats?.staleProposalsCount === "number" ? stats.staleProposalsCount : 0;
  const overBudget = Boolean(stats?.overBudget);
  const warnings = Array.isArray(stats?.warnings) ? stats.warnings : [];
  const hasScopedRows = Array.isArray(scopedObjectRulesRaw) && scopedObjectRulesRaw.length > 0;

  if (
    bindingCount === 0 &&
    methodologyCount === 0 &&
    pendingProposalsCount === 0 &&
    !overBudget &&
    bindingRules.length === 0 &&
    methodologies.length === 0 &&
    !hasScopedRows
  ) {
    return null;
  }

  const fmtCount = typeof fmtNum === "function" ? fmtNum : (n) => String(n);
  const warnSep = state.lang === "zh-CN" ? "；" : "; ";
  const summaryParts = [
    st("governanceBinding", fmtCount(bindingCount)),
    st("governanceMethodology", fmtCount(methodologyCount)),
  ];
  if (pendingProposalsCount > 0) {
    summaryParts.push(
      staleProposalsCount > 0
        ? st("governancePendingStale", fmtCount(pendingProposalsCount), fmtCount(staleProposalsCount))
        : st("governancePending", fmtCount(pendingProposalsCount)),
    );
  }
  const summaryText = summaryParts.join(" · ");
  const getToggleTitle = (expanded) => {
    if (overBudget && warnings.length > 0) return warnings.join(warnSep);
    return expanded ? st("governanceBannerCollapse") : st("governanceBannerExpand");
  };

  const box = document.createElement("div");
  box.className = "rules-whisper-banner"
    + (state.rulesBannerExpanded ? " expanded" : "")
    + (overBudget ? " is-over-budget" : "");
  box.dataset.ui = "rules-whisper-banner";
  box.dataset.overBudget = overBudget ? "true" : "false";
  if (digest) box.dataset.digest = digest;

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "rules-whisper-toggle" + (state.rulesBannerExpanded ? " is-expanded" : "");
  toggleBtn.dataset.ui = "governance-inventory-bar";
  toggleBtn.setAttribute("aria-expanded", String(Boolean(state.rulesBannerExpanded)));
  toggleBtn.title = getToggleTitle(Boolean(state.rulesBannerExpanded));

  const left = document.createElement("span");
  left.className = "rules-whisper-left";
  left.appendChild(overBudget ? ICONS.alertTriangle(14) : ICONS.kindRule(14));
  const txt = document.createElement("span");
  txt.className = "governance-inventory-summary";
  txt.dataset.ui = "governance-inventory-summary";
  txt.textContent = summaryText;
  left.appendChild(txt);

  const right = document.createElement("span");
  right.className = "rules-whisper-right";
  if (digest) {
    const digChip = document.createElement("span");
    digChip.className = "governance-digest-chip";
    digChip.dataset.ui = "governance-digest";
    digChip.dataset.digest = digest;
    digChip.title = st("governanceDigestLabel") + ": " + digest;
    digChip.textContent = digest.length > 15 ? digest.slice(0, 15) : digest;
    right.appendChild(digChip);
  }
  const chev = document.createElement("span");
  chev.className = "rules-whisper-chev";
  chev.appendChild(ICONS.chevronRight());
  right.appendChild(chev);

  const renderRealmGovernanceBody = (panelHost, activeTab) => {
    clearEl(panelHost);
    if (activeTab === "methodology") {
      if (methodologies.length === 0) {
        const emptyEl = document.createElement("div");
        emptyEl.className = "governance-empty-hint";
        emptyEl.dataset.ui = "governance-methodology-empty";
        emptyEl.textContent = st("methodologyEmpty");
        panelHost.appendChild(emptyEl);
        return;
      }
      const mList = document.createElement("div");
      mList.className = "governance-methodology-list";
      for (const m of methodologies) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "rule-row compact methodology-row" + (state.focusedEntryId === m.id ? " selected" : "");
        row.dataset.ui = "methodology-row";
        row.dataset.methodologyId = m.id;
        row.dataset.listEntryId = m.id;
        row.title = st("methodologyOpenHint");

        const ico = document.createElement("span");
        ico.className = "methodology-row-icon";
        ico.appendChild(ICONS.kindMethodology(14));

        const title = document.createElement("span");
        title.className = "rule-title";
        title.textContent = String(m.title || m.id);

        const origin = document.createElement("span");
        origin.className = "origin-tag";
        origin.textContent = String(m.sourceRef || m.realmPath || "");

        row.appendChild(ico);
        row.appendChild(title);
        row.appendChild(origin);
        row.addEventListener("click", () => { void openEntryInCenter(m.id); });
        mList.appendChild(row);
      }
      panelHost.appendChild(mList);
      return;
    }

    const useClassified = Boolean(realmRulesRaw || scopedObjectRulesRaw);
    const groups = useClassified
      ? [
          {
            key: "inherited",
            label: st("ruleGroupRealmInherited"),
            items: (realmRulesRaw || []).filter((r) => r.inherited),
          },
          {
            key: "own",
            label: st("ruleGroupRealmOwn"),
            items: (realmRulesRaw || []).filter((r) => !r.inherited),
          },
          {
            key: "scoped",
            label: st("ruleGroupRealmScoped"),
            items: scopedObjectRulesRaw || [],
          },
        ]
      : [
          {
            key: "inherited",
            label: st("ruleGroupRealmInherited"),
            items: bindingRules.filter((r) => r.inherited),
          },
          {
            key: "own",
            label: st("ruleGroupRealmOwn"),
            items: bindingRules.filter((r) => !r.inherited),
          },
        ];

    const nonEmptyGroups = groups.filter((g) => g.items.length > 0);
    if (nonEmptyGroups.length === 0) {
      const emptyEl = document.createElement("div");
      emptyEl.className = "governance-empty-hint";
      emptyEl.dataset.ui = "governance-binding-empty";
      emptyEl.textContent = st("bindingRulesEmpty");
      panelHost.appendChild(emptyEl);
      return;
    }

    let ruleIdx = 0;
    const showGroupHeaders = nonEmptyGroups.length > 1 || nonEmptyGroups[0].key === "scoped";
    for (const grp of nonEmptyGroups) {
      const gWrap = document.createElement("div");
      gWrap.className = "object-rules-group";
      gWrap.dataset.ruleGroup = grp.key;

      if (showGroupHeaders) {
        const gHead = document.createElement("div");
        gHead.className = "object-rules-group-head";
        gHead.textContent = grp.label + " (" + grp.items.length + ")";
        gWrap.appendChild(gHead);
      }

      const gList = document.createElement("div");
      gList.className = "object-rules-group-list";
      for (const rule of grp.items) {
        ruleIdx += 1;
        const row = document.createElement("button");
        row.type = "button";
        row.className = "rule-row compact" + (state.focusedEntryId === rule.id ? " selected" : "");
        row.dataset.ruleId = rule.id;
        row.dataset.listEntryId = rule.id;

        const num = document.createElement("span");
        num.className = "rule-idx";
        num.textContent = String(ruleIdx);

        const title = document.createElement("span");
        title.className = "rule-title";
        title.textContent = String(rule.title || rule.id);

        const origin = document.createElement("span");
        origin.className = "origin-tag";
        if (Array.isArray(rule.objectRefs) && rule.objectRefs.length > 0) {
          origin.textContent = rule.objectRefs.join(", ");
        } else if (Array.isArray(rule.scopedObjectRefs) && rule.scopedObjectRefs.length > 0) {
          origin.textContent = rule.scopedObjectRefs.join(", ");
        } else {
          origin.textContent = rule.realmPath || (rule.inherited ? st("ruleInherited") : st("ruleLocal"));
        }

        row.appendChild(num);
        row.appendChild(title);
        row.appendChild(origin);
        row.addEventListener("click", () => { void openEntryInCenter(rule.id); });
        gList.appendChild(row);
      }
      gWrap.appendChild(gList);
      panelHost.appendChild(gWrap);
    }
  };

  const buildRulesListEl = () => {
    const list = document.createElement("div");
    list.className = "rules-whisper-list";
    list.dataset.ui = "realm-governance-panel";

    const tabsBar = document.createElement("div");
    tabsBar.className = "governance-tabs-bar";

    const seg = document.createElement("div");
    seg.className = "governance-tabs";
    seg.dataset.ui = "governance-tabs";
    seg.setAttribute("role", "tablist");
    seg.setAttribute("aria-label", st("governanceTabsLabel"));

    const currentTab = state.realmGuidanceTab === "methodology" ? "methodology" : "binding";
    const tabButtons = [];
    const tabSpecs = [
      { key: "binding", label: st("bindingRulesTab") + " (" + fmtCount(bindingCount) + ")" },
      { key: "methodology", label: st("methodologiesTab") + " (" + fmtCount(methodologyCount) + ")" },
    ];

    const panelHost = document.createElement("div");
    panelHost.className = "governance-tab-panel";
    panelHost.dataset.ui = "governance-tab-panel";
    panelHost.setAttribute("role", "tabpanel");

    for (const spec of tabSpecs) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "governance-tab-btn" + (currentTab === spec.key ? " active" : "");
      btn.dataset.tab = spec.key;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(currentTab === spec.key));
      btn.textContent = spec.label;
      btn.addEventListener("click", () => {
        if (state.realmGuidanceTab === spec.key) return;
        state.realmGuidanceTab = spec.key;
        for (const tb of tabButtons) {
          const isAct = tb.dataset.tab === spec.key;
          tb.classList.toggle("active", isAct);
          tb.setAttribute("aria-selected", String(isAct));
        }
        renderRealmGovernanceBody(panelHost, spec.key);
      });
      tabButtons.push(btn);
      seg.appendChild(btn);
    }

    tabsBar.appendChild(seg);
    list.appendChild(tabsBar);

    renderRealmGovernanceBody(panelHost, currentTab);
    list.appendChild(panelHost);
    return list;
  };

  let listEl = null;

  toggleBtn.appendChild(left);
  toggleBtn.appendChild(right);
  toggleBtn.addEventListener("click", () => {
    state.rulesBannerExpanded = !state.rulesBannerExpanded;
    const expanded = Boolean(state.rulesBannerExpanded);
    box.classList.toggle("expanded", expanded);
    toggleBtn.classList.toggle("is-expanded", expanded);
    toggleBtn.setAttribute("aria-expanded", String(expanded));
    toggleBtn.title = getToggleTitle(expanded);
    if (expanded) {
      if (listEl) {
        box.removeChild(listEl);
        listEl = null;
      }
      listEl = buildRulesListEl();
      if (listEl.classList) listEl.classList.add("meru-panel-enter");
      box.appendChild(listEl);
    } else if (listEl) {
      box.removeChild(listEl);
      listEl = null;
    }
  });
  box.appendChild(toggleBtn);

  if (state.rulesBannerExpanded) {
    listEl = buildRulesListEl();
    box.appendChild(listEl);
  }

  return box;
}

function buildRulesSection(rules) {
  const sec = document.createElement("section");
  sec.className = "content-section";
  sec.dataset.section = "rules";

  const bindingRules = Array.isArray(rules) ? rules : [];
  const briefPath = state.brief?.realm?.path;
  const briefMatchesRealm = Boolean(
    state.brief && (!briefPath || !state.activeRealmPath || briefPath === state.activeRealmPath),
  );
  const stats = state.realmGovernanceStats || (briefMatchesRealm ? (state.brief?.governanceStats || null) : null);
  const methodologies = Array.isArray(state.realmMethodologies) && state.realmMethodologies.length > 0
    ? state.realmMethodologies
    : (briefMatchesRealm
      ? (Array.isArray(state.brief?.middleMind?.methodologies)
        ? state.brief.middleMind.methodologies
        : (Array.isArray(state.brief?.applicableGuidance?.methodologies)
          ? state.brief.applicableGuidance.methodologies
          : []))
      : []);
  const digest = briefMatchesRealm ? (state.brief?.applicableGuidance?.digest || null) : null;
  const realmRulesRaw = briefMatchesRealm && Array.isArray(state.brief?.middleMind?.realmRules)
    ? state.brief.middleMind.realmRules
    : null;
  const scopedObjectRulesRaw = briefMatchesRealm && Array.isArray(state.brief?.middleMind?.scopedObjectRules)
    ? state.brief.middleMind.scopedObjectRules
    : null;

  const bindingCount = typeof stats?.bindingCount === "number" ? stats.bindingCount : bindingRules.length;
  const methodologyCount = typeof stats?.methodologyCount === "number" ? stats.methodologyCount : methodologies.length;
  const pendingProposalsCount = typeof stats?.pendingProposalsCount === "number" ? stats.pendingProposalsCount : 0;
  const staleProposalsCount = typeof stats?.staleProposalsCount === "number" ? stats.staleProposalsCount : 0;
  const overBudget = Boolean(stats?.overBudget);
  const warnings = Array.isArray(stats?.warnings) ? stats.warnings : [];

  if (
    bindingRules.length === 0 &&
    methodologies.length === 0 &&
    bindingCount === 0 &&
    methodologyCount === 0 &&
    pendingProposalsCount === 0 &&
    !overBudget
  ) {
    const empty = document.createElement("div");
    empty.className = "teaching-empty";
    empty.dataset.ui = "empty-rules";

    const ico = document.createElement("div");
    ico.className = "teaching-empty-icon";
    ico.appendChild(ICONS.kindRule(18));
    empty.appendChild(ico);

    const desc = document.createElement("p");
    desc.className = "teaching-empty-desc";
    desc.textContent = st("emptyRulesDesc");
    empty.appendChild(desc);

    const cmdText = 'meru-mind rule add --in ' + state.activeRealmPath + ' --title "..." --body "..." --as-human';
    const cmdRow = document.createElement("div");
    cmdRow.className = "cli-cmd-row teaching-empty-cli";
    const code = document.createElement("code");
    code.className = "cli-cmd-text";
    code.textContent = cmdText;
    code.title = cmdText;
    cmdRow.appendChild(code);
    cmdRow.appendChild(makeIconBtn(ICONS.copy(), st("copyCmd"), () => copyText(cmdText)));
    empty.appendChild(cmdRow);

    sec.appendChild(empty);
    return sec;
  }

  const fmtCount = typeof fmtNum === "function" ? fmtNum : (n) => String(n);
  const warnSep = state.lang === "zh-CN" ? "；" : "; ";
  const summaryParts = [
    st("governanceBinding", fmtCount(bindingCount)),
    st("governanceMethodology", fmtCount(methodologyCount)),
  ];
  if (pendingProposalsCount > 0) {
    summaryParts.push(
      staleProposalsCount > 0
        ? st("governancePendingStale", fmtCount(pendingProposalsCount), fmtCount(staleProposalsCount))
        : st("governancePending", fmtCount(pendingProposalsCount)),
    );
  }

  const invBar = document.createElement("div");
  invBar.className = "governance-section-bar" + (overBudget ? " is-over-budget" : "");
  invBar.dataset.ui = "realm-rules-inventory-bar";
  invBar.dataset.overBudget = overBudget ? "true" : "false";
  if (overBudget && warnings.length > 0) {
    invBar.title = warnings.join(warnSep);
  }

  const invLeft = document.createElement("span");
  invLeft.className = "rules-whisper-left";
  invLeft.appendChild(overBudget ? ICONS.alertTriangle(14) : ICONS.kindRule(14));
  const invSummary = document.createElement("span");
  invSummary.className = "governance-inventory-summary";
  invSummary.dataset.ui = "governance-inventory-summary";
  invSummary.textContent = summaryParts.join(" · ");
  invLeft.appendChild(invSummary);
  invBar.appendChild(invLeft);

  if (digest) {
    const digChip = document.createElement("span");
    digChip.className = "governance-digest-chip is-visible";
    digChip.dataset.ui = "governance-digest";
    digChip.dataset.digest = digest;
    digChip.title = st("governanceDigestLabel") + ": " + digest;
    digChip.textContent = digest.length > 15 ? digest.slice(0, 15) : digest;
    invBar.appendChild(digChip);
  }
  sec.appendChild(invBar);

  const tabsBar = document.createElement("div");
  tabsBar.className = "governance-tabs-bar is-section";
  const seg = document.createElement("div");
  seg.className = "governance-tabs";
  seg.dataset.ui = "governance-tabs";
  seg.setAttribute("role", "tablist");
  seg.setAttribute("aria-label", st("governanceTabsLabel"));

  const currentTab = state.realmGuidanceTab === "methodology" ? "methodology" : "binding";
  const panelHost = document.createElement("div");
  panelHost.className = "governance-tab-panel";
  panelHost.dataset.ui = "governance-tab-panel";
  panelHost.setAttribute("role", "tabpanel");

  const renderSectionTab = (activeTab) => {
    clearEl(panelHost);
    if (activeTab === "methodology") {
      if (methodologies.length === 0) {
        const emptyEl = document.createElement("div");
        emptyEl.className = "governance-empty-hint";
        emptyEl.dataset.ui = "governance-methodology-empty";
        emptyEl.textContent = st("methodologyEmpty");
        panelHost.appendChild(emptyEl);
        return;
      }
      const list = document.createElement("div");
      list.className = "rule-list governance-methodology-list";
      for (const m of methodologies) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "rule-row methodology-row" + (state.focusedEntryId === m.id ? " selected" : "");
        row.dataset.ui = "methodology-row";
        row.dataset.methodologyId = m.id;
        row.dataset.listEntryId = m.id;
        row.title = st("methodologyOpenHint");

        const ico = document.createElement("span");
        ico.className = "methodology-row-icon";
        ico.appendChild(ICONS.kindMethodology(14));

        const title = document.createElement("span");
        title.className = "rule-title";
        title.textContent = String(m.title || m.id);

        const origin = document.createElement("span");
        origin.className = "origin-tag";
        origin.textContent = String(m.sourceRef || m.realmPath || "");

        row.appendChild(ico);
        row.appendChild(title);
        row.appendChild(origin);
        row.addEventListener("click", () => { void openEntryInCenter(m.id); });
        list.appendChild(row);
      }
      panelHost.appendChild(list);
      return;
    }

    const useClassified = Boolean(realmRulesRaw || scopedObjectRulesRaw);
    const groups = useClassified
      ? [
          { key: "inherited", label: st("ruleGroupRealmInherited"), items: (realmRulesRaw || []).filter((r) => r.inherited) },
          { key: "own", label: st("ruleGroupRealmOwn"), items: (realmRulesRaw || []).filter((r) => !r.inherited) },
          { key: "scoped", label: st("ruleGroupRealmScoped"), items: scopedObjectRulesRaw || [] },
        ]
      : [
          { key: "inherited", label: st("ruleGroupRealmInherited"), items: bindingRules.filter((r) => r.inherited) },
          { key: "own", label: st("ruleGroupRealmOwn"), items: bindingRules.filter((r) => !r.inherited) },
        ];
    const nonEmptyGroups = groups.filter((g) => g.items.length > 0);
    if (nonEmptyGroups.length === 0) {
      const emptyEl = document.createElement("div");
      emptyEl.className = "governance-empty-hint";
      emptyEl.dataset.ui = "governance-binding-empty";
      emptyEl.textContent = st("bindingRulesEmpty");
      panelHost.appendChild(emptyEl);
      return;
    }

    let ruleIdx = 0;
    const showGroupHeaders = nonEmptyGroups.length > 1 || nonEmptyGroups[0].key === "scoped";
    for (const grp of nonEmptyGroups) {
      const gWrap = document.createElement("div");
      gWrap.className = "governance-rule-group";
      gWrap.dataset.ruleGroup = grp.key;
      if (showGroupHeaders) {
        const gHead = document.createElement("div");
        gHead.className = "object-rules-group-head";
        gHead.textContent = grp.label + " (" + grp.items.length + ")";
        gWrap.appendChild(gHead);
      }
      const list = document.createElement("div");
      list.className = "rule-list";
      for (const rule of grp.items) {
        ruleIdx += 1;
        const row = document.createElement("button");
        row.type = "button";
        const isFocused = state.focusedEntryId === rule.id;
        row.className = "rule-row" + (isFocused ? " selected" : "");
        row.dataset.ruleId = rule.id;
        row.dataset.listEntryId = rule.id;

        const num = document.createElement("span");
        num.className = "rule-idx";
        num.textContent = String(ruleIdx);

        const title = document.createElement("span");
        title.className = "rule-title";
        title.textContent = String(rule.title || rule.id);

        const origin = document.createElement("span");
        origin.className = "origin-tag";
        if (Array.isArray(rule.objectRefs) && rule.objectRefs.length > 0) {
          origin.textContent = rule.objectRefs.join(", ");
        } else if (Array.isArray(rule.scopedObjectRefs) && rule.scopedObjectRefs.length > 0) {
          origin.textContent = rule.scopedObjectRefs.join(", ");
        } else {
          origin.textContent = rule.realmPath || (rule.inherited ? st("ruleInherited") : st("ruleLocal"));
        }

        row.appendChild(num);
        row.appendChild(title);
        row.appendChild(origin);
        row.addEventListener("click", () => { void openEntryInCenter(rule.id); });
        list.appendChild(row);
      }
      gWrap.appendChild(list);
      panelHost.appendChild(gWrap);
    }
  };

  const tabButtons = [];
  for (const spec of [
    { key: "binding", label: st("bindingRulesTab") + " (" + fmtCount(bindingCount) + ")" },
    { key: "methodology", label: st("methodologiesTab") + " (" + fmtCount(methodologyCount) + ")" },
  ]) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "governance-tab-btn" + (currentTab === spec.key ? " active" : "");
    btn.dataset.tab = spec.key;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", String(currentTab === spec.key));
    btn.textContent = spec.label;
    btn.addEventListener("click", () => {
      if (state.realmGuidanceTab === spec.key) return;
      state.realmGuidanceTab = spec.key;
      for (const tb of tabButtons) {
        const isAct = tb.dataset.tab === spec.key;
        tb.classList.toggle("active", isAct);
        tb.setAttribute("aria-selected", String(isAct));
      }
      renderSectionTab(spec.key);
    });
    tabButtons.push(btn);
    seg.appendChild(btn);
  }
  tabsBar.appendChild(seg);
  sec.appendChild(tabsBar);

  renderSectionTab(currentTab);
  sec.appendChild(panelHost);
  return sec;
}

function buildInboxTriageSection() {
  const sec = document.createElement("section");
  sec.className = "content-section";
  sec.dataset.section = "inbox-triage";

  if (state.inboxEntries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "teaching-empty";
    empty.dataset.ui = "empty-inbox";
    const ico = document.createElement("div");
    ico.className = "teaching-empty-icon";
    ico.appendChild(ICONS.inbox());
    const desc = document.createElement("p");
    desc.className = "teaching-empty-desc";
    desc.textContent = st("emptyInboxDesc");
    empty.appendChild(ico);
    empty.appendChild(desc);
    sec.appendChild(empty);
    return sec;
  }

  const targets = state.realms.filter((r) => r.path !== "/inbox");
  const defaultTarget = targets.find((t) => t.path === "/ops")?.path || targets[0]?.path || "/";
  const stack = document.createElement("div");
  stack.className = "triage-stack";

  for (const item of state.inboxEntries) {
    const wrap = document.createElement("div");
    wrap.className = "triage-item";

    wrap.appendChild(buildStudioEntryRow(item, { compact: true }));

    if (targets.length > 0) {
      const selectedTarget = state.triageTargets.get(item.id) || defaultTarget;
      if (!state.triageTargets.has(item.id)) {
        state.triageTargets.set(item.id, selectedTarget);
      }

      const bar = document.createElement("div");
      bar.className = "triage-controls";

      const destGroup = document.createElement("div");
      destGroup.className = "triage-dest-group";

      // Custom accessible monochrome realm picker (zero native OS <select>)
      const pickerBtn = document.createElement("button");
      pickerBtn.type = "button";
      pickerBtn.className = "realm-picker-trigger";
      pickerBtn.dataset.ui = "triage-realm-picker";
      pickerBtn.setAttribute("aria-haspopup", "listbox");
      pickerBtn.setAttribute("aria-label", st("chooseRealm"));
      const pickerVal = document.createElement("span");
      pickerVal.className = "realm-picker-value";
      pickerVal.textContent = selectedTarget;
      pickerBtn.appendChild(ICONS.realm());
      pickerBtn.appendChild(pickerVal);
      pickerBtn.appendChild(ICONS.chevronDown());
      pickerBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        state.popover = {
          kind: "triage-picker",
          anchorRect: rectOf(pickerBtn),
          placement: "below",
          entryId: item.id,
          triggerValEl: pickerVal,
          targets,
          selected: state.triageTargets.get(item.id) || defaultTarget,
        };
        renderPopoverLayer();
      });
      destGroup.appendChild(pickerBtn);

      const moveBtn = document.createElement("button");
      moveBtn.type = "button";
      moveBtn.className = "meru-btn primary";
      moveBtn.dataset.triageEntry = item.id;
      moveBtn.appendChild(ICONS.arrowRight());
      const lbl = document.createElement("span");
      lbl.textContent = st("moveToRealm");
      moveBtn.appendChild(lbl);
      moveBtn.addEventListener("click", async () => {
        const dest = state.triageTargets.get(item.id) || defaultTarget;
        moveBtn.disabled = true;
        try {
          await client.inbox.triage(item.id, dest, { expectedFromRealmRef: "/inbox" });
          showToast(st("routedToast", dest));
          await refreshAll();
        } catch (err) {
          showToast(err?.message || st("triageConflict"));
          moveBtn.disabled = false;
        }
      });

      bar.appendChild(destGroup);
      bar.appendChild(moveBtn);
      wrap.appendChild(bar);
    }

    stack.appendChild(wrap);
  }
  sec.appendChild(stack);
  return sec;
}

function sortObjectKindGroups(groups) {
  return groups.sort((a, b) => {
    const ia = OBJECT_KIND_ORDER.indexOf(a.kind);
    const ib = OBJECT_KIND_ORDER.indexOf(b.kind);
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.kind.localeCompare(b.kind);
  });
}

function buildObjectsSection() {
  const sec = document.createElement("section");
  sec.className = "content-section objects-directory";
  sec.dataset.section = "objects";
  sec.dataset.ui = "objects-directory";

  if (state.realmObjects.length === 0) {
    const empty = document.createElement("div");
    empty.className = "teaching-empty";
    empty.dataset.ui = "empty-objects";

    const ico = document.createElement("div");
    ico.className = "teaching-empty-icon";
    ico.appendChild(ICONS.objects());
    empty.appendChild(ico);

    const desc = document.createElement("p");
    desc.className = "teaching-empty-desc";
    desc.textContent = st("emptyObjectsDesc");
    empty.appendChild(desc);

    const actions = document.createElement("div");
    actions.className = "teaching-empty-actions";
    const addBtn = makeIconBtn(ICONS.plus(), st("newObjectTooltip"), () => openCreateObjectModal(), "empty-add-obj-btn");
    addBtn.dataset.ui = "new-object-btn";
    actions.appendChild(addBtn);
    empty.appendChild(actions);

    const hintCmd = st("emptyObjectsHint", state.activeRealmPath);
    const cmdRow = document.createElement("div");
    cmdRow.className = "cli-cmd-row teaching-empty-cli";
    const code = document.createElement("code");
    code.className = "cli-cmd-text";
    code.textContent = hintCmd;
    code.title = hintCmd;
    cmdRow.appendChild(code);
    cmdRow.appendChild(makeIconBtn(ICONS.copy(), st("copyCmd"), () => copyText(hintCmd)));
    empty.appendChild(cmdRow);

    sec.appendChild(empty);
    return sec;
  }

  // Enrich realmObjects with cached scope & aliases for directory rendering
  const enrichedRealmObjects = state.realmObjects.map((o) => ({
    ...o,
    normalizedKind: String(o.kind || "object").trim().toLowerCase() || "object",
    resolvedScope: String(o.scope || state.objectScopeCache.get(o.id) || "").trim(),
    resolvedAliases: Array.isArray(o.aliases) && o.aliases.length > 0
      ? o.aliases.map(String)
      : (state.objectAliasesCache.get(o.id) || []),
  }));

  // Compute distinct kind counts for top category filter pills
  const kindCountMap = new Map();
  for (const obj of enrichedRealmObjects) {
    kindCountMap.set(obj.normalizedKind, (kindCountMap.get(obj.normalizedKind) || 0) + 1);
  }
  const allKindStats = sortObjectKindGroups(
    Array.from(kindCountMap.entries()).map(([kind, count]) => ({ kind, count })),
  );
  if (state.objectKindFilter !== "all" && !kindCountMap.has(state.objectKindFilter)) {
    state.objectKindFilter = "all";
  }

  // Single clean flex top toolbar (search input + category filter pills + right-aligned icon-only `+` button)
  const toolbar = document.createElement("div");
  toolbar.className = "objects-toolbar";
  toolbar.dataset.ui = "objects-toolbar";

  const toolbarLeft = document.createElement("div");
  toolbarLeft.className = "objects-toolbar-left";

  if (
    enrichedRealmObjects.length > 3 ||
    state.objectFilter.trim() ||
    state.objectsFilterKeepMounted ||
    (typeof document !== "undefined" && document.activeElement?.dataset?.ui === "objects-filter-input")
  ) {
    const inp = document.createElement("input");
    inp.className = "entries-search-input objects-search-input";
    inp.dataset.ui = "objects-filter-input";
    inp.type = "search";
    inp.placeholder = st("filterObjectsPlaceholder");
    inp.value = state.objectFilter;
    inp.addEventListener("input", () => {
      state.objectFilter = inp.value;
      renderObjectsDirectory();
    });
    toolbarLeft.appendChild(inp);
  }

  const pillsWrap = document.createElement("div");
  pillsWrap.className = "kind-filter-group objects-kind-pills";
  pillsWrap.dataset.ui = "objects-kind-pills";
  pillsWrap.setAttribute("role", "tablist");

  const buildFilterPill = (key, labelText, count, rawKindForIcon) => {
    const isAct = state.objectKindFilter === key;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "tab";
    btn.className = "kind-filter-btn objects-kind-pill" + (isAct ? " active" : "");
    btn.dataset.ui = "objects-kind-pill";
    btn.dataset.kindFilter = key;
    btn.setAttribute("aria-selected", String(isAct));
    if (rawKindForIcon) {
      btn.title = rawKindForIcon;
      btn.appendChild(iconForObjectKind(rawKindForIcon, 13));
    }
    const lbl = document.createElement("span");
    lbl.textContent = labelText;
    btn.appendChild(lbl);
    const cnt = document.createElement("span");
    cnt.className = "objects-pill-count";
    cnt.textContent = fmtNum(count);
    btn.appendChild(cnt);
    btn.addEventListener("click", () => {
      if (state.objectKindFilter === key) return;
      state.objectKindFilter = key;
      for (const sibling of pillsWrap.querySelectorAll(".objects-kind-pill")) {
        const active = sibling.dataset.kindFilter === key;
        sibling.classList.toggle("active", active);
        sibling.setAttribute("aria-selected", String(active));
      }
      renderObjectsDirectory({ animate: true });
    });
    return btn;
  };

  if (allKindStats.length >= 2) {
    pillsWrap.appendChild(buildFilterPill("all", st("objectsFilterAll"), enrichedRealmObjects.length, null));
    for (const ks of allKindStats) {
      pillsWrap.appendChild(buildFilterPill(ks.kind, objectKindLabel(ks.kind), ks.count, ks.kind));
    }
    toolbarLeft.appendChild(pillsWrap);
  }

  const toolbarRight = document.createElement("div");
  toolbarRight.className = "objects-toolbar-right";
  const newObjBtn = makeIconBtn(
    ICONS.plus(),
    st("newObjectTooltip"),
    () => openCreateObjectModal(state.objectKindFilter !== "all" ? state.objectKindFilter : ""),
  );
  newObjBtn.dataset.ui = "new-object-btn";
  toolbarRight.appendChild(newObjBtn);

  toolbar.appendChild(toolbarLeft);
  toolbar.appendChild(toolbarRight);
  sec.appendChild(toolbar);

  const listWrap = document.createElement("div");
  listWrap.className = "objects-directory-groups";
  listWrap.dataset.ui = "objects-directory-groups";
  const objectsSlot = typeof createSmoothSlotController === "function"
    ? createSmoothSlotController(listWrap)
    : {
      commit: (nodes, cOpts = {}) => {
        clearEl(listWrap);
        for (const n of nodes || []) { if (n) listWrap.appendChild(n); }
        if (listWrap.classList) {
          listWrap.classList.remove("meru-panel-enter");
          listWrap.classList.remove("meru-slot-enter");
          if (cOpts.mode === "replace") {
            void listWrap.offsetWidth;
            listWrap.classList.add("meru-panel-enter");
          }
        }
      },
    };

  function renderObjectsDirectory(opts = {}) {
    const q = state.objectFilter.trim().toLowerCase();
    const filtered = enrichedRealmObjects.filter((o) => {
      if (state.objectKindFilter !== "all" && o.normalizedKind !== state.objectKindFilter) {
        return false;
      }
      if (!q) return true;
      const hay = [
        o.name,
        o.ref,
        o.normalizedKind,
        objectKindLabel(o.normalizedKind),
        o.resolvedScope,
        ...(o.resolvedAliases || []),
      ].filter(Boolean).join(" ").toLowerCase();
      return hay.includes(q);
    });

    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = st("emptyObjectsFiltered", state.objectFilter || state.objectKindFilter);
      objectsSlot.commit([empty], {
        mode: opts && opts.animate ? "replace" : "silent",
        enterTarget: listWrap,
      });
      return;
    }

    const byKind = new Map();
    for (const obj of filtered) {
      let arr = byKind.get(obj.normalizedKind);
      if (!arr) {
        arr = [];
        byKind.set(obj.normalizedKind, arr);
      }
      arr.push(obj);
    }

    const groups = sortObjectKindGroups(
      Array.from(byKind.entries()).map(([kind, items]) => ({
        kind,
        items: items.slice().sort((a, b) =>
          String(a.name || a.ref || "").localeCompare(String(b.name || b.ref || ""), undefined, { sensitivity: "base" }),
        ),
      })),
    );

    const showGroupHeaders = state.objectKindFilter === "all";
    const dirNodes = [];

    for (const grp of groups) {
      const grpSec = document.createElement("div");
      grpSec.className = "objects-group";
      grpSec.dataset.ui = "objects-group";
      grpSec.dataset.objectKind = grp.kind;

      if (showGroupHeaders) {
        const gHead = document.createElement("div");
        gHead.className = "objects-group-head";
        gHead.dataset.ui = "objects-group-head";
        const gLabel = objectKindLabel(grp.kind);
        gHead.title = gLabel.toLowerCase() !== grp.kind ? (gLabel + " (" + grp.kind + ")") : grp.kind;

        const gIco = document.createElement("span");
        gIco.className = "objects-group-icon";
        gIco.appendChild(iconForObjectKind(grp.kind, 14));
        gHead.appendChild(gIco);

        const gTitle = document.createElement("span");
        gTitle.className = "objects-group-title";
        gTitle.textContent = gLabel;
        gHead.appendChild(gTitle);

        const gSep = document.createElement("span");
        gSep.className = "objects-group-sep";
        gSep.setAttribute("aria-hidden", "true");
        gSep.textContent = "·";
        gHead.appendChild(gSep);

        const gCnt = document.createElement("span");
        gCnt.className = "objects-group-count";
        gCnt.textContent = fmtNum(grp.items.length);
        gHead.appendChild(gCnt);

        grpSec.appendChild(gHead);
      }

      const hasAnyScope = grp.items.some((o) => Boolean(o.resolvedScope));
      const useCompactDirectory = !hasAnyScope && grp.items.length >= 6;

      if (useCompactDirectory) {
        const grid = document.createElement("div");
        grid.className = "objects-compact-grid";
        grid.dataset.ui = "objects-compact-grid";
        grid.dataset.layout = "compact";

        for (const obj of grp.items) {
          const cell = document.createElement("button");
          cell.type = "button";
          cell.className = "object-dir-cell" + (state.selectedObject?.ref === obj.ref ? " selected" : "");
          cell.dataset.ui = "object-dir-cell";
          cell.dataset.objectRef = obj.ref;

          const ico = document.createElement("span");
          ico.className = "object-dir-icon";
          ico.appendChild(iconForObjectKind(obj.normalizedKind, 14));
          cell.appendChild(ico);

          const nm = document.createElement("span");
          nm.className = "object-dir-name";
          nm.textContent = obj.name || obj.ref;
          cell.appendChild(nm);

          if (obj.state && obj.state !== "active") {
            const stTag = document.createElement("span");
            stTag.className = "object-dir-state-tag";
            stTag.textContent = objectStateLabel(obj.state);
            cell.appendChild(stTag);
          }

          if (obj.realmPath && obj.realmPath !== state.activeRealmPath) {
            const rHint = document.createElement("span");
            rHint.className = "object-dir-realm";
            rHint.textContent = obj.realmPath;
            cell.appendChild(rHint);
          }

          const chev = document.createElement("span");
          chev.className = "object-dir-chev";
          chev.appendChild(ICONS.chevronRight());
          cell.appendChild(chev);

          cell.title = [obj.ref, obj.resolvedAliases.length > 0 ? obj.resolvedAliases.join(", ") : "", obj.realmPath].filter(Boolean).join(" · ");
          cell.addEventListener("click", () => { void selectObjectByRef(obj.ref, false); });
          grid.appendChild(cell);
        }
        grpSec.appendChild(grid);
      } else {
        const list = document.createElement("div");
        list.className = "objects-detail-list";
        list.dataset.ui = "objects-detail-list";
        list.dataset.layout = "detailed";

        for (const obj of grp.items) {
          const row = document.createElement("button");
          row.type = "button";
          row.className = "object-dir-row" + (state.selectedObject?.ref === obj.ref ? " selected" : "");
          row.dataset.ui = "object-dir-row";
          row.dataset.objectRef = obj.ref;

          const ico = document.createElement("span");
          ico.className = "object-dir-icon";
          ico.appendChild(iconForObjectKind(obj.normalizedKind, 15));
          row.appendChild(ico);

          const ident = document.createElement("span");
          ident.className = "object-dir-ident";
          const nm = document.createElement("span");
          nm.className = "object-dir-name";
          nm.textContent = obj.name || obj.ref;
          ident.appendChild(nm);

          if (obj.state && obj.state !== "active") {
            const stTag = document.createElement("span");
            stTag.className = "object-dir-state-tag";
            stTag.textContent = objectStateLabel(obj.state);
            ident.appendChild(stTag);
          }
          row.appendChild(ident);

          const secondaryText = obj.resolvedScope || (obj.resolvedAliases.length > 0 ? obj.resolvedAliases.join(", ") : "");
          const scopeEl = document.createElement("span");
          scopeEl.className = "object-dir-scope";
          if (secondaryText) {
            scopeEl.textContent = secondaryText;
            scopeEl.title = secondaryText;
          }
          row.appendChild(scopeEl);

          const right = document.createElement("span");
          right.className = "object-dir-right";
          if (obj.realmPath && obj.realmPath !== state.activeRealmPath) {
            const rHint = document.createElement("span");
            rHint.className = "object-dir-realm";
            rHint.textContent = obj.realmPath;
            right.appendChild(rHint);
          }
          const chev = document.createElement("span");
          chev.className = "object-dir-chev";
          chev.appendChild(ICONS.chevronRight());
          right.appendChild(chev);
          row.appendChild(right);

          row.title = [obj.ref, secondaryText, obj.realmPath].filter(Boolean).join(" · ");
          row.addEventListener("click", () => { void selectObjectByRef(obj.ref, false); });
          list.appendChild(row);
        }
        grpSec.appendChild(list);
      }

      dirNodes.push(grpSec);
    }
    objectsSlot.commit(dirNodes, {
      mode: opts && opts.animate ? "replace" : "silent",
      enterTarget: listWrap,
    });
  }

  renderObjectsDirectory();
  sec.appendChild(listWrap);
  return sec;
}

function buildEntriesSection(rules, rc) {
  const sec = document.createElement("section");
  sec.className = "content-section";
  sec.dataset.section = "entries";

  const rulesBanner = buildRulesWhisperBanner(rules);
  if (rulesBanner) {
    sec.appendChild(rulesBanner);
  }

  const allNonRuleEntries = state.realmEntries.filter((x) => !isRuleAsset(x));
  const subtreeConclusions = rc.subtreeConclusions ?? 0;
  const childRealmsCount = rc.childRealmsCount ?? 0;
  const hasAnyEntries = allNonRuleEntries.length > 0;
  const hasSubtreeEntries = subtreeConclusions > 0;
  const hasActiveFilter = state.entryKindFilter !== "all" || Boolean(state.entrySearchFilter.trim()) || state.showLedgerHistory;
  const hasPendingOrError = Boolean(
    state.realmEntriesLoading ||
    state.realmEntriesRevalidating ||
    state.realmEntriesError,
  );

  if (!hasAnyEntries && !hasActiveFilter && !hasSubtreeEntries && !hasPendingOrError) {
    const empty = document.createElement("div");
    empty.className = "teaching-empty";
    empty.dataset.ui = "empty-entries";

    const ico = document.createElement("div");
    ico.className = "teaching-empty-icon";
    ico.appendChild(ICONS.entries());
    empty.appendChild(ico);

    const desc = document.createElement("p");
    desc.className = "teaching-empty-desc";
    desc.textContent = st("emptyEntriesDesc");
    empty.appendChild(desc);

    const actions = document.createElement("div");
    actions.className = "teaching-empty-actions";
    const createBtn = document.createElement("button");
    createBtn.type = "button";
    createBtn.className = "meru-btn primary";
    createBtn.dataset.ui = "empty-new-entry-btn";
    createBtn.appendChild(ICONS.plus());
    const createLbl = document.createElement("span");
    createLbl.textContent = st("newEntryBtn");
    createBtn.appendChild(createLbl);
    createBtn.addEventListener("click", () => openWriteModal());
    actions.appendChild(createBtn);
    empty.appendChild(actions);

    sec.appendChild(empty);
    return sec;
  }

  const realmLoadingBar = document.createElement("div");
  realmLoadingBar.className = "search-loading-bar" + (state.realmSearch?.status === "loading" ? " is-loading" : "");
  realmLoadingBar.dataset.ui = "realm-search-loading-bar";
  realmLoadingBar.setAttribute("aria-hidden", "true");

  const listWrap = document.createElement("div");
  let listTransitionSeq = 0;
  let listHoldMinHeight = 0;
  let listTransitionPending = false;
  let realmListRenderCount = 0;
  let searchInpEl = null;
  let clearInpBtnEl = null;
  let histCbEl = null;
  let syncRealmKindFilterButtons = () => {};
  let applyRealmEntriesTransition = () => {};

  const isSectionMounted = () =>
    sec.isConnected !== false &&
    (typeof document === "undefined" || typeof document.contains !== "function" || document.contains(sec));

  const getWorkspaceScrollEl = () =>
    (typeof sec.closest === "function" ? sec.closest(".workspace-scroll") : null) ||
    (typeof document !== "undefined" && typeof document.querySelector === "function"
      ? document.querySelector(".workspace-scroll")
      : null);

  const hasPopulatedListContent = () => {
    if (listTransitionPending || listHoldMinHeight > 0 || realmSlot.hasStale()) return true;
    const kids = listWrap.children || listWrap.childNodes || [];
    if (kids.length === 0) return false;
    const firstUi = kids[0]?.dataset?.ui || "";
    if (
      firstUi === "realm-entries-error" ||
      firstUi === "realm-search-error" ||
      firstUi === "realm-entries-loading" ||
      firstUi === "realm-search-loading"
    ) {
      return false;
    }
    return true;
  };

  const holdListWrapHeight = () => {
    const measured =
      typeof listWrap.getBoundingClientRect === "function"
        ? Math.round(listWrap.getBoundingClientRect().height)
        : 0;
    if (measured > 0 && listWrap.style) {
      listHoldMinHeight = Math.max(listHoldMinHeight, measured);
      listWrap.style.minHeight = listHoldMinHeight + "px";
    }
    listTransitionPending = true;
    listWrap.setAttribute("aria-busy", "true");
    realmSlot.freeze();
  };

  const releaseListWrapHeight = () => {
    listTransitionPending = false;
    if (listHoldMinHeight > 0 || (listWrap.style && listWrap.style.minHeight)) {
      listHoldMinHeight = 0;
      if (listWrap.style) listWrap.style.minHeight = "";
    }
    if (typeof listWrap.removeAttribute === "function") {
      listWrap.removeAttribute("aria-busy");
    } else if (typeof listWrap.setAttribute === "function") {
      listWrap.setAttribute("aria-busy", "false");
    }
  };

  const realmSlot = typeof createSmoothSlotController === "function"
    ? createSmoothSlotController(listWrap, {
      onRelease: releaseListWrapHeight,
    })
    : {
      hasStale: () => false,
      readStaleOpacity: () => 1,
      freeze: () => null,
      showLoading: (el) => { clearEl(listWrap); listWrap.appendChild(el); },
      clearImmediate: () => releaseListWrapHeight(),
      commit: (nodes, cOpts = {}) => {
        clearEl(listWrap);
        for (const n of nodes || []) { if (n) listWrap.appendChild(n); }
        releaseListWrapHeight();
        if (cOpts.mode === "append" && cOpts.scrollEl && typeof cOpts.prevScrollTop === "number") {
          cOpts.scrollEl.scrollTop = cOpts.prevScrollTop;
        } else if (cOpts.mode === "replace" && cOpts.enterTarget && cOpts.enterTarget.classList) {
          cOpts.enterTarget.classList.remove("meru-panel-enter");
          void cOpts.enterTarget.offsetWidth;
          cOpts.enterTarget.classList.add("meru-panel-enter");
        }
      },
    };

  function renderEntriesList(restoreFocus = false, opts = {}) {
    realmListRenderCount += 1;
    const wsScroll = getWorkspaceScrollEl();
    const prevScrollTop = opts.prevScrollTop !== undefined && opts.prevScrollTop !== null
      ? opts.prevScrollTop
      : ((opts.preserveScroll || restoreFocus) && wsScroll ? wsScroll.scrollTop : null);
    const activeQuery = String(state.entrySearchFilter || "").trim();
    const rs = state.realmSearch || { status: "idle", items: [], highlights: {} };
    const isStale =
      Boolean(activeQuery) &&
      typeof isRealmSearchStale === "function" &&
      isRealmSearchStale(state.activeRealmPath);
    const showLoadingVisual = Boolean(activeQuery) && (rs.status === "loading" || isStale);
    realmLoadingBar.classList.toggle("is-loading", showLoadingVisual);

    if (activeQuery) {
      const serverStale = isSearchServerStale(rs);
      const isLoading =
        rs.status === "loading" ||
        state.realmEntriesRevalidating ||
        ((serverStale || isStale) && rs.status !== "error" && Boolean(rs.executedQuery));

      let errBox = null;
      if (rs.error) {
        errBox = document.createElement("div");
        errBox.className = "search-inline-error";
        errBox.dataset.ui = "realm-search-error";
        errBox.setAttribute("role", "alert");
        const errMsg = document.createElement("span");
        errMsg.textContent = rs.error;
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "small-btn";
        retryBtn.dataset.ui = "realm-search-retry";
        retryBtn.textContent = st("actorActivityRetry");
        retryBtn.addEventListener("click", () => {
          listTransitionSeq += 1;
          runRealmEntriesSearch({ immediate: true, allowSingleChar: true, fromRetry: true });
        });
        errBox.appendChild(errMsg);
        errBox.appendChild(retryBtn);
      }

      if (!meetsAutoSearchMinQuery(activeQuery) && rs.status === "idle") {
        const shortHint = document.createElement("div");
        shortHint.className = "search-short-hint";
        shortHint.textContent = st("searchShortQueryHint");
        realmSlot.commit([shortHint], { mode: "silent" });
        return;
      }

      const items = (state.realmEntriesRevalidating || serverStale || isStale) ? [] : (rs.items || []);
      if (items.length === 0) {
        if (isLoading) {
          listWrap.setAttribute("aria-busy", "true");
          const loadingEl = document.createElement("div");
          loadingEl.className = "empty-state" + (opts.delayedLoading ? " meru-loading-delayed" : "");
          loadingEl.dataset.ui = "realm-search-loading";
          loadingEl.textContent = st("searchLoading");
          if (opts.delayedLoading && realmSlot.hasStale()) {
            realmSlot.showLoading(loadingEl);
          } else {
            if (!opts.delayedLoading) realmSlot.clearImmediate();
            clearEl(listWrap);
            listWrap.setAttribute("aria-busy", "true");
            listWrap.appendChild(loadingEl);
          }
          return;
        }
        if (errBox) {
          realmSlot.commit([errBox], { mode: "silent" });
          return;
        }
        const empty = document.createElement("div");
        empty.className = "empty-state empty-filter-row";
        const txt = document.createElement("span");
        txt.textContent = st("searchNoResults", activeQuery);
        empty.appendChild(txt);
        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "meru-btn";
        clearBtn.textContent = st("clearFilter");
        clearBtn.addEventListener("click", () => {
          applyRealmEntriesTransition({ kind: "all", clearSearch: true });
        });
        empty.appendChild(clearBtn);
        const commitMode = (opts.preserveScroll || restoreFocus) ? "append" : (opts.animate ? "replace" : "silent");
        realmSlot.commit([empty], { mode: commitMode, scrollEl: wsScroll, enterTarget: empty, prevScrollTop });
        return;
      }

      const nodes = [];
      if (errBox) nodes.push(errBox);
      const statusLine = document.createElement("div");
      statusLine.className = "scoped-search-status";
      statusLine.dataset.ui = "realm-search-status";
      statusLine.textContent =
        st("searchResultsCount", items.length, rs.hasMore) +
        (hasSubtreeEntries ? (" · " + st("searchSubtreeNotice", state.activeRealmPath)) : "");
      nodes.push(statusLine);

      const list = document.createElement("div");
      list.className = "entry-list" + (showLoadingVisual ? " is-stale-loading" : "");
      if (isStale) {
        list.setAttribute("aria-busy", "true");
      }
      for (const item of items) {
        list.appendChild(
          buildStudioEntryRow(item, {
            highlights: rs.highlights?.[item.id] || null,
            showRealmTag: Boolean(item.realmPath && item.realmPath !== state.activeRealmPath),
            disabled: isStale,
          }),
        );
      }
      nodes.push(list);

      if (rs.hasMore) {
        const foot = document.createElement("div");
        foot.className = "entries-pagination-footer";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "load-more-pill";
        btn.dataset.ui = "realm-search-load-more";
        btn.disabled = rs.status === "loading-more" || isLoading || isStale;
        btn.textContent = rs.status === "loading-more"
          ? st("loadingMoreEntries")
          : st("searchLoadMore");
        btn.addEventListener("click", () => {
          void loadMoreRealmEntriesSearch();
        });
        foot.appendChild(btn);
        nodes.push(foot);
      }
      const searchMode = (opts.preserveScroll || restoreFocus)
        ? "append"
        : (opts.animate && !isLoading && !isStale && !rs.error && rs.status === "done" ? "replace" : "silent");
      realmSlot.commit(nodes, { mode: searchMode, scrollEl: wsScroll, enterTarget: list, prevScrollTop });
      return;
    }

    if (state.realmEntriesRevalidating || state.realmEntriesLoading) {
      listWrap.setAttribute("aria-busy", "true");
      const loadingEl = document.createElement("div");
      loadingEl.className = "actor-empty-hint" + (opts.delayedLoading ? " meru-loading-delayed" : "");
      loadingEl.dataset.ui = "realm-entries-loading";
      loadingEl.textContent = state.realmEntriesLoading
        ? st("loadingEntries")
        : st("actorActivityLoading");
      if (opts.delayedLoading && realmSlot.hasStale()) {
        realmSlot.showLoading(loadingEl);
      } else {
        if (!opts.delayedLoading) realmSlot.clearImmediate();
        clearEl(listWrap);
        listWrap.setAttribute("aria-busy", "true");
        listWrap.appendChild(loadingEl);
      }
      return;
    }

    if (state.realmEntriesError) {
      const errBox = document.createElement("div");
      errBox.className = "actor-error-box";
      errBox.dataset.ui = "realm-entries-error";
      errBox.setAttribute("role", "alert");
      const errMsg = document.createElement("span");
      errMsg.textContent = state.realmEntriesError;
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "small-btn";
      retryBtn.dataset.ui = "realm-entries-retry";
      retryBtn.textContent = st("actorActivityRetry");
      retryBtn.addEventListener("click", () => {
        if (state.realmSyncedChangeGen !== state.serverChangeGen && typeof selectRealm === "function") {
          state.realmEntriesRevalidating = true;
          state.realmEntriesError = null;
          render();
          void selectRealm(state.activeRealmPath, undefined, {
            background: true,
            skipUrlSync: true,
            preserveLoadedCount: true,
          });
        } else {
          const myTransSeq = ++listTransitionSeq;
          const targetRealm = state.activeRealmPath;
          const targetKind = state.entryKindFilter || "all";
          const targetHistory = Boolean(state.showLedgerHistory);
          const startNavEpoch = state.navEpoch;
          const startServerGen = state.serverChangeGen;
          const startSearchSeq = state.realmSearch?.seq || 0;
          state.realmEntries = [];
          state.realmEntriesLoading = true;
          state.realmEntriesError = null;
          state.realmEntriesLoadingMore = false;
          state.realmEntriesLoadMoreSeq = (state.realmEntriesLoadMoreSeq || 0) + 1;
          realmSlot.clearImmediate();
          listWrap.setAttribute("aria-busy", "true");
          renderEntriesList(false, { delayedLoading: false });
          void loadRealmEntries(targetRealm, true, { clearOnFailure: true }).then((loadRes) => {
            const settleRealmSearchIfIdle = () => {
              const rsNow = state.realmSearch;
              const searchInFlight =
                Boolean(rsNow && rsNow.status === "loading") ||
                Boolean(rsNow && rsNow.debounceTimer) ||
                (typeof realmSearchDebounceTimer !== "undefined" && Boolean(realmSearchDebounceTimer)) ||
                Boolean(rsNow && (rsNow.seq || 0) !== startSearchSeq);
              if (!searchInFlight && (realmSlot.hasStale() || listWrap.getAttribute("aria-busy") === "true")) {
                renderEntriesList(false, { animate: false });
              }
            };
            if (
              !isSectionMounted() ||
              myTransSeq !== listTransitionSeq ||
              (loadRes && loadRes.stale) ||
              state.navEpoch !== startNavEpoch ||
              state.serverChangeGen !== startServerGen ||
              state.activeRealmPath !== targetRealm ||
              (state.entryKindFilter || "all") !== targetKind ||
              Boolean(state.showLedgerHistory) !== targetHistory
            ) {
              if (
                isSectionMounted() &&
                myTransSeq === listTransitionSeq &&
                state.serverChangeGen !== startServerGen
              ) {
                if (state.realmEntriesError) {
                  state.realmEntriesLoading = false;
                  state.realmEntriesRevalidating = false;
                  if (!String(state.entrySearchFilter || "").trim()) {
                    renderEntriesList(false, { animate: false });
                  } else {
                    settleRealmSearchIfIdle();
                  }
                } else if (!state.realmEntriesLoading && !state.realmEntriesRevalidating) {
                  if (!String(state.entrySearchFilter || "").trim()) {
                    realmSlot.clearImmediate();
                  } else {
                    settleRealmSearchIfIdle();
                  }
                }
              }
              return;
            }
            syncRealmKindFilterButtons({ preserveExistingExtra: false });
            if (String(state.entrySearchFilter || "").trim()) {
              settleRealmSearchIfIdle();
              return;
            }
            renderEntriesList(false, { animate: false });
          });
        }
      });
      errBox.appendChild(errMsg);
      errBox.appendChild(retryBtn);
      realmSlot.commit([errBox], { mode: "silent" });
      return;
    }

    const liveNonRuleEntries = (state.realmEntries || []).filter((x) => !isRuleAsset(x));
    const liveHasAnyEntries = liveNonRuleEntries.length > 0;
    const liveHasActiveFilter =
      (state.entryKindFilter || "all") !== "all" ||
      Boolean(String(state.entrySearchFilter || "").trim()) ||
      Boolean(state.showLedgerHistory);

    if (!liveHasAnyEntries && !liveHasActiveFilter && hasSubtreeEntries) {
      const empty = document.createElement("div");
      empty.className = "teaching-empty";
      empty.dataset.ui = "empty-entries";
      const ico = document.createElement("div");
      ico.className = "teaching-empty-icon";
      ico.appendChild(ICONS.entries());
      empty.appendChild(ico);
      const desc = document.createElement("p");
      desc.className = "teaching-empty-desc";
      desc.textContent = childRealmsCount > 0
        ? st("emptyEntriesSubtree", fmtNum(subtreeConclusions), childRealmsCount)
        : st("emptyEntriesDesc");
      empty.appendChild(desc);
      const actions = document.createElement("div");
      actions.className = "teaching-empty-actions";
      const createBtn = document.createElement("button");
      createBtn.type = "button";
      createBtn.className = "meru-btn primary";
      createBtn.dataset.ui = "empty-new-entry-btn";
      createBtn.appendChild(ICONS.plus());
      const createLbl = document.createElement("span");
      createLbl.textContent = st("newEntryBtn");
      createBtn.appendChild(createLbl);
      createBtn.addEventListener("click", () => openWriteModal());
      actions.appendChild(createBtn);
      empty.appendChild(actions);
      const commitMode = (opts.preserveScroll || restoreFocus) ? "append" : (opts.animate ? "replace" : "silent");
      realmSlot.commit([empty], { mode: commitMode, scrollEl: wsScroll, enterTarget: empty, prevScrollTop });
      return;
    }

    const items = getFilteredRealmEntries();

    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state empty-filter-row";
      const txt = document.createElement("span");
      txt.textContent = st("noFilteredEntries");
      empty.appendChild(txt);
      if ((state.entryKindFilter || "all") !== "all" || String(state.entrySearchFilter || "").trim()) {
        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "meru-btn";
        clearBtn.textContent = st("clearFilter");
        clearBtn.addEventListener("click", () => {
          applyRealmEntriesTransition({ kind: "all", clearSearch: true });
        });
        empty.appendChild(clearBtn);
      }
      const commitMode = (opts.preserveScroll || restoreFocus) ? "append" : (opts.animate ? "replace" : "silent");
      realmSlot.commit([empty], { mode: commitMode, scrollEl: wsScroll, enterTarget: empty, prevScrollTop });
      return;
    }

    const list = document.createElement("div");
    list.className = "entry-list";
    for (const item of items) {
      list.appendChild(buildStudioEntryRow(item));
    }
    const commitNodes = [list];

    const hasSearchQuery = Boolean(String(state.entrySearchFilter || "").trim());
    const localRuleCount = state.realmEntries.length - liveNonRuleEntries.length;
    const effectiveTotal = (!hasSearchQuery && typeof state.realmEntriesTotal === "number")
      ? Math.max(items.length, state.realmEntriesTotal - localRuleCount)
      : null;

    let focusAfterCommit = null;
    if (state.realmEntriesHasMore) {
      const foot = document.createElement("div");
      foot.className = "entries-pagination-footer";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "load-more-pill";
      btn.dataset.ui = "load-more-entries";
      btn.disabled = Boolean(state.realmEntriesLoadingMore);
      btn.textContent = state.realmEntriesLoadingMore
        ? st("loadingMoreEntries")
        : (effectiveTotal !== null
          ? st("loadMoreWithTotal", fmtNum(items.length), fmtNum(effectiveTotal))
          : st("loadMoreShownOnly", fmtNum(items.length)));
      btn.addEventListener("click", async () => {
        if (state.realmEntriesLoadingMore) return;
        const loadScroll = getWorkspaceScrollEl();
        const lockedScrollTop = loadScroll ? loadScroll.scrollTop : null;
        const myMoreSeq = (state.realmEntriesLoadMoreSeq = (state.realmEntriesLoadMoreSeq || 0) + 1);
        const startTransSeq = listTransitionSeq;
        state.realmEntriesLoadingMore = true;
        btn.disabled = true;
        btn.textContent = st("loadingMoreEntries");
        const loadRes = await loadRealmEntries(state.activeRealmPath, false);
        if (myMoreSeq === state.realmEntriesLoadMoreSeq) {
          state.realmEntriesLoadingMore = false;
        }
        if (!loadRes || loadRes.stale || !isSectionMounted() || startTransSeq !== listTransitionSeq) return;
        if (!loadRes.ok) {
          state.realmEntriesHasMore = true;
          renderEntriesList(false, { preserveScroll: true, prevScrollTop: lockedScrollTop });
          showToast(loadRes.error?.message || st("loadMoreFailed"));
          return;
        }
        renderEntriesList(true, { preserveScroll: true, prevScrollTop: lockedScrollTop });
        const tabCnt = document.querySelector('.tab-btn[data-tab="entries"] .tab-count');
        if (tabCnt) {
          const nonRuleCount = state.realmEntries.filter((x) => !isRuleAsset(x)).length;
          const nextTabCount = Math.max(
            state.brief?.buckets?.conclusions ?? rc.directConclusions ?? 0,
            nonRuleCount,
          );
          tabCnt.textContent = fmtNum(nextTabCount);
        }
      });
      foot.appendChild(btn);
      commitNodes.push(foot);
      if (restoreFocus) focusAfterCommit = btn;
    } else if (items.length > 25) {
      const foot = document.createElement("div");
      foot.className = "entries-pagination-footer";
      const endEl = document.createElement("div");
      endEl.className = "entries-pagination-end";
      endEl.dataset.ui = "entries-all-shown";
      endEl.tabIndex = -1;
      endEl.textContent = st("allEntriesShown", fmtNum(items.length));
      foot.appendChild(endEl);
      commitNodes.push(foot);
      if (restoreFocus) focusAfterCommit = endEl;
    }

    const commitMode = (opts.preserveScroll || restoreFocus) ? "append" : (opts.animate ? "replace" : "silent");
    realmSlot.commit(commitNodes, {
      mode: commitMode,
      scrollEl: wsScroll,
      enterTarget: list,
      prevScrollTop,
    });
    if (focusAfterCommit && typeof focusAfterCommit.focus === "function") {
      focusAfterCommit.focus({ preventScroll: true });
    }
  }

  // Clean filter/kind toolbar shown when entries or subtree entries exist (or filters active)
  const toolbar = document.createElement("div");
  toolbar.className = "entries-toolbar";
  toolbar.dataset.ui = "entries-toolbar";

  const leftTools = document.createElement("div");
  leftTools.className = "entries-toolbar-left";

  const coreRealmKinds = ["finding", "decision", "proposal"];
  const kindBtnMap = new Map();
  const mountedExtraKinds = new Set();
  let filterGroupEl = null;

  const makeRealmKindButton = (k) => {
    const curKind = state.entryKindFilter || "all";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "kind-filter-btn" + (curKind === k ? " active" : "");
    b.dataset.kind = k;
    b.setAttribute("aria-pressed", String(curKind === k));
    if (k === "all") {
      b.textContent = st("kindAll");
    } else {
      const km = kindMeta(k);
      b.appendChild(km.icon(13));
      const lbl = document.createElement("span");
      lbl.textContent = km.label;
      b.appendChild(lbl);
    }
    b.addEventListener("click", () => {
      applyRealmEntriesTransition({ kind: k });
    });
    return b;
  };

  syncRealmKindFilterButtons = (syncOpts = {}) => {
    const curKind = state.entryKindFilter || "all";
    if (filterGroupEl) {
      const livePresent = new Set(
        (state.realmEntries || [])
          .filter((x) => !isRuleAsset(x))
          .map((x) => String(x.kind || "").toLowerCase())
          .filter(Boolean),
      );
      const preserveExtra = Boolean(syncOpts.preserveExistingExtra);
      for (const extraK of ["claim", "verdict"]) {
        const shouldMount =
          livePresent.has(extraK) ||
          curKind === extraK ||
          (preserveExtra && mountedExtraKinds.has(extraK));
        if (shouldMount && !mountedExtraKinds.has(extraK)) {
          let btn = kindBtnMap.get(extraK);
          if (!btn) {
            btn = makeRealmKindButton(extraK);
            kindBtnMap.set(extraK, btn);
          }
          filterGroupEl.appendChild(btn);
          mountedExtraKinds.add(extraK);
        } else if (!shouldMount && mountedExtraKinds.has(extraK)) {
          const btn = kindBtnMap.get(extraK);
          if (btn) {
            filterGroupEl.removeChild(btn);
          }
          mountedExtraKinds.delete(extraK);
        }
      }
      for (const [k, btn] of kindBtnMap.entries()) {
        const isAct = curKind === k;
        btn.classList.toggle("active", isAct);
        btn.setAttribute("aria-pressed", String(isAct));
      }
    }
    if (histCbEl) {
      histCbEl.checked = Boolean(state.showLedgerHistory);
    }
  };

  applyRealmEntriesTransition = (changes = {}) => {
    const prevKind = state.entryKindFilter || "all";
    const prevHistory = Boolean(state.showLedgerHistory);
    const nextKind = changes.kind !== undefined ? changes.kind : prevKind;
    const nextHistory = changes.history !== undefined ? Boolean(changes.history) : prevHistory;
    const clearSearch = Boolean(changes.clearSearch);

    if (!clearSearch && nextKind === prevKind && nextHistory === prevHistory) {
      return;
    }

    const hadContent = hasPopulatedListContent();
    if (clearSearch) {
      state.entrySearchFilter = "";
      if (searchInpEl) searchInpEl.value = "";
      if (clearInpBtnEl) clearInpBtnEl.hidden = true;
      if (typeof resetRealmSearch === "function") {
        resetRealmSearch({ silent: true });
      }
    }

    const needEntriesReload =
      nextKind !== prevKind ||
      nextHistory !== prevHistory ||
      Boolean(state.realmEntriesLoading) ||
      Boolean(state.realmEntriesError) ||
      (state.realmEntriesLoadedKind !== undefined && state.realmEntriesLoadedKind !== nextKind) ||
      (state.realmEntriesLoadedHistory !== undefined && Boolean(state.realmEntriesLoadedHistory) !== nextHistory);

    state.entryKindFilter = nextKind;
    state.showLedgerHistory = nextHistory;

    if (!needEntriesReload) {
      listTransitionSeq += 1;
      syncRealmKindFilterButtons({ preserveExistingExtra: false });
      releaseListWrapHeight();
      renderEntriesList(false, { animate: true });
      return;
    }

    if (hadContent) {
      holdListWrapHeight();
    } else {
      listWrap.setAttribute("aria-busy", "true");
    }

    state.realmEntries = [];
    state.realmEntriesLoading = true;
    state.realmEntriesError = null;
    state.realmEntriesDesiredCount = 25;
    state.realmEntriesLoadingMore = false;
    state.realmEntriesLoadMoreSeq = (state.realmEntriesLoadMoreSeq || 0) + 1;
    state.realmEntriesTotal = null;
    state.realmEntriesCursor = null;
    state.realmEntriesHasMore = false;

    syncRealmKindFilterButtons({ preserveExistingExtra: true });

    const myTransSeq = ++listTransitionSeq;
    const targetRealm = state.activeRealmPath;
    const startNavEpoch = state.navEpoch;
    const startServerGen = state.serverChangeGen;
    const hasQuery = Boolean(String(state.entrySearchFilter || "").trim());

    if (hasQuery && typeof runRealmEntriesSearch === "function") {
      const beforeRender = realmListRenderCount;
      runRealmEntriesSearch({ immediate: true, allowSingleChar: true, delayedLoading: hadContent });
      if (realmListRenderCount === beforeRender) {
        renderEntriesList(false, { delayedLoading: hadContent });
      }
    } else {
      renderEntriesList(false, { delayedLoading: hadContent });
    }

    const startSearchSeq = state.realmSearch?.seq || 0;
    void loadRealmEntries(targetRealm, true, { clearOnFailure: true }).then((loadRes) => {
      const settleRealmSearchIfIdle = () => {
        const rsNow = state.realmSearch;
        const searchInFlight =
          Boolean(rsNow && rsNow.status === "loading") ||
          Boolean(rsNow && rsNow.debounceTimer) ||
          (typeof realmSearchDebounceTimer !== "undefined" && Boolean(realmSearchDebounceTimer)) ||
          Boolean(rsNow && (rsNow.seq || 0) !== startSearchSeq);
        if (!searchInFlight && (realmSlot.hasStale() || listWrap.getAttribute("aria-busy") === "true")) {
          renderEntriesList(false, { animate: false });
        }
      };
      if (
        !isSectionMounted() ||
        myTransSeq !== listTransitionSeq ||
        (loadRes && loadRes.stale) ||
        state.navEpoch !== startNavEpoch ||
        state.serverChangeGen !== startServerGen ||
        state.activeRealmPath !== targetRealm ||
        (state.entryKindFilter || "all") !== nextKind ||
        Boolean(state.showLedgerHistory) !== nextHistory
      ) {
        if (
          isSectionMounted() &&
          myTransSeq === listTransitionSeq &&
          state.serverChangeGen !== startServerGen
        ) {
          if (state.realmEntriesError) {
            state.realmEntriesLoading = false;
            state.realmEntriesRevalidating = false;
            if (!String(state.entrySearchFilter || "").trim()) {
              renderEntriesList(false, { animate: false });
            } else {
              settleRealmSearchIfIdle();
            }
          } else if (!state.realmEntriesLoading && !state.realmEntriesRevalidating) {
            if (!String(state.entrySearchFilter || "").trim()) {
              realmSlot.clearImmediate();
            } else {
              settleRealmSearchIfIdle();
            }
          }
        }
        return;
      }
      syncRealmKindFilterButtons({ preserveExistingExtra: false });
      if (String(state.entrySearchFilter || "").trim()) {
        settleRealmSearchIfIdle();
        return;
      }
      renderEntriesList(false, { animate: !state.realmEntriesError });
    });
  };

  if (hasAnyEntries || hasSubtreeEntries || hasActiveFilter || hasPendingOrError) {
    const filterGroup = document.createElement("div");
    filterGroup.className = "kind-filter-group";
    filterGroup.dataset.ui = "realm-kind-filter-group";
    filterGroup.setAttribute("role", "group");
    filterGroup.setAttribute("aria-label", st("composerKindLabel"));
    filterGroupEl = filterGroup;

    for (const k of ["all", ...coreRealmKinds]) {
      const btn = makeRealmKindButton(k);
      kindBtnMap.set(k, btn);
      filterGroup.appendChild(btn);
    }
    syncRealmKindFilterButtons({ preserveExistingExtra: false });
    leftTools.appendChild(filterGroup);
  }

  if (hasAnyEntries || hasSubtreeEntries || hasActiveFilter || hasPendingOrError) {
    const searchBox = document.createElement("div");
    searchBox.className = "scoped-search-box";

    const searchInp = document.createElement("input");
    searchInp.type = "search";
    searchInp.className = "entries-search-input";
    searchInp.dataset.ui = "realm-entries-search-input";
    searchInp.placeholder = st("realmSearchPlaceholder");
    searchInp.value = state.entrySearchFilter;
    searchInpEl = searchInp;

    const clearInpBtn = makeIconBtn(
      ICONS.close(12),
      st("searchClear"),
      () => {
        listTransitionSeq += 1;
        searchInp.value = "";
        state.entrySearchFilter = "";
        clearInpBtn.hidden = true;
        const beforeRender = realmListRenderCount;
        resetRealmSearch({ animate: true });
        if (realmListRenderCount === beforeRender) {
          renderEntriesList(false, { animate: true });
        }
        searchInp.focus();
      },
      "scoped-search-clear-btn",
    );
    clearInpBtn.dataset.ui = "realm-search-clear-btn";
    clearInpBtn.hidden = searchInp.value.length === 0;
    clearInpBtnEl = clearInpBtn;

    let isComposing = false;
    searchInp.addEventListener("compositionstart", () => {
      isComposing = true;
      cancelPendingRealmSearchTimer();
    });
    searchInp.addEventListener("compositionend", () => {
      isComposing = false;
      listTransitionSeq += 1;
      state.entrySearchFilter = searchInp.value;
      clearInpBtn.hidden = searchInp.value.length === 0;
      const beforeRender = realmListRenderCount;
      const hasVal = Boolean(searchInp.value.trim());
      if (!hasVal) {
        resetRealmSearch({ animate: true });
      } else {
        const hadPopulated = hasPopulatedListContent();
        if (hadPopulated) holdListWrapHeight();
        runRealmEntriesSearch({ immediate: false, delayedLoading: hadPopulated });
      }
      if (realmListRenderCount === beforeRender) {
        renderEntriesList(false, { delayedLoading: hasVal && listTransitionPending });
      }
    });
    searchInp.addEventListener("input", () => {
      state.entrySearchFilter = searchInp.value;
      clearInpBtn.hidden = searchInp.value.length === 0;
      if (isComposing) return;
      listTransitionSeq += 1;
      const beforeRender = realmListRenderCount;
      const hasVal = Boolean(searchInp.value.trim());
      if (!hasVal) {
        resetRealmSearch({ animate: true });
      } else {
        const hadPopulated = hasPopulatedListContent();
        if (hadPopulated) holdListWrapHeight();
        runRealmEntriesSearch({ immediate: false, delayedLoading: hadPopulated });
      }
      if (realmListRenderCount === beforeRender) {
        renderEntriesList(false, { delayedLoading: hasVal && listTransitionPending });
      }
    });
    searchInp.addEventListener("keydown", (ev) => {
      if (isImeComposingEvent(ev, isComposing)) return;
      if (ev.key === "Enter") {
        const q = searchInp.value.trim();
        if (q) {
          ev.preventDefault();
          listTransitionSeq += 1;
          state.entrySearchFilter = searchInp.value;
          const hadPopulated = hasPopulatedListContent();
          if (hadPopulated) holdListWrapHeight();
          runRealmEntriesSearch({ immediate: true, allowSingleChar: true, delayedLoading: hadPopulated });
        }
      } else if (ev.key === "Escape" && searchInp.value) {
        ev.preventDefault();
        ev.stopPropagation();
        listTransitionSeq += 1;
        searchInp.value = "";
        state.entrySearchFilter = "";
        clearInpBtn.hidden = true;
        const beforeRender = realmListRenderCount;
        resetRealmSearch({ animate: true });
        if (realmListRenderCount === beforeRender) {
          renderEntriesList(false, { animate: true });
        }
      }
    });

    searchBox.appendChild(searchInp);
    searchBox.appendChild(clearInpBtn);
    leftTools.appendChild(searchBox);
  }

  toolbar.appendChild(leftTools);

  const histToggle = document.createElement("label");
  histToggle.className = "history-toggle";
  const cb = document.createElement("input");
  cb.type = "checkbox";
  cb.dataset.ui = "entries-history-toggle";
  cb.checked = state.showLedgerHistory;
  histCbEl = cb;
  cb.addEventListener("change", () => {
    applyRealmEntriesTransition({ history: cb.checked });
  });
  const histLbl = document.createElement("span");
  histLbl.textContent = st("showHistory");
  histToggle.appendChild(cb);
  histToggle.appendChild(histLbl);
  toolbar.appendChild(histToggle);

  activeRealmSearchUpdater = (opts = {}) => {
    if (!isSectionMounted()) return;
    const effectiveDelayed = Boolean(opts.delayedLoading) && hasPopulatedListContent();
    if (effectiveDelayed) {
      holdListWrapHeight();
    }
    renderEntriesList(false, { ...opts, delayedLoading: effectiveDelayed });
  };

  sec.appendChild(toolbar);
  sec.appendChild(realmLoadingBar);
  renderEntriesList();
  sec.appendChild(listWrap);

  return sec;
}

/* ==================== Center Full Document Reader ==================== */

function canResolveProposalEntry(entry) {
  if (!entry) return false;
  const isRedacted = Boolean(entry.redactedAt) || entry.status === "retracted";
  if (isRedacted) return false;
  const kind = String(entry.extKind || entry.kind || "").trim().toLowerCase();
  if (kind !== "proposal") return false;
  if (entry.status !== "active") return false;
  if (entry.supersededById) return false;
  if (!state.whoami) return false;
  return isPulseRealmWritable(entry.realmPath || state.activeRealmPath);
}

function extractProposalAboutRefs(entry, fallbackObjectRef = null) {
  const refs = [];
  const seen = new Set();
  const pushRef = (raw) => {
    const val = typeof raw === "string"
      ? raw.trim()
      : (raw && typeof raw.ref === "string" ? raw.ref.trim() : "");
    if (!val) return;
    const key = val.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    refs.push(val);
  };
  if (Array.isArray(entry?.objectRefs)) {
    for (const o of entry.objectRefs) pushRef(o);
  }
  if (Array.isArray(entry?.objects)) {
    for (const o of entry.objects) pushRef(o);
  }
  if (Array.isArray(entry?.about)) {
    for (const o of entry.about) pushRef(o);
  }
  if (Array.isArray(entry?.refs)) {
    for (const o of entry.refs) {
      if (typeof o === "string" && OBJECT_TAG_CHIP_RE.test(o.trim())) {
        pushRef(o);
      }
    }
  }
  if (Array.isArray(entry?.resourceTags)) {
    for (const t of entry.resourceTags) {
      if (typeof t === "string" && OBJECT_TAG_CHIP_RE.test(t.trim())) {
        pushRef(t);
      }
    }
  }
  if (refs.length === 0 && fallbackObjectRef) {
    pushRef(fallbackObjectRef);
  }
  return refs;
}

function buildDocumentReader() {
  const main = document.createElement("main");
  main.className = "workspace-col doc-reader-col";
  main.dataset.ui = "center-doc-reader";

  const navProg = document.createElement("div");
  navProg.className = "workspace-nav-progress" + (state.navProgressActive ? " is-loading" : "");
  navProg.dataset.ui = "workspace-nav-progress";
  navProg.setAttribute("aria-hidden", "true");
  main.appendChild(navProg);

  const e = state.openEntry;
  const isRedacted = Boolean(e.redactedAt) || e.status === "retracted";
  const km = typeof recordKindMeta === "function" ? recordKindMeta(e) : kindMeta(e);
  const sm = statusMeta(e.status, isRedacted);
  const rawBody = isRedacted
    ? st("redactedBody")
    : String(e.body || e.snippet || st("noBodyText"));
  const payloadSplitIdx = !isRedacted ? rawBody.indexOf("\n## Payload\n") : -1;
  const mainBodyText = payloadSplitIdx >= 0 ? rawBody.slice(0, payloadSplitIdx).trim() : rawBody;
  const rawPayloadText = payloadSplitIdx >= 0 ? rawBody.slice(payloadSplitIdx + "\n## Payload\n".length).trim() : "";
  const isHtmlDoc = !isRedacted && looksLikeHtmlDoc(mainBodyText, e.sourceRef);

  const visibleEntries = getVisibleListEntries();
  const currentIdx = visibleEntries.findIndex((item) => item.id === e.id);
  const prevItem = currentIdx > 0 ? visibleEntries[currentIdx - 1] : null;
  const nextItem = currentIdx >= 0 && currentIdx < visibleEntries.length - 1 ? visibleEntries[currentIdx + 1] : null;

  const toolbar = document.createElement("div");
  toolbar.className = "reader-toolbar";

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "reader-back-btn";
  backBtn.dataset.ui = "reader-back";
  backBtn.title = st("backToList") + " (Esc)";
  backBtn.appendChild(ICONS.arrowLeft());
  const backLbl = document.createElement("span");
  backLbl.textContent = state.canvasSearch?.active
    ? st("canvasSearchBackLabel", String(state.canvasSearch?.q || "").trim())
    : (state.previousObject
      ? state.previousObject.ref
      : (state.actorActivity
        ? formatActorLabel({
            actorId: state.actorActivity.actorId,
            actorDisplayName: state.actorActivity.displayName,
          })
        : (e.realmPath || state.activeRealmPath || "/")));
  backBtn.appendChild(backLbl);
  backBtn.addEventListener("click", () => {
    closeReaderToList();
  });
  toolbar.appendChild(backBtn);

  const rightControls = document.createElement("div");
  rightControls.className = "reader-toolbar-right";

  if (canResolveProposalEntry(e)) {
    const resolveBtn = document.createElement("button");
    resolveBtn.type = "button";
    resolveBtn.className = "meru-btn reader-resolve-btn";
    resolveBtn.dataset.ui = "reader-resolve-proposal-btn";
    resolveBtn.title = st("readerResolveProposalTooltip");
    resolveBtn.appendChild(ICONS.kindDecision(14));
    const resolveLbl = document.createElement("span");
    resolveLbl.textContent = st("readerResolveProposal");
    resolveBtn.appendChild(resolveLbl);
    resolveBtn.addEventListener("click", () => {
      openWriteModal({
        realmPath: e.realmPath || state.activeRealmPath,
        kind: "decision",
        supersedes: [e.id],
        supersedesMeta: { id: e.id, title: String(e.title || e.id) },
        about: extractProposalAboutRefs(e, state.selectedObject?.ref || state.previousObject?.ref || null),
      });
    });
    rightControls.appendChild(resolveBtn);
  }

  const bodyWrap = document.createElement("div");
  bodyWrap.className = "reader-doc-body";

  function populateReaderBody(animate) {
    teardownStudioReader();
    bodyWrap.textContent = "";
    const parentCanvas = bodyWrap.closest(".reader-canvas");
    if (parentCanvas) parentCanvas.classList.remove("has-expanded-mermaid");
    bodyWrap.classList.remove("meru-panel-enter");
    if (animate) {
      void bodyWrap.offsetWidth;
      bodyWrap.classList.add("meru-panel-enter");
    }
    if (isRedacted) {
      const body = document.createElement("p");
      body.className = "inspector-body redacted";
      body.textContent = mainBodyText;
      bodyWrap.appendChild(body);
      return;
    }
    const effectiveView = (state.readerView === "html" && !isHtmlDoc) ? "md" : state.readerView;
    if (effectiveView === "raw") {
      const pre = document.createElement("pre");
      pre.className = "reader-raw-pre";
      pre.textContent = mainBodyText;
      bodyWrap.appendChild(pre);
    } else if (effectiveView === "html") {
      const htmlBox = document.createElement("div");
      htmlBox.className = "reader-html-box";
      bodyWrap.appendChild(htmlBox);
      const currentId = e.id;
      loadMarkdownTools().then((mod) => {
        if (state.openEntry?.id !== currentId || state.readerView !== "html") return;
        activeStudioHtmlPreview = mod.mountStaticHtmlPreview(htmlBox, mainBodyText, {
          notice: st("htmlNotice"),
          renderBtn: st("htmlRender"),
          hideBtn: st("htmlHide"),
        });
      }).catch(() => {
        const pre = document.createElement("pre");
        pre.className = "html-source-pre";
        pre.textContent = mainBodyText;
        htmlBox.appendChild(pre);
      });
    } else {
      const mdEl = document.createElement("meru-markdown");
      mdEl.className = "reader-markdown";
      mdEl.enableMermaid = true;
      mdEl.theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
      mdEl.labels = {
        mermaidDiagramView: st("mermaidDiagramView"),
        mermaidSourceView: st("mermaidSourceView"),
        mermaidExpand: st("mermaidExpand"),
        mermaidFit: st("mermaidFit"),
        mermaidCopy: st("mermaidCopy"),
        mermaidCopied: st("mermaidCopied"),
        mermaidTooLarge: st("mermaidTooLarge"),
        mermaidTooMany: st("mermaidTooMany"),
        mermaidRenderFailed: st("mermaidRenderFailed"),
        mermaidTimeout: st("mermaidTimeout"),
      };
      mdEl.source = mainBodyText;
      activeStudioMarkdownEl = mdEl;
      bodyWrap.appendChild(mdEl);
    }
  }

  if (!isRedacted) {
    const modeOptions = isHtmlDoc
      ? [
          { key: "html", label: st("html"), icon: ICONS.eye },
          { key: "md", label: st("md"), icon: ICONS.bookOpen },
          { key: "raw", label: st("raw"), icon: ICONS.code },
        ]
      : [
          { key: "md", label: st("md"), icon: ICONS.bookOpen },
          { key: "raw", label: st("raw"), icon: ICONS.code },
        ];
    const effectiveView = (state.readerView === "html" && !isHtmlDoc) ? "md" : state.readerView;
    const seg = createIconSwitch({
      uiId: "reader-view-switch",
      ariaLabel: st("readerViewMode"),
      variant: "toolbar",
      options: modeOptions,
      activeKey: effectiveView,
      datasetKey: "readerView",
      onChange: (mKey) => {
        state.readerView = mKey;
        syncUrlFromState(true);
        populateReaderBody(true);
      },
    });
    rightControls.appendChild(seg);
  }

  const navGroup = document.createElement("div");
  navGroup.className = "reader-nav-group";
  const prevBtn = makeIconBtn(ICONS.chevronUp(), st("prevEntry"), () => {
    if (prevItem) void openEntryInCenter(prevItem.id, { fromObject: Boolean(state.previousObject) });
  });
  prevBtn.dataset.ui = "reader-prev";
  prevBtn.disabled = !prevItem;
  const nextBtn = makeIconBtn(ICONS.chevronDown(), st("nextEntry"), () => {
    if (nextItem) void openEntryInCenter(nextItem.id, { fromObject: Boolean(state.previousObject) });
  });
  nextBtn.dataset.ui = "reader-next";
  nextBtn.disabled = !nextItem;
  navGroup.appendChild(prevBtn);
  navGroup.appendChild(nextBtn);
  rightControls.appendChild(navGroup);

  toolbar.appendChild(rightControls);
  main.appendChild(toolbar);

  const scroll = document.createElement("div");
  scroll.className = "reader-scroll";

  const canvas = document.createElement("article");
  canvas.className = "reader-canvas";
  canvas.dataset.entryId = e.id;
  canvas.addEventListener("meru-mermaid-expand-change", (ev) => {
    const expCount = Number(ev?.detail?.expandedCount || 0);
    canvas.classList.toggle("has-expanded-mermaid", expCount > 0);
  });

  if (state.readerRevalidatingError) {
    const errBox = document.createElement("div");
    errBox.className = "actor-error-box";
    errBox.dataset.ui = "reader-revalidation-error";
    errBox.setAttribute("role", "alert");
    const errMsg = document.createElement("span");
    errMsg.textContent = state.readerRevalidatingError;
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "small-btn";
    retryBtn.textContent = st("actorActivityRetry");
    retryBtn.addEventListener("click", () => {
      void revalidateOpenEntryOnWsChange(e.id);
    });
    errBox.appendChild(errMsg);
    errBox.appendChild(retryBtn);
    canvas.appendChild(errBox);
    scroll.appendChild(canvas);
    main.appendChild(scroll);
    return main;
  }

  const h1 = document.createElement("h1");
  h1.className = "reader-doc-title";
  h1.textContent = isRedacted ? st("redactedTitle") : String(e.title || st("kindEntry"));
  canvas.appendChild(h1);

  const submeta = document.createElement("div");
  submeta.className = "reader-doc-submeta";
  const kindTag = document.createElement("span");
  kindTag.className = "reader-kind-tag";
  kindTag.appendChild(km.icon(13));
  const kindLbl = document.createElement("span");
  kindLbl.textContent = km.label;
  kindTag.appendChild(kindLbl);
  submeta.appendChild(kindTag);

  if (sm.notable) {
    const stSpan = document.createElement("span");
    stSpan.className = "studio-entry-status status-" + sm.key;
    stSpan.textContent = sm.label;
    submeta.appendChild(stSpan);
  }
  const authorName = formatAuthorName(e);
  if (authorName) {
    const authSpan = document.createElement("span");
    authSpan.textContent = authorName;
    submeta.appendChild(authSpan);
  }
  const tsIso = e.occurredAt || e.createdAt;
  if (tsIso) {
    const tsSpan = document.createElement("time");
    tsSpan.setAttribute("datetime", String(tsIso));
    tsSpan.title = formatStamp(tsIso);
    tsSpan.textContent = formatRelativeTime(tsIso);
    submeta.appendChild(tsSpan);
  }
  const readerObjChips = !isRedacted ? getEntryObjectChips(e) : [];
  const linkedObjChipsCount = Array.isArray(e.objectRefs) ? e.objectRefs.length : 0;
  const isRuleOrThing = isRuleAsset(e) || e.kind === "thing";
  const canEditEntryObjects = !isRuleOrThing && isPulseRealmWritable(e.realmPath || state.activeRealmPath);
  if (!isRedacted && (readerObjChips.length > 0 || e.aboutExplicitNone || !isRuleOrThing)) {
    const chipsWrap = document.createElement("span");
    chipsWrap.className = "entry-object-chips reader-object-chips";
    chipsWrap.dataset.ui = "reader-object-chips";
    for (const chip of readerObjChips) {
      const canUnlinkChip = canEditEntryObjects && chip.linked;
      const chipItem = document.createElement("span");
      chipItem.className = "reader-object-chip-item" + (canUnlinkChip ? " is-editable" : "");
      chipItem.dataset.ui = "reader-object-chip-item";
      chipItem.dataset.objectRef = chip.ref;

      const chipBtn = document.createElement("button");
      chipBtn.type = "button";
      chipBtn.className = "entry-object-chip";
      chipBtn.dataset.ui = "entry-object-chip";
      chipBtn.dataset.objectRef = chip.ref;
      chipBtn.textContent = chip.label;
      chipBtn.title = chip.ref;
      chipBtn.addEventListener("click", () => {
        void selectObjectByRef(chip.ref, false);
      });
      chipItem.appendChild(chipBtn);

      if (canUnlinkChip) {
        const unlinkKey = e.id + "|" + chip.ref.toLowerCase();
        const unlinkBtn = document.createElement("button");
        unlinkBtn.type = "button";
        unlinkBtn.className = "reader-object-unlink-btn";
        unlinkBtn.dataset.ui = "reader-object-unlink";
        unlinkBtn.dataset.objectRef = chip.ref;
        unlinkBtn.disabled = Boolean(state.readerObjectMutatingRefs && state.readerObjectMutatingRefs.has(unlinkKey));
        const unlinkLabel = st("unlinkObjectAria", chip.ref);
        unlinkBtn.title = unlinkLabel;
        unlinkBtn.setAttribute("aria-label", unlinkLabel);
        unlinkBtn.appendChild(ICONS.close(11));
        unlinkBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void unlinkReaderEntryObject(e.id, chip.ref);
        });
        chipItem.appendChild(unlinkBtn);
      }

      chipsWrap.appendChild(chipItem);
    }

    if (linkedObjChipsCount === 0 && e.aboutExplicitNone === true) {
      const noneChip = document.createElement("span");
      noneChip.className = "reader-explicit-none-chip";
      noneChip.dataset.ui = "reader-explicit-none-chip";
      noneChip.textContent = st("explicitNoneChip");
      noneChip.title = st("explicitNoneChipTooltip");
      chipsWrap.appendChild(noneChip);
    }

    if (!isRuleOrThing) {
      const addBtn = document.createElement("button");
      addBtn.type = "button";
      addBtn.className = "reader-object-add-btn" + (canEditEntryObjects ? "" : " is-readonly");
      addBtn.dataset.ui = "reader-object-add-btn";
      if (!canEditEntryObjects) addBtn.dataset.readonlyCopy = "true";
      const addLabel = canEditEntryObjects
        ? st("editEntryObjectsTooltip")
        : st("copyEntryObjectCliTooltip");
      addBtn.title = addLabel;
      addBtn.setAttribute("aria-label", addLabel);
      addBtn.setAttribute("aria-haspopup", "dialog");
      addBtn.appendChild(ICONS.plus(12));
      addBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (state.popover && state.popover.kind === "reader-object-picker" && state.popover.entryId === e.id) {
          closePopover();
          return;
        }
        state.popover = {
          kind: "reader-object-picker",
          entryId: e.id,
          canEdit: canEditEntryObjects,
          anchorRect: rectOf(addBtn),
          placement: "below",
          filterQuery: "",
          syncPopover: null,
        };
        renderPopoverLayer();
        requestAnimationFrame(() => {
          const inp = document.querySelector('[data-ui="reader-object-picker-filter"]');
          if (inp && typeof inp.focus === "function") inp.focus();
        });
      });
      chipsWrap.appendChild(addBtn);
    }
    submeta.appendChild(chipsWrap);
  }
  canvas.appendChild(submeta);

  if (state.readerObjectError && state.readerObjectError.entryId === e.id) {
    const errStrip = document.createElement("div");
    errStrip.className = "triage-item-error reader-object-error";
    errStrip.dataset.ui = "reader-object-error";
    errStrip.setAttribute("role", "alert");
    const msgSpan = document.createElement("span");
    msgSpan.textContent = state.readerObjectError.message || st("linkFailed");
    errStrip.appendChild(msgSpan);
    if (state.readerObjectError.cliCommand) {
      const cmdCode = document.createElement("code");
      cmdCode.className = "triage-item-cli";
      cmdCode.textContent = state.readerObjectError.cliCommand;
      errStrip.appendChild(cmdCode);
      errStrip.appendChild(makeIconBtn(ICONS.copy(), st("copyCmd"), () => copyText(state.readerObjectError.cliCommand)));
    }
    canvas.appendChild(errStrip);
  }

  populateReaderBody(false);
  canvas.appendChild(bodyWrap);

  if (!isRedacted && typeof buildAttachmentStrip === "function") {
    const attStrip = buildAttachmentStrip(e, "reader");
    if (attStrip) canvas.appendChild(attStrip);
  }

  if (rawPayloadText) {
    const det = document.createElement("details");
    det.className = "payload-details";
    const sum = document.createElement("summary");
    sum.textContent = st("payload");
    const pre = document.createElement("pre");
    pre.className = "payload-pre";
    pre.textContent = rawPayloadText.replace(/^```json\n?|\n?```$/g, "");
    det.appendChild(sum);
    det.appendChild(pre);
    canvas.appendChild(det);
  }

  scroll.appendChild(canvas);
  main.appendChild(scroll);
  return main;
}

/* ==================== Center Object Page (v0.7.0) ==================== */

function peerMatchesObjectCard(peer, card) {
  if (!peer || !card) return false;
  const keyLower = (String(card.kind || "") + ":" + String(card.name || "")).toLowerCase();
  const refLower = String(card.ref || "").toLowerCase();
  const keysMatch = Array.isArray(peer.keys) && peer.keys.some((k) => {
    const kl = String(k).toLowerCase();
    return kl === keyLower || kl === refLower;
  });
  if (keysMatch) return true;
  const focusMatch = Array.isArray(peer.focus) && peer.focus.some((f) => {
    const fl = String(f).toLowerCase();
    return fl === keyLower || fl === refLower;
  });
  if (focusMatch) return true;
  const cursorRefLower = String(peer.cursor?.targetRef || "").toLowerCase();
  return Boolean(cursorRefLower && (cursorRefLower === keyLower || cursorRefLower === refLower));
}

function reconcileSelectedObjectActivePeers(sourceById) {
  if (!Array.isArray(state.selectedObjectActivePeers) || state.selectedObjectActivePeers.length === 0) {
    return false;
  }
  let byId = sourceById;
  if (!byId) {
    byId = new Map();
    for (const p of state.pulses || []) {
      if (p && p.sessionId) byId.set(p.sessionId, p);
    }
  }
  const card = state.selectedObject;
  const next = [];
  let changed = false;
  for (const existing of state.selectedObjectActivePeers) {
    if (!existing || !existing.sessionId) {
      changed = true;
      continue;
    }
    const latest = byId.get(existing.sessionId);
    if (!latest || !latest.active) {
      changed = true;
      continue;
    }
    const latestKeySet = new Set(
      Array.isArray(latest.keys) ? latest.keys.map((k) => String(k).toLowerCase()) : [],
    );
    const retainedMatchedKeys = Array.isArray(existing.matchedKeys)
      ? existing.matchedKeys.filter((k) => latestKeySet.has(String(k).toLowerCase()))
      : [];
    const stillMatches =
      retainedMatchedKeys.length > 0 ||
      (card ? peerMatchesObjectCard(latest, card) : true);
    if (!stillMatches) {
      changed = true;
      continue;
    }
    const merged = retainedMatchedKeys.length > 0
      ? { ...latest, matchedKeys: retainedMatchedKeys }
      : latest;
    if (
      latest !== existing ||
      (Array.isArray(existing.matchedKeys) && retainedMatchedKeys.length !== existing.matchedKeys.length)
    ) {
      changed = true;
    }
    next.push(merged);
  }
  if (changed) {
    state.selectedObjectActivePeers = next;
  }
  return changed;
}

function getObjectActivePeers(card) {
  if ((state.pulseAppliedRefreshSeq || 0) < (state.pumpPulseRefreshSeq || 0)) {
    // A WS pulse_refresh revocation arrived and its follow-up GET /v1/pulse has not landed yet:
    // fail closed across BOTH selectedObjectActivePeers and pre-revocation state.pulses so a
    // slow /v1/show response can never flash a revoked peer before the fresh pulse list applies.
    return [];
  }
  const bySession = new Map();
  for (const p of state.selectedObjectActivePeers || []) {
    if (p && p.active !== false && p.sessionId && p.sessionId !== state.selfPulseSessionId) {
      bySession.set(p.sessionId, p);
    }
  }
  for (const p of state.pulses || []) {
    if (!p || !p.active || !p.sessionId || p.sessionId === state.selfPulseSessionId) continue;
    if (peerMatchesObjectCard(p, card) && !bySession.has(p.sessionId)) {
      bySession.set(p.sessionId, p);
    }
  }
  return Array.from(bySession.values());
}

function buildObjectSignalBarEl(card, opts = {}) {
  if (!card) return null;
  const rules = Array.isArray(card.rules) ? card.rules : [];
  const cardMatchesState = Boolean(state.selectedObject && state.selectedObject.ref === card.ref);
  const stats = card.governanceStats || (cardMatchesState ? state.objectGovernanceStats : null) || null;
  const methodologies = Array.isArray(card.methodologies)
    ? card.methodologies
    : (Array.isArray(card.applicableGuidance?.methodologies)
      ? card.applicableGuidance.methodologies
      : (cardMatchesState && Array.isArray(state.objectMethodologies) ? state.objectMethodologies : []));
  const bindingCount = typeof stats?.bindingCount === "number" ? stats.bindingCount : rules.length;
  const methodologyCount = typeof stats?.methodologyCount === "number" ? stats.methodologyCount : methodologies.length;
  const pendingProposalsCount = typeof stats?.pendingProposalsCount === "number" ? stats.pendingProposalsCount : 0;
  const staleProposalsCount = typeof stats?.staleProposalsCount === "number" ? stats.staleProposalsCount : 0;
  const overBudget = Boolean(stats?.overBudget);
  const warnings = Array.isArray(stats?.warnings) ? stats.warnings : [];
  const hasGovernance =
    bindingCount > 0 ||
    methodologyCount > 0 ||
    pendingProposalsCount > 0 ||
    overBudget ||
    rules.length > 0 ||
    methodologies.length > 0;
  const objectPeers = getObjectActivePeers(card);
  const mentionsCount = typeof card.unfiledMentionsCount === "number" ? card.unfiledMentionsCount : 0;
  if (!hasGovernance && objectPeers.length === 0 && mentionsCount === 0) {
    return null;
  }

  const signalBar = document.createElement("div");
  signalBar.className = "object-signal-bar";
  signalBar.dataset.ui = "object-signal-bar";
  signalBar.setAttribute("role", "toolbar");

  if (hasGovernance) {
    const warnSep = state.lang === "zh-CN" ? "；" : "; ";
    const summaryParts = [
      st("governanceBinding", fmtNum(bindingCount)),
      st("governanceMethodology", fmtNum(methodologyCount)),
    ];
    if (pendingProposalsCount > 0) {
      summaryParts.push(
        staleProposalsCount > 0
          ? st("governancePendingStale", fmtNum(pendingProposalsCount), fmtNum(staleProposalsCount))
          : st("governancePending", fmtNum(pendingProposalsCount)),
      );
    }
    const getGovTitle = (expanded) => {
      if (overBudget && warnings.length > 0) return warnings.join(warnSep);
      return expanded ? st("governanceBannerCollapse") : st("governanceBannerExpand");
    };

    const rulesBtn = document.createElement("button");
    rulesBtn.type = "button";
    rulesBtn.className = "signal-pill governance-inventory-pill"
      + (state.objectRulesExpanded ? " active" : "")
      + (overBudget ? " is-over-budget" : "");
    rulesBtn.dataset.ui = "signal-rules-btn";
    rulesBtn.dataset.governanceBar = "object";
    rulesBtn.dataset.overBudget = overBudget ? "true" : "false";
    rulesBtn.setAttribute("aria-expanded", String(Boolean(state.objectRulesExpanded)));
    rulesBtn.title = getGovTitle(Boolean(state.objectRulesExpanded));
    rulesBtn.appendChild(overBudget ? ICONS.alertTriangle(14) : ICONS.kindRule(14));
    const summaryEl = document.createElement("span");
    summaryEl.className = "signal-pill-label governance-inventory-summary";
    summaryEl.dataset.ui = "governance-inventory-summary";
    summaryEl.textContent = summaryParts.join(" · ");
    rulesBtn.appendChild(summaryEl);
    const chev = document.createElement("span");
    chev.className = "signal-pill-chev";
    chev.appendChild(state.objectRulesExpanded ? ICONS.chevronDown() : ICONS.chevronRight());
    rulesBtn.appendChild(chev);
    rulesBtn.addEventListener("click", () => {
      state.objectRulesExpanded = !state.objectRulesExpanded;
      const expanded = Boolean(state.objectRulesExpanded);
      rulesBtn.classList.toggle("active", expanded);
      rulesBtn.setAttribute("aria-expanded", String(expanded));
      rulesBtn.title = getGovTitle(expanded);
      clearEl(chev);
      chev.appendChild(expanded ? ICONS.chevronDown() : ICONS.chevronRight());
      if (opts && typeof opts.onToggleRules === "function") {
        opts.onToggleRules(expanded);
        return;
      }
      const rulesHost =
        typeof document !== "undefined" && typeof document.querySelector === "function"
          ? document.querySelector('[data-ui="object-rules-host"]')
          : null;
      if (rulesHost && typeof rulesHost._syncRulesPanel === "function") {
        rulesHost._syncRulesPanel(expanded);
      } else if (typeof render === "function") {
        render();
      }
    });
    signalBar.appendChild(rulesBtn);
  }

  if (objectPeers.length > 0) {
    const peersBtn = document.createElement("button");
    peersBtn.type = "button";
    peersBtn.className = "signal-pill signal-live" + (state.objectPeersExpanded ? " active" : "");
    peersBtn.dataset.ui = "signal-peers-btn";
    peersBtn.setAttribute("aria-expanded", String(state.objectPeersExpanded));
    peersBtn.appendChild(ICONS.users());
    const lbl = document.createElement("span");
    lbl.className = "signal-pill-label";
    lbl.textContent = st("signalPeers");
    peersBtn.appendChild(lbl);
    const cnt = document.createElement("span");
    cnt.className = "signal-pill-count";
    cnt.textContent = fmtNum(objectPeers.length);
    peersBtn.appendChild(cnt);
    peersBtn.addEventListener("click", () => {
      state.objectPeersExpanded = !state.objectPeersExpanded;
      render();
    });
    signalBar.appendChild(peersBtn);
  }

  if (mentionsCount > 0) {
    const mentionsBtn = document.createElement("button");
    mentionsBtn.type = "button";
    mentionsBtn.className = "signal-pill" + (state.objectMentionsExpanded ? " active" : "");
    mentionsBtn.dataset.ui = "signal-mentions-btn";
    mentionsBtn.setAttribute("aria-expanded", String(state.objectMentionsExpanded));
    mentionsBtn.title = card.unfiledMentionsApproximate
      ? st("mentionsApproxTooltip")
      : st("mentionsTooltip");
    mentionsBtn.appendChild(ICONS.mentions(14));
    const lbl = document.createElement("span");
    lbl.className = "signal-pill-label";
    lbl.textContent = st("signalMentions");
    mentionsBtn.appendChild(lbl);
    const cnt = document.createElement("span");
    cnt.className = "signal-pill-count";
    cnt.dataset.ui = "signal-mentions-count";
    cnt.textContent = fmtNum(mentionsCount) + (card.unfiledMentionsApproximate ? "+" : "");
    mentionsBtn.appendChild(cnt);
    const chev = document.createElement("span");
    chev.className = "signal-pill-chev";
    chev.appendChild(state.objectMentionsExpanded ? ICONS.chevronDown() : ICONS.chevronRight());
    mentionsBtn.appendChild(chev);
    mentionsBtn.addEventListener("click", () => {
      state.objectMentionsExpanded = !state.objectMentionsExpanded;
      if (state.objectMentionsExpanded) {
        void loadObjectMentions(card.ref);
      } else {
        render();
      }
    });
    signalBar.appendChild(mentionsBtn);
  }

  return signalBar;
}

function buildObjectPeersPanelEl(card) {
  if (!card || !state.objectPeersExpanded) return null;
  const objectPeers = getObjectActivePeers(card);
  if (objectPeers.length === 0) return null;

  const peersPanel = document.createElement("div");
  peersPanel.className = "object-peers-panel";
  peersPanel.dataset.ui = "object-peers-panel";
  const groupsByActor = new Map(groupPulsesByActor(state.pulses).map((g) => [g.actorId, g]));
  for (const peer of objectPeers) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "peer-chip";
    const dot = document.createElement("span");
    dot.className = sessionDotClass(peer);
    dot.title = sessionDotTitle(peer);
    const who = document.createElement("span");
    who.className = "peer-chip-who";
    const peerLabel = formatActorLabel(peer);
    who.textContent = peer.clientHint ? (peerLabel + " · " + peer.clientHint) : peerLabel;
    if (peerLabel !== peer.actorId) {
      who.title = peerLabel + " (@" + peer.actorId + ")";
    }
    chip.appendChild(dot);
    chip.appendChild(who);
    const summary = peer.note || sessionActivityText(peer) || "";
    if (summary) {
      const ctx = document.createElement("span");
      ctx.className = "peer-chip-ctx";
      ctx.textContent = summary;
      chip.appendChild(ctx);
    }
    const age = document.createElement("span");
    age.className = "peer-chip-age";
    age.textContent = formatCompactActionTime(getSessionActionTimestamp(peer)) || (peer.online ? st("nowTag") : formatPulseAge(peer.ageSeconds));
    chip.appendChild(age);
    chip.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const group = groupsByActor.get(peer.actorId) || {
        actorId: peer.actorId,
        actorDisplayName: peer.actorDisplayName || null,
        actorKind: peer.actorKind,
        online: peer.online,
        active: peer.active,
        sessions: [peer],
      };
      state.popover = {
        kind: "member-card",
        anchorRect: rectOf(chip),
        placement: "below",
        group,
        pulse: peer,
        singleSession: true,
      };
      renderPopoverLayer();
    });
    peersPanel.appendChild(chip);
  }
  return peersPanel;
}

function buildObjectBriefSummaryRow(item, kindFallback) {
  const km = typeof recordKindMeta === "function"
    ? recordKindMeta(item, kindFallback)
    : kindMeta(item && (item.kind || item.guidanceKind) ? item : kindFallback);
  const row = document.createElement("button");
  row.type = "button";
  row.className = "object-brief-row";
  row.dataset.ui = "object-brief-row";
  row.dataset.entryId = item.id;

  const iconWrap = document.createElement("span");
  iconWrap.className = "studio-entry-icon kind-" + km.key;
  iconWrap.appendChild(km.icon(14));
  row.appendChild(iconWrap);

  const titleText = String(item.title || item.id);
  const title = document.createElement("span");
  title.className = "object-brief-row-title";
  title.textContent = titleText;
  row.appendChild(title);

  const isItemRedacted = Boolean(item.redactedAt) || item.status === "retracted";
  if (!isItemRedacted && typeof buildAttachmentCountBadge === "function") {
    const attBadge = buildAttachmentCountBadge(item.attachmentCount);
    if (attBadge) row.appendChild(attBadge);
  }

  const metaParts = [];
  const tsIso = item.occurredAt || item.createdAt;
  if (tsIso) metaParts.push(formatRelativeTime(tsIso));
  if (item.realmPath) metaParts.push(item.realmPath);
  if (metaParts.length > 0) {
    const meta = document.createElement("span");
    meta.className = "object-brief-row-meta";
    meta.textContent = metaParts.join(" · ");
    row.appendChild(meta);
  }

  const snippet = String(item.snippet || "").replace(/\s+/g, " ").trim();
  row.title = snippet && snippet !== titleText.trim()
    ? (titleText + " — " + snippet)
    : titleText;

  row.addEventListener("click", () => {
    void openEntryInCenter(item.id, { fromObject: true });
  });
  return row;
}

function buildObjectPage() {
  teardownObjectNarrativeMarkdown();
  const card = state.selectedObject;
  const main = document.createElement("main");
  main.className = "workspace-col object-page-col";
  main.dataset.ui = "center-object-page";
  main.dataset.objectRef = card.ref || "";

  const navProg = document.createElement("div");
  navProg.className = "workspace-nav-progress" + (state.navProgressActive ? " is-loading" : "");
  navProg.dataset.ui = "workspace-nav-progress";
  navProg.setAttribute("aria-hidden", "true");
  main.appendChild(navProg);

  const scroll = document.createElement("div");
  scroll.className = "workspace-scroll object-page-scroll";

  const canvas = document.createElement("div");
  canvas.className = "object-page-canvas";

  // 1. Header: Breadcrumb (/<realm> › <kind> › <name>) + Title + State Badge + Inspector Toggle
  const header = document.createElement("header");
  header.className = "object-page-header";
  header.dataset.ui = "object-page-header";

  const headTop = document.createElement("div");
  headTop.className = "object-page-head-top";

  const crumbNav = document.createElement("nav");
  crumbNav.className = "object-breadcrumb";
  crumbNav.setAttribute("aria-label", "Breadcrumb");

  const realmLinkPath = card.realmPath || state.activeRealmPath || "/";
  const realmBtn = document.createElement("button");
  realmBtn.type = "button";
  realmBtn.className = "object-crumb-btn";
  realmBtn.dataset.ui = "object-crumb-realm";
  realmBtn.textContent = realmLinkPath;
  realmBtn.addEventListener("click", () => {
    void selectRealm(realmLinkPath, "entries", { navKind: "reader-exit" });
  });
  crumbNav.appendChild(realmBtn);

  const sep1 = document.createElement("span");
  sep1.className = "object-crumb-sep";
  sep1.setAttribute("aria-hidden", "true");
  sep1.textContent = "›";
  crumbNav.appendChild(sep1);

  const kindCrumb = document.createElement("span");
  kindCrumb.className = "object-crumb-kind";
  kindCrumb.textContent = objectKindLabel(card.kind);
  if (card.kind) kindCrumb.title = String(card.kind);
  crumbNav.appendChild(kindCrumb);

  const sep2 = document.createElement("span");
  sep2.className = "object-crumb-sep";
  sep2.setAttribute("aria-hidden", "true");
  sep2.textContent = "›";
  crumbNav.appendChild(sep2);

  const nameCrumb = document.createElement("span");
  nameCrumb.className = "object-crumb-name";
  nameCrumb.textContent = String(card.name || card.ref);
  crumbNav.appendChild(nameCrumb);

  headTop.appendChild(crumbNav);

  const objInspectorBtn = makeIconBtn(
    ICONS.panelRight(),
    state.inspectorOpen ? st("hideInspectorTooltip") : st("showInspectorTooltip"),
    () => {
      state.inspectorOpen = !state.inspectorOpen;
      state.inspectorPinned = state.inspectorOpen;
      render();
    },
    state.inspectorOpen ? "active" : "",
  );
  objInspectorBtn.dataset.ui = "object-inspector-toggle";
  headTop.appendChild(objInspectorBtn);
  header.appendChild(headTop);

  const titleRow = document.createElement("div");
  titleRow.className = "object-page-title-row";

  const titleIcon = document.createElement("span");
  titleIcon.className = "object-page-kind-icon";
  titleIcon.dataset.ui = "object-page-kind-icon";
  titleIcon.title = objectKindLabel(card.kind) + (card.kind ? (" (" + card.kind + ")") : "");
  titleIcon.appendChild(iconForObjectKind(card.kind, 20));
  titleRow.appendChild(titleIcon);

  const h1 = document.createElement("h1");
  h1.className = "object-page-title";
  h1.dataset.ui = "object-page-title";
  h1.textContent = String(card.name || card.ref);
  titleRow.appendChild(h1);

  if (card.object?.state && card.object.state !== "active") {
    const stBadge = document.createElement("span");
    stBadge.className = "object-state-badge state-" + String(card.object.state);
    stBadge.dataset.ui = "object-state-badge";
    stBadge.textContent = String(card.object.stateLabel || objectStateLabel(card.object.state));
    titleRow.appendChild(stBadge);
  }
  header.appendChild(titleRow);

  const objScope = card.object?.scope ? String(card.object.scope).trim() : "";
  if (objScope) {
    const scopeP = document.createElement("p");
    scopeP.className = "object-page-scope";
    scopeP.dataset.ui = "object-page-scope";
    scopeP.textContent = objScope;
    header.appendChild(scopeP);
  }
  canvas.appendChild(header);

  // 2. Single-Row Linear SVG Signal Bar (V5: zero count-0 items, V6: zero inventory numbers, V7: exact untruncated rules)
  const rules = Array.isArray(card.rules) ? card.rules : [];
  const objStats = card.governanceStats || state.objectGovernanceStats || null;
  const objMethodologies = Array.isArray(card.methodologies)
    ? card.methodologies
    : (Array.isArray(card.applicableGuidance?.methodologies)
      ? card.applicableGuidance.methodologies
      : (Array.isArray(state.objectMethodologies) ? state.objectMethodologies : []));
  const objDigest = card.applicableGuidance?.digest || null;
  const objBindingCount = typeof objStats?.bindingCount === "number" ? objStats.bindingCount : rules.length;
  const objMethodologyCount = typeof objStats?.methodologyCount === "number" ? objStats.methodologyCount : objMethodologies.length;
  const objOverBudget = Boolean(objStats?.overBudget);
  const hasAnyObjGovernance =
    rules.length > 0 ||
    objMethodologies.length > 0 ||
    objBindingCount > 0 ||
    objMethodologyCount > 0 ||
    (typeof objStats?.pendingProposalsCount === "number" && objStats.pendingProposalsCount > 0) ||
    objOverBudget;
  const proposalSummary = card.recentProposals || card.pendingDecisions || {};
  const recentProposalItems = Array.isArray(proposalSummary.items) ? proposalSummary.items : [];
  const recentProposalTotal = typeof proposalSummary.totalCount === "number"
    ? proposalSummary.totalCount
    : recentProposalItems.length;
  const olderProposalCount = typeof proposalSummary.olderCount === "number"
    ? proposalSummary.olderCount
    : 0;
  const proposalWindowDays = typeof proposalSummary.windowDays === "number" && proposalSummary.windowDays > 0
    ? proposalSummary.windowDays
    : 30;
  const activeDecItems = Array.isArray(card.activeDecisions?.items) ? card.activeDecisions.items : [];
  const activeDecTotal = typeof card.activeDecisions?.totalCount === "number"
    ? card.activeDecisions.totalCount
    : activeDecItems.length;
  const objectPeers = getObjectActivePeers(card);
  const mentionsCount = typeof card.unfiledMentionsCount === "number" ? card.unfiledMentionsCount : 0;

  // Expandable Untruncated Rules & Methodologies Drawer host (in-place toggle, zero full render)
  const objectRulesHost = document.createElement("div");
  objectRulesHost.dataset.ui = "object-rules-host";

  const renderObjectGovernanceBody = (panelHost, activeTab) => {
    clearEl(panelHost);
    if (activeTab === "methodology") {
      if (objMethodologies.length === 0) {
        const emptyEl = document.createElement("div");
        emptyEl.className = "governance-empty-hint";
        emptyEl.dataset.ui = "governance-methodology-empty";
        emptyEl.textContent = st("methodologyEmpty");
        panelHost.appendChild(emptyEl);
        return;
      }
      const mList = document.createElement("div");
      mList.className = "object-rules-group-list governance-methodology-list";
      for (const m of objMethodologies) {
        const row = document.createElement("button");
        row.type = "button";
        row.className = "rule-row compact methodology-row";
        row.dataset.ui = "methodology-row";
        row.dataset.methodologyId = m.id;
        row.title = st("methodologyOpenHint");

        const ico = document.createElement("span");
        ico.className = "methodology-row-icon";
        ico.appendChild(ICONS.kindMethodology(14));

        const title = document.createElement("span");
        title.className = "rule-title";
        title.textContent = String(m.title || m.id);

        const src = document.createElement("span");
        src.className = "origin-tag";
        src.textContent = String(m.sourceRef || m.realmPath || "");

        row.appendChild(ico);
        row.appendChild(title);
        row.appendChild(src);
        row.addEventListener("click", () => {
          void openEntryInCenter(m.id, { fromObject: true });
        });
        mList.appendChild(row);
      }
      panelHost.appendChild(mList);
      return;
    }

    const groups = [
      { key: "realm", label: st("ruleGroupWall"), tooltip: st("ruleGroupWallTooltip"), items: rules.filter((r) => (r.scopeSource || r.source || "realm") === "realm") },
      { key: "object", label: st("ruleGroupObject"), tooltip: st("ruleGroupObjectTooltip"), items: rules.filter((r) => (r.scopeSource || r.source) === "object") },
      { key: "with", label: st("ruleGroupWith"), tooltip: st("ruleGroupWithTooltip"), items: rules.filter((r) => (r.scopeSource || r.source) === "with") },
    ];
    let ruleIdx = 0;
    let renderedAnyGroup = false;
    for (const grp of groups) {
      if (grp.items.length === 0) continue;
      renderedAnyGroup = true;
      const gWrap = document.createElement("div");
      gWrap.className = "object-rules-group";
      gWrap.dataset.ruleGroup = grp.key;

      const gHead = document.createElement("div");
      gHead.className = "object-rules-group-head";
      gHead.textContent = grp.label + " (" + grp.items.length + ")";
      if (grp.tooltip) {
        gHead.title = grp.tooltip;
      }
      gWrap.appendChild(gHead);

      const gList = document.createElement("div");
      gList.className = "object-rules-group-list";
      for (const rule of grp.items) {
        ruleIdx += 1;
        const row = document.createElement("button");
        row.type = "button";
        row.className = "rule-row compact";
        row.dataset.ruleId = rule.id;

        const num = document.createElement("span");
        num.className = "rule-idx";
        num.textContent = String(ruleIdx);

        const title = document.createElement("span");
        title.className = "rule-title";
        title.textContent = rule.title;

        const src = document.createElement("span");
        src.className = "origin-tag";
        src.textContent = rule.sourceRef || rule.realmPath || "";

        row.appendChild(num);
        row.appendChild(title);
        row.appendChild(src);
        row.addEventListener("click", () => {
          void openEntryInCenter(rule.id, { fromObject: true });
        });
        gList.appendChild(row);
      }
      gWrap.appendChild(gList);
      panelHost.appendChild(gWrap);
    }
    if (!renderedAnyGroup) {
      const emptyEl = document.createElement("div");
      emptyEl.className = "governance-empty-hint";
      emptyEl.dataset.ui = "governance-binding-empty";
      emptyEl.textContent = st("bindingRulesEmpty");
      panelHost.appendChild(emptyEl);
    }
  };

  const renderObjectRulesPanel = (animateOpen = false) => {
    clearEl(objectRulesHost);
    if (!state.objectRulesExpanded || !hasAnyObjGovernance) {
      objectRulesHost.hidden = true;
      return;
    }
    objectRulesHost.hidden = false;
    const rulesPanel = document.createElement("section");
    rulesPanel.className = "object-rules-panel"
      + (animateOpen ? " meru-panel-enter" : "")
      + (objOverBudget ? " is-over-budget" : "");
    rulesPanel.dataset.ui = "object-rules-panel";

    const tabsBar = document.createElement("div");
    tabsBar.className = "governance-tabs-bar";

    const seg = document.createElement("div");
    seg.className = "governance-tabs";
    seg.dataset.ui = "governance-tabs";
    seg.setAttribute("role", "tablist");
    seg.setAttribute("aria-label", st("governanceTabsLabel"));

    const currentTab = state.objectGuidanceTab === "methodology" ? "methodology" : "binding";
    const panelHost = document.createElement("div");
    panelHost.className = "governance-tab-panel";
    panelHost.dataset.ui = "governance-tab-panel";
    panelHost.setAttribute("role", "tabpanel");

    const tabButtons = [];
    for (const spec of [
      { key: "binding", label: st("bindingRulesTab") + " (" + fmtNum(objBindingCount) + ")" },
      { key: "methodology", label: st("methodologiesTab") + " (" + fmtNum(objMethodologyCount) + ")" },
    ]) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "governance-tab-btn" + (currentTab === spec.key ? " active" : "");
      btn.dataset.tab = spec.key;
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(currentTab === spec.key));
      btn.textContent = spec.label;
      btn.addEventListener("click", () => {
        if (state.objectGuidanceTab === spec.key) return;
        state.objectGuidanceTab = spec.key;
        for (const tb of tabButtons) {
          const isAct = tb.dataset.tab === spec.key;
          tb.classList.toggle("active", isAct);
          tb.setAttribute("aria-selected", String(isAct));
        }
        renderObjectGovernanceBody(panelHost, spec.key);
      });
      tabButtons.push(btn);
      seg.appendChild(btn);
    }
    tabsBar.appendChild(seg);

    if (objDigest) {
      const digChip = document.createElement("span");
      digChip.className = "governance-digest-chip is-visible";
      digChip.dataset.ui = "governance-digest";
      digChip.dataset.digest = objDigest;
      digChip.title = st("governanceDigestLabel") + ": " + objDigest;
      digChip.textContent = objDigest.length > 15 ? objDigest.slice(0, 15) : objDigest;
      tabsBar.appendChild(digChip);
    }

    rulesPanel.appendChild(tabsBar);
    renderObjectGovernanceBody(panelHost, currentTab);
    rulesPanel.appendChild(panelHost);
    objectRulesHost.appendChild(rulesPanel);
  };
  objectRulesHost._syncRulesPanel = renderObjectRulesPanel;

  const signalHost = document.createElement("div");
  signalHost.dataset.ui = "object-signal-bar-host";
  const signalBarEl = typeof buildObjectSignalBarEl === "function"
    ? buildObjectSignalBarEl(card, { onToggleRules: renderObjectRulesPanel })
    : null;
  if (signalBarEl) {
    signalHost.appendChild(signalBarEl);
  } else {
    signalHost.hidden = true;
  }
  canvas.appendChild(signalHost);

  renderObjectRulesPanel(false);
  canvas.appendChild(objectRulesHost);

  // Expandable Active Peers Drawer (hosted for live in-place pulse_refresh updates)
  const objectPeersHost = document.createElement("div");
  objectPeersHost.dataset.ui = "object-peers-host";
  const peersPanelEl = typeof buildObjectPeersPanelEl === "function"
    ? buildObjectPeersPanelEl(card)
    : null;
  if (peersPanelEl) {
    objectPeersHost.appendChild(peersPanelEl);
  } else {
    objectPeersHost.hidden = true;
  }
  canvas.appendChild(objectPeersHost);

  // Expandable Unfiled Mentions Panel (GET /v1/ls?ref=<objectRef>&mode=mentions + 1-click link)
  if (state.objectMentionsExpanded) {
    const mentionsPanel = document.createElement("section");
    mentionsPanel.className = "object-mentions-panel";
    mentionsPanel.dataset.ui = "object-mentions-panel";

    const skippedAliases = state.objectMentionsSkippedAliases.length > 0
      ? state.objectMentionsSkippedAliases
      : (Array.isArray(card.skippedGenericAliases) ? card.skippedGenericAliases : []);
    if (skippedAliases.length > 0) {
      const skipNotice = document.createElement("div");
      skipNotice.className = "mentions-notice";
      skipNotice.dataset.ui = "mentions-skipped-aliases";
      skipNotice.textContent = st("mentionsSkippedNotice", skippedAliases.join(", "));
      mentionsPanel.appendChild(skipNotice);
    }
    if (state.objectMentionsApproximate || card.unfiledMentionsApproximate) {
      const approxNotice = document.createElement("div");
      approxNotice.className = "mentions-notice";
      approxNotice.dataset.ui = "mentions-approx-notice";
      approxNotice.textContent = st("mentionsApproxNotice");
      mentionsPanel.appendChild(approxNotice);
    }

    if (state.objectMentionsLoading) {
      const loadingEl = document.createElement("div");
      loadingEl.className = "mentions-empty";
      loadingEl.textContent = st("mentionsLoading");
      mentionsPanel.appendChild(loadingEl);
    } else if (state.objectMentionsItems.length === 0) {
      const emptyEl = document.createElement("div");
      emptyEl.className = "mentions-empty";
      emptyEl.textContent = st("mentionsEmpty");
      mentionsPanel.appendChild(emptyEl);
    } else {
      const mList = document.createElement("div");
      mList.className = "object-mentions-list";
      for (const item of state.objectMentionsItems) {
        const km = typeof recordKindMeta === "function" ? recordKindMeta(item) : kindMeta(item);
        const itemSt = state.objectMentionsItemStatus.get(item.id) || null;

        const row = document.createElement("div");
        row.className = "object-mention-row";
        row.dataset.ui = "object-mention-row";
        row.dataset.entryId = item.id;

        const top = document.createElement("div");
        top.className = "object-mention-top";

        const mainBtn = document.createElement("button");
        mainBtn.type = "button";
        mainBtn.className = "object-mention-main";
        const iconWrap = document.createElement("span");
        iconWrap.className = "studio-entry-icon kind-" + km.key;
        iconWrap.appendChild(km.icon(14));
        mainBtn.appendChild(iconWrap);

        const textWrap = document.createElement("div");
        textWrap.className = "object-mention-text";
        const tEl = document.createElement("div");
        tEl.className = "object-mention-title";
        tEl.textContent = String(item.title || item.id);
        textWrap.appendChild(tEl);

        const snip = String(item.snippet || "").replace(/\s+/g, " ").trim();
        if (snip && snip !== String(item.title || "").trim()) {
          const snEl = document.createElement("div");
          snEl.className = "object-mention-snippet";
          snEl.textContent = snip;
          textWrap.appendChild(snEl);
        }

        const metaEl = document.createElement("div");
        metaEl.className = "object-mention-meta";
        metaEl.textContent = [
          km.label,
          item.authorId ? ("@" + item.authorId) : "",
          formatRelativeTime(item.occurredAt || item.createdAt),
          item.realmPath || "",
        ].filter(Boolean).join(" · ");
        textWrap.appendChild(metaEl);

        mainBtn.appendChild(textWrap);
        mainBtn.addEventListener("click", () => {
          void openEntryInCenter(item.id, { fromObject: true });
        });
        top.appendChild(mainBtn);

        const linkBtn = document.createElement("button");
        linkBtn.type = "button";
        linkBtn.className = "small-btn mention-link-btn";
        linkBtn.dataset.ui = "mention-link-btn";
        linkBtn.dataset.entryId = item.id;
        linkBtn.disabled = itemSt?.status === "linking";
        linkBtn.appendChild(ICONS.link());
        const lbl = document.createElement("span");
        lbl.textContent = itemSt?.status === "linking" ? st("filingToObject") : st("fileToObject");
        linkBtn.appendChild(lbl);
        linkBtn.addEventListener("click", async () => {
          if (state.objectMentionsItemStatus.get(item.id)?.status === "linking") return;
          const targetObjRef = card.ref;
          const originRealmPath = state.activeRealmPath;
          const originNavEpoch = state.navEpoch;
          const lockedScroll = scroll.scrollTop;
          state.objectMentionsItemStatus.set(item.id, { status: "linking" });
          state.objectSyncedChangeGen = -1;
          state.objectSyncedRef = null;
          if (state.actorActivity) {
            state.actorActivity.syncDirty = true;
          }
          render();
          try {
            await client.objects.link(targetObjRef, item.id);
            state.objectMentionsItemStatus.delete(item.id);
            if (state.selectedObject && state.selectedObject.ref === targetObjRef) {
              state.objectMentionsItems = state.objectMentionsItems.filter((x) => x.id !== item.id);
              const curCnt = typeof state.selectedObject.unfiledMentionsCount === "number"
                ? state.selectedObject.unfiledMentionsCount
                : 0;
              state.selectedObject.unfiledMentionsCount = Math.max(0, curCnt - 1);
              state.objectSyncedChangeGen = -1;
              state.objectSyncedRef = null;
            }
            showToast(st("mentionLinkedToast", targetObjRef));
            render();
            if (state.selectedObject?.ref === targetObjRef) {
              const wsAfter = document.querySelector(".workspace-scroll");
              if (wsAfter) wsAfter.scrollTop = lockedScroll;
            }

            // Quietly reconcile object brief, record stream & sidebar unfiled count
            const reconcileStartGen = state.serverChangeGen;
            const reconcileMetaSeq = (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
            const [freshCard, freshBrief] = await Promise.all([
              client.show(targetObjRef, {}, { revalidate: true }).catch(() => null),
              client.brief(originRealmPath).catch(() => null),
              state.navEpoch === originNavEpoch && state.selectedObject?.ref === targetObjRef
                ? loadObjectEntries(targetObjRef, true, { preserveLoadedCount: true }).catch(() => null)
                : Promise.resolve(null),
            ]);
            if (freshBrief?.refType === "realm" && state.activeRealmPath === originRealmPath) {
              state.brief = freshBrief.brief;
              state.realmMethodologies = Array.isArray(state.brief?.middleMind?.methodologies)
                ? state.brief.middleMind.methodologies
                : (Array.isArray(state.brief?.applicableGuidance?.methodologies)
                  ? state.brief.applicableGuidance.methodologies
                  : []);
              state.realmGovernanceStats = state.brief?.governanceStats || null;
              cacheObjectScopesFromBriefAndRealm({
                sourceGen: reconcileStartGen,
                reqSeq: reconcileMetaSeq,
                includeRealmObjects: false,
              });
            }
            if (
              freshCard?.refType === "object"
              && freshCard.card
              && state.navEpoch === originNavEpoch
              && state.selectedObject?.ref === targetObjRef
            ) {
              state.selectedObject = freshCard.card;
              state.objectMethodologies = Array.isArray(freshCard.card.methodologies)
                ? freshCard.card.methodologies
                : (Array.isArray(freshCard.card.applicableGuidance?.methodologies)
                  ? freshCard.card.applicableGuidance.methodologies
                  : []);
              state.objectGovernanceStats = freshCard.card.governanceStats || null;
              if (freshCard.card.object?.id && typeof applyObjectMetaUpdate === "function") {
                applyObjectMetaUpdate(
                  freshCard.card.object.id,
                  {
                    scope: typeof freshCard.card.object.scope === "string" ? freshCard.card.object.scope : "",
                    aliases: Array.isArray(freshCard.card.aliases) ? freshCard.card.aliases : [],
                  },
                  { sourceGen: reconcileStartGen, reqSeq: reconcileMetaSeq },
                );
              }
              state.objectSyncedChangeGen = -1;
              state.objectSyncedRef = null;
              if (!freshCard.card.unfiledMentionsCount) {
                state.objectMentionsExpanded = false;
              }
            }
            render();
            if (state.selectedObject?.ref === targetObjRef) {
              const wsFinal = document.querySelector(".workspace-scroll");
              if (wsFinal) wsFinal.scrollTop = lockedScroll;
            }
          } catch (err) {
            if (state.selectedObject?.ref === targetObjRef) {
              state.objectMentionsItemStatus.set(item.id, {
                status: "error",
                message: formatApiErrorByCode(err, "linkFailed"),
                cliCommand: extractErrorTryCmd(err),
              });
              render();
              const wsErr = document.querySelector(".workspace-scroll");
              if (wsErr) wsErr.scrollTop = lockedScroll;
            } else {
              state.objectMentionsItemStatus.delete(item.id);
            }
          }
        });
        top.appendChild(linkBtn);
        row.appendChild(top);

        if (itemSt?.status === "error") {
          const errRow = document.createElement("div");
          errRow.className = "triage-item-error";
          errRow.dataset.ui = "mention-link-error";
          errRow.setAttribute("role", "alert");
          const msgSpan = document.createElement("span");
          msgSpan.textContent = itemSt.message || st("linkFailed");
          errRow.appendChild(msgSpan);
          if (itemSt.cliCommand) {
            const cmdCode = document.createElement("code");
            cmdCode.className = "triage-item-cli";
            cmdCode.textContent = itemSt.cliCommand;
            errRow.appendChild(cmdCode);
            errRow.appendChild(makeIconBtn(ICONS.copy(), st("copyCmd"), () => copyText(itemSt.cliCommand)));
          }
          row.appendChild(errRow);
        }

        mList.appendChild(row);
      }
      mentionsPanel.appendChild(mList);
    }

    canvas.appendChild(mentionsPanel);
  }

  let applyObjectStreamTransition = null;
  const filterObjectStreamToProposals = () => {
    if (typeof applyObjectStreamTransition === "function") {
      return applyObjectStreamTransition({ kind: "proposal", scrollToStream: true });
    }
    return Promise.resolve();
  };

  // 3. Active Decisions (pinned top 5 + in-place expand-more toggle; omitted if 0)
  if (activeDecTotal > 0 && activeDecItems.length > 0) {
    const sec = document.createElement("section");
    sec.className = "object-section";
    sec.dataset.section = "object-active-decisions";

    const secHead = document.createElement("div");
    secHead.className = "object-section-head";
    const secTitle = document.createElement("h2");
    secTitle.className = "object-section-title";
    secTitle.textContent = st("objSecActiveDecisions");
    const secCount = document.createElement("span");
    secCount.className = "object-section-count";
    secCount.textContent = fmtNum(activeDecTotal);
    secHead.appendChild(secTitle);
    secHead.appendChild(secCount);
    sec.appendChild(secHead);

    const list = document.createElement("div");
    list.className = "object-brief-list";
    const renderDecisionRows = (animateReveal = false) => {
      const expanded = Boolean(state.objectDecisionsExpanded);
      if (animateReveal && expanded && activeDecItems.length > 5) {
        const existingCount = (list.children || list.childNodes || []).length;
        if (existingCount === 5) {
          for (let i = 5; i < activeDecItems.length; i += 1) {
            const row = buildObjectBriefSummaryRow(activeDecItems[i], "decision");
            if (row && row.classList) row.classList.add("meru-panel-enter");
            list.appendChild(row);
          }
          return;
        }
      }
      clearEl(list);
      const visibleDecs = expanded ? activeDecItems : activeDecItems.slice(0, 5);
      for (let i = 0; i < visibleDecs.length; i += 1) {
        const row = buildObjectBriefSummaryRow(visibleDecs[i], "decision");
        if (animateReveal && expanded && i >= 5 && row && row.classList) {
          row.classList.add("meru-panel-enter");
        }
        list.appendChild(row);
      }
    };
    renderDecisionRows(false);
    sec.appendChild(list);

    if (activeDecItems.length > 5 || activeDecTotal > 5) {
      const moreCount = Math.max(activeDecItems.length, activeDecTotal) - 5;
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "object-expand-btn";
      moreBtn.dataset.ui = "object-decisions-expand";
      moreBtn.setAttribute("aria-expanded", String(Boolean(state.objectDecisionsExpanded)));
      moreBtn.textContent = state.objectDecisionsExpanded
        ? st("showFewerDecisions")
        : st("showMoreDecisions", moreCount);
      moreBtn.addEventListener("click", () => {
        state.objectDecisionsExpanded = !state.objectDecisionsExpanded;
        const expanded = Boolean(state.objectDecisionsExpanded);
        moreBtn.setAttribute("aria-expanded", String(expanded));
        moreBtn.textContent = expanded
          ? st("showFewerDecisions")
          : st("showMoreDecisions", moreCount);
        renderDecisionRows(expanded);
      });
      sec.appendChild(moreBtn);
    }

    canvas.appendChild(sec);
  }

  // 4. Recent Proposals (calm, placed AFTER Active Decisions; omitted if both recent and older are 0)
  if (recentProposalTotal > 0 || olderProposalCount > 0) {
    const sec = document.createElement("section");
    sec.className = "object-section";
    sec.dataset.section = "object-recent-proposals";

    const secHead = document.createElement("div");
    secHead.className = "object-section-head";
    const secTitle = document.createElement("h2");
    secTitle.className = "object-section-title";
    secTitle.textContent = st("objSecRecentProposals");
    secHead.appendChild(secTitle);
    if (recentProposalTotal > 0) {
      const secCount = document.createElement("span");
      secCount.className = "object-section-count";
      secCount.textContent = fmtNum(recentProposalTotal);
      secHead.appendChild(secCount);
    }
    sec.appendChild(secHead);

    if (recentProposalTotal > 0 && recentProposalItems.length > 0) {
      const shownProposals = recentProposalItems.slice(0, 5);
      const list = document.createElement("div");
      list.className = "object-brief-list";
      for (const item of shownProposals) {
        list.appendChild(buildObjectBriefSummaryRow(item, "proposal"));
      }
      sec.appendChild(list);

      if (recentProposalTotal > shownProposals.length) {
        const moreCount = recentProposalTotal - shownProposals.length;
        const moreBtn = document.createElement("button");
        moreBtn.type = "button";
        moreBtn.className = "object-proposals-link-btn";
        moreBtn.dataset.ui = "object-recent-proposals-more";
        moreBtn.textContent = st("objMoreProposals", moreCount);
        moreBtn.addEventListener("click", () => {
          void filterObjectStreamToProposals();
        });
        sec.appendChild(moreBtn);
      }
    }

    if (olderProposalCount > 0) {
      const olderFoot = document.createElement("div");
      olderFoot.className = "object-proposals-older";
      olderFoot.dataset.ui = "object-proposals-older";
      const olderText = document.createElement("span");
      olderText.textContent = st("objOlderProposalsNote", olderProposalCount, proposalWindowDays);
      olderFoot.appendChild(olderText);

      const viewAllBtn = document.createElement("button");
      viewAllBtn.type = "button";
      viewAllBtn.className = "object-proposals-link-btn";
      viewAllBtn.dataset.ui = "object-view-all-proposals-btn";
      viewAllBtn.textContent = st("objViewAllProposals");
      viewAllBtn.addEventListener("click", () => {
        void filterObjectStreamToProposals();
      });
      olderFoot.appendChild(viewAllBtn);
      sec.appendChild(olderFoot);
    }

    canvas.appendChild(sec);
  }

  // 5. L3 Narrative Card (`card_object`) with V3 Freshness UI & XSS-Safe <meru-markdown>
  //    Also renders a calm body-free `hard_stale` notice when `card_object` was cascade-retracted
  //    (`narrativeCard` absent while `cardFreshness.status === "hard_stale"`).
  const hasNarrativeCard = Boolean(card.narrativeCard);
  const hasBodyFreeHardStale =
    !hasNarrativeCard && card.cardFreshness?.status === "hard_stale";
  if (hasNarrativeCard || hasBodyFreeHardStale) {
    const nc = card.narrativeCard || null;
    const freshness =
      card.cardFreshness ||
      nc?.freshness ||
      { status: "fresh", summaryLine: null, reasons: [] };
    const status = freshness.status || "fresh";

    const sec = document.createElement("section");
    sec.className = "object-section object-narrative-section is-" + status;
    sec.dataset.section = "object-narrative-card";
    sec.dataset.freshness = status;
    if (!nc) {
      sec.dataset.retracted = "true";
    }

    const secHead = document.createElement("div");
    secHead.className = "object-narrative-head";

    const headLeft = document.createElement("div");
    headLeft.className = "object-narrative-head-left";
    const secTitle = document.createElement("h2");
    secTitle.className = "object-section-title";
    secTitle.textContent = st("objSecNarrative");
    headLeft.appendChild(secTitle);

    const nonBinding = document.createElement("span");
    nonBinding.className = "narrative-nonbinding-tag";
    nonBinding.dataset.ui = "narrative-nonbinding-tag";
    nonBinding.title = st("narrativeNonBindingTooltip");
    nonBinding.appendChild(ICONS.sparkle(12));
    const nonBindingLbl = document.createElement("span");
    nonBindingLbl.textContent = st("narrativeNonBinding");
    nonBinding.appendChild(nonBindingLbl);
    headLeft.appendChild(nonBinding);
    secHead.appendChild(headLeft);

    const freshBadge = document.createElement("span");
    freshBadge.className = "freshness-badge is-" + status;
    freshBadge.dataset.ui = "card-freshness-badge";
    freshBadge.dataset.freshness = status;
    const hardStaleDetail =
      status === "hard_stale" &&
      ((Array.isArray(freshness.reasons) && freshness.reasons.length > 0) ||
        Boolean(freshness.summaryLine))
        ? formatFreshnessSummary(freshness)
        : "";
    if (status === "fresh") {
      freshBadge.textContent = st("freshnessFresh");
      freshBadge.title = st("freshnessFreshTooltip");
    } else if (status === "soft_stale") {
      const newerCount = Array.isArray(freshness.addedDecisionIds) && freshness.addedDecisionIds.length > 0
        ? freshness.addedDecisionIds.length
        : (Array.isArray(freshness.reasons)
            ? freshness.reasons.reduce((sum, r) => sum + (typeof r?.count === "number" ? r.count : 0), 0)
            : 0);
      freshBadge.textContent = st("freshnessSoftStale");
      freshBadge.title = st("freshnessSoftStaleTooltip", newerCount);
    } else {
      freshBadge.textContent = st("freshnessHardStale");
      freshBadge.title =
        hardStaleDetail ||
        (nc ? st("freshnessHardStaleTooltip") : st("freshnessHardStaleRetracted"));
    }
    secHead.appendChild(freshBadge);
    sec.appendChild(secHead);

    const mountNarrativeMarkdown = (sourceMd, isHistoric = false) => {
      const bodyBox = document.createElement("div");
      bodyBox.className = "object-narrative-body" + (isHistoric ? " is-historic" : "");
      bodyBox.dataset.ui = "object-narrative-body";
      const mdEl = document.createElement("meru-markdown");
      mdEl.className = "object-narrative-markdown";
      mdEl.dataset.ui = "object-narrative-markdown";
      mdEl.enableMermaid = false;
      mdEl.theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
      mdEl.source = String(sourceMd || "");
      activeObjectNarrativeMarkdownEl = mdEl;
      bodyBox.appendChild(mdEl);
      return bodyBox;
    };

    if (status === "hard_stale") {
      // Collapsed by default to a 1-line warning banner; historic text fetched strictly on demand
      // when an active (non-retracted) card exists, and omitted completely when cascade-retracted.
      const banner = document.createElement("div");
      banner.className = "hard-stale-banner";
      banner.dataset.ui = "hard-stale-banner";
      if (!nc) {
        banner.dataset.retracted = "true";
      }

      const bannerLeft = document.createElement("div");
      bannerLeft.className = "hard-stale-banner-left";
      bannerLeft.appendChild(ICONS.alertTriangle(14));
      const bannerText = document.createElement("span");
      bannerText.className = "hard-stale-banner-text";
      bannerText.textContent =
        hardStaleDetail ||
        (nc ? st("freshnessHardStale") : st("freshnessHardStaleRetracted"));
      bannerLeft.appendChild(bannerText);
      banner.appendChild(bannerLeft);

      if (nc) {
        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "hard-stale-toggle-btn";
        toggleBtn.dataset.ui = "hard-stale-expand-btn";
        toggleBtn.setAttribute("aria-expanded", String(state.objectStaleCardExpanded));
        toggleBtn.disabled = state.objectStaleCardLoading;
        toggleBtn.textContent = state.objectStaleCardLoading
          ? st("hardStaleLoading")
          : (state.objectStaleCardExpanded ? st("hardStaleCollapse") : st("hardStaleExpand"));
        toggleBtn.addEventListener("click", async () => {
          if (state.objectStaleCardLoading) return;
          if (state.objectStaleCardExpanded) {
            state.objectStaleCardExpanded = false;
            render();
            return;
          }
          state.objectStaleCardExpanded = true;
          const targetCardId = nc.id || null;
          if (
            state.objectStaleCardHistoricMd !== null &&
            state.objectStaleCardHistoricCardId === targetCardId
          ) {
            render();
            return;
          }
          const targetRef = card.ref;
          state.objectStaleCardLoading = true;
          render();
          try {
            const staleRes = await client.show(targetRef, { include_stale_narrative: 1 });
            if (state.selectedObject?.ref !== targetRef) return;
            state.objectStaleCardHistoricMd = staleRes?.card?.narrativeCard?.historicNarrativeMd ?? "";
            state.objectStaleCardHistoricCardId = staleRes?.card?.narrativeCard?.id || targetCardId;
          } catch (err) {
            if (state.selectedObject?.ref !== targetRef) return;
            state.objectStaleCardHistoricMd = "";
            state.objectStaleCardHistoricCardId = null;
            showToast(err?.message || st("loadObjectFailed"));
          } finally {
            if (state.selectedObject?.ref === targetRef) {
              state.objectStaleCardLoading = false;
              render();
            }
          }
        });
        banner.appendChild(toggleBtn);
      }
      sec.appendChild(banner);

      if (nc && state.objectStaleCardExpanded && !state.objectStaleCardLoading) {
        if (state.objectStaleCardHistoricMd) {
          sec.appendChild(mountNarrativeMarkdown(state.objectStaleCardHistoricMd, true));
        } else {
          const unavail = document.createElement("div");
          unavail.className = "hard-stale-unavail";
          unavail.textContent = st("hardStaleUnavailable");
          sec.appendChild(unavail);
        }
      }
    } else if (nc && (nc.narrativeMd || nc.safeNarrativeMd)) {
      sec.appendChild(mountNarrativeMarkdown(nc.narrativeMd || nc.safeNarrativeMd, false));
    }

    if (nc && (nc.settledBy || nc.createdAt)) {
      const foot = document.createElement("div");
      foot.className = "object-narrative-meta";
      foot.textContent = [
        nc.settledBy ? ("@" + nc.settledBy) : "",
        nc.createdAt ? formatRelativeTime(nc.createdAt) : "",
      ].filter(Boolean).join(" · ");
      sec.appendChild(foot);
    }

    canvas.appendChild(sec);
  }

  // 6. Children & Co-occurring Objects (omitted if both empty)
  const children = Array.isArray(card.children) ? card.children : [];
  const coOccurring = Array.isArray(card.coOccurring) ? card.coOccurring : [];
  if (children.length > 0 || coOccurring.length > 0) {
    const sec = document.createElement("section");
    sec.className = "object-section object-relations-section";
    sec.dataset.section = "object-relations";

    if (children.length > 0) {
      const row = document.createElement("div");
      row.className = "object-rel-row";
      const lbl = document.createElement("span");
      lbl.className = "object-rel-label";
      lbl.textContent = st("objSecChildren");
      row.appendChild(lbl);
      const wrap = document.createElement("div");
      wrap.className = "object-rel-chips";
      for (const ch of children) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "object-rel-chip";
        btn.dataset.ui = "object-rel-chip";
        btn.dataset.objectRef = ch.ref;
        btn.textContent = ch.ref;
        btn.addEventListener("click", () => { void selectObjectByRef(ch.ref, false); });
        wrap.appendChild(btn);
      }
      row.appendChild(wrap);
      sec.appendChild(row);
    }

    if (coOccurring.length > 0) {
      const row = document.createElement("div");
      row.className = "object-rel-row";
      const lbl = document.createElement("span");
      lbl.className = "object-rel-label";
      lbl.textContent = st("objSecCoOccurring");
      row.appendChild(lbl);
      const wrap = document.createElement("div");
      wrap.className = "object-rel-chips";
      for (const co of coOccurring) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "object-rel-chip";
        btn.dataset.ui = "object-rel-chip";
        btn.dataset.objectRef = co.ref;
        btn.textContent = co.ref;
        btn.title = co.ref + " (" + co.sharedCount + ")";
        btn.addEventListener("click", () => { void selectObjectByRef(co.ref, false); });
        wrap.appendChild(btn);
      }
      row.appendChild(wrap);
      sec.appendChild(row);
    }

    canvas.appendChild(sec);
  }

  // 7. Record Stream (chronological entries + v0.6.6 scroll-preserving Load More pagination)
  const streamSec = document.createElement("section");
  streamSec.className = "object-section object-stream-section";
  streamSec.dataset.section = "object-record-stream";

  const streamHead = document.createElement("div");
  streamHead.className = "object-section-head";

  const streamHeadLeft = document.createElement("div");
  streamHeadLeft.className = "object-section-head-left";
  const streamTitle = document.createElement("h2");
  streamTitle.className = "object-section-title";
  streamTitle.textContent = st("objSecRecordStream");
  streamHeadLeft.appendChild(streamTitle);

  const objCoreKinds = ["finding", "decision", "proposal"];
  const objKindBtnMap = new Map();
  const objMountedExtraKinds = new Set();
  let objFilterChipEl = null;
  let objStreamTransSeq = 0;
  let objStreamHoldMinHeight = 0;
  let objStreamTransitionPending = false;
  let objStreamRenderCount = 0;
  let histCb = null;

  const isPageMounted = () =>
    main.isConnected !== false &&
    (typeof document === "undefined" || typeof document.contains !== "function" || document.contains(main));

  const isReducedMotionEnabled = () =>
    typeof prefersReducedMotion === "function"
      ? prefersReducedMotion()
      : Boolean(
          typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches,
        );

  const objKindFilterBar = document.createElement("div");
  objKindFilterBar.className = "object-kind-filter-bar";
  const objFilterGroup = document.createElement("div");
  objFilterGroup.className = "kind-filter-group";
  objFilterGroup.dataset.ui = "object-kind-filter-group";
  objFilterGroup.setAttribute("role", "group");
  objFilterGroup.setAttribute("aria-label", st("composerKindLabel"));

  const applyObjectKindFilter = (nextKind) =>
    applyObjectStreamTransition({ kind: nextKind });

  const makeObjKindButton = (k) => {
    const curKind = state.objectEntryKindFilter || "all";
    const b = document.createElement("button");
    b.type = "button";
    b.className = "kind-filter-btn" + (curKind === k ? " active" : "");
    b.dataset.kind = k;
    b.setAttribute("aria-pressed", String(curKind === k));
    if (k === "all") {
      b.textContent = st("kindAll");
    } else {
      const km = kindMeta(k);
      b.appendChild(km.icon(13));
      const lbl = document.createElement("span");
      lbl.textContent = km.label;
      b.appendChild(lbl);
    }
    b.addEventListener("click", () => {
      void applyObjectKindFilter(k);
    });
    return b;
  };

  for (const k of ["all", ...objCoreKinds]) {
    const btn = makeObjKindButton(k);
    objKindBtnMap.set(k, btn);
    objFilterGroup.appendChild(btn);
  }
  objKindFilterBar.appendChild(objFilterGroup);

  const syncObjectStreamToolbar = (syncOpts = {}) => {
    const curKind = state.objectEntryKindFilter || "all";
    const ownedEntries =
      state.objectEntriesLoadedRef && card?.ref && state.objectEntriesLoadedRef !== card.ref
        ? []
        : (state.objectEntries || []);
    const livePresent = new Set(
      ownedEntries.map((x) => String(x.kind || "").toLowerCase()).filter(Boolean),
    );
    const preserveExtra = Boolean(syncOpts.preserveExistingExtra);
    const desiredExtraKinds = [];
    for (const extraK of ["claim", "verdict"]) {
      const shouldMount =
        livePresent.has(extraK) ||
        curKind === extraK ||
        (preserveExtra && objMountedExtraKinds.has(extraK));
      if (shouldMount) {
        desiredExtraKinds.push(extraK);
        if (!objMountedExtraKinds.has(extraK)) {
          let btn = objKindBtnMap.get(extraK);
          if (!btn) {
            btn = makeObjKindButton(extraK);
            objKindBtnMap.set(extraK, btn);
          }
          objFilterGroup.appendChild(btn);
          objMountedExtraKinds.add(extraK);
        }
      } else if (objMountedExtraKinds.has(extraK)) {
        const btn = objKindBtnMap.get(extraK);
        if (btn) {
          objFilterGroup.removeChild(btn);
        }
        objMountedExtraKinds.delete(extraK);
      }
    }
    for (const [k, btn] of objKindBtnMap.entries()) {
      const isAct = curKind === k;
      btn.classList.toggle("active", isAct);
      btn.setAttribute("aria-pressed", String(isAct));
    }

    const renderedKinds = ["all", ...objCoreKinds, ...desiredExtraKinds];
    const needFallbackChip = curKind !== "all" && !renderedKinds.includes(curKind);
    if (needFallbackChip) {
      if (!objFilterChipEl || objFilterChipEl.dataset.filterKind !== curKind) {
        if (objFilterChipEl) {
          streamHeadLeft.removeChild(objFilterChipEl);
          objFilterChipEl = null;
        }
        const fKm = kindMeta(curKind);
        const filterChip = document.createElement("button");
        filterChip.type = "button";
        filterChip.className = "object-stream-filter-chip";
        filterChip.dataset.ui = "object-stream-kind-filter-chip";
        filterChip.dataset.filterKind = curKind;
        filterChip.title = st("objStreamFilterClear");
        filterChip.appendChild(fKm.icon(12));
        const chipLbl = document.createElement("span");
        chipLbl.textContent = curKind === "proposal"
          ? st("objStreamFilterProposals")
          : fKm.label;
        filterChip.appendChild(chipLbl);
        filterChip.appendChild(ICONS.close());
        filterChip.addEventListener("click", () => {
          void applyObjectKindFilter("all");
        });
        streamHeadLeft.appendChild(filterChip);
        objFilterChipEl = filterChip;
      }
    } else if (objFilterChipEl) {
      streamHeadLeft.removeChild(objFilterChipEl);
      objFilterChipEl = null;
    }

    if (histCb) {
      histCb.checked = Boolean(state.objectShowHistory);
    }
  };

  syncObjectStreamToolbar({ preserveExistingExtra: false });
  streamHead.appendChild(streamHeadLeft);

  const initialObjStreamQuery = String(state.objectStreamSearchQuery || "");
  const initialObjStreamOpen = Boolean(state.objectStreamSearchOpen);

  const streamControls = document.createElement("div");
  streamControls.className = "object-stream-controls";

  const streamSearchBar = document.createElement("div");
  streamSearchBar.className = "object-stream-search-bar";
  streamSearchBar.hidden = !initialObjStreamOpen && !initialObjStreamQuery;

  const streamSearchBox = document.createElement("div");
  streamSearchBox.className = "scoped-search-box object-stream-search-box";

  const streamSearchInp = document.createElement("input");
  streamSearchInp.type = "search";
  streamSearchInp.className = "entries-search-input object-stream-search-input";
  streamSearchInp.dataset.ui = "object-stream-search-input";
  streamSearchInp.placeholder = st("objectStreamSearchPlaceholder");
  streamSearchInp.value = initialObjStreamQuery;

  const streamWrap = document.createElement("div");
  streamWrap.dataset.ui = "object-stream-wrap";

  const hasPopulatedStreamContent = () => {
    if (objStreamTransitionPending || objStreamHoldMinHeight > 0 || streamSlot.hasStale()) return true;
    const kids = streamWrap.children || streamWrap.childNodes || [];
    if (kids.length === 0) return false;
    const firstUi = kids[0]?.dataset?.ui || "";
    if (
      firstUi === "object-stream-error" ||
      firstUi === "object-search-error" ||
      firstUi === "object-stream-loading" ||
      firstUi === "object-search-loading"
    ) {
      return false;
    }
    return true;
  };

  const holdStreamWrapHeight = () => {
    const measured =
      typeof streamWrap.getBoundingClientRect === "function"
        ? Math.round(streamWrap.getBoundingClientRect().height)
        : 0;
    if (measured > 0 && streamWrap.style) {
      objStreamHoldMinHeight = Math.max(objStreamHoldMinHeight, measured);
      streamWrap.style.minHeight = objStreamHoldMinHeight + "px";
    }
    objStreamTransitionPending = true;
    streamWrap.setAttribute("aria-busy", "true");
    streamSlot.freeze();
  };

  const releaseStreamWrapHeight = () => {
    objStreamTransitionPending = false;
    if (objStreamHoldMinHeight > 0 || (streamWrap.style && streamWrap.style.minHeight)) {
      objStreamHoldMinHeight = 0;
      if (streamWrap.style) streamWrap.style.minHeight = "";
    }
    if (typeof streamWrap.removeAttribute === "function") {
      streamWrap.removeAttribute("aria-busy");
    } else if (typeof streamWrap.setAttribute === "function") {
      streamWrap.setAttribute("aria-busy", "false");
    }
  };

  const streamSlot = typeof createSmoothSlotController === "function"
    ? createSmoothSlotController(streamWrap, {
      onRelease: releaseStreamWrapHeight,
    })
    : {
      hasStale: () => false,
      readStaleOpacity: () => 1,
      freeze: () => null,
      showLoading: (el) => { clearEl(streamWrap); streamWrap.appendChild(el); },
      clearImmediate: () => releaseStreamWrapHeight(),
      commit: (nodes, cOpts = {}) => {
        clearEl(streamWrap);
        for (const n of nodes || []) { if (n) streamWrap.appendChild(n); }
        releaseStreamWrapHeight();
        if (cOpts.mode === "append" && cOpts.scrollEl && typeof cOpts.prevScrollTop === "number") {
          cOpts.scrollEl.scrollTop = cOpts.prevScrollTop;
        } else if (cOpts.mode === "replace" && cOpts.enterTarget && cOpts.enterTarget.classList) {
          cOpts.enterTarget.classList.remove("meru-panel-enter");
          void cOpts.enterTarget.offsetWidth;
          cOpts.enterTarget.classList.add("meru-panel-enter");
        }
      },
    };

  const streamClearBtn = makeIconBtn(
    ICONS.close(12),
    st("searchClear"),
    () => {
      objStreamTransSeq += 1;
      streamSearchInp.value = "";
      state.objectStreamSearchQuery = "";
      streamClearBtn.hidden = true;
      const beforeRender = objStreamRenderCount;
      if (typeof resetObjectStreamSearch === "function") {
        resetObjectStreamSearch({ animate: true });
      }
      if (objStreamRenderCount === beforeRender) {
        renderObjectStreamList(false, { animate: true });
      }
      streamSearchInp.focus();
    },
    "scoped-search-clear-btn",
  );
  streamClearBtn.dataset.ui = "object-stream-search-clear";
  streamClearBtn.hidden = initialObjStreamQuery.length === 0;

  let streamComposing = false;
  streamSearchInp.addEventListener("compositionstart", () => {
    streamComposing = true;
    if (typeof cancelPendingObjectStreamSearchTimer === "function") cancelPendingObjectStreamSearchTimer();
  });
  streamSearchInp.addEventListener("compositionend", () => {
    streamComposing = false;
    objStreamTransSeq += 1;
    state.objectStreamSearchQuery = streamSearchInp.value;
    const val = String(streamSearchInp.value || "");
    streamClearBtn.hidden = val.length === 0;
    const beforeRender = objStreamRenderCount;
    const hasVal = Boolean(val.trim());
    if (!hasVal) {
      if (typeof resetObjectStreamSearch === "function") resetObjectStreamSearch({ animate: true });
    } else if (typeof runObjectStreamSearch === "function") {
      const hadPopulated = hasPopulatedStreamContent();
      if (hadPopulated) holdStreamWrapHeight();
      runObjectStreamSearch(card.ref, { immediate: false, delayedLoading: hadPopulated });
    }
    if (objStreamRenderCount === beforeRender) {
      renderObjectStreamList(false, { delayedLoading: hasVal && objStreamTransitionPending });
    }
  });
  streamSearchInp.addEventListener("input", () => {
    state.objectStreamSearchQuery = streamSearchInp.value;
    const val = String(streamSearchInp.value || "");
    streamClearBtn.hidden = val.length === 0;
    if (streamComposing) return;
    objStreamTransSeq += 1;
    const beforeRender = objStreamRenderCount;
    const hasVal = Boolean(val.trim());
    if (!hasVal) {
      if (typeof resetObjectStreamSearch === "function") resetObjectStreamSearch({ animate: true });
    } else if (typeof runObjectStreamSearch === "function") {
      const hadPopulated = hasPopulatedStreamContent();
      if (hadPopulated) holdStreamWrapHeight();
      runObjectStreamSearch(card.ref, { immediate: false, delayedLoading: hadPopulated });
    }
    if (objStreamRenderCount === beforeRender) {
      renderObjectStreamList(false, { delayedLoading: hasVal && objStreamTransitionPending });
    }
  });
  streamSearchInp.addEventListener("keydown", (ev) => {
    if (isImeComposingEvent(ev, streamComposing)) return;
    if (ev.key === "Enter") {
      const q = String(streamSearchInp.value || "").trim();
      if (q) {
        ev.preventDefault();
        objStreamTransSeq += 1;
        state.objectStreamSearchQuery = streamSearchInp.value;
        if (typeof runObjectStreamSearch === "function") {
          const hadPopulated = hasPopulatedStreamContent();
          if (hadPopulated) holdStreamWrapHeight();
          runObjectStreamSearch(card.ref, { immediate: true, allowSingleChar: true, delayedLoading: hadPopulated });
        }
      }
    } else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      if (streamSearchInp.value) {
        objStreamTransSeq += 1;
        streamSearchInp.value = "";
        state.objectStreamSearchQuery = "";
        streamClearBtn.hidden = true;
        const beforeRender = objStreamRenderCount;
        if (typeof resetObjectStreamSearch === "function") resetObjectStreamSearch({ animate: true });
        if (objStreamRenderCount === beforeRender) {
          renderObjectStreamList(false, { animate: true });
        }
      } else {
        state.objectStreamSearchOpen = false;
        streamSearchBar.hidden = true;
        streamSearchToggle.classList.remove("active");
        streamSearchToggle.setAttribute("aria-expanded", "false");
        streamSearchToggle.focus();
      }
    }
  });

  streamSearchBox.appendChild(streamSearchInp);
  streamSearchBox.appendChild(streamClearBtn);
  streamSearchBar.appendChild(streamSearchBox);

  const streamSearchToggle = makeIconBtn(
    ICONS.search(14),
    st("objectStreamSearchTooltip"),
    () => {
      const nextOpen = !Boolean(state.objectStreamSearchOpen);
      state.objectStreamSearchOpen = nextOpen;
      streamSearchToggle.classList.toggle("active", nextOpen || Boolean(String(state.objectStreamSearchQuery || "").trim()));
      streamSearchToggle.setAttribute("aria-expanded", String(nextOpen));
      if (nextOpen) {
        streamSearchBar.hidden = false;
        streamSearchInp.focus();
      } else {
        const hadQ = Boolean(String(state.objectStreamSearchQuery || "").trim());
        if (hadQ) objStreamTransSeq += 1;
        streamSearchInp.value = "";
        state.objectStreamSearchQuery = "";
        streamClearBtn.hidden = true;
        streamSearchBar.hidden = true;
        const beforeRender = objStreamRenderCount;
        if (typeof resetObjectStreamSearch === "function") {
          resetObjectStreamSearch({ animate: hadQ });
        }
        if (hadQ && objStreamRenderCount === beforeRender) {
          renderObjectStreamList(false, { animate: true });
        }
      }
    },
    "object-stream-search-toggle" + (initialObjStreamOpen || initialObjStreamQuery ? " active" : ""),
  );
  streamSearchToggle.dataset.ui = "object-stream-search-toggle";
  streamSearchToggle.setAttribute("aria-expanded", String(initialObjStreamOpen));
  streamControls.appendChild(streamSearchToggle);

  const histToggle = document.createElement("label");
  histToggle.className = "history-toggle";
  histCb = document.createElement("input");
  histCb.type = "checkbox";
  histCb.dataset.ui = "object-history-toggle";
  histCb.checked = state.objectShowHistory;
  histCb.addEventListener("change", () => {
    void applyObjectStreamTransition({ history: histCb.checked });
  });
  const histLbl = document.createElement("span");
  histLbl.textContent = st("showHistory");
  histToggle.appendChild(histCb);
  histToggle.appendChild(histLbl);
  streamControls.appendChild(histToggle);

  streamHead.appendChild(streamControls);
  streamSec.appendChild(streamHead);
  streamSec.appendChild(objKindFilterBar);
  streamSec.appendChild(streamSearchBar);

  const streamLoadingBar = document.createElement("div");
  streamLoadingBar.className = "search-loading-bar" + (state.objectStreamSearch?.status === "loading" ? " is-loading" : "");
  streamLoadingBar.dataset.ui = "object-stream-loading-bar";
  streamLoadingBar.setAttribute("aria-hidden", "true");
  streamSec.appendChild(streamLoadingBar);

  applyObjectStreamTransition = async (changes = {}) => {
    const prevKind = state.objectEntryKindFilter || "all";
    const prevHistory = Boolean(state.objectShowHistory);
    const nextKind = changes.kind !== undefined ? changes.kind : prevKind;
    const nextHistory = changes.history !== undefined ? Boolean(changes.history) : prevHistory;
    const scrollToStream = Boolean(changes.scrollToStream);
    const startNavEpoch = state.navEpoch;

    const triggerScrollToStream = () => {
      if (!scrollToStream) return;
      const reduced = isReducedMotionEnabled();
      requestAnimationFrame(() => {
        if (!isPageMounted() || state.navEpoch !== startNavEpoch || state.selectedObject?.ref !== card.ref) {
          return;
        }
        const targetSec =
          (typeof document !== "undefined" && typeof document.querySelector === "function"
            ? document.querySelector('[data-section="object-record-stream"]')
            : null) || streamSec;
        if (targetSec && typeof targetSec.scrollIntoView === "function") {
          targetSec.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
        }
      });
    };

    if (nextKind === prevKind && nextHistory === prevHistory) {
      triggerScrollToStream();
      return;
    }

    const hadContent = hasPopulatedStreamContent();
    if (hadContent) {
      holdStreamWrapHeight();
    } else {
      streamWrap.setAttribute("aria-busy", "true");
    }

    state.objectEntryKindFilter = nextKind;
    state.objectShowHistory = nextHistory;
    state.objectEntries = [];
    state.objectEntriesLoading = true;
    state.objectEntriesError = null;
    state.objectEntriesDesiredCount = 25;
    state.objectEntriesLoadingMore = false;
    state.objectEntriesLoadMoreSeq = (state.objectEntriesLoadMoreSeq || 0) + 1;
    state.objectEntriesTotal = null;
    state.objectEntriesCursor = null;
    state.objectEntriesHasMore = false;

    syncObjectStreamToolbar({ preserveExistingExtra: true });

    const myTransSeq = ++objStreamTransSeq;
    const targetRef = card.ref;
    const startServerGen = state.serverChangeGen;
    const hasQuery = Boolean(String(state.objectStreamSearchQuery || "").trim());

    if (hasQuery && typeof runObjectStreamSearch === "function") {
      const beforeRender = objStreamRenderCount;
      runObjectStreamSearch(targetRef, { immediate: true, allowSingleChar: true, delayedLoading: hadContent });
      if (objStreamRenderCount === beforeRender) {
        renderObjectStreamList(false, { delayedLoading: hadContent });
      }
    } else {
      renderObjectStreamList(false, { delayedLoading: hadContent });
    }

    triggerScrollToStream();

    const startSearchSeq = state.objectStreamSearch?.seq || 0;
    const loadRes = await loadObjectEntries(targetRef, true, { clearOnFailure: true });
    const settleObjectSearchIfIdle = () => {
      const osNow = state.objectStreamSearch;
      const searchInFlight =
        Boolean(osNow && osNow.status === "loading") ||
        Boolean(osNow && osNow.debounceTimer) ||
        (typeof objectStreamSearchDebounceTimer !== "undefined" && Boolean(objectStreamSearchDebounceTimer)) ||
        Boolean(osNow && (osNow.seq || 0) !== startSearchSeq);
      if (!searchInFlight && (streamSlot.hasStale() || streamWrap.getAttribute("aria-busy") === "true")) {
        renderObjectStreamList(false, { animate: false });
      }
    };
    if (
      !isPageMounted() ||
      myTransSeq !== objStreamTransSeq ||
      (loadRes && loadRes.stale) ||
      state.navEpoch !== startNavEpoch ||
      state.serverChangeGen !== startServerGen ||
      state.selectedObject?.ref !== targetRef ||
      (state.objectEntryKindFilter || "all") !== nextKind ||
      Boolean(state.objectShowHistory) !== nextHistory
    ) {
      if (
        isPageMounted() &&
        myTransSeq === objStreamTransSeq &&
        state.serverChangeGen !== startServerGen
      ) {
        if (state.objectEntriesError || state.objectLoadError) {
          state.objectEntriesLoading = false;
          state.objectRevalidating = false;
          if (!String(state.objectStreamSearchQuery || "").trim()) {
            renderObjectStreamList(false, { animate: false });
          } else {
            settleObjectSearchIfIdle();
          }
        } else if (!state.objectEntriesLoading && !state.objectRevalidating) {
          if (!String(state.objectStreamSearchQuery || "").trim()) {
            streamSlot.clearImmediate();
          } else {
            settleObjectSearchIfIdle();
          }
        }
      }
      return;
    }
    syncObjectStreamToolbar({ preserveExistingExtra: false });
    if (String(state.objectStreamSearchQuery || "").trim()) {
      settleObjectSearchIfIdle();
      return;
    }
    renderObjectStreamList(false, { animate: !state.objectEntriesError });
  };

  function renderObjectStreamList(restoreFocus = false, opts = {}) {
    objStreamRenderCount += 1;
    const prevScrollTop = opts.prevScrollTop !== undefined && opts.prevScrollTop !== null
      ? opts.prevScrollTop
      : scroll.scrollTop;
    const activeQuery = String(state.objectStreamSearchQuery || "").trim();
    const os = state.objectStreamSearch || { status: "idle", items: [], highlights: {} };
    const isStale =
      Boolean(activeQuery) &&
      typeof isObjectStreamSearchStale === "function" &&
      isObjectStreamSearchStale(card.ref);
    const showLoadingVisual = Boolean(activeQuery) && (os.status === "loading" || isStale);
    streamLoadingBar.classList.toggle("is-loading", showLoadingVisual);

    if (activeQuery) {
      const serverStale = isSearchServerStale(os);
      const isLoading =
        os.status === "loading" ||
        state.objectRevalidating ||
        ((serverStale || isStale) && os.status !== "error" && Boolean(os.executedQuery));

      let errBox = null;
      if (os.error) {
        errBox = document.createElement("div");
        errBox.className = "search-inline-error";
        errBox.dataset.ui = "object-search-error";
        errBox.setAttribute("role", "alert");
        const errMsg = document.createElement("span");
        errMsg.textContent = os.error;
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "small-btn";
        retryBtn.dataset.ui = "object-search-retry";
        retryBtn.textContent = st("actorActivityRetry");
        retryBtn.addEventListener("click", () => {
          objStreamTransSeq += 1;
          runObjectStreamSearch(card.ref, { immediate: true, allowSingleChar: true, fromRetry: true });
        });
        errBox.appendChild(errMsg);
        errBox.appendChild(retryBtn);
      }

      if (!meetsAutoSearchMinQuery(activeQuery) && os.status === "idle") {
        const shortHint = document.createElement("div");
        shortHint.className = "search-short-hint";
        shortHint.textContent = st("searchShortQueryHint");
        streamSlot.commit([shortHint], { mode: "silent" });
        return;
      }

      const items = (state.objectRevalidating || serverStale || isStale) ? [] : (os.items || []);
      if (items.length === 0) {
        if (isLoading) {
          streamWrap.setAttribute("aria-busy", "true");
          const loadingEl = document.createElement("div");
          loadingEl.className = "empty-state" + (opts.delayedLoading ? " meru-loading-delayed" : "");
          loadingEl.dataset.ui = "object-search-loading";
          loadingEl.textContent = st("searchLoading");
          if (opts.delayedLoading && streamSlot.hasStale()) {
            streamSlot.showLoading(loadingEl);
          } else {
            if (!opts.delayedLoading) streamSlot.clearImmediate();
            clearEl(streamWrap);
            streamWrap.setAttribute("aria-busy", "true");
            streamWrap.appendChild(loadingEl);
          }
          return;
        }
        if (errBox) {
          streamSlot.commit([errBox], { mode: "silent" });
          return;
        }
        const empty = document.createElement("div");
        empty.className = "empty-state empty-filter-row";
        empty.dataset.ui = "object-empty-stream";
        const msg = document.createElement("span");
        msg.textContent = st("searchNoResults", activeQuery);
        empty.appendChild(msg);
        const clr = document.createElement("button");
        clr.type = "button";
        clr.className = "object-proposals-link-btn";
        clr.textContent = st("clearFilter");
        clr.addEventListener("click", () => {
          objStreamTransSeq += 1;
          streamSearchInp.value = "";
          state.objectStreamSearchQuery = "";
          streamClearBtn.hidden = true;
          const beforeRender = objStreamRenderCount;
          if (typeof resetObjectStreamSearch === "function") {
            resetObjectStreamSearch({ animate: true });
          }
          if (objStreamRenderCount === beforeRender) {
            renderObjectStreamList(false, { animate: true });
          }
        });
        empty.appendChild(clr);
        streamSlot.commit([empty], {
          mode: (restoreFocus || opts.preserveScroll) ? "append" : (opts.animate ? "replace" : "silent"),
          scrollEl: scroll,
          enterTarget: empty,
          prevScrollTop,
        });
        return;
      }

      const nodes = [];
      if (errBox) nodes.push(errBox);
      const statusLine = document.createElement("div");
      statusLine.className = "scoped-search-status";
      statusLine.dataset.ui = "object-search-status";
      statusLine.textContent = st("searchResultsCount", items.length, os.hasMore);
      nodes.push(statusLine);

      const list = document.createElement("div");
      list.className = "entry-list" + (showLoadingVisual ? " is-stale-loading" : "");
      if (isStale) {
        list.setAttribute("aria-busy", "true");
      }
      for (const item of items) {
        list.appendChild(
          buildStudioEntryRow(item, {
            fromObject: true,
            currentObjectRef: card.ref,
            highlights: os.highlights?.[item.id] || null,
            disabled: isStale,
          }),
        );
      }
      nodes.push(list);

      if (os.hasMore) {
        const foot = document.createElement("div");
        foot.className = "entries-pagination-footer";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "load-more-pill";
        btn.dataset.ui = "object-search-load-more";
        btn.disabled = os.status === "loading-more" || isLoading || isStale;
        btn.textContent = os.status === "loading-more"
          ? st("loadingMoreEntries")
          : st("searchLoadMore");
        btn.addEventListener("click", () => {
          void loadMoreObjectStreamSearch(card.ref);
        });
        foot.appendChild(btn);
        nodes.push(foot);
      }
      const searchMode = (restoreFocus || opts.preserveScroll)
        ? "append"
        : (opts.animate && !isLoading && !isStale && !os.error && os.status === "done" ? "replace" : "silent");
      streamSlot.commit(nodes, { mode: searchMode, scrollEl: scroll, enterTarget: list, prevScrollTop });
      return;
    }

    if (state.objectRevalidating || state.objectEntriesLoading) {
      streamWrap.setAttribute("aria-busy", "true");
      const loadingEl = document.createElement("div");
      loadingEl.className = "actor-empty-hint" + (opts.delayedLoading ? " meru-loading-delayed" : "");
      loadingEl.dataset.ui = "object-stream-loading";
      loadingEl.textContent = state.objectEntriesLoading
        ? st("loadingEntries")
        : st("actorActivityLoading");
      if (opts.delayedLoading && streamSlot.hasStale()) {
        streamSlot.showLoading(loadingEl);
      } else {
        if (!opts.delayedLoading) streamSlot.clearImmediate();
        clearEl(streamWrap);
        streamWrap.setAttribute("aria-busy", "true");
        streamWrap.appendChild(loadingEl);
      }
      return;
    }

    if (state.objectEntriesError || (state.objectLoadError && (state.objectEntries || []).length === 0)) {
      const isStreamOnlyError = Boolean(state.objectEntriesError) && !state.objectLoadError;
      const errBox = document.createElement("div");
      errBox.className = "actor-error-box";
      errBox.dataset.ui = "object-stream-error";
      errBox.setAttribute("role", "alert");
      const errMsg = document.createElement("span");
      errMsg.textContent = state.objectEntriesError || state.objectLoadError;
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "small-btn";
      retryBtn.dataset.ui = "object-stream-retry";
      retryBtn.textContent = st("actorActivityRetry");
      retryBtn.addEventListener("click", () => {
        if (isStreamOnlyError) {
          const myTransSeq = ++objStreamTransSeq;
          const targetRef = card.ref;
          const targetKind = state.objectEntryKindFilter || "all";
          const targetHistory = Boolean(state.objectShowHistory);
          const startNavEpoch = state.navEpoch;
          const startServerGen = state.serverChangeGen;
          const startSearchSeq = state.objectStreamSearch?.seq || 0;
          state.objectEntries = [];
          state.objectEntriesLoading = true;
          state.objectEntriesError = null;
          state.objectEntriesLoadingMore = false;
          state.objectEntriesLoadMoreSeq = (state.objectEntriesLoadMoreSeq || 0) + 1;
          streamSlot.clearImmediate();
          streamWrap.setAttribute("aria-busy", "true");
          renderObjectStreamList(false, { delayedLoading: false });
          void loadObjectEntries(targetRef, true, { clearOnFailure: true }).then((loadRes) => {
            const settleObjectSearchIfIdle = () => {
              const osNow = state.objectStreamSearch;
              const searchInFlight =
                Boolean(osNow && osNow.status === "loading") ||
                Boolean(osNow && osNow.debounceTimer) ||
                (typeof objectStreamSearchDebounceTimer !== "undefined" && Boolean(objectStreamSearchDebounceTimer)) ||
                Boolean(osNow && (osNow.seq || 0) !== startSearchSeq);
              if (!searchInFlight && (streamSlot.hasStale() || streamWrap.getAttribute("aria-busy") === "true")) {
                renderObjectStreamList(false, { animate: false });
              }
            };
            if (
              !isPageMounted() ||
              myTransSeq !== objStreamTransSeq ||
              (loadRes && loadRes.stale) ||
              state.navEpoch !== startNavEpoch ||
              state.serverChangeGen !== startServerGen ||
              state.selectedObject?.ref !== targetRef ||
              (state.objectEntryKindFilter || "all") !== targetKind ||
              Boolean(state.objectShowHistory) !== targetHistory
            ) {
              if (
                isPageMounted() &&
                myTransSeq === objStreamTransSeq &&
                state.serverChangeGen !== startServerGen
              ) {
                if (state.objectEntriesError || state.objectLoadError) {
                  state.objectEntriesLoading = false;
                  state.objectRevalidating = false;
                  if (!String(state.objectStreamSearchQuery || "").trim()) {
                    renderObjectStreamList(false, { animate: false });
                  } else {
                    settleObjectSearchIfIdle();
                  }
                } else if (!state.objectEntriesLoading && !state.objectRevalidating) {
                  if (!String(state.objectStreamSearchQuery || "").trim()) {
                    streamSlot.clearImmediate();
                  } else {
                    settleObjectSearchIfIdle();
                  }
                }
              }
              return;
            }
            syncObjectStreamToolbar({ preserveExistingExtra: false });
            if (String(state.objectStreamSearchQuery || "").trim()) {
              settleObjectSearchIfIdle();
              return;
            }
            renderObjectStreamList(false, { animate: false });
          });
        } else {
          state.objectRevalidating = true;
          state.objectLoadError = null;
          state.objectEntriesError = null;
          render();
          void selectObjectByRef(card.ref, false, {
            silent: true,
            skipUrlSync: true,
            preserveLoadedCount: true,
            revalidating: true,
          });
        }
      });
      errBox.appendChild(errMsg);
      errBox.appendChild(retryBtn);
      streamSlot.commit([errBox], { mode: "silent" });
      return;
    }

    const items =
      state.objectEntriesLoadedRef && card?.ref && state.objectEntriesLoadedRef !== card.ref
        ? []
        : (state.objectEntries || []);

    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.dataset.ui = "object-empty-stream";
      if (state.objectEntryKindFilter && state.objectEntryKindFilter !== "all") {
        const msg = document.createElement("span");
        msg.textContent = st("noFilteredEntries");
        empty.appendChild(msg);
        const clr = document.createElement("button");
        clr.type = "button";
        clr.className = "object-proposals-link-btn";
        clr.textContent = st("clearFilter");
        clr.addEventListener("click", () => {
          void applyObjectKindFilter("all");
        });
        empty.appendChild(clr);
      } else {
        empty.textContent = st("objEmptyStream");
      }
      streamSlot.commit([empty], {
        mode: (restoreFocus || opts.preserveScroll) ? "append" : (opts.animate ? "replace" : "silent"),
        scrollEl: scroll,
        enterTarget: empty,
        prevScrollTop,
      });
      return;
    }

    const list = document.createElement("div");
    list.className = "entry-list";
    for (const item of items) {
      list.appendChild(buildStudioEntryRow(item, { fromObject: true, currentObjectRef: card.ref }));
    }
    const nodes = [list];

    const effectiveTotal = typeof state.objectEntriesTotal === "number"
      ? Math.max(items.length, state.objectEntriesTotal)
      : null;

    let focusTargetAfterCommit = null;
    if (state.objectEntriesHasMore) {
      const foot = document.createElement("div");
      foot.className = "entries-pagination-footer";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "load-more-pill";
      btn.dataset.ui = "object-load-more-entries";
      btn.disabled = Boolean(state.objectEntriesLoadingMore);
      btn.textContent = state.objectEntriesLoadingMore
        ? st("loadingMoreEntries")
        : (effectiveTotal !== null
          ? st("loadMoreWithTotal", fmtNum(items.length), fmtNum(effectiveTotal))
          : st("loadMoreShownOnly", fmtNum(items.length)));
      btn.addEventListener("click", async () => {
        if (state.objectEntriesLoadingMore) return;
        const lockedScrollTop = scroll.scrollTop;
        const myMoreSeq = (state.objectEntriesLoadMoreSeq = (state.objectEntriesLoadMoreSeq || 0) + 1);
        const startTransSeq = objStreamTransSeq;
        state.objectEntriesLoadingMore = true;
        btn.disabled = true;
        btn.textContent = st("loadingMoreEntries");
        const loadRes = await loadObjectEntries(card.ref, false);
        if (myMoreSeq === state.objectEntriesLoadMoreSeq) {
          state.objectEntriesLoadingMore = false;
        }
        if (!loadRes || loadRes.stale || !isPageMounted() || startTransSeq !== objStreamTransSeq) return;
        if (!loadRes.ok) {
          state.objectEntriesHasMore = true;
          renderObjectStreamList(false, { preserveScroll: true, prevScrollTop: lockedScrollTop });
          showToast(loadRes.error?.message || st("loadMoreFailed"));
          return;
        }
        renderObjectStreamList(true, { preserveScroll: true, prevScrollTop: lockedScrollTop });
      });
      foot.appendChild(btn);
      nodes.push(foot);
      if (restoreFocus) focusTargetAfterCommit = btn;
    } else if (items.length > 25) {
      const foot = document.createElement("div");
      foot.className = "entries-pagination-footer";
      const endEl = document.createElement("div");
      endEl.className = "entries-pagination-end";
      endEl.dataset.ui = "object-entries-all-shown";
      endEl.tabIndex = -1;
      endEl.textContent = st("allEntriesShown", fmtNum(items.length));
      foot.appendChild(endEl);
      nodes.push(foot);
      if (restoreFocus) focusTargetAfterCommit = endEl;
    }

    streamSlot.commit(nodes, {
      mode: (restoreFocus || opts.preserveScroll) ? "append" : (opts.animate ? "replace" : "silent"),
      scrollEl: scroll,
      enterTarget: list,
      prevScrollTop,
    });
    if (focusTargetAfterCommit && typeof focusTargetAfterCommit.focus === "function") {
      focusTargetAfterCommit.focus({ preventScroll: true });
    }
  }

  activeObjectStreamSearchUpdater = (opts = {}) => {
    if (!isPageMounted()) return;
    const effectiveDelayed = Boolean(opts.delayedLoading) && hasPopulatedStreamContent();
    if (effectiveDelayed) {
      holdStreamWrapHeight();
    }
    renderObjectStreamList(false, { ...opts, delayedLoading: effectiveDelayed });
  };

  renderObjectStreamList(false);
  streamSec.appendChild(streamWrap);
  canvas.appendChild(streamSec);

  scroll.appendChild(canvas);
  main.appendChild(scroll);
  return main;
}

/* ==================== Unfiled Triage View (v0.8.0) ==================== */

function buildUnfiledTriageView() {
  const main = document.createElement("main");
  main.className = "workspace-col unfiled-triage-col";
  main.dataset.ui = "unfiled-triage-view";

  const head = document.createElement("div");
  head.className = "workspace-header unfiled-triage-header";

  const topRow = document.createElement("div");
  topRow.className = "unfiled-header-top";

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "reader-back-btn";
  backBtn.dataset.ui = "unfiled-back-btn";
  backBtn.appendChild(ICONS.arrowLeft());
  const backLbl = document.createElement("span");
  backLbl.textContent = st("backToRealm");
  backBtn.appendChild(backLbl);
  backBtn.addEventListener("click", () => {
    state.unfiledTriageOpen = false;
    syncUrlFromState(true);
    render();
  });
  topRow.appendChild(backBtn);

  const realmTag = document.createElement("span");
  realmTag.className = "origin-tag";
  realmTag.textContent = state.activeRealmPath;
  topRow.appendChild(realmTag);
  head.appendChild(topRow);

  const hasActiveRealmEntries = state.unfiledEntriesRealmPath === state.activeRealmPath;
  const entriesForActiveRealm = hasActiveRealmEntries ? state.unfiledEntries : [];
  const listedIds = new Set(entriesForActiveRealm.map((x) => x.id));
  const selectedVisibleCount = Array.from(state.unfiledSelectedIds).filter((id) => listedIds.has(id)).length;
  const canWriteRealm = isPulseRealmWritable(state.activeRealmPath);
  const selectedTargetRefs = Array.from(state.unfiledTargetObjectRefs).filter(Boolean);
  const targetCount = selectedTargetRefs.length;

  const titleRow = document.createElement("div");
  titleRow.className = "title-row";

  const h1 = document.createElement("h1");
  h1.className = "page-title";
  h1.textContent = st("unfiledTitle");
  titleRow.appendChild(h1);
  if (hasActiveRealmEntries && state.unfiledTotal > 0) {
    const cnt = document.createElement("span");
    cnt.className = "object-section-count";
    cnt.dataset.ui = "unfiled-total-count";
    cnt.textContent = (state.unfiledDeclaredNone || state.unfiledIncludeImported)
      ? fmtNum(state.unfiledTotal)
      : (state.brief?.unfiledCountDisplay || fmtNum(state.unfiledTotal));
    titleRow.appendChild(cnt);
  }
  head.appendChild(titleRow);

  const subP = document.createElement("p");
  subP.className = "scope-line";
  subP.textContent = state.unfiledDeclaredNone
    ? st("unfiledDeclaredNoneSubtitle", state.activeRealmPath)
    : st("unfiledSubtitle", state.activeRealmPath);
  head.appendChild(subP);

  // Secondary quiet filter strip (Include imported (K) + Declared none audit toggle)
  const filterStrip = document.createElement("div");
  filterStrip.className = "unfiled-filter-strip";
  filterStrip.dataset.ui = "unfiled-filter-strip";

  if (state.unfiledImportedCount > 0 && !state.unfiledDeclaredNone) {
    const impBtn = document.createElement("button");
    impBtn.type = "button";
    impBtn.className = "unfiled-filter-pill" + (state.unfiledIncludeImported ? " active" : "");
    impBtn.dataset.ui = "unfiled-include-imported-toggle";
    impBtn.setAttribute("aria-pressed", String(state.unfiledIncludeImported));
    impBtn.disabled = state.unfiledBatchLinking;
    if (state.unfiledIncludeImported) impBtn.appendChild(ICONS.check());
    const impLbl = document.createElement("span");
    impLbl.textContent = st("unfiledIncludeImported", fmtNum(state.unfiledImportedCount));
    impBtn.appendChild(impLbl);
    impBtn.addEventListener("click", async () => {
      if (state.unfiledBatchLinking) return;
      state.unfiledIncludeImported = !state.unfiledIncludeImported;
      state.unfiledDeclaredNone = false;
      state.unfiledSelectedIds.clear();
      state.unfiledItemStatus.clear();
      render();
      await loadUnfiledEntries(state.activeRealmPath, true);
      render();
    });
    filterStrip.appendChild(impBtn);
  }

  const declNoneBtn = document.createElement("button");
  declNoneBtn.type = "button";
  declNoneBtn.className = "unfiled-filter-pill" + (state.unfiledDeclaredNone ? " active" : "");
  declNoneBtn.dataset.ui = "unfiled-declared-none-toggle";
  declNoneBtn.setAttribute("aria-pressed", String(state.unfiledDeclaredNone));
  declNoneBtn.disabled = state.unfiledBatchLinking;
  if (state.unfiledDeclaredNone) declNoneBtn.appendChild(ICONS.check());
  const declNoneLbl = document.createElement("span");
  declNoneLbl.textContent = st("unfiledDeclaredNoneToggle");
  declNoneBtn.appendChild(declNoneLbl);
  declNoneBtn.addEventListener("click", async () => {
    if (state.unfiledBatchLinking) return;
    state.unfiledDeclaredNone = !state.unfiledDeclaredNone;
    if (state.unfiledDeclaredNone) {
      state.unfiledIncludeImported = false;
    }
    state.unfiledSelectedIds.clear();
    state.unfiledItemStatus.clear();
    render();
    await loadUnfiledEntries(state.activeRealmPath, true);
    render();
  });
  filterStrip.appendChild(declNoneBtn);
  head.appendChild(filterStrip);

  // Batch Triage Action Bar (Select All + Custom Multi-Select Object Picker + Link/Copy CLI + No Object)
  const toolbar = document.createElement("div");
  toolbar.className = "unfiled-toolbar";
  toolbar.dataset.ui = "unfiled-toolbar";

  const leftTools = document.createElement("div");
  leftTools.className = "unfiled-toolbar-left";

  const allChecked = entriesForActiveRealm.length > 0 &&
    entriesForActiveRealm.every((item) => state.unfiledSelectedIds.has(item.id));
  const selectAllWrap = document.createElement("label");
  selectAllWrap.className = "unfiled-select-all";
  const selectAllCb = document.createElement("input");
  selectAllCb.type = "checkbox";
  selectAllCb.dataset.ui = "unfiled-select-all";
  selectAllCb.checked = allChecked;
  selectAllCb.indeterminate = selectedVisibleCount > 0 && !allChecked;
  selectAllCb.disabled = entriesForActiveRealm.length === 0 || state.unfiledBatchLinking;
  selectAllCb.addEventListener("change", () => {
    if (selectAllCb.checked) {
      for (const item of entriesForActiveRealm) state.unfiledSelectedIds.add(item.id);
    } else {
      state.unfiledSelectedIds.clear();
    }
    render();
  });
  const selectAllLbl = document.createElement("span");
  selectAllLbl.textContent = selectedVisibleCount > 0
    ? st("selectedCount", selectedVisibleCount)
    : st("selectAll");
  selectAllWrap.appendChild(selectAllCb);
  selectAllWrap.appendChild(selectAllLbl);
  leftTools.appendChild(selectAllWrap);
  toolbar.appendChild(leftTools);

  const rightTools = document.createElement("div");
  rightTools.className = "unfiled-toolbar-right";

  // Custom accessible multi-select filterable Object Picker (zero native OS <select>)
  const pickerBtn = document.createElement("button");
  pickerBtn.type = "button";
  pickerBtn.className = "realm-picker-trigger unfiled-object-picker-trigger";
  pickerBtn.dataset.ui = "unfiled-target-picker";
  pickerBtn.setAttribute("aria-haspopup", "listbox");
  pickerBtn.setAttribute("aria-label", st("chooseTargetObject"));
  pickerBtn.disabled = state.unfiledBatchLinking;
  pickerBtn.appendChild(ICONS.objects());
  const pickerVal = document.createElement("span");
  pickerVal.className = "realm-picker-value" + (targetCount > 0 ? "" : " is-placeholder");
  pickerVal.dataset.ui = "unfiled-target-value";
  if (targetCount === 0) {
    pickerVal.textContent = st("chooseTargetObject");
    pickerBtn.title = st("chooseTargetObject");
  } else if (targetCount === 1) {
    pickerVal.textContent = selectedTargetRefs[0];
    pickerBtn.title = selectedTargetRefs[0];
  } else {
    pickerVal.textContent = st("selectedObjectsCount", targetCount);
    pickerBtn.title = selectedTargetRefs.join(", ");
  }
  pickerBtn.appendChild(pickerVal);
  pickerBtn.appendChild(ICONS.chevronDown());
  pickerBtn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (state.popover && state.popover.kind === "unfiled-object-picker") {
      closePopover();
      return;
    }
    state.popover = {
      kind: "unfiled-object-picker",
      anchorRect: rectOf(pickerBtn),
      placement: "below",
      filterQuery: "",
    };
    renderPopoverLayer();
    requestAnimationFrame(() => {
      const inp = document.querySelector('[data-ui="unfiled-object-picker-filter"]');
      if (inp && typeof inp.focus === "function") inp.focus();
    });
  });
  rightTools.appendChild(pickerBtn);

  const linkBtn = document.createElement("button");
  linkBtn.type = "button";
  linkBtn.className = "meru-btn primary";
  linkBtn.dataset.ui = "unfiled-batch-link-btn";
  if (!canWriteRealm) {
    linkBtn.dataset.readonlyCopy = "true";
  }
  linkBtn.disabled = state.unfiledBatchLinking || selectedVisibleCount === 0 || targetCount === 0;
  linkBtn.appendChild(canWriteRealm ? ICONS.link() : ICONS.copy());
  const linkLbl = document.createElement("span");
  if (!canWriteRealm) {
    linkLbl.textContent = (selectedVisibleCount > 0 && targetCount > 0)
      ? st("copyCliNM", selectedVisibleCount, targetCount)
      : st("copyCliAction");
  } else if (state.unfiledBatchLinking && !state.unfiledMarkingNone) {
    linkLbl.textContent = st("linkingObjects");
  } else if (selectedVisibleCount > 0 && targetCount > 0) {
    linkLbl.textContent = st("linkNToM", selectedVisibleCount, targetCount);
  } else {
    linkLbl.textContent = st("linkToObject");
  }
  linkBtn.appendChild(linkLbl);
  linkBtn.addEventListener("click", () => {
    void batchLinkSelectedUnfiled();
  });
  rightTools.appendChild(linkBtn);

  if (!state.unfiledDeclaredNone) {
    const markNoneBtn = document.createElement("button");
    markNoneBtn.type = "button";
    markNoneBtn.className = "meru-btn secondary unfiled-mark-none-btn";
    markNoneBtn.dataset.ui = "unfiled-mark-none-btn";
    if (!canWriteRealm) {
      markNoneBtn.dataset.readonlyCopy = "true";
    }
    markNoneBtn.disabled = state.unfiledBatchLinking || selectedVisibleCount === 0;
    markNoneBtn.title = canWriteRealm
      ? st("unfiledMarkNoneTooltip")
      : st("unfiledMarkNoneReadonlyTooltip");
    markNoneBtn.setAttribute("aria-label", markNoneBtn.title);
    markNoneBtn.appendChild(ICONS.circleSlash(14));
    const markNoneLbl = document.createElement("span");
    markNoneLbl.textContent = (state.unfiledBatchLinking && state.unfiledMarkingNone)
      ? st("unfiledMarkingNone")
      : st("unfiledMarkNone");
    markNoneBtn.appendChild(markNoneLbl);
    markNoneBtn.addEventListener("click", () => {
      void batchMarkSelectedUnfiledNone();
    });
    rightTools.appendChild(markNoneBtn);
  }

  toolbar.appendChild(rightTools);
  head.appendChild(toolbar);

  if (!canWriteRealm) {
    const roNotice = document.createElement("div");
    roNotice.className = "unfiled-readonly-notice";
    roNotice.dataset.ui = "unfiled-readonly-notice";
    roNotice.appendChild(ICONS.terminal());
    const roText = document.createElement("span");
    roText.textContent = st("unfiledReadonlyNotice");
    roNotice.appendChild(roText);
    head.appendChild(roNotice);
  }

  main.appendChild(head);

  const scroll = document.createElement("div");
  scroll.className = "workspace-scroll";

  // Surface any per-item errors whose entry IDs are not currently present in unfiledEntries
  const orphanErrors = [];
  if (hasActiveRealmEntries) {
    for (const [entryId, info] of state.unfiledItemStatus.entries()) {
      if (info && info.status === "error" && !listedIds.has(entryId)) {
        orphanErrors.push({ entryId, ...info });
      }
    }
  }
  if (orphanErrors.length > 0) {
    const errBox = document.createElement("div");
    errBox.className = "unfiled-orphan-errors";
    errBox.dataset.ui = "unfiled-orphan-errors";
    const errHead = document.createElement("div");
    errHead.className = "unfiled-orphan-errors-head";
    errHead.textContent = st("unfiledFailedHeading");
    errBox.appendChild(errHead);
    for (const oe of orphanErrors) {
      const row = document.createElement("div");
      row.className = "triage-item-error";
      row.dataset.ui = "unfiled-item-error";
      row.dataset.entryId = oe.entryId;
      const msg = document.createElement("span");
      msg.textContent = (oe.title ? (oe.title + ": ") : (oe.entryId + ": ")) + (oe.message || st("linkFailed"));
      row.appendChild(msg);
      if (oe.cliCommand) {
        const code = document.createElement("code");
        code.className = "triage-item-cli";
        code.textContent = oe.cliCommand;
        row.appendChild(code);
        row.appendChild(makeIconBtn(ICONS.copy(), st("copyCmd"), () => copyText(oe.cliCommand)));
      }
      errBox.appendChild(row);
    }
    scroll.appendChild(errBox);
  }

  if ((state.unfiledLoading || !hasActiveRealmEntries) && entriesForActiveRealm.length === 0) {
    const loading = document.createElement("div");
    loading.className = "empty-state";
    loading.textContent = st("loadingMoreEntries");
    scroll.appendChild(loading);
  } else if (entriesForActiveRealm.length === 0) {
    const empty = document.createElement("div");
    empty.className = "teaching-empty";
    empty.dataset.ui = "unfiled-empty";
    const ico = document.createElement("div");
    ico.className = "teaching-empty-icon";
    ico.appendChild(ICONS.unfiledTray(18));
    const desc = document.createElement("p");
    desc.className = "teaching-empty-desc";
    desc.textContent = state.unfiledDeclaredNone ? st("unfiledDeclaredNoneEmpty") : st("unfiledEmpty");
    empty.appendChild(ico);
    empty.appendChild(desc);
    scroll.appendChild(empty);
  } else {
    const list = document.createElement("div");
    list.className = "entry-list unfiled-entry-list";
    list.dataset.ui = "unfiled-entry-list";

    for (const item of entriesForActiveRealm) {
      const km = typeof recordKindMeta === "function" ? recordKindMeta(item) : kindMeta(item);
      const itemSt = state.unfiledItemStatus.get(item.id) || null;
      const checked = state.unfiledSelectedIds.has(item.id);

      const row = document.createElement("div");
      row.className = "unfiled-row" + (checked ? " selected" : "");
      row.dataset.ui = "unfiled-row";
      row.dataset.entryId = item.id;

      const rowMain = document.createElement("div");
      rowMain.className = "unfiled-row-main";

      const cbWrap = document.createElement("label");
      cbWrap.className = "unfiled-row-check";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.dataset.ui = "unfiled-row-checkbox";
      cb.dataset.entryId = item.id;
      cb.checked = checked;
      cb.disabled = state.unfiledBatchLinking;
      cb.setAttribute("aria-label", String(item.title || item.id));
      cb.addEventListener("change", () => {
        if (cb.checked) {
          state.unfiledSelectedIds.add(item.id);
        } else {
          state.unfiledSelectedIds.delete(item.id);
        }
        render();
      });
      cbWrap.appendChild(cb);
      rowMain.appendChild(cbWrap);

      const iconWrap = document.createElement("span");
      iconWrap.className = "studio-entry-icon kind-" + km.key;
      iconWrap.appendChild(km.icon(14));
      rowMain.appendChild(iconWrap);

      const contentCol = document.createElement("div");
      contentCol.className = "unfiled-row-content";

      const bodyBtn = document.createElement("button");
      bodyBtn.type = "button";
      bodyBtn.className = "unfiled-row-body-btn";
      const titleEl = document.createElement("div");
      titleEl.className = "unfiled-row-title";
      titleEl.textContent = String(item.title || item.id);
      bodyBtn.appendChild(titleEl);

      const metaRow = document.createElement("div");
      metaRow.className = "unfiled-row-meta";
      const kindSpan = document.createElement("span");
      kindSpan.textContent = km.label;
      metaRow.appendChild(kindSpan);

      const dateStr = formatRelativeTime(item.occurredAt || item.createdAt);
      if (dateStr) {
        const sep = document.createElement("span");
        sep.textContent = "·";
        metaRow.appendChild(sep);
        const dtSpan = document.createElement("span");
        dtSpan.textContent = dateStr;
        metaRow.appendChild(dtSpan);
      }
      if (item.realmPath) {
        const realmPill = document.createElement("span");
        realmPill.className = "origin-tag";
        realmPill.textContent = item.realmPath;
        metaRow.appendChild(realmPill);
      }
      const isUnfiledRedacted = Boolean(item.redactedAt) || item.status === "retracted";
      if (!isUnfiledRedacted && typeof buildAttachmentCountBadge === "function") {
        const attBadge = buildAttachmentCountBadge(item.attachmentCount);
        if (attBadge) metaRow.appendChild(attBadge);
      }
      bodyBtn.appendChild(metaRow);
      bodyBtn.addEventListener("click", () => {
        void openEntryInCenter(item.id, { fromObject: false });
      });
      contentCol.appendChild(bodyBtn);

      const cardTags = Array.isArray(item.resourceTags)
        ? item.resourceTags.map((t) => String(t || "").trim()).filter(Boolean)
        : [];
      if (cardTags.length > 0) {
        const tagsWrap = document.createElement("div");
        tagsWrap.className = "unfiled-card-tags";
        for (const tag of cardTags) {
          const matchingEntries = entriesForActiveRealm.filter(
            (entry) => Array.isArray(entry.resourceTags) && entry.resourceTags.includes(tag),
          );
          const allMatchingSelected = matchingEntries.length > 0 &&
            matchingEntries.every((entry) => state.unfiledSelectedIds.has(entry.id));
          const tagBtn = document.createElement("button");
          tagBtn.type = "button";
          tagBtn.className = "unfiled-card-tag" + (allMatchingSelected ? " active" : "");
          tagBtn.dataset.ui = "unfiled-card-tag";
          tagBtn.dataset.tag = tag;
          tagBtn.disabled = state.unfiledBatchLinking;
          tagBtn.title = st("unfiledTagSelectTooltip");
          tagBtn.setAttribute("aria-label", st("unfiledTagSelectTooltip") + ": " + tag);
          tagBtn.setAttribute("aria-pressed", String(allMatchingSelected));
          tagBtn.textContent = tag;
          tagBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            if (state.unfiledBatchLinking) return;
            if (allMatchingSelected) {
              for (const entry of matchingEntries) state.unfiledSelectedIds.delete(entry.id);
            } else {
              for (const entry of matchingEntries) state.unfiledSelectedIds.add(entry.id);
            }
            render();
          });
          tagsWrap.appendChild(tagBtn);
        }
        contentCol.appendChild(tagsWrap);
      }

      rowMain.appendChild(contentCol);

      if (itemSt?.status === "pending" || itemSt?.status === "ok") {
        const pill = document.createElement("span");
        pill.className = "unfiled-status-pill is-" + itemSt.status;
        pill.dataset.ui = "unfiled-item-status";
        pill.textContent = itemSt.status === "ok" ? st("unfiledItemOk") : st("unfiledItemPending");
        rowMain.appendChild(pill);
      }

      row.appendChild(rowMain);

      if (itemSt?.status === "error") {
        const errRow = document.createElement("div");
        errRow.className = "triage-item-error";
        errRow.dataset.ui = "unfiled-item-error";
        errRow.dataset.entryId = item.id;
        errRow.setAttribute("role", "alert");
        const msgSpan = document.createElement("span");
        msgSpan.textContent = itemSt.message || st("linkFailed");
        errRow.appendChild(msgSpan);
        if (itemSt.cliCommand) {
          const code = document.createElement("code");
          code.className = "triage-item-cli";
          code.textContent = itemSt.cliCommand;
          errRow.appendChild(code);
          errRow.appendChild(makeIconBtn(ICONS.copy(), st("copyCmd"), () => copyText(itemSt.cliCommand)));
        }
        row.appendChild(errRow);
      }

      list.appendChild(row);
    }
    scroll.appendChild(list);

    if (state.unfiledHasMore) {
      const foot = document.createElement("div");
      foot.className = "entries-pagination-footer";
      const moreBtn = document.createElement("button");
      moreBtn.type = "button";
      moreBtn.className = "load-more-pill";
      moreBtn.dataset.ui = "unfiled-load-more";
      moreBtn.disabled = state.unfiledLoadingMore;
      moreBtn.textContent = state.unfiledLoadingMore
        ? st("loadingMoreEntries")
        : st("loadMoreWithTotal", fmtNum(state.unfiledEntries.length), fmtNum(state.unfiledTotal));
      moreBtn.addEventListener("click", async () => {
        if (state.unfiledLoadingMore) return;
        const originRealmPath = state.activeRealmPath;
        const lockedTop = scroll.scrollTop;
        state.unfiledLoadingMore = true;
        moreBtn.disabled = true;
        moreBtn.textContent = st("loadingMoreEntries");
        await loadUnfiledEntries(originRealmPath, false, { preserveStatus: true });
        if (state.activeRealmPath === originRealmPath) {
          state.unfiledLoadingMore = false;
          render();
          const wsAfter = document.querySelector(".workspace-scroll");
          if (wsAfter) wsAfter.scrollTop = lockedTop;
        }
      });
      foot.appendChild(moreBtn);
      scroll.appendChild(foot);
    }
  }

  main.appendChild(scroll);
  return main;
}

/* ==================== Canvas Full Search Results Mode (?q=...) ==================== */

function buildCanvasSearchView() {
  const cs = state.canvasSearch;
  const main = document.createElement("main");
  main.className = "workspace-col canvas-search-col";
  main.dataset.ui = "canvas-search-view";

  const navProg = document.createElement("div");
  navProg.className = "workspace-nav-progress" + (state.navProgressActive ? " is-loading" : "");
  navProg.dataset.ui = "workspace-nav-progress";
  navProg.setAttribute("aria-hidden", "true");
  main.appendChild(navProg);

  const head = document.createElement("div");
  head.className = "workspace-header canvas-search-header";

  const topRow = document.createElement("div");
  topRow.className = "canvas-search-head-row";

  const chipBtn = document.createElement("button");
  chipBtn.type = "button";
  chipBtn.className = "canvas-search-query-chip";
  chipBtn.dataset.ui = "canvas-search-query-chip";
  chipBtn.title = st("canvasSearchEditHint");
  chipBtn.appendChild(ICONS.search(14));
  const chipText = document.createElement("span");
  chipText.className = "canvas-search-query-text";
  chipText.textContent = String(cs.q || "").trim();
  chipBtn.appendChild(chipText);
  chipBtn.addEventListener("click", () => {
    openSearchModal({ fromCanvas: true, openerEl: chipBtn });
  });
  topRow.appendChild(chipBtn);

  const rightMeta = document.createElement("div");
  rightMeta.className = "canvas-search-head-right";

  const countEl = document.createElement("span");
  countEl.className = "canvas-search-count";
  countEl.dataset.ui = "canvas-search-count";
  rightMeta.appendChild(countEl);

  const closeBtn = makeIconBtn(
    ICONS.close(15),
    st("canvasSearchClose"),
    () => exitCanvasSearch(),
    "canvas-search-close-btn",
  );
  closeBtn.dataset.ui = "canvas-search-close";
  rightMeta.appendChild(closeBtn);

  topRow.appendChild(rightMeta);
  head.appendChild(topRow);

  const filterSlot = document.createElement("div");
  filterSlot.className = "canvas-search-filter-slot";
  const filterBar = buildSearchFilterBar({
    searchState: cs,
    isCanvas: true,
    onFallbackFocus: () => {
      if (typeof chipBtn.focus === "function") chipBtn.focus();
    },
    onChange: () => {
      syncHeaderAndFilters();
    },
  });
  filterSlot.appendChild(filterBar);
  head.appendChild(filterSlot);

  const loadingBar = document.createElement("div");
  loadingBar.className = "search-loading-bar" + (cs.status === "loading" ? " is-loading" : "");
  loadingBar.dataset.ui = "canvas-search-loading-bar";
  loadingBar.setAttribute("aria-hidden", "true");
  head.appendChild(loadingBar);

  const scroll = document.createElement("div");
  scroll.className = "workspace-scroll canvas-search-scroll";

  const body = document.createElement("div");
  body.className = "canvas-search-body";
  body.dataset.ui = "canvas-search-body";
  scroll.appendChild(body);

  const getCanvasQuickStripState = (q, effScope, serverStale, hasSearchErr) => {
    const treeFresh =
      typeof isTreeDirectoryFresh === "function"
        ? isTreeDirectoryFresh()
        : !state.treeSyncError &&
          (typeof state.treeSyncedChangeGen !== "number" ||
            state.treeSyncedChangeGen === (state.serverChangeGen ?? 0));
    const objMatches = effScope === "all" && q && treeFresh
      ? matchVisibleObjectsForPalette(q, 8)
      : [];
    const pathAliasObj =
      effScope === "all" &&
      q &&
      !serverStale &&
      !hasSearchErr &&
      cs.pathAliasMatch &&
      cs.pathAliasMatch.query === q
        ? cs.pathAliasMatch.card
        : null;
    const combinedObjects = objMatches.slice();
    if (pathAliasObj && !combinedObjects.some((m) => m.ref === pathAliasObj.ref)) {
      combinedObjects.unshift({
        obj: {
          kind: pathAliasObj.kind,
          name: pathAliasObj.name,
          realmPath: pathAliasObj.realmPath || "/",
        },
        ref: pathAliasObj.ref,
        scopeText: pathAliasObj.object?.scope || "",
        aliasMatch: q,
        isPathAlias: true,
      });
    }
    const realmMatches = effScope === "all" && q && treeFresh
      ? matchRealmsForPalette(q, 4)
      : [];
    return { treeFresh, combinedObjects, realmMatches };
  };

  const syncHeaderAndFilters = () => {
    const q = String(cs.q || "").trim();
    const effScopeForCount = getEffectiveSearchScope(cs);
    const serverStale = isSearchServerStale(cs);
    const isStale = isSearchResultStale(cs);
    const quick = getCanvasQuickStripState(q, effScopeForCount, serverStale, Boolean(cs.error));
    const treeLoading = effScopeForCount === "all" && Boolean(q) && !quick.treeFresh && !state.treeSyncError;
    const showLoading =
      cs.status === "loading" ||
      isStale ||
      (serverStale && cs.status !== "error" && Boolean(cs.executedQuery));
    const visibleItemsCount = (serverStale || cs.status === "error") ? 0 : cs.items.length;
    chipText.textContent = q;
    loadingBar.classList.toggle("is-loading", showLoading || treeLoading);
    if (showLoading || (treeLoading && visibleItemsCount === 0)) {
      countEl.textContent = st("searchLoading");
    } else if (cs.status === "done" || cs.status === "loading-more") {
      const entityTotal = quick.combinedObjects.length + quick.realmMatches.length;
      const totalHits = visibleItemsCount + (visibleItemsCount === 0 ? entityTotal : 0);
      countEl.textContent = st("searchResultsCount", totalHits, cs.hasMore);
    } else {
      countEl.textContent = "";
    }
    filterBar.update();
  };

  const renderCanvasBody = (opts = {}) => {
    if (!opts.initial && !document.contains(main)) return false;
    const prevTop = opts.preserveScroll ? scroll.scrollTop : null;
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const focusWasInBody = Boolean(activeEl && body.contains(activeEl));
    const focusWasLoadMore = Boolean(
      focusWasInBody && activeEl.dataset?.ui === "canvas-search-load-more",
    );

    syncHeaderAndFilters();
    clearEl(body);

    const q = String(cs.q || "").trim();
    const effScope = getEffectiveSearchScope(cs);
    const serverStale = isSearchServerStale(cs);
    const items = (serverStale || cs.status === "error") ? [] : (cs.items || []);
    const isStale = isSearchResultStale(cs);
    const isLoading =
      cs.status === "loading" ||
      (serverStale && cs.status !== "error" && Boolean(cs.executedQuery));
    const showLoadingVisual = isLoading || isStale;
    const quick = getCanvasQuickStripState(q, effScope, serverStale, Boolean(cs.error));
    const treeErr = effScope === "all" && Boolean(q) && !quick.treeFresh ? state.treeSyncError : null;
    const treeLoading = effScope === "all" && Boolean(q) && !quick.treeFresh && !state.treeSyncError;

    if (cs.error || treeErr) {
      const errBox = document.createElement("div");
      errBox.className = "actor-error-box search-inline-error";
      errBox.dataset.ui = "canvas-search-error";
      errBox.setAttribute("role", "alert");
      const errMsg = document.createElement("span");
      errMsg.textContent = cs.error || treeErr;
      errBox.appendChild(errMsg);
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "small-btn";
      retryBtn.dataset.ui = "canvas-search-retry";
      retryBtn.textContent = st("actorActivityRetry");
      retryBtn.addEventListener("click", () => {
        const needTreeRetry = Boolean(treeErr);
        const needSearchRetry = Boolean(q && (cs.error || isSearchServerStale(cs)));
        if (needTreeRetry) {
          state.treeSyncError = null;
        }
        if (needSearchRetry) {
          cs.error = null;
          if (cs.status === "error") cs.status = "loading";
        }
        renderCanvasBody();
        if (needTreeRetry && typeof refreshAll === "function") {
          void refreshAll({ background: true, skipUrlSync: true });
        }
        if (needSearchRetry && typeof runCanvasSearch === "function") {
          runCanvasSearch({ immediate: true, allowSingleChar: true });
        }
      });
      errBox.appendChild(retryBtn);
      body.appendChild(errBox);
    }

    let renderedAny = false;

    // Matching visible Objects & Realms strip when scope === "all"
    if (effScope === "all" && q) {
      const { combinedObjects, realmMatches } = quick;

      if (combinedObjects.length > 0 || realmMatches.length > 0) {
        renderedAny = true;
        const quickStrip = document.createElement("div");
        quickStrip.className = "canvas-search-quick-strip";
        quickStrip.dataset.ui = "canvas-search-quick-strip";

        if (combinedObjects.length > 0) {
          const grp = document.createElement("div");
          grp.className = "canvas-search-strip-group";
          const lbl = document.createElement("div");
          lbl.className = "search-group-heading";
          lbl.textContent = st("searchObjectsHeading");
          grp.appendChild(lbl);
          const chips = document.createElement("div");
          chips.className = "canvas-search-strip-chips";
          for (const m of combinedObjects) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "canvas-search-entity-chip";
            btn.dataset.ui = "canvas-search-object-chip";
            btn.dataset.objectRef = m.ref;
            btn.title = [m.ref, m.scopeText, m.obj.realmPath].filter(Boolean).join(" · ");
            btn.appendChild(iconForObjectKind(m.obj.kind, 13));
            const t = document.createElement("span");
            t.appendChild(renderHighlightedText(m.ref, q));
            btn.appendChild(t);
            btn.addEventListener("click", () => {
              invalidateSearchGeneration(state.canvasSearch);
              state.canvasSearch.active = false;
              activeCanvasSearchUpdater = null;
              state.unfiledTriageOpen = false;
              void selectObjectByRef(m.ref, false);
            });
            chips.appendChild(btn);
          }
          grp.appendChild(chips);
          quickStrip.appendChild(grp);
        }

        if (realmMatches.length > 0) {
          const grp = document.createElement("div");
          grp.className = "canvas-search-strip-group";
          const lbl = document.createElement("div");
          lbl.className = "search-group-heading";
          lbl.textContent = st("searchRealmsHeading");
          grp.appendChild(lbl);
          const chips = document.createElement("div");
          chips.className = "canvas-search-strip-chips";
          for (const r of realmMatches) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "canvas-search-entity-chip";
            btn.dataset.ui = "canvas-search-realm-chip";
            btn.dataset.realmPath = r.path;
            btn.title = [r.path, realmDisplayName(r), r.scope].filter(Boolean).join(" · ");
            btn.appendChild(ICONS.realm(13));
            const t = document.createElement("span");
            t.appendChild(renderHighlightedText(r.path, q));
            btn.appendChild(t);
            btn.addEventListener("click", () => {
              invalidateSearchGeneration(state.canvasSearch);
              state.canvasSearch.active = false;
              activeCanvasSearchUpdater = null;
              void selectRealm(r.path);
            });
            chips.appendChild(btn);
          }
          grp.appendChild(chips);
          quickStrip.appendChild(grp);
        }

        body.appendChild(quickStrip);
      }
    }

    if (items.length > 0) {
      const entriesWrap = document.createElement("div");
      entriesWrap.className = "canvas-search-entries" + (showLoadingVisual ? " is-stale-loading" : "");
      if (isStale) {
        entriesWrap.setAttribute("aria-busy", "true");
      }
      const payload = {
        query: cs.executedQuery || q,
        items,
        highlights: cs.highlights,
        scopeSummary: cs.scopeSummary,
      };
      const didRender = renderSearchEntryResults(
        entriesWrap,
        payload,
        (entryId) => {
          if (isSearchResultStale(cs)) return;
          void openEntryInCenter(entryId, {
            fromSearch: true,
            includeDescendantSeabed: Boolean(cs.seabed),
          });
        },
        { stale: isStale },
      );
      if (didRender) {
        renderedAny = true;
        body.appendChild(entriesWrap);
        if (cs.hasMore) {
          const foot = document.createElement("div");
          foot.className = "entries-pagination-footer";
          const moreBtn = document.createElement("button");
          moreBtn.type = "button";
          moreBtn.className = "load-more-pill";
          moreBtn.dataset.ui = "canvas-search-load-more";
          moreBtn.disabled = cs.status === "loading-more" || isLoading || isStale;
          moreBtn.textContent = cs.status === "loading-more"
            ? st("loadingMoreEntries")
            : st("searchLoadMore");
          moreBtn.addEventListener("click", () => {
            void loadMoreCanvasSearch();
          });
          foot.appendChild(moreBtn);
          body.appendChild(foot);
        }
      }
    }

    if (renderedAny && items.length === 0 && !isLoading && cs.status === "done" && q && !cs.error) {
      const noEntries = document.createElement("div");
      noEntries.className = "empty-state";
      noEntries.dataset.ui = "canvas-search-no-entries";
      noEntries.textContent = st("searchNoResults", q);
      body.appendChild(noEntries);
    }

    if (!renderedAny) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      if (isLoading || treeLoading) {
        empty.textContent = st("searchLoading");
      } else if (!cs.error && !treeErr) {
        empty.textContent = st("searchNoMatches", q);
      }
      if (empty.textContent) body.appendChild(empty);
    }

    if (prevTop !== null) {
      scroll.scrollTop = prevTop;
    }

    if (focusWasInBody) {
      if (focusWasLoadMore) {
        const nextMore = body.querySelector('[data-ui="canvas-search-load-more"]:not([disabled])');
        if (nextMore && typeof nextMore.focus === "function") {
          nextMore.focus({ preventScroll: true });
        } else if (typeof chipBtn.focus === "function") {
          chipBtn.focus({ preventScroll: true });
        }
      } else if (typeof chipBtn.focus === "function") {
        chipBtn.focus({ preventScroll: true });
      }
    }

    return true;
  };

  activeCanvasSearchUpdater = renderCanvasBody;
  renderCanvasBody({ initial: true });

  main.appendChild(head);
  main.appendChild(scroll);
  return main;
}

/* ==================== Formal Center Actor / Agent Activity History (v0.8.15) ==================== */

function formatActorDayBucketLabel(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
  const now = new Date();
  const toDayKey = (dt) =>
    dt.getFullYear() +
    "-" +
    String(dt.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(dt.getDate()).padStart(2, "0");
  const key = toDayKey(d);
  if (key === toDayKey(now)) return st("actorActivityToday");
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (key === toDayKey(yest)) return st("actorActivityYesterday");
  return key;
}

function buildActorLiveSectionBody(aa, livePulses) {
  const frag = document.createDocumentFragment();
  if (!livePulses || livePulses.length === 0) {
    const empty = document.createElement("div");
    empty.className = "actor-empty-hint";
    empty.dataset.ui = "actor-live-empty";
    empty.textContent = st("actorActivityNoLive");
    frag.appendChild(empty);
    return frag;
  }

  const ordered = livePulses.slice();
  if (aa.focusSessionId) {
    const focusIdx = ordered.findIndex((p) => p.sessionId === aa.focusSessionId);
    if (focusIdx > 0) {
      const [pinned] = ordered.splice(focusIdx, 1);
      ordered.unshift(pinned);
    }
  }
  const bucketCounts = countSessionClientBuckets(ordered);
  const list = document.createElement("div");
  list.className = "actor-live-list";

  for (const s of ordered) {
    const isFocused = Boolean(aa.focusSessionId && s.sessionId === aa.focusSessionId);
    const card = document.createElement("div");
    card.className = "actor-live-card" + (isFocused ? " is-focused" : "");
    card.dataset.ui = "actor-live-session";
    card.dataset.sessionId = s.sessionId || "";

    const top = document.createElement("div");
    top.className = "actor-live-top";

    const ident = document.createElement("div");
    ident.className = "actor-live-ident";
    const sDot = document.createElement("span");
    sDot.className = sessionDotClass(s);
    sDot.title = sessionDotTitle(s);
    ident.appendChild(sDot);

    const clientLbl = document.createElement("span");
    clientLbl.className = "actor-live-client";
    clientLbl.textContent = formatSessionDisplayLabel(s, bucketCounts, { showActor: false });
    ident.appendChild(clientLbl);

    const stateLbl = document.createElement("span");
    stateLbl.className = "actor-live-status-text";
    stateLbl.textContent = formatSessionStateBadge(s);
    ident.appendChild(stateLbl);
    top.appendChild(ident);

    const targetRealm = s.cursor?.realmPath || s.realmPath || (s.focus && s.focus[0]) || "/";
    const realmBtn = document.createElement("button");
    realmBtn.type = "button";
    realmBtn.className = "actor-context-chip";
    realmBtn.dataset.ui = "actor-session-realm";
    realmBtn.textContent = formatHumanRealmPath(targetRealm);
    realmBtn.title = targetRealm;
    realmBtn.addEventListener("click", () => {
      void selectRealm(targetRealm);
    });
    top.appendChild(realmBtn);
    card.appendChild(top);

    const noteText = typeof s.note === "string" && s.note.trim() ? s.note.trim() : "";
    if (noteText) {
      const noteP = document.createElement("p");
      noteP.className = "actor-live-note";
      noteP.textContent = noteText;
      card.appendChild(noteP);
    }

    const pulseFresh = !isPulseServerStale();
    let hasCursorBlock = false;
    if (s.cursor && typeof s.cursor === "object" && pulseFresh) {
      const cursorText = resolveCursorDisplayText(s);
      if (cursorText) {
        hasCursorBlock = true;
        const cursorGroup = document.createElement("div");
        cursorGroup.className = "actor-live-cursor-group";

        const nowLbl = document.createElement("div");
        nowLbl.className = "actor-live-sublabel";
        nowLbl.textContent = st("actorLiveNowLabel");
        cursorGroup.appendChild(nowLbl);

        const cursorTargetRef = typeof s.cursor.targetRef === "string" ? s.cursor.targetRef.trim() : "";
        const isCursorEntry = cursorTargetRef.startsWith("rec_") || cursorTargetRef.startsWith("sea_");
        const isCursorObj = Boolean(cursorTargetRef && OBJECT_TAG_CHIP_RE.test(cursorTargetRef));
        const cursorClickable = isCursorEntry || isCursorObj;

        const cursorRow = document.createElement(cursorClickable ? "button" : "div");
        if (cursorClickable) cursorRow.type = "button";
        cursorRow.className = "actor-cursor-row" + (cursorClickable ? " is-clickable" : "");
        cursorRow.dataset.ui = "actor-live-cursor";
        if (cursorTargetRef) cursorRow.dataset.targetRef = cursorTargetRef;

        const cursorKind = !cursorTargetRef
          ? (isBrowserSession(s) ? "browser" : "read")
          : isCursorObj
            ? "object"
            : "read";
        const cMeta = pulseActionMeta(cursorKind);
        const cIco = document.createElement("span");
        cIco.className = "presence-action-icon";
        cIco.appendChild(cMeta.icon(12));
        cursorRow.appendChild(cIco);

        const cTxt = document.createElement("span");
        cTxt.className = "actor-cursor-text";
        cTxt.textContent = cursorText;
        cursorRow.appendChild(cTxt);

        if (s.cursor.at) {
          const cTm = document.createElement("span");
          cTm.className = "actor-trail-time";
          cTm.textContent = formatCompactActionTime(s.cursor.at);
          cTm.title = formatStamp(s.cursor.at);
          cursorRow.appendChild(cTm);
        }

        if (cursorClickable) {
          cursorRow.addEventListener("click", () => {
            if (isCursorEntry) {
              void openEntryInCenter(cursorTargetRef, { fromActor: true });
            } else if (isCursorObj) {
              void selectObjectByRef(cursorTargetRef, false);
            }
          });
        }
        cursorGroup.appendChild(cursorRow);
        card.appendChild(cursorGroup);
      }
    }

    const trailItems = [];
    if (Array.isArray(s.trail)) {
      for (const ti of s.trail) {
        if (ti) trailItems.push(ti);
      }
    }
    if (s.lastWrite && !trailItems.some((ti) => isSameTrailItem(ti, s.lastWrite))) {
      trailItems.push(s.lastWrite);
    }

    if (trailItems.length > 0 && pulseFresh) {
      const trailWrap = document.createElement("div");
      trailWrap.className = "actor-live-trail" + (hasCursorBlock ? " has-cursor-above" : "");
      let addedTrailRows = 0;
      for (const ti of trailItems.slice(0, 6)) {
        const text = pulseItemText(ti);
        if (!text) continue;
        if (addedTrailRows === 0) {
          const recentLbl = document.createElement("div");
          recentLbl.className = "actor-live-sublabel";
          recentLbl.textContent = st("actorLiveRecentLabel");
          trailWrap.appendChild(recentLbl);
        }
        addedTrailRows += 1;
        const tMeta = pulseActionMeta(ti.kind || "read");
        const targetRef = typeof ti.targetRef === "string" && ti.targetRef.trim() ? ti.targetRef.trim() : "";
        const isEntryTarget = targetRef.startsWith("rec_") || targetRef.startsWith("sea_");
        const isObjTarget = Boolean(targetRef && OBJECT_TAG_CHIP_RE.test(targetRef));
        const clickable = isEntryTarget || isObjTarget;

        const tRow = document.createElement(clickable ? "button" : "div");
        if (clickable) tRow.type = "button";
        tRow.className = "actor-trail-row" + (clickable ? " is-clickable" : "");
        tRow.dataset.ui = "actor-live-trail-row";
        if (targetRef) tRow.dataset.targetRef = targetRef;

        const ico = document.createElement("span");
        ico.className = "presence-action-icon" + (tMeta.isWrite ? " is-write" : "");
        ico.appendChild(tMeta.icon(12));
        tRow.appendChild(ico);

        const txt = document.createElement("span");
        txt.className = "actor-trail-text";
        txt.textContent = text;
        tRow.appendChild(txt);

        if (ti.at) {
          const tm = document.createElement("span");
          tm.className = "actor-trail-time";
          tm.textContent = formatCompactActionTime(ti.at);
          tm.title = formatStamp(ti.at);
          tRow.appendChild(tm);
        }

        if (clickable) {
          tRow.addEventListener("click", () => {
            if (isEntryTarget) {
              void openEntryInCenter(targetRef, { fromActor: true });
            } else if (isObjTarget) {
              void selectObjectByRef(targetRef, false);
            }
          });
        }
        trailWrap.appendChild(tRow);
      }
      if (addedTrailRows > 0) {
        card.appendChild(trailWrap);
      }
    }

    list.appendChild(card);
  }

  frag.appendChild(list);
  return frag;
}

function populateActorHeaderIdentity(headerEl, aa, livePulses) {
  if (!headerEl || !aa) return;
  const displayLabel = formatActorLabel({
    actorId: aa.actorId,
    actorDisplayName:
      aa.displayName || livePulses.find((p) => p.actorDisplayName)?.actorDisplayName || null,
  });
  const actorKind = aa.actorKind || livePulses[0]?.actorKind || null;
  const liveGroup = livePulses.length > 0 ? groupPulsesByActor(livePulses)[0] : null;

  const idCrumb = headerEl.querySelector('[data-ui="actor-crumb-id"]');
  if (idCrumb) idCrumb.textContent = "@" + aa.actorId;

  const av = headerEl.querySelector('[data-ui="actor-page-avatar"]');
  if (av) {
    clearEl(av);
    av.appendChild(actorKind === "human" ? ICONS.user() : ICONS.bot(16));
  }

  const h1 = headerEl.querySelector('[data-ui="actor-page-title"]');
  if (h1) h1.textContent = displayLabel;

  const dotSlot = headerEl.querySelector('[data-ui="actor-header-dot-slot"]');
  if (dotSlot) {
    clearEl(dotSlot);
    if (liveGroup) {
      const dot = document.createElement("span");
      dot.className = groupDotClass(liveGroup);
      dot.title = groupDotTitle(liveGroup);
      dot.setAttribute("aria-label", dot.title);
      dotSlot.appendChild(dot);
    }
  }

  const metaRow = headerEl.querySelector('[data-ui="actor-page-meta"]');
  if (metaRow) {
    clearEl(metaRow);
    const handleSpan = document.createElement("span");
    handleSpan.className = "actor-page-handle";
    handleSpan.textContent = "@" + aa.actorId;
    metaRow.appendChild(handleSpan);
    const metaParts = [];
    if (actorKind === "human" || actorKind === "agent") {
      metaParts.push(actorKind === "human" ? st("actorHumanMember") : st("actorAgent"));
    }
    if (livePulses.length > 0) {
      metaParts.push(
        livePulses.length + " " + (livePulses.length === 1 ? st("sessionSingle") : st("sessionsPlural")),
      );
    }
    if (metaParts.length > 0) {
      const sepSpan = document.createElement("span");
      sepSpan.textContent = "· " + metaParts.join(" · ");
      metaRow.appendChild(sepSpan);
    }
  }

  const ctxSlot = headerEl.querySelector('[data-ui="actor-header-context-slot"]');
  if (ctxSlot) {
    let focusedCtxKey = null;
    if (
      typeof document !== "undefined" &&
      document.activeElement &&
      typeof ctxSlot.contains === "function" &&
      ctxSlot.contains(document.activeElement)
    ) {
      focusedCtxKey = document.activeElement.dataset?.contextKey || null;
    }
    clearEl(ctxSlot);
    const activeRealms = [];
    const seenRealms = new Set();
    const activeKeys = [];
    const seenKeys = new Set();
    for (const p of livePulses) {
      const rp = p.cursor?.realmPath || p.realmPath;
      if (rp && !seenRealms.has(rp)) {
        seenRealms.add(rp);
        activeRealms.push(rp);
      }
      for (const k of p.keys || []) {
        if (k && !seenKeys.has(k)) {
          seenKeys.add(k);
          activeKeys.push(k);
        }
      }
    }
    if (activeRealms.length > 0 || activeKeys.length > 0) {
      const ctxBar = document.createElement("div");
      ctxBar.className = "actor-page-context-bar";
      for (const rp of activeRealms.slice(0, 6)) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "actor-context-chip";
        btn.dataset.contextKey = "realm:" + rp;
        btn.appendChild(ICONS.realm(12));
        const sp = document.createElement("span");
        sp.textContent = formatHumanRealmPath(rp);
        btn.appendChild(sp);
        btn.title = rp;
        btn.addEventListener("click", () => {
          void selectRealm(rp);
        });
        ctxBar.appendChild(btn);
      }
      const visibleObjRefSet = new Set(
        (state.visibleObjects || []).map((o) => String(o.canonicalRef || "").toLowerCase()),
      );
      for (const key of activeKeys.slice(0, 6)) {
        const isVisibleObj = visibleObjRefSet.has(String(key).toLowerCase());
        const chip = document.createElement(isVisibleObj ? "button" : "span");
        if (isVisibleObj) {
          chip.type = "button";
          chip.dataset.contextKey = "key:" + key;
        }
        chip.className = "actor-context-chip" + (isVisibleObj ? "" : " is-static");
        chip.textContent = key;
        if (isVisibleObj) {
          chip.addEventListener("click", () => {
            void selectObjectByRef(key, false);
          });
        }
        ctxBar.appendChild(chip);
      }
      ctxSlot.appendChild(ctxBar);
      if (focusedCtxKey) {
        const restoreEl = ctxSlot.querySelector(
          '[data-context-key="' + CSS.escape(focusedCtxKey) + '"]',
        );
        if (restoreEl && typeof restoreEl.focus === "function") {
          restoreEl.focus({ preventScroll: true });
        }
      }
    }
  }
}

function captureActorHistoryFocus(histSec) {
  if (
    !histSec ||
    typeof document === "undefined" ||
    !document.activeElement ||
    typeof histSec.contains !== "function" ||
    !histSec.contains(document.activeElement)
  ) {
    return null;
  }
  const active = document.activeElement;
  if (active.dataset?.ui === "actor-kind-filter" && active.dataset?.kindFilter) {
    return { type: "filter", kindFilter: active.dataset.kindFilter };
  }
  if (active.dataset?.ui === "actor-history-load-more") {
    return { type: "load-more" };
  }
  const row = typeof active.closest === "function"
    ? active.closest('[data-ui="actor-history-row"]')
    : null;
  if (row && row.dataset?.entryId) {
    if (active === row) {
      return { type: "row", entryId: row.dataset.entryId };
    }
    if (active.dataset?.chipKey) {
      return { type: "chip", entryId: row.dataset.entryId, chipKey: active.dataset.chipKey };
    }
  }
  return null;
}

function restoreActorHistoryFocus(histSec, snap) {
  if (!histSec || !snap) return;
  let target = null;
  if (snap.type === "filter" && snap.kindFilter) {
    target = histSec.querySelector(
      '[data-ui="actor-kind-filter"][data-kind-filter="' + CSS.escape(snap.kindFilter) + '"]',
    );
  } else if (snap.type === "load-more") {
    target = histSec.querySelector('[data-ui="actor-history-load-more"]');
  } else if (snap.type === "row" && snap.entryId) {
    target = histSec.querySelector(
      '[data-ui="actor-history-row"][data-entry-id="' + CSS.escape(snap.entryId) + '"]',
    );
  } else if (snap.type === "chip" && snap.entryId && snap.chipKey) {
    const row = histSec.querySelector(
      '[data-ui="actor-history-row"][data-entry-id="' + CSS.escape(snap.entryId) + '"]',
    );
    if (row) {
      target = row.querySelector('[data-chip-key="' + CSS.escape(snap.chipKey) + '"]');
    }
  }
  if (target && typeof target.focus === "function") {
    target.focus({ preventScroll: true });
  }
}

function populateActorHistorySection(histSec, aa) {
  if (!histSec || !aa) return;
  const canonicalOrder = [
    { key: "all", label: st("kindAll") },
    { key: "decision", label: st("kindDecision") },
    { key: "finding", label: st("kindFinding") },
    { key: "proposal", label: st("kindProposal") },
    { key: "claim", label: st("kindClaim") },
    { key: "rule", label: st("kindRule") },
    { key: "raw", label: st("actorActivityKindRaw") },
  ];

  // Mount header + canonical filter controls ONCE so pointer-press/focus survives background refreshes!
  let histHead = histSec.querySelector('[data-ui="actor-history-head"]');
  let histBody = histSec.querySelector('[data-ui="actor-history-body"]');
  if (!histHead || !histBody) {
    clearEl(histSec);
    histHead = document.createElement("div");
    histHead.className = "actor-section-head";
    histHead.dataset.ui = "actor-history-head";
    const histTitle = document.createElement("h2");
    histTitle.className = "actor-section-title";
    histTitle.appendChild(ICONS.history(13));
    const histLbl = document.createElement("span");
    histLbl.textContent = st("actorActivityHistoryHeading");
    histTitle.appendChild(histLbl);
    histHead.appendChild(histTitle);

    const filterGroup = document.createElement("div");
    filterGroup.className = "kind-filter-group";
    const markFilterPointerDown = () => {
      actorFilterPointerDown = true;
    };
    filterGroup.addEventListener("pointerdown", markFilterPointerDown);
    filterGroup.addEventListener("mousedown", markFilterPointerDown);
    for (const opt of canonicalOrder) {
      const fBtn = document.createElement("button");
      fBtn.type = "button";
      fBtn.className = "kind-filter-btn";
      fBtn.dataset.ui = "actor-kind-filter";
      fBtn.dataset.kindFilter = opt.key;
      fBtn.textContent = opt.label;
      fBtn.addEventListener("click", () => {
        const cur = state.actorActivity;
        if (!cur || (cur.kindFilter || "all") === opt.key) return;
        const hadPriorContent = Boolean(
          histBody.dataset.transitionPending === "1" ||
          (parseInt(histBody.dataset.holdMinHeight || "0", 10) || 0) > 0 ||
          histBody.querySelector(".actor-day-group") ||
          histBody.querySelector('[data-ui="actor-history-empty"]'),
        );
        const prevH =
          typeof histBody.getBoundingClientRect === "function"
            ? Math.round(histBody.getBoundingClientRect().height)
            : 0;
        if (hadPriorContent && prevH > 0 && histBody.style) {
          const curHold = parseInt(histBody.dataset.holdMinHeight || "0", 10) || 0;
          const nextHold = Math.max(curHold, prevH);
          histBody.dataset.holdMinHeight = String(nextHold);
          histBody.style.minHeight = nextHold + "px";
        }
        if (hadPriorContent) {
          histBody.dataset.transitionPending = "1";
          if (typeof createSmoothSlotController === "function") {
            createSmoothSlotController(histBody).freeze();
          }
        }
        histBody.setAttribute("aria-busy", "true");
        cur.kindFilter = opt.key;
        cur.items = [];
        cur.nextCursor = null;
        cur.hasMore = false;
        cur.desiredCount = ACTOR_ACTIVITY_PAGE_SIZE;
        cur.status = "loading";
        cur.revalidating = false;
        cur.error = null;
        cur.syncedChangeGen = -1;
        cur.pendingAppendScroll = null;
        cur.pendingFilterAnimate = true;
        cur.pendingDelayedLoading = hadPriorContent;
        if (!hydrateActorActivityPageInPlace()) render();
        const progTok = startWorkspaceNavProgress();
        void requestActorActivitySync(cur, { immediate: true, forceFullWindow: true }).finally(() => {
          stopWorkspaceNavProgress(progTok);
        });
      });
      filterGroup.appendChild(fBtn);
    }
    histHead.appendChild(filterGroup);
    histSec.appendChild(histHead);

    histBody = document.createElement("div");
    histBody.className = "actor-history-body-slot";
    histBody.dataset.ui = "actor-history-body";
    histSec.appendChild(histBody);
  }

  const releaseActorHistoryHold = () => {
    histBody.dataset.transitionPending = "";
    histBody.dataset.holdMinHeight = "";
    if (histBody.style && histBody.style.minHeight) {
      histBody.style.minHeight = "";
    }
    if (typeof histBody.removeAttribute === "function") {
      histBody.removeAttribute("aria-busy");
    } else if (typeof histBody.setAttribute === "function") {
      histBody.setAttribute("aria-busy", "false");
    }
  };

  const actorSlot = typeof createSmoothSlotController === "function"
    ? createSmoothSlotController(histBody, {
      onRelease: releaseActorHistoryHold,
    })
    : {
      hasStale: () => false,
      readStaleOpacity: () => 1,
      freeze: () => null,
      showLoading: (el) => { clearEl(histBody); histBody.appendChild(el); },
      clearImmediate: () => releaseActorHistoryHold(),
      commit: (nodes, cOpts = {}) => {
        clearEl(histBody);
        for (const n of nodes || []) { if (n) histBody.appendChild(n); }
        releaseActorHistoryHold();
        if (histBody.classList) {
          histBody.classList.remove("meru-panel-enter");
          histBody.classList.remove("meru-slot-enter");
          if (cOpts.mode === "replace") {
            void histBody.offsetWidth;
            histBody.classList.add("meru-panel-enter");
          }
        }
      },
    };

  const resolveActorScroll = () =>
    (typeof histBody.closest === "function" ? histBody.closest(".workspace-scroll") : null) ||
    (typeof document !== "undefined" && typeof document.querySelector === "function"
      ? document.querySelector(".workspace-scroll")
      : null);

  // Sync active/aria-pressed on the persistent filter buttons in place (zero DOM detach!)
  const activeFilter = aa.kindFilter || "all";
  for (const fBtn of histHead.querySelectorAll('[data-ui="actor-kind-filter"]')) {
    const isActive = fBtn.dataset.kindFilter === activeFilter;
    fBtn.classList.toggle("active", isActive);
    fBtn.setAttribute("aria-pressed", String(isActive));
  }

  const focusSnap = captureActorHistoryFocus(histBody);

  if (aa.revalidating || (aa.status === "loading" && aa.items.length === 0)) {
    if (histBody.classList) {
      histBody.classList.remove("meru-panel-enter");
      histBody.classList.remove("meru-slot-enter");
    }
    histBody.setAttribute("aria-busy", "true");
    const loadingEl = document.createElement("div");
    loadingEl.className = "actor-empty-hint" + (aa.pendingDelayedLoading ? " meru-loading-delayed" : "");
    loadingEl.dataset.ui = "actor-history-loading";
    loadingEl.textContent = st("actorActivityLoading");
    if (aa.pendingDelayedLoading && actorSlot.hasStale()) {
      actorSlot.showLoading(loadingEl);
    } else {
      if (!aa.pendingDelayedLoading) actorSlot.clearImmediate();
      clearEl(histBody);
      histBody.setAttribute("aria-busy", "true");
      histBody.appendChild(loadingEl);
    }
    restoreActorHistoryFocus(histBody, focusSnap);
    return;
  }

  if (aa.status === "error" && aa.items.length === 0) {
    aa.pendingFilterAnimate = false;
    aa.pendingDelayedLoading = false;
    aa.pendingAppendScroll = null;
    const errBox = document.createElement("div");
    errBox.className = "actor-error-box";
    errBox.dataset.ui = "actor-history-error";
    const errMsg = document.createElement("span");
    errMsg.textContent = aa.error || st("actorActivityLoadFailed");
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "small-btn";
    retryBtn.textContent = st("actorActivityRetry");
    retryBtn.addEventListener("click", () => {
      const cur = state.actorActivity;
      if (!cur) return;
      cur.status = "loading";
      cur.error = null;
      cur.pendingFilterAnimate = false;
      cur.pendingDelayedLoading = false;
      cur.pendingAppendScroll = null;
      if (!hydrateActorActivityPageInPlace()) render();
      const progTok = startWorkspaceNavProgress();
      void requestActorActivitySync(cur, { immediate: true, forceFullWindow: true }).finally(() => {
        stopWorkspaceNavProgress(progTok);
      });
    });
    errBox.appendChild(errMsg);
    errBox.appendChild(retryBtn);
    actorSlot.commit([errBox], { mode: "silent", enterTarget: histBody });
    restoreActorHistoryFocus(histBody, focusSnap);
    return;
  }

  const shouldAnimateFilterCommit = Boolean(
    aa.pendingFilterAnimate && aa.status === "done" && !aa.revalidating && !aa.error,
  );
  aa.pendingFilterAnimate = false;
  aa.pendingDelayedLoading = false;

  const filtered = getFilteredActorActivityItems();
  if (filtered.length === 0) {
    aa.pendingAppendScroll = null;
    const empty = document.createElement("div");
    empty.className = "actor-empty-hint";
    empty.dataset.ui = "actor-history-empty";
    empty.textContent = (aa.kindFilter && aa.kindFilter !== "all") ? st("noFilteredEntries") : st("actorActivityNoHistory");
    actorSlot.commit([empty], {
      mode: shouldAnimateFilterCommit ? "replace" : "silent",
      scrollEl: resolveActorScroll(),
      enterTarget: histBody,
    });
    restoreActorHistoryFocus(histBody, focusSnap);
    return;
  }

  const dayGroups = [];
  let curBucket = null;
  for (const item of filtered) {
    const dayLbl = formatActorDayBucketLabel(item.at || item.createdAt);
    if (!curBucket || curBucket.label !== dayLbl) {
      curBucket = { label: dayLbl, items: [] };
      dayGroups.push(curBucket);
    }
    curBucket.items.push(item);
  }

  const histNodes = [];
  for (const grp of dayGroups) {
    const grpEl = document.createElement("div");
    grpEl.className = "actor-day-group";
    if (grp.label) {
      const dayHead = document.createElement("div");
      dayHead.className = "actor-day-label";
      dayHead.textContent = grp.label;
      grpEl.appendChild(dayHead);
    }
    const listEl = document.createElement("div");
    listEl.className = "actor-history-list";

    for (const item of grp.items) {
      const isSeabed = item.sourceType === "seabed";
      const km = isSeabed
        ? { key: "raw", label: st("actorActivityKindRaw"), icon: ICONS.archive }
        : (typeof recordKindMeta === "function" ? recordKindMeta(item) : kindMeta(item));
      const row = document.createElement("div");
      row.className = "actor-history-row";
      row.dataset.ui = "actor-history-row";
      row.dataset.entryId = item.id;
      row.dataset.listEntryId = item.id;
      row.tabIndex = 0;

      const rowMain = document.createElement("div");
      rowMain.className = "actor-history-main";

      const icoWrap = document.createElement("span");
      icoWrap.className = "actor-history-icon";
      icoWrap.title = km.label;
      icoWrap.appendChild(km.icon(14));
      rowMain.appendChild(icoWrap);

      const bodyCol = document.createElement("div");
      bodyCol.className = "actor-history-body";

      const titleLine = document.createElement("div");
      titleLine.className = "actor-history-title-line";
      const titleEl = document.createElement("span");
      titleEl.className = "actor-history-title";
      let displayTitle = item.title || item.id;
      if (isSeabed && item.kind) {
        const rawKindLoc = pulseRawKindLabel(item.kind);
        if (rawKindLoc) {
          const locTitle = rawKindLoc.charAt(0).toUpperCase() + rawKindLoc.slice(1);
          const rawBase = String(item.kind);
          if (displayTitle === rawBase) {
            displayTitle = locTitle;
          } else if (displayTitle.startsWith(rawBase + " (")) {
            displayTitle = locTitle + displayTitle.slice(rawBase.length);
          }
        }
      }
      titleEl.textContent = displayTitle;
      titleLine.appendChild(titleEl);
      if (item.status === "superseded") {
        const stPill = document.createElement("span");
        stPill.className = "actor-history-status";
        stPill.textContent = st("statusSuperseded");
        titleLine.appendChild(stPill);
      }
      bodyCol.appendChild(titleLine);

      if (item.snippet && item.snippet !== item.title) {
        const snipEl = document.createElement("div");
        snipEl.className = "actor-history-snippet";
        snipEl.textContent = item.snippet;
        bodyCol.appendChild(snipEl);
      }

      const metaChips = document.createElement("div");
      metaChips.className = "actor-history-meta";
      if (item.realmPath) {
        const rChip = document.createElement("button");
        rChip.type = "button";
        rChip.className = "actor-history-chip";
        rChip.dataset.chipKey = "realm:" + item.realmPath;
        rChip.textContent = formatHumanRealmPath(item.realmPath);
        rChip.title = item.realmPath;
        rChip.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void selectRealm(item.realmPath);
        });
        metaChips.appendChild(rChip);
      }
      for (const ref of (item.about || []).slice(0, 4)) {
        const oChip = document.createElement("button");
        oChip.type = "button";
        oChip.className = "actor-history-chip";
        oChip.dataset.chipKey = "obj:" + ref;
        oChip.textContent = ref;
        oChip.title = ref;
        oChip.addEventListener("click", (ev) => {
          ev.stopPropagation();
          void selectObjectByRef(ref, false);
        });
        metaChips.appendChild(oChip);
      }
      if (metaChips.childNodes.length > 0) {
        bodyCol.appendChild(metaChips);
      }

      rowMain.appendChild(bodyCol);
      row.appendChild(rowMain);

      const tmEl = document.createElement("span");
      tmEl.className = "actor-history-time";
      tmEl.textContent = formatCompactActionTime(item.at || item.createdAt);
      if (item.at || item.createdAt) {
        tmEl.title = formatStamp(item.at || item.createdAt);
      }
      row.appendChild(tmEl);

      row.addEventListener("click", () => {
        if (typeof row.closest === "function" && row.closest('[data-meru-stale="1"]')) return;
        void openEntryInCenter(item.id, { fromActor: true });
      });
      row.addEventListener("keydown", (ev) => {
        if (
          ev.target &&
          ev.target !== row &&
          typeof ev.target.closest === "function" &&
          ev.target.closest("button, a, input")
        ) {
          return;
        }
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          void openEntryInCenter(item.id, { fromActor: true });
        }
      });
      listEl.appendChild(row);
    }

    grpEl.appendChild(listEl);
    histNodes.push(grpEl);
  }

  if (aa.hasMore) {
    const foot = document.createElement("div");
    foot.className = "entries-pagination-footer";
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    const isBusy = aa.status === "loading-more";
    moreBtn.className = "load-more-pill" + (isBusy ? " is-busy" : "");
    moreBtn.dataset.ui = "actor-history-load-more";
    moreBtn.setAttribute("aria-disabled", String(isBusy));
    moreBtn.textContent = isBusy ? st("loadingMoreEntries") : st("actorActivityLoadMore");
    moreBtn.addEventListener("click", () => {
      const cur = state.actorActivity;
      if (!cur || cur !== aa || cur.status === "loading-more") return;
      cur.pendingFilterAnimate = false;
      cur.pendingDelayedLoading = false;
      const curScroll = resolveActorScroll();
      const nextAppendSeq = (cur.appendSeq = (cur.appendSeq || 0) + 1);
      cur.pendingAppendScroll = curScroll ? { seq: nextAppendSeq, scrollTop: curScroll.scrollTop } : null;
      cur.desiredCount = Math.max(cur.desiredCount || ACTOR_ACTIVITY_PAGE_SIZE, cur.items.length) + ACTOR_ACTIVITY_PAGE_SIZE;
      cur.status = "loading-more";
      moreBtn.setAttribute("aria-disabled", "true");
      moreBtn.classList.add("is-busy");
      moreBtn.textContent = st("loadingMoreEntries");
      void requestActorActivitySync(cur, { immediate: true });
    });
    foot.appendChild(moreBtn);
    histNodes.push(foot);
  }
  const isLoadingMore = aa.status === "loading-more";
  const pendingAppend = aa.pendingAppendScroll;
  const useAppendMode = Boolean(
    !isLoadingMore && !shouldAnimateFilterCommit && pendingAppend && pendingAppend.seq === aa.appendSeq,
  );
  if (!isLoadingMore) {
    aa.pendingAppendScroll = null;
  }
  const actorCommitMode = isLoadingMore
    ? "silent"
    : (useAppendMode ? "append" : (shouldAnimateFilterCommit ? "replace" : "silent"));
  actorSlot.commit(histNodes, {
    mode: actorCommitMode,
    scrollEl: resolveActorScroll(),
    enterTarget: histBody,
    ...(useAppendMode ? { prevScrollTop: pendingAppend.scrollTop } : {}),
  });
  restoreActorHistoryFocus(histBody, focusSnap);
}

function captureActorLiveHostFocus(hostEl) {
  if (
    !hostEl ||
    typeof document === "undefined" ||
    !document.activeElement ||
    typeof hostEl.contains !== "function" ||
    !hostEl.contains(document.activeElement)
  ) {
    return null;
  }
  const active = document.activeElement;
  const card = typeof active.closest === "function"
    ? active.closest('[data-ui="actor-live-session"]')
    : null;
  return {
    sessionId: card?.dataset?.sessionId || "",
    ui: active.dataset?.ui || "",
    targetRef: active.dataset?.targetRef || "",
  };
}

function restoreActorLiveHostFocus(hostEl, snap) {
  if (!hostEl || !snap) return;
  const scope = snap.sessionId
    ? hostEl.querySelector(
        '[data-ui="actor-live-session"][data-session-id="' + CSS.escape(snap.sessionId) + '"]',
      )
    : hostEl;
  if (!scope) return;
  let target = null;
  if (snap.ui === "actor-session-realm") {
    target = scope.querySelector('[data-ui="actor-session-realm"]');
  } else if (snap.ui === "actor-live-cursor") {
    target = scope.querySelector('[data-ui="actor-live-cursor"]');
  } else if (snap.ui === "actor-live-trail-row" && snap.targetRef) {
    target = scope.querySelector(
      '[data-ui="actor-live-trail-row"][data-target-ref="' + CSS.escape(snap.targetRef) + '"]',
    );
  }
  if (target && typeof target.focus === "function") {
    target.focus({ preventScroll: true });
  }
}

let actorFilterPointerDown = false;
let actorLiveDeferredWhilePressed = false;

function releaseActorFilterPointerGuard() {
  if (!actorFilterPointerDown) return;
  actorFilterPointerDown = false;
  if (actorLiveDeferredWhilePressed) {
    actorLiveDeferredWhilePressed = false;
    setTimeout(() => {
      if (!actorFilterPointerDown && state.actorActivity && !state.openEntry) {
        updateActorLiveSectionInPlace();
      }
    }, 0);
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pointerup", releaseActorFilterPointerGuard, true);
  window.addEventListener("mouseup", releaseActorFilterPointerGuard, true);
  window.addEventListener("pointercancel", releaseActorFilterPointerGuard, true);
  window.addEventListener("blur", releaseActorFilterPointerGuard);
}

function updateActorLiveSectionInPlace() {
  const aa = state.actorActivity;
  if (!aa || state.openEntry) return;
  const pageEl = typeof document !== "undefined"
    ? document.querySelector('[data-ui="center-actor-page"]')
    : null;
  if (!pageEl) return;
  if (actorFilterPointerDown) {
    actorLiveDeferredWhilePressed = true;
    return;
  }
  const livePulses = getActorLivePulses(aa.actorId);
  const host = pageEl.querySelector('[data-ui="actor-live-body"]');
  if (host) {
    const focusSnap = captureActorLiveHostFocus(host);
    clearEl(host);
    host.appendChild(buildActorLiveSectionBody(aa, livePulses));
    restoreActorLiveHostFocus(host, focusSnap);
  }
  const cntEl = pageEl.querySelector('[data-ui="actor-live-count"]');
  if (cntEl) {
    cntEl.textContent = livePulses.length > 0 ? String(livePulses.length) : "";
  }
  const headerEl = pageEl.querySelector('[data-ui="actor-page-header"]');
  if (headerEl) {
    populateActorHeaderIdentity(headerEl, aa, livePulses);
  }
}

function hydrateActorActivityPageInPlace() {
  const aa = state.actorActivity;
  if (!isActorActivityActiveCenterView(aa) || typeof document === "undefined") return false;
  const pageEl = document.querySelector('[data-ui="center-actor-page"]');
  if (!pageEl) return false;
  if (normalizeActorKey(pageEl.dataset.actorId) !== normalizeActorKey(aa.actorId)) {
    return false;
  }
  pageEl.dataset.actorId = aa.actorId || "";
  if (actorFilterPointerDown) {
    // Keep sections above the filter bar frozen in height while pointer is held down on a filter pill.
    actorLiveDeferredWhilePressed = true;
  } else {
    const livePulses = getActorLivePulses(aa.actorId);
    const headerEl = pageEl.querySelector('[data-ui="actor-page-header"]');
    if (headerEl) populateActorHeaderIdentity(headerEl, aa, livePulses);
    const liveHost = pageEl.querySelector('[data-ui="actor-live-body"]');
    if (liveHost) {
      const focusSnap = captureActorLiveHostFocus(liveHost);
      clearEl(liveHost);
      liveHost.appendChild(buildActorLiveSectionBody(aa, livePulses));
      restoreActorLiveHostFocus(liveHost, focusSnap);
    }
    const cntEl = pageEl.querySelector('[data-ui="actor-live-count"]');
    if (cntEl) {
      cntEl.textContent = livePulses.length > 0 ? String(livePulses.length) : "";
    }
  }
  const histSec = pageEl.querySelector('[data-ui="actor-history-section"]');
  if (histSec) populateActorHistorySection(histSec, aa);
  return true;
}

function buildActorActivityPage() {
  const aa = state.actorActivity;
  const main = document.createElement("main");
  main.className = "workspace-col actor-page-col";
  main.dataset.ui = "center-actor-page";
  main.dataset.actorId = aa?.actorId || "";

  const navProg = document.createElement("div");
  navProg.className = "workspace-nav-progress" + (state.navProgressActive ? " is-loading" : "");
  navProg.dataset.ui = "workspace-nav-progress";
  navProg.setAttribute("aria-hidden", "true");
  main.appendChild(navProg);

  const scroll = document.createElement("div");
  scroll.className = "workspace-scroll actor-page-scroll";

  const canvas = document.createElement("div");
  canvas.className = "actor-page-canvas";

  const livePulses = getActorLivePulses(aa.actorId);

  // 1. Header
  const header = document.createElement("header");
  header.className = "actor-page-header";
  header.dataset.ui = "actor-page-header";

  const headTop = document.createElement("div");
  headTop.className = "actor-page-head-top";

  const crumbNav = document.createElement("nav");
  crumbNav.className = "object-breadcrumb";
  crumbNav.setAttribute("aria-label", "Breadcrumb");

  const realmBtn = document.createElement("button");
  realmBtn.type = "button";
  realmBtn.className = "object-crumb-btn";
  realmBtn.dataset.ui = "actor-crumb-realm";
  realmBtn.title = st("actorActivityBackToRealm");
  realmBtn.textContent = state.activeRealmPath || "/";
  realmBtn.addEventListener("click", () => {
    closeActorActivityView();
  });
  crumbNav.appendChild(realmBtn);

  const sep1 = document.createElement("span");
  sep1.className = "object-crumb-sep";
  sep1.setAttribute("aria-hidden", "true");
  sep1.textContent = "›";
  crumbNav.appendChild(sep1);

  const actCrumb = document.createElement("span");
  actCrumb.className = "object-crumb-kind";
  actCrumb.textContent = st("actorActivityBreadcrumb");
  crumbNav.appendChild(actCrumb);

  const sep2 = document.createElement("span");
  sep2.className = "object-crumb-sep";
  sep2.setAttribute("aria-hidden", "true");
  sep2.textContent = "›";
  crumbNav.appendChild(sep2);

  const idCrumb = document.createElement("span");
  idCrumb.className = "object-crumb-name";
  idCrumb.dataset.ui = "actor-crumb-id";
  crumbNav.appendChild(idCrumb);
  headTop.appendChild(crumbNav);

  const headActions = document.createElement("div");
  headActions.className = "actor-page-actions";
  const copyIdBtn = makeIconBtn(ICONS.copy(), st("copyActorId"), () => {
    const curId = state.actorActivity?.actorId || aa.actorId;
    void copyText(curId, st("copiedToast", curId));
  });
  copyIdBtn.dataset.ui = "actor-copy-id-btn";
  headActions.appendChild(copyIdBtn);

  const refreshBtn = makeIconBtn(ICONS.refresh(), st("refreshTooltip"), () => {
    const cur = state.actorActivity || aa;
    void openActorActivityInCenter(cur.actorId, {
      focusSessionId: cur.focusSessionId,
      replaceUrl: true,
      silent: true,
    });
  });
  refreshBtn.dataset.ui = "actor-refresh-btn";
  headActions.appendChild(refreshBtn);
  headTop.appendChild(headActions);
  header.appendChild(headTop);

  const titleRow = document.createElement("div");
  titleRow.className = "actor-page-title-row";

  const av = document.createElement("span");
  av.className = "actor-page-avatar";
  av.dataset.ui = "actor-page-avatar";
  titleRow.appendChild(av);

  const h1 = document.createElement("h1");
  h1.className = "actor-page-title";
  h1.dataset.ui = "actor-page-title";
  titleRow.appendChild(h1);

  const dotSlot = document.createElement("span");
  dotSlot.className = "actor-header-dot-slot";
  dotSlot.dataset.ui = "actor-header-dot-slot";
  titleRow.appendChild(dotSlot);
  header.appendChild(titleRow);

  const metaRow = document.createElement("div");
  metaRow.className = "actor-page-meta";
  metaRow.dataset.ui = "actor-page-meta";
  header.appendChild(metaRow);

  const ctxSlot = document.createElement("div");
  ctxSlot.dataset.ui = "actor-header-context-slot";
  header.appendChild(ctxSlot);

  populateActorHeaderIdentity(header, aa, livePulses);
  canvas.appendChild(header);

  // 2. Live Now Section (live pulses + trail, updates silently in place on 10s poll)
  const liveSec = document.createElement("section");
  liveSec.className = "actor-section";
  liveSec.dataset.ui = "actor-live-section";

  const liveHead = document.createElement("div");
  liveHead.className = "actor-section-head";
  const liveTitle = document.createElement("h2");
  liveTitle.className = "actor-section-title";
  liveTitle.appendChild(ICONS.activity(13));
  const liveLbl = document.createElement("span");
  liveLbl.textContent = st("actorActivityLiveHeading");
  liveTitle.appendChild(liveLbl);
  const liveCnt = document.createElement("span");
  liveCnt.className = "actor-section-count";
  liveCnt.dataset.ui = "actor-live-count";
  liveCnt.textContent = livePulses.length > 0 ? String(livePulses.length) : "";
  liveTitle.appendChild(liveCnt);
  liveHead.appendChild(liveTitle);
  liveSec.appendChild(liveHead);

  const liveBody = document.createElement("div");
  liveBody.dataset.ui = "actor-live-body";
  liveBody.appendChild(buildActorLiveSectionBody(aa, livePulses));
  liveSec.appendChild(liveBody);
  canvas.appendChild(liveSec);

  // 3. Committed History Section
  const histSec = document.createElement("section");
  histSec.className = "actor-section";
  histSec.dataset.ui = "actor-history-section";
  populateActorHistorySection(histSec, aa);

  canvas.appendChild(histSec);
  scroll.appendChild(canvas);
  main.appendChild(scroll);
  return main;
}

/* ==================== Main Workspace ==================== */

function buildWorkspace() {
  activeCanvasSearchUpdater = null;
  activeRealmSearchUpdater = null;
  activeObjectStreamSearchUpdater = null;
  if (state.openEntry) {
    return buildDocumentReader();
  }
  if (state.canvasSearch.active) {
    return buildCanvasSearchView();
  }
  if (state.selectedObject) {
    return buildObjectPage();
  }
  if (state.actorActivity) {
    return buildActorActivityPage();
  }
  if (state.unfiledTriageOpen) {
    return buildUnfiledTriageView();
  }
  const main = document.createElement("main");
  main.className = "workspace-col";

  const navProg = document.createElement("div");
  navProg.className = "workspace-nav-progress" + (state.navProgressActive ? " is-loading" : "");
  navProg.dataset.ui = "workspace-nav-progress";
  navProg.setAttribute("aria-hidden", "true");
  main.appendChild(navProg);

  const rules = state.brief?.middleMind?.rules?.items || [];
  const rc = state.realmCounts[state.activeRealmPath] || {};
  const nonRuleEntries = state.realmEntries.filter((x) => !isRuleAsset(x));
  const directEntriesCount = state.brief?.buckets?.conclusions ?? rc.directConclusions ?? nonRuleEntries.length;
  const activeRealmObj = state.realms.find((r) => r.path === state.activeRealmPath);

  const head = document.createElement("div");
  head.className = "workspace-header";

  const titleRow = document.createElement("div");
  titleRow.className = "title-row";

  const h1 = document.createElement("h1");
  h1.className = "page-title";
  h1.textContent = state.activeRealmPath === "/inbox" ? st("tabInbox") : realmDisplayName(activeRealmObj);
  titleRow.appendChild(h1);
  head.appendChild(titleRow);

  const scopeText = state.brief?.realm?.scope || activeRealmObj?.scope || "";
  if (scopeText) {
    const scopeP = document.createElement("p");
    scopeP.className = "scope-line";
    scopeP.textContent = scopeText;
    head.appendChild(scopeP);
  }

  // Contextual inline Active Peers strip (hosted for live in-place pulse_refresh updates)
  const realmPeersHost = document.createElement("div");
  realmPeersHost.dataset.ui = "realm-peers-host";
  const realmPeersBarEl = typeof buildRealmPeersBarEl === "function"
    ? buildRealmPeersBarEl()
    : null;
  if (realmPeersBarEl) {
    realmPeersHost.appendChild(realmPeersBarEl);
  } else {
    realmPeersHost.hidden = true;
  }
  head.appendChild(realmPeersHost);

  // Clean 3-tab bar (+ conditional Inbox tab when /inbox exists); count pills hidden when 0
  const tabs = document.createElement("div");
  tabs.className = "tab-bar";
  tabs.setAttribute("role", "tablist");

  const briefStats = state.realmGovernanceStats || state.brief?.governanceStats || null;
  const bindingRulesCount = typeof briefStats?.bindingCount === "number" ? briefStats.bindingCount : rules.length;
  const methodologiesCount = typeof briefStats?.methodologyCount === "number"
    ? briefStats.methodologyCount
    : (Array.isArray(state.realmMethodologies) ? state.realmMethodologies.length : (state.brief?.middleMind?.methodologies?.length || 0));
  const tabDefs = [
    { id: "entries", label: st("tabEntries"), icon: ICONS.entries, count: Math.max(directEntriesCount, nonRuleEntries.length) },
    { id: "objects", label: st("tabObjects"), icon: ICONS.objects, count: state.realmObjects.length },
    { id: "rules", label: st("tabRules"), icon: ICONS.rules, count: bindingRulesCount + methodologiesCount },
  ];
  if (state.hasInboxRealm) {
    tabDefs.push({ id: "inbox", label: st("tabInbox"), icon: ICONS.inbox, count: state.inboxEntries.length });
  }

  for (let tabIdx = 0; tabIdx < tabDefs.length; tabIdx += 1) {
    const t = tabDefs[tabIdx];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "tab");
    btn.className = "tab-btn" + (state.activeTab === t.id ? " active" : "");
    btn.setAttribute("aria-selected", String(state.activeTab === t.id));
    btn.dataset.tab = t.id;
    if (t.id === "inbox") {
      btn.title = st("inboxTooltip");
    }
    const ico = document.createElement("span");
    ico.className = "tab-icon";
    ico.appendChild(t.icon());
    const lbl = document.createElement("span");
    lbl.textContent = t.label;
    btn.appendChild(ico);
    btn.appendChild(lbl);
    if (typeof t.count === "number" && t.count > 0) {
      const cnt = document.createElement("span");
      cnt.className = "tab-count";
      cnt.textContent = fmtNum(t.count);
      btn.appendChild(cnt);
    }
    btn.addEventListener("click", () => {
      if (state.activeTab === t.id) return;
      advanceNavEpoch();
      const prevIdx = tabDefs.findIndex((x) => x.id === state.activeTab);
      const dir = prevIdx >= 0 && tabIdx < prevIdx ? -1 : 1;
      state.activeTab = t.id;
      syncUrlFromState(true);
      renderWithNav({ kind: "tab", dir });
    });
    tabs.appendChild(btn);
  }
  const inkBar = document.createElement("span");
  inkBar.className = "tab-ink";
  inkBar.dataset.ui = "tab-ink";
  inkBar.setAttribute("aria-hidden", "true");
  tabs.appendChild(inkBar);
  head.appendChild(tabs);
  main.appendChild(head);

  const scroll = document.createElement("div");
  scroll.className = "workspace-scroll";

  if (state.activeTab === "entries") {
    if (state.activeRealmPath === "/inbox" && state.hasInboxRealm && state.inboxEntries.length > 0) {
      scroll.appendChild(buildInboxTriageSection());
    } else {
      scroll.appendChild(buildEntriesSection(rules, rc));
    }
  } else if (state.activeTab === "objects") {
    scroll.appendChild(buildObjectsSection());
  } else if (state.activeTab === "rules") {
    scroll.appendChild(buildRulesSection(rules));
  } else if (state.activeTab === "inbox") {
    scroll.appendChild(buildInboxTriageSection());
  }

  main.appendChild(scroll);
  return main;
}

/* ==================== Right Properties Rail ==================== */

function buildPropList(rows) {
  const list = document.createElement("dl");
  list.className = "prop-list";
  for (const row of rows) {
    if (!row || row.value === undefined || row.value === null || row.value === "") continue;
    const item = document.createElement("div");
    item.className = "prop-row";
    const dt = document.createElement("dt");
    dt.className = "prop-label";
    dt.textContent = row.label;
    const dd = document.createElement("dd");
    dd.className = "prop-value" + (row.mono ? " mono" : "");

    if (row.copyValue) {
      const wrap = document.createElement("span");
      wrap.className = "prop-id-wrap";
      const valSpan = document.createElement("span");
      valSpan.className = "prop-id-text";
      valSpan.textContent = String(row.value);
      valSpan.title = String(row.value);
      const cpBtn = makeIconBtn(
        ICONS.copy(),
        row.copyLabel || st("copyId"),
        () => { void copyText(row.copyValue, st("copiedToast", row.copyValue)); },
        "prop-copy-btn",
      );
      cpBtn.dataset.ui = row.copyUi || "prop-copy-id";
      wrap.appendChild(valSpan);
      wrap.appendChild(cpBtn);
      dd.appendChild(wrap);
    } else if (typeof row.onClick === "function") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "prop-value-btn" + (row.mono ? " mono" : "");
      btn.textContent = String(row.value);
      btn.title = row.title || String(row.value);
      btn.addEventListener("click", row.onClick);
      dd.appendChild(btn);
    } else {
      dd.textContent = String(row.value);
      dd.title = row.title || String(row.value);
    }
    item.appendChild(dt);
    item.appendChild(dd);
    list.appendChild(item);
  }
  return list;
}

function buildInspector() {
  const aside = document.createElement("aside");
  aside.className = "inspector-col";
  aside.dataset.ui = "properties-rail";

  const focusEntry = state.openEntry || state.focusedEntry;

  const head = document.createElement("div");
  head.className = "inspector-head";
  const heading = document.createElement("span");
  heading.className = "inspector-heading";
  heading.textContent = state.selectedObject
    ? st("objectProperties")
    : (focusEntry ? st("properties") : st("realmProperties"));
  head.appendChild(heading);

  const headActions = document.createElement("div");
  headActions.className = "inspector-head-actions";
  if (focusEntry || state.selectedObject) {
    const actionsBtn = makeIconBtn(ICONS.dots(), st("actions"), (ev) => {
      ev.stopPropagation();
      state.popover = {
        kind: "rail-actions",
        anchorRect: rectOf(actionsBtn),
        placement: "below-end",
        entry: focusEntry || null,
        object: state.selectedObject || null,
      };
      renderPopoverLayer();
    });
    actionsBtn.dataset.ui = "rail-actions-trigger";
    headActions.appendChild(actionsBtn);
  }
  headActions.appendChild(makeIconBtn(ICONS.close(), st("closeInspector"), () => {
    state.inspectorOpen = false;
    state.inspectorPinned = false;
    render();
  }));
  head.appendChild(headActions);
  aside.appendChild(head);

  const scroll = document.createElement("div");
  scroll.className = "inspector-scroll";

  // Mode 1: Object focus (optional metadata drawer — read-only, zero settle/rule mutation controls)
  if (state.selectedObject) {
    const card = state.selectedObject;
    const title = document.createElement("h3");
    title.className = "inspector-title";
    title.textContent = card.name || card.ref;
    scroll.appendChild(title);

    const objMeta = card.object || null;
    const rawAliases = Array.isArray(card.aliases)
      ? card.aliases
      : (Array.isArray(objMeta?.aliases) ? objMeta.aliases : []);
    const aliases = rawAliases.filter(Boolean);
    const stateVal = objMeta?.state
      ? (objMeta.stateLabel ? (objectStateLabel(objMeta.state) + " · " + objMeta.stateLabel) : objectStateLabel(objMeta.state))
      : null;

    scroll.appendChild(buildPropList([
      { label: st("propRef"), value: card.ref, mono: true, copyValue: card.ref, copyLabel: st("copyRef") },
      objMeta?.id ? { label: st("propId"), value: objMeta.id, mono: true, copyValue: objMeta.id, copyLabel: st("copyId") } : null,
      { label: st("propKind"), value: objectKindLabel(card.kind) },
      {
        label: st("propRealm"),
        value: card.realmPath,
        mono: true,
        onClick: card.realmPath ? () => { void selectRealm(card.realmPath, "entries"); } : null,
      },
      card.parentRef ? {
        label: st("propParent"),
        value: card.parentRef,
        mono: true,
        onClick: () => { void selectObjectByRef(card.parentRef, false); },
      } : null,
      objMeta?.scope ? { label: st("propScope"), value: objMeta.scope } : null,
      stateVal ? { label: st("propState"), value: stateVal } : null,
      objMeta?.stateSince ? { label: st("propRecorded"), value: formatStamp(objMeta.stateSince), mono: true } : null,
    ]));

    if (aliases.length > 0) {
      const sec = document.createElement("div");
      sec.className = "rail-section";
      const lbl = document.createElement("div");
      lbl.className = "rail-section-head";
      lbl.textContent = st("propAliases");
      sec.appendChild(lbl);

      const chipWrap = document.createElement("div");
      chipWrap.className = "rail-chip-wrap";
      for (const alias of aliases) {
        const chip = document.createElement("span");
        chip.className = "rail-alias-chip";
        chip.textContent = String(alias);
        chipWrap.appendChild(chip);
      }
      sec.appendChild(chipWrap);
      scroll.appendChild(sec);
    }

    aside.appendChild(scroll);
    return aside;
  }

  // Mode 2: Entry focus
  if (focusEntry) {
    const e = focusEntry;
    const isRedacted = Boolean(e.redactedAt) || e.status === "retracted";
    const km = typeof recordKindMeta === "function" ? recordKindMeta(e) : kindMeta(e);
    const sm = statusMeta(e.status, isRedacted);

    if (!state.openEntry) {
      const title = document.createElement("h3");
      title.className = "inspector-title";
      title.textContent = isRedacted ? st("redactedTitle") : String(e.title || st("kindEntry"));
      scroll.appendChild(title);

      const snippet = isRedacted ? "" : String(e.snippet || e.body || "").trim();
      if (snippet) {
        const ex = document.createElement("p");
        ex.className = "rail-focus-excerpt";
        ex.textContent = snippet.slice(0, 220);
        scroll.appendChild(ex);
      }

      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "meru-btn rail-open-btn";
      openBtn.dataset.ui = "rail-open-doc";
      openBtn.appendChild(ICONS.bookOpen());
      const lbl = document.createElement("span");
      lbl.textContent = st("openDocument");
      openBtn.appendChild(lbl);
      openBtn.addEventListener("click", () => {
        void openEntryInCenter(e.id, {
          includeDescendantSeabed: Boolean(e.includeDescendantSeabed),
        });
      });
      scroll.appendChild(openBtn);
    }

    scroll.appendChild(buildPropList([
      { label: st("propId"), value: e.id, mono: true, copyValue: e.id, copyLabel: st("copyId"), copyUi: "inspector-copy-id" },
      { label: st("propKind"), value: km.label },
      { label: st("propStatus"), value: sm.label },
      {
        label: st("propRealm"),
        value: e.realmPath || state.activeRealmPath,
        mono: true,
        onClick: () => { void selectRealm(e.realmPath || state.activeRealmPath); },
      },
      { label: st("propAuthor"), value: formatAuthorName(e) || null },
      {
        label: st("propRecorded"),
        value: formatStamp(e.occurredAt || e.createdAt),
        mono: true,
      },
      { label: st("propSource"), value: e.sourceRef || null, mono: true },
      e.parentEntryId
        ? {
            label: st("attachmentParentEntry"),
            value: e.parentEntryId,
            mono: true,
            onClick: () => {
              void openEntryInCenter(e.parentEntryId, {
                includeDescendantSeabed: Boolean(e.includeDescendantSeabed),
              });
            },
          }
        : null,
    ]));

    // Attachments — pinned in the right properties rail for both full entry view and quick-peek focus
    if (!isRedacted && typeof buildAttachmentStrip === "function") {
      const railAttStrip = buildAttachmentStrip(e, "inspector");
      if (railAttStrip) {
        const sec = document.createElement("div");
        sec.className = "rail-section";
        sec.dataset.ui = "inspector-attachments";

        const headRow = document.createElement("div");
        headRow.className = "rail-section-head";
        const hLeft = document.createElement("span");
        hLeft.textContent = st("attachmentsLabel");
        const hRight = document.createElement("span");
        hRight.textContent = String(railAttStrip.childElementCount);
        headRow.appendChild(hLeft);
        headRow.appendChild(hRight);
        sec.appendChild(headRow);
        sec.appendChild(railAttStrip);
        scroll.appendChild(sec);
      }
    }

    // Linked Objects & Resource Tags — hidden when empty
    const objRefItems = Array.isArray(e.objectRefs) && e.objectRefs.length > 0
      ? e.objectRefs.map((o) => o.ref).filter(Boolean)
      : (Array.isArray(e.objectIds) ? e.objectIds : []);
    const linkedRefs = [
      ...objRefItems,
      ...(Array.isArray(e.refs) ? e.refs : []),
      ...(Array.isArray(e.resourceTags) ? e.resourceTags.map((t) => "#" + t) : []),
    ].filter(Boolean);
    const uniqueRefs = Array.from(new Set(linkedRefs));
    if (uniqueRefs.length > 0) {
      const sec = document.createElement("div");
      sec.className = "rail-section";
      const lbl = document.createElement("div");
      lbl.className = "rail-section-head";
      lbl.textContent = st("linkedRefs");
      sec.appendChild(lbl);

      const chipWrap = document.createElement("div");
      chipWrap.className = "rail-chip-wrap";
      for (const ref of uniqueRefs) {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "rail-ref-chip";
        chip.textContent = ref;
        chip.addEventListener("click", () => {
          if (ref.startsWith("#")) {
            const rawTag = ref.slice(1);
            if (OBJECT_TAG_CHIP_RE.test(rawTag)) {
              void selectObjectByRef(rawTag, false);
            } else {
              void copyText(ref, st("copiedToast", ref));
            }
          } else {
            void selectObjectByRef(ref, false);
          }
        });
        chipWrap.appendChild(chip);
      }
      sec.appendChild(chipWrap);
      scroll.appendChild(sec);
    }

    // Supersede History — hidden if <= 1 revision
    if (state.selectedChain && Array.isArray(state.selectedChain.nodes) && state.selectedChain.nodes.length > 1) {
      const sec = document.createElement("div");
      sec.className = "rail-section";

      const chLabel = document.createElement("div");
      chLabel.className = "rail-section-head";
      const cLeft = document.createElement("span");
      cLeft.textContent = st("supersedeChain");
      const cRight = document.createElement("span");
      cRight.textContent = String(state.selectedChain.nodes.length);
      chLabel.appendChild(cLeft);
      chLabel.appendChild(cRight);
      sec.appendChild(chLabel);

      const rail = document.createElement("div");
      rail.className = "chain-rail";
      for (const n of state.selectedChain.nodes) {
        const nKm = typeof recordKindMeta === "function" ? recordKindMeta(n) : kindMeta(n);
        const nRedacted = Boolean(n.redactedAt) || n.status === "retracted";
        const nSm = statusMeta(n.status, nRedacted);
        const node = document.createElement("button");
        node.type = "button";
        const isHead = n.id === state.selectedChain.currentHeadId;
        const isCurr = n.id === e.id;
        node.className = "chain-node" + (isHead ? " head" : "") + (isCurr ? " current" : "");
        const nt = document.createElement("div");
        nt.className = "chain-node-title";
        nt.textContent = n.title || st("kindEntry");
        const nm = document.createElement("div");
        nm.className = "chain-node-meta";
        const nmText = document.createElement("span");
        nmText.textContent = [
          isHead ? st("headTag") : null,
          nKm.label,
          nSm.notable ? nSm.label : null,
        ].filter(Boolean).join(" · ");
        nm.appendChild(nmText);
        if (!nRedacted && typeof buildAttachmentCountBadge === "function") {
          const nAttBadge = buildAttachmentCountBadge(n.attachmentCount);
          if (nAttBadge) {
            nm.appendChild(nAttBadge);
          }
        }
        node.appendChild(nt);
        node.appendChild(nm);
        node.addEventListener("click", () => { void openEntryInCenter(n.id); });
        rail.appendChild(node);
      }
      sec.appendChild(rail);
      scroll.appendChild(sec);
    }

    // Active Peers touching this realm/entry — hosted for live in-place pulse_refresh updates
    const entryPeersHost = document.createElement("div");
    entryPeersHost.dataset.ui = "inspector-entry-peers-host";
    const entryPeersSec = typeof buildInspectorEntryPeersSectionEl === "function"
      ? buildInspectorEntryPeersSectionEl(e)
      : null;
    if (entryPeersSec) {
      entryPeersHost.appendChild(entryPeersSec);
    } else {
      entryPeersHost.hidden = true;
    }
    scroll.appendChild(entryPeersHost);

    // Contextual CLI Governance Command Box — shown only on explicit request
    if (state.railCliCommand) {
      const cliBlock = document.createElement("div");
      cliBlock.className = "rail-section rail-cli-box";
      cliBlock.dataset.ui = "rail-cli-box";
      const top = document.createElement("div");
      top.className = "rail-section-head";
      const lbl = document.createElement("span");
      lbl.textContent = state.railCliCommand.label || "CLI";
      top.appendChild(lbl);
      top.appendChild(makeIconBtn(ICONS.close(), st("dismiss"), () => {
        state.railCliCommand = null;
        render();
      }));
      cliBlock.appendChild(top);

      const note = document.createElement("p");
      note.className = "cli-boundary-note";
      note.textContent = st("cliRequiresBearer");
      cliBlock.appendChild(note);

      const cmdRow = document.createElement("div");
      cmdRow.className = "cli-cmd-row";
      const cmdCode = document.createElement("code");
      cmdCode.className = "cli-cmd-text";
      cmdCode.textContent = state.railCliCommand.cmd;
      cmdCode.title = state.railCliCommand.cmd;
      cmdRow.appendChild(cmdCode);
      cmdRow.appendChild(makeIconBtn(ICONS.copy(), st("copyCmd"), () => copyText(state.railCliCommand.cmd)));
      cliBlock.appendChild(cmdRow);
      scroll.appendChild(cliBlock);
    }

    aside.appendChild(scroll);
    return aside;
  }

  // Mode 3: Realm properties (when inspector explicitly toggled open with nothing selected)
  const activeRealmObj = state.realms.find((r) => r.path === state.activeRealmPath);
  const rc = state.realmCounts[state.activeRealmPath] || {};
  const gStats = state.realmGovernanceStats || state.brief?.governanceStats || null;
  const rulesCount = typeof gStats?.bindingCount === "number"
    ? gStats.bindingCount
    : (state.brief?.middleMind?.rules?.items?.length || 0);
  const methCount = typeof gStats?.methodologyCount === "number"
    ? gStats.methodologyCount
    : (Array.isArray(state.realmMethodologies)
      ? state.realmMethodologies.length
      : (state.brief?.middleMind?.methodologies?.length || 0));
  const realmProps = [
    { label: st("propPath"), value: state.activeRealmPath, mono: true },
    { label: st("propName"), value: realmDisplayName(activeRealmObj) },
    { label: st("propEntries"), value: fmtNum(rc.subtreeConclusions ?? rc.directConclusions ?? 0), mono: true },
    { label: st("propObjects"), value: fmtNum(rc.subtreeObjects ?? state.realmObjects.length), mono: true },
    { label: st("propRules"), value: fmtNum(rulesCount), mono: true },
  ];
  if (methCount > 0) {
    realmProps.push({ label: st("propMethodologies"), value: fmtNum(methCount), mono: true });
  }
  scroll.appendChild(buildPropList(realmProps));

  const inspectorRealmPeersHost = document.createElement("div");
  inspectorRealmPeersHost.dataset.ui = "inspector-realm-peers-host";
  const inspectorRealmPeersSec = typeof buildInspectorRealmPeersSectionEl === "function"
    ? buildInspectorRealmPeersSectionEl()
    : null;
  if (inspectorRealmPeersSec) {
    inspectorRealmPeersHost.appendChild(inspectorRealmPeersSec);
  } else {
    inspectorRealmPeersHost.hidden = true;
  }
  scroll.appendChild(inspectorRealmPeersHost);

  aside.appendChild(scroll);
  return aside;
}

function buildRealmPeersBarEl() {
  const realmPeers = (state.pulses || []).filter(
    (p) => p.realmPath === state.activeRealmPath && p.active && p.sessionId !== state.selfPulseSessionId,
  );
  if (realmPeers.length === 0) return null;

  const peersBar = document.createElement("div");
  peersBar.className = "realm-peers-bar";
  peersBar.dataset.ui = "realm-peers-bar";

  const peersLbl = document.createElement("span");
  peersLbl.className = "realm-peers-label";
  peersLbl.textContent = st("activeHere");
  peersBar.appendChild(peersLbl);

  const groupsByActor = new Map(groupPulsesByActor(state.pulses).map((g) => [g.actorId, g]));
  const shownPeers = realmPeers.slice(0, 4);
  for (const peer of shownPeers) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "peer-chip";
    const dot = document.createElement("span");
    dot.className = sessionDotClass(peer);
    dot.title = sessionDotTitle(peer);
    const who = document.createElement("span");
    who.className = "peer-chip-who";
    const peerLabel = formatActorLabel(peer);
    who.textContent = peer.clientHint ? (peerLabel + " · " + peer.clientHint) : peerLabel;
    chip.appendChild(dot);
    chip.appendChild(who);

    const pulseStale = isPulseServerStale();
    const summary = pulseStale ? "" : (peer.note || sessionActivityText(peer) || "");
    if (summary) {
      const ctx = document.createElement("span");
      ctx.className = "peer-chip-ctx";
      ctx.textContent = summary;
      chip.appendChild(ctx);
    }

    const age = document.createElement("span");
    age.className = "peer-chip-age";
    age.textContent = formatCompactActionTime(getSessionActionTimestamp(peer)) || (peer.online ? st("nowTag") : formatPulseAge(peer.ageSeconds));
    chip.appendChild(age);

    const peerIdentity = peerLabel !== peer.actorId ? (peerLabel + " (@" + peer.actorId + ")") : peer.actorId;
    chip.title = dedupTooltipParts([
      peerIdentity + " (" + (peer.actorKind === "human" ? st("actorHuman") : st("actorAgent")) + (peer.clientHint ? ", " + peer.clientHint : "") + " " + shortSessionHandle(peer.sessionId) + ")",
      !pulseStale && peer.note ? ('"' + peer.note + '"') : "",
      !pulseStale ? (sessionActivityText(peer) || "") : "",
    ]);

    chip.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const group = groupsByActor.get(peer.actorId) || {
        actorId: peer.actorId,
        actorDisplayName: peer.actorDisplayName || null,
        actorKind: peer.actorKind,
        online: peer.online,
        active: peer.active,
        sessions: [peer],
      };
      state.popover = {
        kind: "member-card",
        anchorRect: rectOf(chip),
        placement: "below",
        group,
        pulse: peer,
        singleSession: true,
      };
      renderPopoverLayer();
    });
    peersBar.appendChild(chip);
  }

  if (realmPeers.length > shownPeers.length) {
    const more = document.createElement("span");
    more.className = "realm-peers-more";
    more.textContent = "+" + (realmPeers.length - shownPeers.length);
    peersBar.appendChild(more);
  }
  return peersBar;
}

function buildInspectorEntryPeersSectionEl(entry) {
  if (!entry) return null;
  const entryRealm = entry.realmPath || state.activeRealmPath;
  const relevantPeers = (state.pulses || []).filter(
    (p) =>
      p.active &&
      p.sessionId !== state.selfPulseSessionId &&
      (p.realmPath === entryRealm ||
        (Array.isArray(p.focus) && p.focus.includes(entry.id)) ||
        p.cursor?.targetRef === entry.id),
  );
  if (relevantPeers.length === 0) return null;

  const sec = document.createElement("div");
  sec.className = "rail-section";
  sec.dataset.ui = "inspector-entry-peers";
  const lbl = document.createElement("div");
  lbl.className = "rail-section-head";
  lbl.textContent = st("activePeers");
  sec.appendChild(lbl);
  const list = document.createElement("div");
  list.className = "rail-peer-list";
  for (const peer of relevantPeers.slice(0, 5)) {
    const pRow = document.createElement("div");
    pRow.className = "rail-peer-row";
    const dot = document.createElement("span");
    dot.className = "status-dot realm-live-dot";
    const who = document.createElement("span");
    who.className = "rail-peer-who";
    const peerLabel = formatActorLabel(peer);
    who.textContent = peer.clientHint ? (peerLabel + " · " + peer.clientHint) : peerLabel;
    if (peerLabel !== peer.actorId) {
      who.title = peerLabel + " (@" + peer.actorId + ")";
    }
    const act = document.createElement("span");
    act.className = "rail-peer-act";
    act.textContent = sessionActivityText(peer) || peer.note || (peer.online ? st("nowTag") : formatPulseAge(peer.ageSeconds));
    pRow.appendChild(dot);
    pRow.appendChild(who);
    pRow.appendChild(act);
    list.appendChild(pRow);
  }
  sec.appendChild(list);
  return sec;
}

function buildInspectorRealmPeersSectionEl() {
  const realmPeers = (state.pulses || []).filter(
    (p) => p.active && p.sessionId !== state.selfPulseSessionId && p.realmPath === state.activeRealmPath,
  );
  if (realmPeers.length === 0) return null;

  const sec = document.createElement("div");
  sec.className = "rail-section";
  sec.dataset.ui = "inspector-realm-peers";
  const lbl = document.createElement("div");
  lbl.className = "rail-section-head";
  lbl.textContent = st("activePeers");
  sec.appendChild(lbl);
  const list = document.createElement("div");
  list.className = "rail-peer-list";
  for (const peer of realmPeers.slice(0, 6)) {
    const pRow = document.createElement("div");
    pRow.className = "rail-peer-row";
    const dot = document.createElement("span");
    dot.className = sessionDotClass(peer);
    dot.title = sessionDotTitle(peer);
    const who = document.createElement("span");
    who.className = "rail-peer-who";
    const peerLabel = formatActorLabel(peer);
    who.textContent = peer.clientHint ? (peerLabel + " · " + peer.clientHint) : peerLabel;
    if (peerLabel !== peer.actorId) {
      who.title = peerLabel + " (@" + peer.actorId + ")";
    }
    const act = document.createElement("span");
    act.className = "rail-peer-act";
    act.textContent = peer.note || sessionActivityText(peer) || (peer.online ? st("nowTag") : formatPulseAge(peer.ageSeconds));
    pRow.appendChild(dot);
    pRow.appendChild(who);
    pRow.appendChild(act);
    list.appendChild(pRow);
  }
  sec.appendChild(list);
  return sec;
}

function updateContextualPeerViewsInPlace() {
  if (typeof document === "undefined") return;

  const realmPeersHost = document.querySelector('[data-ui="realm-peers-host"]');
  if (realmPeersHost && typeof buildRealmPeersBarEl === "function") {
    clearEl(realmPeersHost);
    const barEl = buildRealmPeersBarEl();
    if (barEl) {
      realmPeersHost.hidden = false;
      realmPeersHost.appendChild(barEl);
    } else {
      realmPeersHost.hidden = true;
    }
  }

  const inspectorRealmHost = document.querySelector('[data-ui="inspector-realm-peers-host"]');
  if (inspectorRealmHost && typeof buildInspectorRealmPeersSectionEl === "function") {
    clearEl(inspectorRealmHost);
    const secEl = buildInspectorRealmPeersSectionEl();
    if (secEl) {
      inspectorRealmHost.hidden = false;
      inspectorRealmHost.appendChild(secEl);
    } else {
      inspectorRealmHost.hidden = true;
    }
  }

  const inspectorEntryHost = document.querySelector('[data-ui="inspector-entry-peers-host"]');
  if (inspectorEntryHost && typeof buildInspectorEntryPeersSectionEl === "function") {
    clearEl(inspectorEntryHost);
    const focusEntry = state.openEntry || state.selectedEntry;
    const secEl = focusEntry ? buildInspectorEntryPeersSectionEl(focusEntry) : null;
    if (secEl) {
      inspectorEntryHost.hidden = false;
      inspectorEntryHost.appendChild(secEl);
    } else {
      inspectorEntryHost.hidden = true;
    }
  }

  const objectCard = state.selectedObject;
  const objectSignalHost = document.querySelector('[data-ui="object-signal-bar-host"]');
  if (objectSignalHost && typeof buildObjectSignalBarEl === "function") {
    const activeEl = document.activeElement;
    const isFocusInsideSignalBar = Boolean(
      activeEl &&
        ((typeof objectSignalHost.contains === "function" && objectSignalHost.contains(activeEl)) ||
          (typeof activeEl.closest === "function" &&
            activeEl.closest('[data-ui="object-signal-bar-host"]') === objectSignalHost)),
    );
    const focusedSignalUi = isFocusInsideSignalBar
      ? (activeEl.dataset?.ui ||
          (typeof activeEl.closest === "function" ? activeEl.closest("[data-ui]")?.dataset?.ui : null) ||
          null)
      : null;
    clearEl(objectSignalHost);
    const sigEl = objectCard ? buildObjectSignalBarEl(objectCard) : null;
    if (sigEl) {
      objectSignalHost.hidden = false;
      objectSignalHost.appendChild(sigEl);
      if (focusedSignalUi) {
        const escapedUi =
          typeof CSS !== "undefined" && typeof CSS.escape === "function"
            ? CSS.escape(focusedSignalUi)
            : focusedSignalUi;
        const restoreBtn = sigEl.querySelector('[data-ui="' + escapedUi + '"]');
        if (restoreBtn && typeof restoreBtn.focus === "function") {
          restoreBtn.focus({ preventScroll: true });
        }
      }
    } else {
      objectSignalHost.hidden = true;
    }
  }

  const objectPeersHost = document.querySelector('[data-ui="object-peers-host"]');
  if (objectPeersHost && typeof buildObjectPeersPanelEl === "function") {
    clearEl(objectPeersHost);
    const panelEl = objectCard ? buildObjectPeersPanelEl(objectCard) : null;
    if (panelEl) {
      objectPeersHost.hidden = false;
      objectPeersHost.appendChild(panelEl);
    } else {
      objectPeersHost.hidden = true;
    }
  }
}

/* ==================== Popovers & Modals ==================== */

function formatSessionStateBadge(s) {
  const age = formatPulseAge(s.ageSeconds);
  if (isTurnEndedSession(s)) return st("sessTurnEnded", age);
  if (s.state === "silent") return st("sessSilent", age);
  if (s.online && (s.state === "working" || s.mode === "working")) return st("sessWorking");
  if (isBrowserSession(s) && s.online) return st("browsingTag");
  if (s.online) return st("sessOnline");
  if (isPassiveMemorySession(s)) return st("dotPassive");
  if (s.active) return st("sessActive", age);
  return st("sessQuiet", age);
}

function isSameTrailItem(a, b) {
  if (!a || !b) return false;
  return (
    a.at === b.at &&
    a.kind === b.kind &&
    a.summary === b.summary &&
    a.realmId === b.realmId
  );
}

function buildPopoverTrailList(s) {
  const rawTrail = Array.isArray(s?.trail) ? s.trail.slice(0, 5) : [];
  const lastWrite = s?.lastWrite || null;
  const rows = [];
  let matchedLastWrite = false;
  for (const item of rawTrail) {
    if (!item || !pulseItemText(item)) continue;
    const isLw = Boolean(lastWrite && isSameTrailItem(item, lastWrite));
    if (isLw) matchedLastWrite = true;
    rows.push({ item, isLastWrite: isLw, pinned: false });
  }
  if (lastWrite && pulseItemText(lastWrite) && !matchedLastWrite) {
    rows.push({ item: lastWrite, isLastWrite: true, pinned: true });
  }
  if (rows.length === 0) return null;

  const list = document.createElement("div");
  list.className = "popover-trail-list";
  list.dataset.ui = "popover-trail-list";

  for (const entry of rows) {
    const { item, isLastWrite, pinned } = entry;
    const meta = pulseActionMeta(item.kind);
    const row = document.createElement("div");
    row.className = "popover-trail-row" + (isLastWrite ? " is-last-write" : "") + (pinned ? " is-pinned-write" : "");
    row.dataset.ui = "popover-trail-row";
    row.dataset.trailKind = meta.kind;
    if (isLastWrite) {
      row.dataset.lastWrite = "true";
    }

    const iconWrap = document.createElement("span");
    iconWrap.className = "popover-trail-icon" + (meta.isWrite || isLastWrite ? " is-write" : "");
    const iconTitle = isLastWrite ? (st("lastWriteTag") + " · " + meta.label) : meta.label;
    iconWrap.title = iconTitle;
    iconWrap.setAttribute("aria-label", iconTitle);
    iconWrap.appendChild(meta.icon(12));
    row.appendChild(iconWrap);

    const main = document.createElement("div");
    main.className = "popover-trail-main";
    const itemText = pulseItemText(item);
    const summaryEl = document.createElement("div");
    summaryEl.className = "popover-trail-summary";
    summaryEl.textContent = itemText;
    main.appendChild(summaryEl);

    const hintParts = [];
    if (item.realmPath) {
      hintParts.push(item.realmPath);
    }
    if (
      item.targetRef &&
      !/^(rec|sea|dist)_/.test(String(item.targetRef)) &&
      !itemText.includes(item.targetRef) &&
      !(item.detail?.op === "read_file" && item.detail.target && itemText.includes(item.detail.target))
    ) {
      hintParts.push(item.targetRef);
    }
    if (hintParts.length > 0) {
      const hintEl = document.createElement("div");
      hintEl.className = "popover-trail-meta";
      hintEl.textContent = hintParts.join(" · ");
      main.appendChild(hintEl);
    }
    row.appendChild(main);

    const timeEl = document.createElement("span");
    timeEl.className = "popover-trail-time";
    timeEl.textContent = formatCompactActionTime(item.at);
    if (item.at) {
      timeEl.title = formatStamp(item.at);
    }
    row.appendChild(timeEl);

    list.appendChild(row);
  }
  return list;
}

function buildPopoverSessionItem(s, opts = {}) {
  const item = document.createElement("div");
  item.className = "popover-session-item" + (opts.isChild ? " is-child" : "");
  item.dataset.sessionId = s.sessionId || "";

  const primaryTitle = getSessionCardPrimaryTitle(s);
  const secondaryMetaText = formatSessionDisplayLabel(s, opts.bucketCounts || null, {
    showActor: Boolean(opts.showActor),
  });

  const topRow = document.createElement("div");
  topRow.className = "popover-session-primary-row";
  const primaryLeft = document.createElement("span");
  primaryLeft.className = "popover-session-primary-left";
  const sDot = document.createElement("span");
  sDot.className = sessionDotClass(s);
  sDot.title = sessionDotTitle(s);
  sDot.setAttribute("aria-label", sDot.title);
  const primaryText = document.createElement("span");
  primaryText.className = "popover-session-primary-text";
  primaryText.dataset.ui = "popover-session-primary";
  primaryText.textContent = primaryTitle;
  primaryLeft.appendChild(sDot);
  primaryLeft.appendChild(primaryText);

  const ageMeta = document.createElement("span");
  ageMeta.className = "popover-session-age";
  const actionTs = getSessionActionTimestamp(s);
  ageMeta.textContent = formatSessionStateBadge(s);
  if (actionTs) {
    ageMeta.title = formatStamp(actionTs);
  }
  topRow.appendChild(primaryLeft);
  topRow.appendChild(ageMeta);
  item.appendChild(topRow);

  const metaLine = document.createElement("div");
  metaLine.className = "popover-session-meta";
  metaLine.dataset.ui = "popover-session-meta";
  metaLine.textContent = secondaryMetaText;
  const actorLabel = formatActorLabel(s);
  const metaTipParts = [];
  if (actorLabel && s.actorId && actorLabel !== s.actorId) {
    metaTipParts.push(actorLabel + " (@" + s.actorId + ")");
  } else if (s.actorId) {
    metaTipParts.push("@" + s.actorId);
  }
  if (s.sessionId) metaTipParts.push(String(s.sessionId));
  if (metaTipParts.length > 0) {
    metaLine.title = metaTipParts.join(" · ");
  }
  item.appendChild(metaLine);

  const trailEl = opts.showTrail === false ? null : buildPopoverTrailList(s);
  const fallbackAct = sessionActivityText(s);
  if (trailEl) {
    item.appendChild(trailEl);
  } else if (fallbackAct && fallbackAct !== primaryTitle) {
    const actEl = document.createElement("div");
    actEl.className = "popover-session-activity";
    actEl.textContent = fallbackAct;
    item.appendChild(actEl);
  }

  const targetRealm = s.cursor?.realmPath || s.realmPath || (s.focus && s.focus[0]) || "/";
  const realmLabel = formatHumanRealmPath(targetRealm);
  const realmBtn = document.createElement("button");
  realmBtn.type = "button";
  realmBtn.className = "popover-session-realm";
  realmBtn.title = targetRealm;
  realmBtn.appendChild(ICONS.arrowRight());
  const rSpan = document.createElement("span");
  rSpan.textContent = targetRealm === state.activeRealmPath
    ? (realmLabel + " · " + st("hereTag"))
    : realmLabel;
  realmBtn.appendChild(rSpan);
  realmBtn.addEventListener("click", () => {
    closePopover();
    void selectRealm(targetRealm);
  });
  item.appendChild(realmBtn);

  if (opts.showActivityLink && s.actorId && typeof openActorActivityInCenter === "function") {
    const actBtn = document.createElement("button");
    actBtn.type = "button";
    actBtn.className = "popover-session-realm";
    actBtn.dataset.ui = "popover-session-open-activity";
    actBtn.title = st("actorActivityOpenFull");
    actBtn.appendChild(ICONS.activity(13));
    const aSpan = document.createElement("span");
    aSpan.textContent = st("viewActorActivity");
    actBtn.appendChild(aSpan);
    actBtn.addEventListener("click", () => {
      closePopover();
      void openActorActivityInCenter(s.actorId, {
        focusSessionId: s.sessionId || null,
        displayName: s.actorDisplayName || null,
        actorKind: s.actorKind || null,
      });
    });
    item.appendChild(actBtn);
  }
  return item;
}

function renderPopover() {
  if (!state.popover) return null;
  const isWideCard = state.popover.kind === "member-card" || state.popover.kind === "work-card";
  const pop = document.createElement("div");
  pop.className = "floating-popover" + (isWideCard ? " wide" : "");
  pop.dataset.ui = "floating-popover";
  pop.dataset.popoverKind = state.popover.kind;
  pop.addEventListener("click", (ev) => ev.stopPropagation());

  if (state.popover.kind === "unfiled-object-picker") {
    pop.className += " unfiled-object-picker-menu";
    pop.setAttribute("role", "dialog");

    const filterWrap = document.createElement("div");
    filterWrap.className = "picker-filter-wrap";
    const filterInp = document.createElement("input");
    filterInp.type = "search";
    filterInp.className = "picker-filter-input";
    filterInp.dataset.ui = "unfiled-object-picker-filter";
    filterInp.placeholder = st("filterTargetObjects");
    filterInp.value = state.popover.filterQuery || "";
    filterWrap.appendChild(filterInp);
    pop.appendChild(filterWrap);

    const selectionBar = document.createElement("div");
    selectionBar.className = "picker-selection-bar";
    selectionBar.dataset.ui = "unfiled-object-picker-selection";
    pop.appendChild(selectionBar);

    const listEl = document.createElement("div");
    listEl.className = "picker-option-list";
    listEl.setAttribute("role", "listbox");
    listEl.setAttribute("aria-multiselectable", "true");
    pop.appendChild(listEl);

    const renderSelectionBar = () => {
      clearEl(selectionBar);
      const count = state.unfiledTargetObjectRefs.size;
      if (count === 0) {
        selectionBar.hidden = true;
        return;
      }
      selectionBar.hidden = false;
      const cntLbl = document.createElement("span");
      cntLbl.className = "picker-selection-count";
      cntLbl.textContent = st("selectedObjectsCount", count);
      const clearBtn = document.createElement("button");
      clearBtn.type = "button";
      clearBtn.className = "picker-clear-btn";
      clearBtn.dataset.ui = "unfiled-object-picker-clear";
      clearBtn.textContent = st("clearSelection");
      clearBtn.addEventListener("click", () => {
        state.unfiledTargetObjectRefs.clear();
        renderSelectionBar();
        renderOptions();
        render();
      });
      selectionBar.appendChild(cntLbl);
      selectionBar.appendChild(clearBtn);
    };

    const renderOptions = () => {
      clearEl(listEl);
      const allObjs = state.visibleObjects || [];
      const matches = filterVisibleObjects(state.popover?.filterQuery || "");

      if (matches.length === 0) {
        const empty = document.createElement("div");
        empty.className = "picker-empty";
        empty.textContent = allObjs.length === 0
          ? st("noObjectsAvailable")
          : st("emptyObjectsFiltered", state.popover?.filterQuery || "");
        listEl.appendChild(empty);
        return;
      }

      const shown = matches.slice(0, 80);
      for (const obj of shown) {
        const ref = obj.canonicalRef;
        const isSelected = state.unfiledTargetObjectRefs.has(ref);
        const optBtn = document.createElement("button");
        optBtn.type = "button";
        optBtn.setAttribute("role", "option");
        optBtn.setAttribute("aria-selected", String(isSelected));
        optBtn.className = "menu-item realm-picker-option unfiled-object-option" + (isSelected ? " active" : "");
        optBtn.dataset.ui = "unfiled-object-option";
        optBtn.dataset.objectRef = ref;

        const ico = document.createElement("span");
        ico.className = "realm-picker-check";
        if (isSelected) ico.appendChild(ICONS.check());

        const textWrap = document.createElement("span");
        textWrap.className = "picker-option-text";
        const mainLbl = document.createElement("span");
        mainLbl.className = "picker-option-ref";
        mainLbl.textContent = ref;
        textWrap.appendChild(mainLbl);
        const subLbl = document.createElement("span");
        subLbl.className = "picker-option-meta";
        subLbl.textContent = objectKindLabel(obj.kind) + " · " + (obj.realmPath || "/");
        textWrap.appendChild(subLbl);

        optBtn.appendChild(ico);
        optBtn.appendChild(textWrap);
        optBtn.addEventListener("click", () => {
          if (state.unfiledTargetObjectRefs.has(ref)) {
            state.unfiledTargetObjectRefs.delete(ref);
          } else {
            state.unfiledTargetObjectRefs.add(ref);
          }
          renderSelectionBar();
          renderOptions();
          render();
        });
        listEl.appendChild(optBtn);
      }
    };

    filterInp.addEventListener("input", () => {
      if (state.popover && state.popover.kind === "unfiled-object-picker") {
        state.popover.filterQuery = filterInp.value;
      }
      renderOptions();
    });
    filterInp.addEventListener("keydown", (ev) => {
      if (isImeComposingEvent(ev)) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closePopover();
      }
    });

    renderSelectionBar();
    renderOptions();
    return pop;
  }

  if (state.popover.kind === "reader-object-picker") {
    const pickerState = state.popover;
    const entryId = pickerState.entryId;
    const canEdit = Boolean(pickerState.canEdit);
    pop.className += " unfiled-object-picker-menu reader-object-picker-menu";
    pop.setAttribute("role", "dialog");

    const filterWrap = document.createElement("div");
    filterWrap.className = "picker-filter-wrap";
    const filterInp = document.createElement("input");
    filterInp.type = "search";
    filterInp.className = "picker-filter-input";
    filterInp.dataset.ui = "reader-object-picker-filter";
    filterInp.placeholder = st("filterTargetObjects");
    filterInp.value = pickerState.filterQuery || "";
    filterWrap.appendChild(filterInp);
    pop.appendChild(filterWrap);

    if (!canEdit) {
      const roHint = document.createElement("div");
      roHint.className = "picker-readonly-hint";
      roHint.dataset.ui = "reader-object-picker-readonly";
      roHint.textContent = st("readerPickerReadonlyHint");
      pop.appendChild(roHint);
    }

    const listEl = document.createElement("div");
    listEl.className = "picker-option-list";
    listEl.setAttribute("role", "listbox");
    listEl.setAttribute("aria-multiselectable", "true");
    pop.appendChild(listEl);

    const footerEl = document.createElement("div");
    footerEl.className = "picker-footer-actions";
    pop.appendChild(footerEl);

    const getLiveEntry = () => (state.openEntry && state.openEntry.id === entryId ? state.openEntry : null);

    const renderPickerBody = () => {
      clearEl(listEl);
      clearEl(footerEl);
      const liveEntry = getLiveEntry();
      const linkedSet = new Set(
        (Array.isArray(liveEntry?.objectRefs) ? liveEntry.objectRefs : [])
          .map((o) => String(o?.ref || "").toLowerCase())
          .filter(Boolean),
      );
      const allObjs = state.visibleObjects || [];
      const matches = filterVisibleObjects(pickerState.filterQuery || "");

      if (matches.length === 0) {
        const empty = document.createElement("div");
        empty.className = "picker-empty";
        empty.textContent = allObjs.length === 0
          ? st("noObjectsAvailable")
          : st("emptyObjectsFiltered", pickerState.filterQuery || "");
        listEl.appendChild(empty);
      } else {
        const shown = matches.slice(0, 80);
        for (const obj of shown) {
          const ref = obj.canonicalRef;
          const isLinked = linkedSet.has(ref.toLowerCase());
          const mutKey = entryId + "|" + ref.toLowerCase();
          const isBusy = state.readerObjectMutatingRefs.has(mutKey);

          const optBtn = document.createElement("button");
          optBtn.type = "button";
          optBtn.setAttribute("role", "option");
          optBtn.setAttribute("aria-selected", String(isLinked));
          optBtn.className = "menu-item realm-picker-option unfiled-object-option" + (isLinked ? " active" : "");
          optBtn.dataset.ui = "reader-object-option";
          optBtn.dataset.objectRef = ref;
          optBtn.disabled = isBusy;

          const ico = document.createElement("span");
          ico.className = "realm-picker-check";
          if (isLinked) ico.appendChild(ICONS.check());

          const textWrap = document.createElement("span");
          textWrap.className = "picker-option-text";
          const mainLbl = document.createElement("span");
          mainLbl.className = "picker-option-ref";
          mainLbl.textContent = ref;
          textWrap.appendChild(mainLbl);
          const subLbl = document.createElement("span");
          subLbl.className = "picker-option-meta";
          subLbl.textContent = objectKindLabel(obj.kind) + " · " + (obj.realmPath || "/");
          textWrap.appendChild(subLbl);

          optBtn.appendChild(ico);
          optBtn.appendChild(textWrap);
          optBtn.addEventListener("click", () => {
            if (!canEdit) {
              const cliCmd = isLinked
                ? buildObjectUnlinkCli(entryId, ref)
                : buildObjectLinkCli(entryId, ref);
              void copyText(cliCmd, st("copiedObjectCliToast", ref));
              return;
            }
            void toggleReaderEntryObject(entryId, ref, isLinked);
          });
          listEl.appendChild(optBtn);
        }
      }

      const canOfferMarkNone = canOfferReaderMarkNoObject(liveEntry);
      if (canOfferMarkNone) {
        footerEl.hidden = false;
        const noneBtn = document.createElement("button");
        noneBtn.type = "button";
        noneBtn.className = "menu-item picker-mark-none-btn";
        noneBtn.dataset.ui = "reader-object-mark-none";
        if (!canEdit) noneBtn.dataset.readonlyCopy = "true";
        noneBtn.disabled = state.readerObjectMutatingRefs.has(entryId + "|none");
        noneBtn.appendChild(ICONS.circleSlash(13));
        const noneLbl = document.createElement("span");
        noneLbl.textContent = st("markAsNoObjectOption");
        noneBtn.appendChild(noneLbl);
        noneBtn.addEventListener("click", () => {
          if (!canEdit) {
            const cliCmd = buildObjectLinkCli(entryId, "none");
            closePopover();
            void copyText(cliCmd, st("unfiledCopiedNoneCliToast", 1));
            return;
          }
          void markReaderEntryNoObject(entryId);
        });
        footerEl.appendChild(noneBtn);
      } else {
        footerEl.hidden = true;
      }
    };

    pickerState.syncPopover = renderPickerBody;

    filterInp.addEventListener("input", () => {
      if (state.popover && state.popover.kind === "reader-object-picker") {
        state.popover.filterQuery = filterInp.value;
      }
      renderPickerBody();
    });
    filterInp.addEventListener("keydown", (ev) => {
      if (isImeComposingEvent(ev)) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closePopover();
      }
    });

    renderPickerBody();
    return pop;
  }

  if (state.popover.kind === "triage-picker") {
    const pickerEntryId = state.popover.entryId;
    const pickerSelected = state.popover.selected;
    const triggerValEl = state.popover.triggerValEl || null;
    pop.setAttribute("role", "listbox");
    pop.className += " realm-picker-menu";
    for (const target of state.popover.targets || []) {
      const isSelected = target.path === pickerSelected;
      const optBtn = document.createElement("button");
      optBtn.type = "button";
      optBtn.setAttribute("role", "option");
      optBtn.setAttribute("aria-selected", String(isSelected));
      optBtn.className = "menu-item realm-picker-option" + (isSelected ? " active" : "");
      const ico = document.createElement("span");
      ico.className = "realm-picker-check";
      if (isSelected) ico.appendChild(ICONS.check());
      const lbl = document.createElement("span");
      lbl.textContent = target.path;
      optBtn.appendChild(ico);
      optBtn.appendChild(lbl);
      optBtn.addEventListener("click", () => {
        state.triageTargets.set(pickerEntryId, target.path);
        if (triggerValEl) triggerValEl.textContent = target.path;
        closePopover();
      });
      pop.appendChild(optBtn);
    }
    return pop;
  }

  if (state.popover.kind === "work-card" && state.popover.work) {
    const w = state.popover.work;
    const head = document.createElement("div");
    head.className = "popover-head";
    const nm = document.createElement("div");
    nm.className = "popover-name";
    nm.textContent = w.label;
    const sub = document.createElement("div");
    sub.className = "popover-sub" + (w.hasCollision ? " collision" : "");
    sub.textContent = w.hasCollision
      ? (w.key + " · " + w.workingRoots + " " + st("collisionNote"))
      : (w.key + " · " + w.participants.length + " " + (w.participants.length === 1 ? st("sessionSingle") : st("sessionsPlural")));
    head.appendChild(nm);
    head.appendChild(sub);
    pop.appendChild(head);

    const sortedParticipants = (w.participants || []).slice().sort(comparePulsesByActionTime);
    const byId = new Map(sortedParticipants.map((p) => [p.sessionId, p]));
    const bucketCounts = countSessionClientBuckets(sortedParticipants);
    const childrenByParent = new Map();
    const roots = [];
    for (const p of sortedParticipants) {
      if (p.parentSessionId && byId.has(p.parentSessionId)) {
        let arr = childrenByParent.get(p.parentSessionId);
        if (!arr) {
          arr = [];
          childrenByParent.set(p.parentSessionId, arr);
        }
        arr.push(p);
      } else {
        roots.push(p);
      }
    }

    const list = document.createElement("div");
    list.className = "popover-session-list";
    for (const r of roots) {
      list.appendChild(buildPopoverSessionItem(r, { showActor: true, isChild: false, bucketCounts, showActivityLink: true }));
      const kids = childrenByParent.get(r.sessionId) || [];
      for (const k of kids) {
        list.appendChild(buildPopoverSessionItem(k, { showActor: true, isChild: true, bucketCounts, showActivityLink: true }));
      }
    }
    pop.appendChild(list);
    return pop;
  }

  if (state.popover.kind === "rail-actions") {
    const entry = state.popover.entry;
    const obj = state.popover.object;
    const addAction = (iconEl, label, onClick, isDanger = false) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "menu-item" + (isDanger ? " danger" : "");
      b.appendChild(iconEl);
      const sp = document.createElement("span");
      sp.textContent = label;
      b.appendChild(sp);
      b.addEventListener("click", () => {
        closePopover();
        onClick();
      });
      pop.appendChild(b);
    };

    if (entry) {
      addAction(ICONS.copy(), st("copyId"), () => {
        void copyText(entry.id, st("copiedToast", entry.id));
      });
      addAction(ICONS.link(), st("copyLink"), () => {
        const u = new URL(window.location.href);
        const targetRealm = entry.realmPath || state.activeRealmPath || "/";
        u.pathname = targetRealm;
        u.search = "?entry=" + encodeURIComponent(entry.id);
        void copyText(u.toString(), st("copiedLinkToast"));
      });
      const moveCmd = "meru-mind entry move " + entry.id + " --to /target-realm";
      addAction(ICONS.terminal(), st("cliMoveCmd"), () => {
        state.railCliCommand = { label: st("cliMoveLabel"), cmd: moveCmd };
        render();
        void copyText(moveCmd, st("copiedCmdToast"));
      });
      const redactCmd = "meru-mind redact " + entry.id + ' --reason "compliance"';
      addAction(ICONS.terminal(), st("cliRedactCmd"), () => {
        state.railCliCommand = { label: st("cliRedactLabel"), cmd: redactCmd };
        render();
        void copyText(redactCmd, st("copiedCmdToast"));
      }, true);
    } else if (obj) {
      addAction(ICONS.copy(), st("copyRef"), () => {
        void copyText(obj.ref, st("copiedToast", obj.ref));
      });
      addAction(ICONS.link(), st("copyLink"), () => {
        const u = new URL(window.location.href);
        u.pathname = obj.realmPath || state.activeRealmPath || "/";
        u.search = "?object=" + encodeURIComponent(obj.ref);
        void copyText(u.toString(), st("copiedLinkToast"));
      });
    }
    return pop;
  }

  if (state.popover.kind === "profile") {
    const head = document.createElement("div");
    head.className = "popover-head";
    const nm = document.createElement("div");
    nm.className = "popover-name";
    nm.textContent = state.whoami.actor.displayName || state.whoami.actor.id;
    const sub = document.createElement("div");
    sub.className = "popover-sub profile-meta-row";
    const handleSpan = document.createElement("span");
    handleSpan.textContent = "@" + state.whoami.actor.id;
    const roleBadge = document.createElement("span");
    roleBadge.className = "profile-role-badge" + (state.whoami.actor.role === "admin" ? " is-admin" : "");
    roleBadge.textContent = state.whoami.actor.role === "admin" ? st("roleAdmin") : st("roleMember");
    const kindSpan = document.createElement("span");
    kindSpan.textContent = "· " + (state.whoami.actor.kind === "human" ? st("actorHuman") : st("actorAgent"));
    sub.appendChild(handleSpan);
    sub.appendChild(roleBadge);
    sub.appendChild(kindSpan);
    head.appendChild(nm);
    head.appendChild(sub);
    pop.appendChild(head);

    const editForm = document.createElement("form");
    editForm.className = "profile-edit-form";
    const editLabel = document.createElement("label");
    editLabel.className = "profile-edit-label";
    editLabel.textContent = st("displayNameLabel");
    const editRow = document.createElement("div");
    editRow.className = "profile-edit-row";
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "profile-name-input";
    nameInput.maxLength = 64;
    nameInput.autocomplete = "off";
    nameInput.value = state.whoami.actor.displayName || "";
    nameInput.placeholder = "@" + state.whoami.actor.id;
    nameInput.setAttribute("aria-label", st("displayNameLabel"));
    nameInput.dataset.ui = "profile-display-name-input";
    const saveBtn = document.createElement("button");
    saveBtn.type = "submit";
    saveBtn.className = "profile-save-btn";
    saveBtn.dataset.ui = "profile-save-btn";
    saveBtn.textContent = st("save");
    editRow.appendChild(nameInput);
    editRow.appendChild(saveBtn);
    const errEl = document.createElement("div");
    errEl.className = "profile-edit-error";
    editForm.appendChild(editLabel);
    editForm.appendChild(editRow);
    editForm.appendChild(errEl);
    editForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      errEl.textContent = "";
      saveBtn.disabled = true;
      saveBtn.textContent = st("saving");
      try {
        const nextRaw = nameInput.value.trim();
        const res = await client.profile.updateDisplayName(nextRaw || null);
        if (state.whoami && state.whoami.actor) {
          if (res.displayName) {
            state.whoami.actor.displayName = res.displayName;
          } else {
            delete state.whoami.actor.displayName;
          }
          if (res.role) {
            state.whoami.actor.role = res.role;
          }
        }
        const nextDisplay = state.whoami.actor.displayName || state.whoami.actor.id;
        const dockLbl = document.querySelector('[data-ui="profile-trigger"] .actor-label');
        if (dockLbl) dockLbl.textContent = nextDisplay;
        const dockAv = document.querySelector('[data-ui="profile-trigger"] .avatar-circle');
        if (dockAv) dockAv.textContent = String(nextDisplay || "U").slice(0, 1).toUpperCase();
        showToast(st("displayNameSaved"));
        renderPopoverLayer();
      } catch (err) {
        errEl.textContent = (err && err.message) ? String(err.message) : st("saveFailed");
        saveBtn.disabled = false;
        saveBtn.textContent = st("save");
        positionPopoverElement(pop, state.popover);
      }
    });
    pop.appendChild(editForm);

    if (state.whoami?.actor?.kind === "human") {
      const isPrivate = state.whoami.pulseVisibility === "private";
      const stealthBtn = document.createElement("button");
      stealthBtn.type = "button";
      stealthBtn.className = "menu-item profile-stealth-item" + (isPrivate ? " is-checked" : "");
      stealthBtn.setAttribute("role", "switch");
      stealthBtn.setAttribute("aria-checked", isPrivate ? "true" : "false");
      stealthBtn.dataset.ui = "profile-pulse-visibility-toggle";
      stealthBtn.title = st("privateBrowsingTooltip");
      stealthBtn.setAttribute("aria-label", st("privateBrowsingLabel") + " — " + st("privateBrowsingTooltip"));

      const leftGrp = document.createElement("span");
      leftGrp.className = "profile-stealth-left";
      leftGrp.appendChild(isPrivate ? ICONS.eyeOff(14) : ICONS.eye(14));
      const lbl = document.createElement("span");
      lbl.textContent = st("privateBrowsingLabel");
      leftGrp.appendChild(lbl);

      const track = document.createElement("span");
      track.className = "profile-switch-track" + (isPrivate ? " is-on" : "");
      track.setAttribute("aria-hidden", "true");
      const thumb = document.createElement("span");
      thumb.className = "profile-switch-thumb";
      track.appendChild(thumb);

      stealthBtn.appendChild(leftGrp);
      stealthBtn.appendChild(track);

      stealthBtn.addEventListener("click", async () => {
        if (stealthBtn.disabled) return;
        const prevPrivate = state.whoami?.pulseVisibility === "private";
        const nextVisibility = prevPrivate ? "scoped" : "private";
        stealthBtn.disabled = true;
        try {
          const res = await client.profile.updatePulseVisibility(nextVisibility);
          const confirmedPrivate = res?.pulseVisibility === "private";
          if (state.whoami) {
            if (confirmedPrivate) {
              state.whoami.pulseVisibility = "private";
            } else {
              delete state.whoami.pulseVisibility;
            }
          }
          syncDockStealthBadge();
          renderPopoverLayer(true);
          showToast(confirmedPrivate ? st("privateBrowsingOnToast") : st("privateBrowsingOffToast"));
          const pulseReqSeq = ++state.pulseListSeq;
          const pulseStartGen = state.serverChangeGen;
          void client.pulse.list().then((pulseRes) => {
            if (pulseRes?.pulses && pulseReqSeq === state.pulseListSeq) {
              applyPulsePayload(pulseRes, false, pulseStartGen);
              updatePresencePanel();
              updateActorLiveSectionInPlace();
            }
          }).catch(() => {});
        } catch (err) {
          stealthBtn.disabled = false;
          stealthBtn.setAttribute("aria-checked", prevPrivate ? "true" : "false");
          showToast((err && err.message) ? String(err.message) : st("saveFailed"));
        }
      });
      pop.appendChild(stealthBtn);
    }

    const signOut = document.createElement("button");
    signOut.type = "button";
    signOut.className = "menu-item danger";
    signOut.appendChild(ICONS.logout());
    const t = document.createElement("span");
    t.textContent = st("signOut");
    signOut.appendChild(t);
    signOut.addEventListener("click", async () => {
      if (typeof SmoothSlots !== "undefined" && SmoothSlots) {
        SmoothSlots.failClosedAll();
      }
      closePopover();
      if (typeof invalidateAttachmentPreview === "function") invalidateAttachmentPreview();
      teardownStudioReader();
      client.pump.stop();
      await client.logout();
      state.whoami = null;
      state.brief = null;
      state.selectedObject = null;
      state.realmMethodologies = [];
      state.realmGovernanceStats = null;
      state.realmGuidanceTab = "binding";
      state.rulesBannerExpanded = false;
      state.objectMethodologies = [];
      state.objectGovernanceStats = null;
      state.objectGuidanceTab = "binding";
      state.objectRulesExpanded = false;
      render();
    });
    pop.appendChild(signOut);
    return pop;
  }

  const group = state.popover.group || (state.popover.pulse ? {
    actorId: state.popover.pulse.actorId,
    actorDisplayName: state.popover.pulse.actorDisplayName || null,
    actorKind: state.popover.pulse.actorKind,
    online: state.popover.pulse.online,
    active: state.popover.pulse.active,
    sessions: [state.popover.pulse],
  } : null);

  if (state.popover.kind === "member-card" && group) {
    const sortedSessions = (group.sessions || []).slice().sort(comparePulsesByActionTime);
    const focusedPulse = state.popover.pulse || sortedSessions[0] || null;
    const singleSession = Boolean(state.popover.singleSession && focusedPulse);

    const head = document.createElement("div");
    head.className = "popover-head";
    const headRow = document.createElement("div");
    headRow.className = "popover-head-row";
    const headMain = document.createElement("div");
    headMain.className = "popover-head-main";
    const groupActorLabel = formatActorLabel(group);
    const nm = document.createElement("div");
    nm.className = "popover-name";
    nm.textContent = groupActorLabel;
    if (groupActorLabel !== group.actorId) {
      nm.title = "@" + group.actorId;
    }
    const sub = document.createElement("div");
    sub.className = "popover-sub";
    const countLabel = sortedSessions.length + " " + (sortedSessions.length === 1 ? st("sessionSingle") : st("sessionsPlural"));
    const actorKindLabel = group.actorKind === "human" ? st("actorHumanMember") : st("actorAgent");
    sub.textContent = [
      groupActorLabel !== group.actorId ? ("@" + group.actorId) : "",
      actorKindLabel,
      countLabel,
    ].filter(Boolean).join(" · ");
    headMain.appendChild(nm);
    headMain.appendChild(sub);
    headRow.appendChild(headMain);

    const openActBtn = document.createElement("button");
    openActBtn.type = "button";
    openActBtn.className = "popover-activity-btn";
    openActBtn.dataset.ui = "member-card-open-activity";
    openActBtn.title = st("actorActivityOpenFull");
    openActBtn.setAttribute("aria-label", st("actorActivityOpenFull"));
    openActBtn.appendChild(ICONS.activity(14));
    openActBtn.addEventListener("click", () => {
      closePopover();
      void openActorActivityInCenter(group.actorId, {
        focusSessionId: singleSession && focusedPulse ? focusedPulse.sessionId : null,
        displayName: group.actorDisplayName || null,
        actorKind: group.actorKind || null,
      });
    });
    headRow.appendChild(openActBtn);
    head.appendChild(headRow);
    pop.appendChild(head);

    const bucketCounts = countSessionClientBuckets(sortedSessions);
    const list = document.createElement("div");
    list.className = "popover-session-list";
    if (singleSession && focusedPulse) {
      list.appendChild(
        buildPopoverSessionItem(focusedPulse, {
          showActor: false,
          isChild: false,
          bucketCounts,
          showTrail: true,
        }),
      );
      const others = sortedSessions.filter((x) => x.sessionId !== focusedPulse.sessionId);
      if (others.length > 0) {
        const sibHead = document.createElement("div");
        sibHead.className = "popover-siblings-head";
        sibHead.textContent = st("otherSessionsHeading") + " · " + others.length;
        list.appendChild(sibHead);
        for (const other of others.slice(0, 5)) {
          const otherRawKind = getSessionActionKind(other);
          const otherMeta = pulseActionMeta(otherRawKind === "idle" && isBrowserSession(other) ? "browser" : otherRawKind);
          const otherTs = getSessionActionTimestamp(other);
          const otherBtn = document.createElement("button");
          otherBtn.type = "button";
          otherBtn.className = "popover-sibling-row";
          otherBtn.dataset.sessionId = other.sessionId || "";
          const oDot = document.createElement("span");
          oDot.className = sessionDotClass(other);
          const oIcon = document.createElement("span");
          oIcon.className = "presence-action-icon" + (otherMeta.isWrite ? " is-write" : "");
          oIcon.title = otherMeta.label;
          oIcon.appendChild(otherMeta.icon(12));
          const oText = document.createElement("span");
          oText.className = "presence-session-primary";
          oText.textContent = getSessionPrimaryText(other, { nested: true });
          const oTime = document.createElement("span");
          oTime.className = "presence-session-time";
          oTime.textContent = formatCompactActionTime(otherTs);
          otherBtn.appendChild(oDot);
          otherBtn.appendChild(oIcon);
          otherBtn.appendChild(oText);
          if (oTime.textContent) otherBtn.appendChild(oTime);
          otherBtn.addEventListener("click", () => {
            state.popover = {
              ...state.popover,
              pulse: other,
              singleSession: true,
            };
            renderPopoverLayer();
          });
          list.appendChild(otherBtn);
        }
      }
    } else {
      sortedSessions.forEach((s, idx) => {
        list.appendChild(
          buildPopoverSessionItem(s, {
            showActor: false,
            isChild: Boolean(s.parentSessionId),
            bucketCounts,
            showTrail: idx === 0 || sortedSessions.length <= 2,
          }),
        );
      });
    }
    pop.appendChild(list);
    return pop;
  }

  if (state.popover.kind === "member-menu" && group) {
    const viewAct = document.createElement("button");
    viewAct.type = "button";
    viewAct.className = "menu-item";
    viewAct.dataset.ui = "member-menu-open-activity";
    viewAct.appendChild(ICONS.activity(13));
    const vSpan = document.createElement("span");
    vSpan.textContent = st("viewActorActivity");
    viewAct.appendChild(vSpan);
    viewAct.addEventListener("click", () => {
      closePopover();
      void openActorActivityInCenter(group.actorId, {
        focusSessionId: state.popover?.pulse?.sessionId || null,
        displayName: group.actorDisplayName || null,
        actorKind: group.actorKind || null,
      });
    });
    pop.appendChild(viewAct);

    const seenRealms = new Set();
    for (const s of group.sessions) {
      const rp = s.realmPath || "/";
      if (seenRealms.has(rp)) continue;
      seenRealms.add(rp);
      const jump = document.createElement("button");
      jump.type = "button";
      jump.className = "menu-item";
      jump.appendChild(ICONS.arrowRight());
      const jSpan = document.createElement("span");
      jSpan.textContent = st("openRealmPrefix") + " " + formatHumanRealmPath(rp);
      jump.appendChild(jSpan);
      jump.addEventListener("click", () => {
        closePopover();
        void selectRealm(rp);
      });
      pop.appendChild(jump);
    }

    const cp = document.createElement("button");
    cp.type = "button";
    cp.className = "menu-item";
    cp.appendChild(ICONS.copy());
    const cSpan = document.createElement("span");
    cSpan.textContent = st("copyActorId");
    cp.appendChild(cSpan);
    cp.addEventListener("click", () => {
      closePopover();
      void copyText(group.actorId, st("copiedToast", group.actorId));
    });

    pop.appendChild(cp);
    return pop;
  }

  return null;
}

function openSearchModal(opts = {}) {
  const o = opts && !(opts instanceof Event) ? opts : {};
  lastSearchOpenerEl =
    o.openerEl ||
    (typeof document !== "undefined" && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null);
  closePopover();

  let shouldRefreshDraft = false;
  if (o.fromCanvas === true && state.canvasSearch?.active) {
    invalidateSearchGeneration(state.search);
    const cs = state.canvasSearch;
    state.search.q = cs.q || "";
    state.search.scope = cs.scope || "all";
    state.search.kind = cs.kind || "all";
    state.search.history = Boolean(cs.history);
    state.search.seabed = Boolean(cs.seabed);
    state.search.objectOnly = false;
    state.search.targetObjectRef = cs.targetObjectRef || state.selectedObject?.ref || state.previousObject?.ref || null;
    state.search.scopedObjectRef = state.search.targetObjectRef;
    state.search.targetRealmPath = cs.targetRealmPath || state.activeRealmPath || "/";
    state.search.items = isSearchServerStale(cs) ? [] : (Array.isArray(cs.items) ? cs.items.slice() : []);
    state.search.highlights = isSearchServerStale(cs) ? {} : (cs.highlights ? { ...cs.highlights } : {});
    state.search.scopeSummary = isSearchServerStale(cs) ? null : (cs.scopeSummary || null);
    state.search.nextCursor = isSearchServerStale(cs) ? null : (cs.nextCursor || null);
    state.search.hasMore = isSearchServerStale(cs) ? false : Boolean(cs.hasMore);
    state.search.pathAliasMatch = cs.pathAliasMatch || null;
    state.search.executedQuery = cs.executedQuery || "";
    state.search.executedSignature = isSearchServerStale(cs) ? "" : (cs.executedSignature || "");
    state.search.syncedChangeGen = isSearchServerStale(cs)
      ? -1
      : (typeof cs.syncedChangeGen === "number" ? cs.syncedChangeGen : -1);
    state.search.status = cs.status === "loading" || cs.status === "loading-more" ? "idle" : cs.status;
    state.search.error = cs.error || null;
    state.search.activeIndex = -1;
    state.search.scrollTop = 0;
    const wantSig = buildSearchSignature(state.search);
    if (String(state.search.q || "").trim() && (state.search.executedSignature !== wantSig || state.search.status === "idle" || isSearchServerStale(state.search))) {
      shouldRefreshDraft = true;
    }
  } else if (o.objectOnly === true) {
    invalidateSearchGeneration(state.search);
    state.search.objectOnly = true;
    state.search.scope = "all";
    state.search.activeIndex = -1;
    state.search.items = [];
    state.search.highlights = {};
    state.search.scopeSummary = null;
    state.search.nextCursor = null;
    state.search.hasMore = false;
    state.search.status = "idle";
    state.search.error = null;
    state.search.executedQuery = "";
    state.search.executedSignature = "";
    state.search.syncedChangeGen = -1;
  } else {
    state.search.objectOnly = false;
    state.search.targetObjectRef = state.selectedObject?.ref || state.previousObject?.ref || null;
    state.search.scopedObjectRef = state.search.targetObjectRef;
    state.search.targetRealmPath = state.activeRealmPath || "/";
    if (o.scope === "all" || o.scope === "realm" || o.scope === "object") {
      state.search.scope = o.scope;
    } else if (state.search.scope === "object" && !state.search.targetObjectRef) {
      state.search.scope = "all";
    }
    const qTrim = String(state.search.q || "").trim();
    if (
      qTrim &&
      (state.search.status === "done" || state.search.status === "error") &&
      (isSearchResultStale(state.search) || isSearchServerStale(state.search))
    ) {
      shouldRefreshDraft = true;
    }
  }

  state.modal = "search";
  renderModalLayer(true);
  const inp = document.getElementById("studio-search-input");
  if (inp) {
    inp.focus();
    if (typeof inp.select === "function" && inp.value) {
      try { inp.select(); } catch {}
    }
  }
  const bodyEl = document.querySelector('#meru-modal-layer [data-ui="search-modal-body"]');
  if (bodyEl && typeof state.search.scrollTop === "number") {
    bodyEl.scrollTop = state.search.scrollTop;
  }
  if (shouldRefreshDraft) {
    scheduleGlobalSearch({ immediate: true, allowSingleChar: true });
  }
  if ((state.openEntry || state.selectedObject) && typeof syncStudioSelfCursor === "function") {
    void syncStudioSelfCursor({ refreshList: false });
  }
}

function composerTitlePlaceholderForKind(kind) {
  if (kind === "decision") return st("composerPlaceholderDecision");
  if (kind === "proposal") return st("composerPlaceholderProposal");
  return st("composerPlaceholderFinding");
}

function parseSecretGuardError(err) {
  const details = err?.details;
  if (details && typeof details === "object" && details.reason === "secret_detected") {
    const pattern = typeof details.pattern === "string" ? details.pattern.trim() : "";
    return st("composerSecretBlocked", pattern);
  }
  return null;
}

async function submitComposer() {
  if (state.writeSubmitting) return;
  if (!state.writeTitle.trim()) {
    state.writeError = { kind: "error", text: st("composerTitleRequired") };
    renderModalLayer();
    requestAnimationFrame(() => {
      const inp = document.getElementById("composer-title-input");
      if (inp) inp.focus();
    });
    return;
  }
  state.writeSubmitting = true;
  state.objectSyncedChangeGen = -1;
  state.objectSyncedRef = null;
  if (state.actorActivity) {
    state.actorActivity.syncDirty = true;
  }
  state.writeError = null;
  renderModalLayer();
  const targetRealm = state.writeTargetRealmPath || state.activeRealmPath;
  const prevObjRef = state.selectedObject?.ref || state.previousObject?.ref || null;
  const writePayload = {
    kind: state.writeKind,
    title: state.writeTitle.trim(),
    body: state.writeBody.trim(),
    in: targetRealm,
  };
  if (Array.isArray(state.writeSupersedes) && state.writeSupersedes.length > 0) {
    writePayload.supersedes = state.writeSupersedes.slice();
  }
  if (Array.isArray(state.writeAbout) && state.writeAbout.length > 0) {
    writePayload.about = state.writeAbout.slice();
  }
  try {
    const res = await client.write(writePayload);
    state.writeTitle = "";
    state.writeBody = "";
    state.writeTargetRealmPath = null;
    state.writeSupersedes = [];
    state.writeSupersedesMeta = null;
    state.writeAbout = [];
    state.writeSubmitting = false;
    state.writeError = null;
    closeModal();
    showToast(st("composerSavedToast", targetRealm));
    state.objectSyncedChangeGen = -1;
    state.objectSyncedRef = null;
    if (state.actorActivity) {
      state.actorActivity.syncDirty = true;
    }
    await refreshAll();
    if (prevObjRef) {
      const [freshObj] = await Promise.all([
        client.show(prevObjRef, {}, { revalidate: true }).catch(() => null),
        loadObjectEntries(prevObjRef, true, { preserveLoadedCount: state.objectEntries.length > 25 }).catch(() => null),
      ]);
      if (freshObj?.refType === "object" && freshObj.card) {
        state.objectSyncedChangeGen = -1;
        state.objectSyncedRef = null;
        if (state.selectedObject?.ref === prevObjRef) {
          state.selectedObject = freshObj.card;
        }
        if (state.previousObject?.ref === prevObjRef) {
          state.previousObject = freshObj.card;
        }
      }
    }
    if (res?.record?.id) {
      await openEntryInCenter(res.record.id, { fromObject: Boolean(prevObjRef) });
    } else if (prevObjRef) {
      render();
    }
  } catch (err) {
    state.writeSubmitting = false;
    const secretNotice = parseSecretGuardError(err);
    if (secretNotice) {
      state.writeError = { kind: "secret", text: secretNotice };
    } else {
      state.writeError = {
        kind: "error",
        text: err?.cliCommand
          ? (err.message + " — " + err.cliCommand)
          : (err?.message || st("composerWriteFailed")),
      };
    }
    renderModalLayer();
  }
}

function renderModal() {
  if (!state.modal) return null;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.addEventListener("click", (ev) => {
    if (ev.target === backdrop) {
      closeModal();
    }
  });

  const panel = document.createElement("div");
  panel.className = "modal-panel" + (state.modal === "write" ? " composer-panel" : "");
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");

  if (state.modal === "search") {
    panel.classList.add("search-modal-panel");
    panel.dataset.ui = "search-modal-panel";

    const head = document.createElement("div");
    head.className = "search-header";
    head.appendChild(ICONS.search(15));

    const inp = document.createElement("input");
    inp.id = "studio-search-input";
    inp.className = "search-input";
    inp.type = "search";
    inp.setAttribute("role", "combobox");
    inp.setAttribute("aria-expanded", "true");
    inp.setAttribute("aria-controls", "studio-search-listbox");
    inp.setAttribute("aria-autocomplete", "list");
    inp.autocomplete = "off";
    inp.spellcheck = false;
    inp.placeholder = state.search.objectOnly
      ? st("searchObjectsOnlyPlaceholder")
      : st("searchModalPlaceholder");
    inp.value = state.search.q;

    const clearBtn = makeIconBtn(
      ICONS.circleX(14),
      st("searchClear"),
      () => {
        inp.value = "";
        state.search.q = "";
        resetGlobalSearchResults();
        syncClearBtn();
        inp.focus();
      },
      "search-clear-btn",
    );
    clearBtn.dataset.ui = "search-clear-btn";

    const clearDivider = document.createElement("span");
    clearDivider.className = "search-header-divider";
    clearDivider.setAttribute("aria-hidden", "true");

    const syncClearBtn = () => {
      const empty = inp.value.length === 0;
      clearBtn.hidden = empty;
      clearDivider.hidden = empty;
    };
    syncClearBtn();

    const closeBtn = makeIconBtn(ICONS.close(15), st("searchClose"), () => {
      closeModal({ restoreFocus: true });
    });

    head.appendChild(inp);
    head.appendChild(clearBtn);
    head.appendChild(clearDivider);
    head.appendChild(closeBtn);
    panel.appendChild(head);

    const loadingBar = document.createElement("div");
    loadingBar.className = "search-loading-bar" + (state.search.status === "loading" ? " is-loading" : "");
    loadingBar.dataset.ui = "search-loading-bar";
    loadingBar.setAttribute("aria-hidden", "true");
    panel.appendChild(loadingBar);

    const filterSlot = document.createElement("div");
    filterSlot.className = "search-filter-slot";
    const filterBar = buildSearchFilterBar({
      searchState: state.search,
      isCanvas: false,
      onFallbackFocus: () => {
        if (typeof inp.focus === "function") inp.focus();
      },
      onChange: () => {
        syncFilterBar();
        syncSearchModalFooter();
      },
    });
    filterSlot.appendChild(filterBar);
    panel.appendChild(filterSlot);

    const body = document.createElement("div");
    body.id = "studio-search-listbox";
    body.className = "modal-body search-modal-body";
    body.dataset.ui = "search-modal-body";
    body.setAttribute("role", "listbox");
    body.addEventListener("scroll", () => {
      state.search.scrollTop = body.scrollTop;
    });

    const footer = document.createElement("div");
    footer.className = "search-modal-footer";
    footer.dataset.ui = "search-modal-footer";

    const hints = document.createElement("div");
    hints.className = "search-footer-hints";
    const mac = isMacPlatform();
    const makeFooterHint = (kbdText, labelText) => {
      const item = document.createElement("span");
      item.className = "search-footer-hint";
      const k = document.createElement("kbd");
      k.className = "search-footer-kbd";
      k.textContent = kbdText;
      const l = document.createElement("span");
      l.textContent = labelText;
      item.appendChild(k);
      item.appendChild(l);
      return item;
    };
    hints.appendChild(makeFooterHint("↑↓", st("searchKbdNav")));
    hints.appendChild(makeFooterHint("↩", st("searchKbdOpen")));
    const workspaceHintItem = makeFooterHint(mac ? "⌘↩" : "Ctrl+↩", st("searchKbdWorkspace"));
    hints.appendChild(workspaceHintItem);
    footer.appendChild(hints);

    const promoteBtn = document.createElement("button");
    promoteBtn.type = "button";
    promoteBtn.className = "search-promote-btn";
    promoteBtn.dataset.ui = "search-promote-canvas-btn";
    const promoteLbl = document.createElement("span");
    promoteLbl.textContent = st("searchPromoteCanvas");
    promoteBtn.appendChild(promoteLbl);
    promoteBtn.appendChild(ICONS.arrowRight());
    promoteBtn.addEventListener("click", () => {
      promoteSearchToCanvas();
    });
    footer.appendChild(promoteBtn);

    let selectableOptions = [];
    let isComposing = false;

    const syncActiveOptionVisual = (scrollIntoView = false) => {
      if (selectableOptions.length === 0) {
        state.search.activeIndex = -1;
        inp.removeAttribute("aria-activedescendant");
        return;
      }
      if (state.search.activeIndex >= selectableOptions.length) {
        state.search.activeIndex = selectableOptions.length - 1;
      }
      selectableOptions.forEach((opt, idx) => {
        const active = idx === state.search.activeIndex;
        opt.el.classList.toggle("is-active", active);
        opt.el.setAttribute("aria-selected", String(active));
      });
      const cur = state.search.activeIndex >= 0 ? selectableOptions[state.search.activeIndex] : null;
      if (cur) {
        inp.setAttribute("aria-activedescendant", cur.el.id);
        if (scrollIntoView && typeof cur.el.scrollIntoView === "function") {
          cur.el.scrollIntoView({ block: "nearest" });
        }
      } else {
        inp.removeAttribute("aria-activedescendant");
      }
    };

    const registerOption = (el, activate) => {
      const idx = selectableOptions.length;
      el.setAttribute("role", "option");
      el.id = "studio-search-opt-" + idx;
      el.setAttribute("aria-selected", String(idx === state.search.activeIndex));
      if (idx === state.search.activeIndex) {
        el.classList.add("is-active");
      }
      selectableOptions.push({ el, activate });
    };

    const syncFilterBar = () => {
      inp.placeholder = state.search.objectOnly
        ? st("searchObjectsOnlyPlaceholder")
        : st("searchModalPlaceholder");
      filterBar.update();
    };

    const syncSearchModalFooter = () => {
      workspaceHintItem.hidden = Boolean(state.search.objectOnly);
      const qTrim = String(state.search.q || "").trim();
      const hidePromote = !(qTrim.length > 0 && !state.search.objectOnly);
      promoteBtn.hidden = hidePromote;
      if (hidePromote && document.activeElement === promoteBtn && typeof inp.focus === "function") {
        inp.focus({ preventScroll: true });
      }
    };

    const renderSearchModalBody = (opts = {}) => {
      const prevScroll = opts.preserveScroll ? body.scrollTop : null;
      const activeEl = typeof document !== "undefined" ? document.activeElement : null;
      const focusWasInBody = Boolean(activeEl && body.contains(activeEl));
      const focusWasLoadMore = Boolean(
        focusWasInBody && activeEl.dataset?.ui === "search-modal-load-more",
      );

      clearEl(body);
      selectableOptions = [];
      const q = String(state.search.q || "").trim();
      const effScope = getEffectiveSearchScope(state.search);
      const isObjectOnly = Boolean(state.search.objectOnly);
      const treeFresh =
        typeof isTreeDirectoryFresh === "function"
          ? isTreeDirectoryFresh()
          : !state.treeSyncError &&
            (typeof state.treeSyncedChangeGen !== "number" ||
              state.treeSyncedChangeGen === (state.serverChangeGen ?? 0));
      const showInstantGroups = isObjectOnly || effScope === "all";
      const serverStale = !isObjectOnly && isSearchServerStale(state.search);
      const isStale = !isObjectOnly && isSearchResultStale(state.search);
      const isRecordLoading =
        !isObjectOnly &&
        (state.search.status === "loading" ||
          (serverStale && state.search.status !== "error" && Boolean(state.search.executedQuery)));
      const isTreeLoading = showInstantGroups && Boolean(q) && !treeFresh && !state.treeSyncError;
      const showRecordStaleVisual = isRecordLoading || isStale;
      loadingBar.classList.toggle("is-loading", showRecordStaleVisual || isTreeLoading);
      syncClearBtn();

      const objMatches = showInstantGroups && treeFresh
        ? matchVisibleObjectsForPalette(q, isObjectOnly ? 24 : 8)
        : [];
      const realmMatches = showInstantGroups && !isObjectOnly && treeFresh
        ? matchRealmsForPalette(q, 4)
        : [];
      const pathAliasObj =
        !isObjectOnly &&
        !serverStale &&
        state.search.status !== "error" &&
        state.search.pathAliasMatch &&
        state.search.pathAliasMatch.query === q
          ? state.search.pathAliasMatch.card
          : null;
      const items = (!isObjectOnly && !serverStale && state.search.status !== "error")
        ? (state.search.items || [])
        : [];

      if (!q && items.length === 0) {
        const hint = document.createElement("div");
        hint.className = "empty-state";
        hint.textContent = isObjectOnly ? st("searchObjectsOnlyHint") : st("searchHint");
        body.appendChild(hint);
        syncActiveOptionVisual(false);
        syncSearchModalFooter();
        if (focusWasInBody && typeof inp.focus === "function") {
          inp.focus({ preventScroll: true });
        }
        return;
      }

      const modalTreeErr = showInstantGroups && !treeFresh ? state.treeSyncError : null;
      if (state.search.error || modalTreeErr) {
        const errBox = document.createElement("div");
        errBox.className = "search-inline-error";
        errBox.dataset.ui = "search-inline-error";
        errBox.setAttribute("role", "alert");
        const errMsg = document.createElement("span");
        errMsg.textContent = state.search.error || modalTreeErr;
        errBox.appendChild(errMsg);
        const needSearchRetry = Boolean(!isObjectOnly && q && (state.search.error || isSearchServerStale(state.search)));
        if (modalTreeErr || needSearchRetry) {
          const retryBtn = document.createElement("button");
          retryBtn.type = "button";
          retryBtn.className = "small-btn";
          retryBtn.dataset.ui = "search-modal-retry";
          retryBtn.textContent = st("actorActivityRetry");
          retryBtn.addEventListener("click", () => {
            if (modalTreeErr) {
              state.treeSyncError = null;
            }
            if (needSearchRetry) {
              state.search.error = null;
              if (state.search.status === "error") state.search.status = "loading";
            }
            renderSearchModalBody();
            if (modalTreeErr && typeof refreshAll === "function") {
              void refreshAll({ background: true, skipUrlSync: true });
            }
            if (needSearchRetry && typeof scheduleGlobalSearch === "function") {
              scheduleGlobalSearch({ immediate: true, allowSingleChar: true });
            }
          });
          errBox.appendChild(retryBtn);
        }
        body.appendChild(errBox);
      }

      let renderedAny = false;

      // 1. Visible Objects (instant match over tree.objectTree + path alias fallback if resolved)
      const combinedObjects = objMatches.slice();
      if (pathAliasObj && !combinedObjects.some((m) => m.ref === pathAliasObj.ref)) {
        combinedObjects.unshift({
          obj: {
            kind: pathAliasObj.kind,
            name: pathAliasObj.name,
            realmPath: pathAliasObj.realmPath || "/",
          },
          ref: pathAliasObj.ref,
          scopeText: pathAliasObj.object?.scope || "",
          aliasMatch: q,
          isPathAlias: true,
        });
      }

      if (combinedObjects.length > 0) {
        renderedAny = true;
        const grpHead = document.createElement("div");
        grpHead.className = "search-group-heading";
        grpHead.dataset.ui = "search-objects-heading";
        grpHead.textContent = st("searchObjectsHeading");
        body.appendChild(grpHead);

        for (const m of combinedObjects) {
          const row = document.createElement("button");
          row.type = "button";
          row.className = "search-result-row search-object-row";
          row.dataset.ui = "search-object-row";
          row.dataset.objectRef = m.ref;

          const top = document.createElement("div");
          top.className = "search-result-top";
          const leftTitle = document.createElement("span");
          leftTitle.className = "search-result-title-wrap";
          leftTitle.appendChild(iconForObjectKind(m.obj.kind, 14));
          const tEl = document.createElement("span");
          tEl.className = "search-result-title";
          tEl.appendChild(renderHighlightedText(m.ref, q));
          leftTitle.appendChild(tEl);

          const tag = document.createElement("span");
          tag.className = "origin-tag";
          tag.textContent = m.isPathAlias
            ? (st("searchPathAliasTag") + " · " + (m.obj.realmPath || "/"))
            : (objectKindLabel(m.obj.kind) + " · " + (m.obj.realmPath || "/"));
          top.appendChild(leftTitle);
          top.appendChild(tag);
          row.appendChild(top);

          if (m.scopeText || m.aliasMatch) {
            const sn = document.createElement("p");
            sn.className = "search-result-snippet";
            const snippetStr = m.scopeText || (st("propAliases") + ": " + m.aliasMatch);
            sn.appendChild(renderHighlightedText(snippetStr, q));
            row.appendChild(sn);
          }

          const activate = () => {
            closeModal({ restoreFocus: false });
            state.unfiledTriageOpen = false;
            invalidateSearchGeneration(state.canvasSearch);
            state.canvasSearch.active = false;
            activeCanvasSearchUpdater = null;
            void selectObjectByRef(m.ref, false);
          };
          row.addEventListener("click", activate);
          registerOption(row, activate);
          body.appendChild(row);
        }
      }

      // 2. Visible Realms (instant jump)
      if (realmMatches.length > 0) {
        renderedAny = true;
        const grpHead = document.createElement("div");
        grpHead.className = "search-group-heading";
        grpHead.textContent = st("searchRealmsHeading");
        body.appendChild(grpHead);

        for (const r of realmMatches) {
          const row = document.createElement("button");
          row.type = "button";
          row.className = "search-result-row search-realm-row";
          row.dataset.ui = "search-realm-row";
          row.dataset.realmPath = r.path;

          const top = document.createElement("div");
          top.className = "search-result-top";
          const leftTitle = document.createElement("span");
          leftTitle.className = "search-result-title-wrap";
          leftTitle.appendChild(ICONS.realm());
          const tEl = document.createElement("span");
          tEl.className = "search-result-title";
          tEl.appendChild(renderHighlightedText(r.path, q));
          leftTitle.appendChild(tEl);
          const tag = document.createElement("span");
          tag.className = "origin-tag";
          tag.appendChild(renderHighlightedText(realmDisplayName(r), q));
          top.appendChild(leftTitle);
          top.appendChild(tag);
          row.appendChild(top);

          if (r.scope) {
            const sn = document.createElement("p");
            sn.className = "search-result-snippet";
            sn.appendChild(renderHighlightedText(r.scope, q));
            row.appendChild(sn);
          }

          const activate = () => {
            closeModal({ restoreFocus: false });
            invalidateSearchGeneration(state.canvasSearch);
            state.canvasSearch.active = false;
            activeCanvasSearchUpdater = null;
            void selectRealm(r.path);
          };
          row.addEventListener("click", activate);
          registerOption(row, activate);
          body.appendChild(row);
        }
      }

      // 3. Full-text Live Record Search Results
      if (!isObjectOnly && items.length > 0) {
        const entriesContainer = document.createElement("div");
        entriesContainer.className = "search-entries-block" + (showRecordStaleVisual ? " is-stale-loading" : "");
        if (isStale) {
          entriesContainer.setAttribute("aria-busy", "true");
        }
        const searchPayload = {
          query: state.search.executedQuery || q,
          items,
          highlights: state.search.highlights,
          scopeSummary: state.search.scopeSummary,
        };
        const openPaletteEntry = (entryId) => {
          if (isSearchResultStale(state.search)) return;
          const includeDescendantSeabed = Boolean(state.search.seabed);
          closeModal({ restoreFocus: false, skipCursorSync: true });
          if (
            state.canvasSearch.active &&
            state.search.executedSignature !== state.canvasSearch.executedSignature
          ) {
            invalidateSearchGeneration(state.canvasSearch);
            state.canvasSearch.active = false;
            activeCanvasSearchUpdater = null;
          }
          void openEntryInCenter(entryId, {
            fromSearch: true,
            includeDescendantSeabed,
          });
        };
        const didRender = renderSearchEntryResults(
          entriesContainer,
          searchPayload,
          openPaletteEntry,
          {
            stale: isStale,
            onRowCreated: (row, item) => {
              if (!isStale) {
                registerOption(row, () => openPaletteEntry(item.id));
              }
            },
          },
        );
        if (didRender) {
          renderedAny = true;
          body.appendChild(entriesContainer);
          if (state.search.hasMore) {
            const foot = document.createElement("div");
            foot.className = "entries-pagination-footer search-modal-pagination";
            const moreBtn = document.createElement("button");
            moreBtn.type = "button";
            moreBtn.className = "load-more-pill";
            moreBtn.dataset.ui = "search-modal-load-more";
            moreBtn.disabled = state.search.status === "loading-more" || isRecordLoading || isStale;
            moreBtn.textContent = state.search.status === "loading-more"
              ? st("loadingMoreEntries")
              : st("searchLoadMore");
            moreBtn.addEventListener("click", () => {
              void loadMoreGlobalSearch();
            });
            foot.appendChild(moreBtn);
            body.appendChild(foot);
          }
        }
      }

      if (!isObjectOnly && q && !meetsAutoSearchMinQuery(q) && state.search.status === "idle") {
        const shortHint = document.createElement("div");
        shortHint.className = "search-short-hint";
        shortHint.dataset.ui = "search-short-query-hint";
        shortHint.textContent = st("searchShortQueryHint");
        body.appendChild(shortHint);
      } else if (!renderedAny) {
        const none = document.createElement("div");
        none.className = "empty-state";
        if (isRecordLoading || isTreeLoading) {
          none.textContent = st("searchLoading");
        } else if (state.search.error || modalTreeErr) {
          // error alert already rendered above
        } else {
          none.textContent = isObjectOnly
            ? st("emptyObjectsFiltered", q)
            : st("searchNoMatches", q);
        }
        if (none.textContent) body.appendChild(none);
      }

      syncActiveOptionVisual(false);
      syncSearchModalFooter();
      if (prevScroll !== null) {
        body.scrollTop = prevScroll;
      }

      if (focusWasInBody) {
        if (focusWasLoadMore) {
          const nextMore = body.querySelector('[data-ui="search-modal-load-more"]:not([disabled])');
          if (nextMore && typeof nextMore.focus === "function") {
            nextMore.focus({ preventScroll: true });
          } else if (typeof inp.focus === "function") {
            inp.focus({ preventScroll: true });
          }
        } else if (typeof inp.focus === "function") {
          inp.focus({ preventScroll: true });
        }
      }
    };

    inp.addEventListener("compositionstart", () => {
      isComposing = true;
      cancelPendingGlobalSearchTimer();
    });
    inp.addEventListener("compositionend", () => {
      isComposing = false;
      state.search.q = inp.value;
      state.search.activeIndex = -1;
      syncClearBtn();
      scheduleGlobalSearch({ immediate: false });
    });
    inp.addEventListener("input", () => {
      state.search.q = inp.value;
      state.search.activeIndex = -1;
      syncClearBtn();
      if (isComposing) return;
      scheduleGlobalSearch({ immediate: false });
    });

    panel.addEventListener("keydown", (ev) => {
      if (isImeComposingEvent(ev, isComposing)) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closeModal({ restoreFocus: true });
        return;
      }
      if (ev.key === "Tab") {
        const focusables = Array.from(
          panel.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'),
        ).filter((el) => !el.hidden && el.offsetParent !== null);
        if (focusables.length > 0) {
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (ev.shiftKey && document.activeElement === first) {
            ev.preventDefault();
            last.focus();
          } else if (!ev.shiftKey && document.activeElement === last) {
            ev.preventDefault();
            first.focus();
          }
        }
        return;
      }
      if (ev.key === "ArrowDown") {
        if (selectableOptions.length > 0) {
          ev.preventDefault();
          state.search.activeIndex =
            state.search.activeIndex < 0
              ? 0
              : (state.search.activeIndex + 1) % selectableOptions.length;
          syncActiveOptionVisual(true);
        }
        return;
      }
      if (ev.key === "ArrowUp") {
        if (selectableOptions.length > 0) {
          ev.preventDefault();
          state.search.activeIndex =
            state.search.activeIndex <= 0
              ? selectableOptions.length - 1
              : state.search.activeIndex - 1;
          syncActiveOptionVisual(true);
        }
        return;
      }
      if (ev.key === "Enter") {
        const q = String(inp.value || "").trim();
        if ((ev.metaKey || ev.ctrlKey) && q.length > 0 && !state.search.objectOnly) {
          ev.preventDefault();
          state.search.q = inp.value;
          promoteSearchToCanvas();
          return;
        }
        if (document.activeElement === inp) {
          if (state.search.activeIndex >= 0 && selectableOptions[state.search.activeIndex]) {
            ev.preventDefault();
            selectableOptions[state.search.activeIndex].activate();
          } else if (q.length > 0 && !state.search.objectOnly) {
            ev.preventDefault();
            state.search.q = inp.value;
            scheduleGlobalSearch({ immediate: true, allowSingleChar: true });
          }
        }
      }
    });

    activeSearchModalUpdater = (opts) => {
      syncFilterBar();
      renderSearchModalBody(opts);
    };

    syncFilterBar();
    renderSearchModalBody();
    panel.appendChild(body);
    panel.appendChild(footer);
  } else if (state.modal === "write") {
    panel.dataset.ui = "composer-modal";
    const composerRealm = state.writeTargetRealmPath || state.activeRealmPath;
    const isResolvingProposal = Array.isArray(state.writeSupersedes) && state.writeSupersedes.length > 0;

    const head = document.createElement("div");
    head.className = "composer-header";
    const ctx = document.createElement("span");
    ctx.className = "composer-context";
    ctx.textContent = st("composerTitle", composerRealm);
    head.appendChild(ctx);
    head.appendChild(makeIconBtn(ICONS.close(), st("composerClose"), () => {
      // Keep draft intact when dismissing
      closeModal();
    }));
    panel.appendChild(head);

    const body = document.createElement("div");
    body.className = "composer-body";

    if (isResolvingProposal) {
      const supBar = document.createElement("div");
      supBar.className = "composer-supersedes-bar";
      supBar.dataset.ui = "composer-supersedes-context";

      const supText = document.createElement("span");
      supText.className = "composer-supersedes-text";
      const supId = state.writeSupersedes[0];
      const supTitle = state.writeSupersedesMeta?.title || "";
      const supMain = document.createElement("span");
      supMain.textContent = st("composerSupersedesLabel", supTitle, supId);
      supText.appendChild(supMain);

      if (Array.isArray(state.writeAbout) && state.writeAbout.length > 0) {
        const aboutSpan = document.createElement("span");
        aboutSpan.className = "composer-supersedes-about";
        aboutSpan.dataset.ui = "composer-supersedes-about";
        aboutSpan.textContent = st("composerLinkedAboutLabel", state.writeAbout);
        supText.appendChild(aboutSpan);
      }
      supBar.appendChild(supText);

      const clearSupBtn = makeIconBtn(
        ICONS.close(),
        st("composerClearSupersedes"),
        () => {
          state.writeSupersedes = [];
          state.writeSupersedesMeta = null;
          state.writeAbout = [];
          state.writeTargetRealmPath = null;
          renderModalLayer(true);
        },
        "composer-supersedes-clear",
      );
      clearSupBtn.dataset.ui = "composer-clear-supersedes";
      supBar.appendChild(clearSupBtn);
      body.appendChild(supBar);
    }

    const titleInp = document.createElement("input");
    titleInp.id = "composer-title-input";
    titleInp.type = "text";
    titleInp.className = "composer-title-input";
    titleInp.dataset.ui = "composer-title-input";
    titleInp.placeholder = composerTitlePlaceholderForKind(state.writeKind);
    titleInp.value = state.writeTitle;
    titleInp.autocomplete = "off";
    titleInp.addEventListener("input", () => {
      state.writeTitle = titleInp.value;
      if (state.writeError) {
        state.writeError = null;
        const alertEl = panel.querySelector(".composer-inline-alert");
        if (alertEl) alertEl.remove();
      }
    });
    body.appendChild(titleInp);

    const bodyTa = document.createElement("textarea");
    bodyTa.id = "composer-body-textarea";
    bodyTa.className = "composer-body-textarea";
    bodyTa.dataset.ui = "composer-body-textarea";
    bodyTa.placeholder = st("composerBodyPlaceholder");
    bodyTa.value = state.writeBody;
    bodyTa.addEventListener("input", () => {
      state.writeBody = bodyTa.value;
      if (state.writeError) {
        state.writeError = null;
        const alertEl = panel.querySelector(".composer-inline-alert");
        if (alertEl) alertEl.remove();
      }
    });
    body.appendChild(bodyTa);

    if (state.writeError) {
      const alertBox = document.createElement("div");
      alertBox.className = "composer-inline-alert" + (state.writeError.kind === "secret" ? " is-secret" : "");
      alertBox.setAttribute("role", "alert");
      if (state.writeError.kind === "secret") {
        alertBox.dataset.ui = "composer-secret-warning";
      }
      alertBox.textContent = state.writeError.text;
      body.appendChild(alertBox);
    }

    panel.appendChild(body);

    const foot = document.createElement("div");
    foot.className = "composer-footer";

    // Quiet 3-way certainty-family icon segmented selector (zero native OS <select>)
    const kindSwitcher = document.createElement("div");
    kindSwitcher.className = "kind-switcher";
    kindSwitcher.dataset.ui = "composer-kind-switcher";
    kindSwitcher.setAttribute("role", "radiogroup");
    kindSwitcher.setAttribute("aria-label", st("composerKindLabel"));

    const kindOptions = isResolvingProposal
      ? ["decision", "finding"]
      : ["finding", "decision", "proposal"];
    if (isResolvingProposal && !kindOptions.includes(state.writeKind)) {
      state.writeKind = "decision";
    }
    const kindBtns = [];
    const applyKindSelection = (nextKind) => {
      state.writeKind = nextKind;
      titleInp.placeholder = composerTitlePlaceholderForKind(nextKind);
      for (const kb of kindBtns) {
        const active = kb.dataset.kind === nextKind;
        kb.classList.toggle("active", active);
        kb.setAttribute("aria-checked", String(active));
        kb.setAttribute("aria-pressed", String(active));
      }
    };

    kindOptions.forEach((k, idx) => {
      const km = kindMeta(k);
      const kb = document.createElement("button");
      kb.type = "button";
      const isAct = state.writeKind === k;
      kb.className = "kind-switcher-btn" + (isAct ? " active" : "");
      kb.dataset.kind = k;
      kb.setAttribute("role", "radio");
      kb.setAttribute("aria-checked", String(isAct));
      kb.setAttribute("aria-pressed", String(isAct));
      kb.appendChild(km.icon(14));
      const lbl = document.createElement("span");
      lbl.textContent = km.label;
      kb.appendChild(lbl);
      kb.addEventListener("click", () => applyKindSelection(k));
      kb.addEventListener("keydown", (ev) => {
        if (ev.key === "ArrowRight" || ev.key === "ArrowDown") {
          ev.preventDefault();
          const nextIdx = (idx + 1) % kindOptions.length;
          applyKindSelection(kindOptions[nextIdx]);
          kindBtns[nextIdx].focus();
        } else if (ev.key === "ArrowLeft" || ev.key === "ArrowUp") {
          ev.preventDefault();
          const prevIdx = (idx - 1 + kindOptions.length) % kindOptions.length;
          applyKindSelection(kindOptions[prevIdx]);
          kindBtns[prevIdx].focus();
        }
      });
      kindBtns.push(kb);
      kindSwitcher.appendChild(kb);
    });
    foot.appendChild(kindSwitcher);

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.className = "meru-btn primary composer-submit-btn";
    saveBtn.dataset.ui = "composer-submit";
    saveBtn.disabled = state.writeSubmitting;
    const saveText = document.createElement("span");
    saveText.textContent = state.writeSubmitting ? st("composerSaving") : st("composerSave");
    saveBtn.appendChild(saveText);
    if (!state.writeSubmitting) {
      const kbd = document.createElement("span");
      kbd.className = "composer-kbd";
      kbd.textContent = "⌘↵";
      saveBtn.appendChild(kbd);
    }
    saveBtn.addEventListener("click", () => { void submitComposer(); });
    foot.appendChild(saveBtn);

    panel.appendChild(foot);

    panel.addEventListener("keydown", (ev) => {
      if (isImeComposingEvent(ev)) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
        ev.preventDefault();
        void submitComposer();
      }
    });
  } else if (state.modal === "create-object") {
    panel.dataset.ui = "create-object-modal";
    panel.classList.add("create-object-modal");

    const canWriteRealm = isPulseRealmWritable(state.activeRealmPath);

    const head = document.createElement("div");
    head.className = "composer-header";
    const ctx = document.createElement("span");
    ctx.className = "composer-context";
    ctx.textContent = st("newObjectTitle", state.activeRealmPath);
    head.appendChild(ctx);
    head.appendChild(makeIconBtn(ICONS.close(), st("composerClose"), () => {
      closeModal();
    }));
    panel.appendChild(head);

    const body = document.createElement("div");
    body.className = "create-object-body";

    // Category (kind) field with live icon preview + custom slug input + suggested chips
    const kindField = document.createElement("div");
    kindField.className = "create-object-field";
    const kindLbl = document.createElement("label");
    kindLbl.className = "create-object-label";
    kindLbl.htmlFor = "create-object-kind-input";
    kindLbl.textContent = st("newObjectKindLabel");
    kindField.appendChild(kindLbl);

    const kindRow = document.createElement("div");
    kindRow.className = "create-object-kind-row";

    const iconPreview = document.createElement("span");
    iconPreview.className = "create-object-kind-preview";
    iconPreview.dataset.ui = "create-object-kind-preview";

    const kindInp = document.createElement("input");
    kindInp.id = "create-object-kind-input";
    kindInp.type = "text";
    kindInp.className = "create-object-input";
    kindInp.dataset.ui = "create-object-kind-input";
    kindInp.placeholder = st("newObjectKindPlaceholder");
    kindInp.value = state.createObjectKind;
    kindInp.autocomplete = "off";
    kindInp.spellcheck = false;

    const kindPreviewBadge = document.createElement("span");
    kindPreviewBadge.className = "create-object-kind-resolved";
    kindPreviewBadge.dataset.ui = "create-object-kind-resolved";

    kindRow.appendChild(iconPreview);
    kindRow.appendChild(kindInp);
    kindRow.appendChild(kindPreviewBadge);
    kindField.appendChild(kindRow);

    const existingKinds = Array.from(new Set(
      (state.realmObjects || []).map((o) => String(o.kind || "").trim().toLowerCase()).filter(Boolean),
    ));
    const suggestedKinds = Array.from(new Set([
      ...existingKinds,
      "service",
      "project",
      "person",
      "repo",
      "database",
      "cluster",
      "vendor",
      "workflow",
      "agent",
      "domain",
      "channel",
      "tool",
    ])).slice(0, 12);

    const chipBar = document.createElement("div");
    chipBar.className = "create-object-chips";
    chipBar.dataset.ui = "create-object-kind-chips";
    const chipBtns = [];
    for (const sk of suggestedKinds) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "create-object-chip" + (String(state.createObjectKind || "").trim().toLowerCase() === sk ? " active" : "");
      chip.dataset.kindOption = sk;
      chip.title = sk;
      chip.appendChild(iconForObjectKind(sk, 13));
      const cLbl = document.createElement("span");
      cLbl.textContent = objectKindLabel(sk);
      chip.appendChild(cLbl);
      chip.addEventListener("click", () => {
        state.createObjectKind = sk;
        kindInp.value = sk;
        updateKindPreviewAndCli();
      });
      chipBtns.push(chip);
      chipBar.appendChild(chip);
    }
    kindField.appendChild(chipBar);
    body.appendChild(kindField);

    // Object Name field
    const nameField = document.createElement("div");
    nameField.className = "create-object-field";
    const nameLbl = document.createElement("label");
    nameLbl.className = "create-object-label";
    nameLbl.htmlFor = "create-object-name-input";
    nameLbl.textContent = st("newObjectNameLabel");
    nameField.appendChild(nameLbl);

    const nameInp = document.createElement("input");
    nameInp.id = "create-object-name-input";
    nameInp.type = "text";
    nameInp.className = "create-object-input";
    nameInp.dataset.ui = "create-object-name-input";
    nameInp.placeholder = st("newObjectNamePlaceholder");
    nameInp.value = state.createObjectName;
    nameInp.autocomplete = "off";
    nameField.appendChild(nameInp);
    body.appendChild(nameField);

    // Optional Parent field
    const parentField = document.createElement("div");
    parentField.className = "create-object-field";
    const parentLbl = document.createElement("label");
    parentLbl.className = "create-object-label";
    parentLbl.htmlFor = "create-object-parent-input";
    parentLbl.textContent = st("newObjectParentLabel");
    parentField.appendChild(parentLbl);

    const parentInp = document.createElement("input");
    parentInp.id = "create-object-parent-input";
    parentInp.type = "text";
    parentInp.className = "create-object-input";
    parentInp.dataset.ui = "create-object-parent-input";
    parentInp.placeholder = st("newObjectParentPlaceholder");
    parentInp.value = state.createObjectParent;
    parentInp.autocomplete = "off";
    parentField.appendChild(parentInp);
    body.appendChild(parentField);

    const inlineErr = document.createElement("div");
    inlineErr.className = "composer-inline-alert create-object-error";
    inlineErr.dataset.ui = "create-object-error";
    inlineErr.setAttribute("role", "alert");
    if (state.createObjectError) {
      inlineErr.textContent = state.createObjectError;
    } else {
      inlineErr.style.display = "none";
    }
    body.appendChild(inlineErr);

    let cliCodeEl = null;
    let currentCliCmd = buildCreateObjectCliCommand(
      state.activeRealmPath,
      state.createObjectKind,
      state.createObjectName,
      state.createObjectParent,
    );

    if (!canWriteRealm) {
      const roBox = document.createElement("div");
      roBox.className = "create-object-readonly-box";
      roBox.dataset.ui = "create-object-cli-fallback";

      const roHint = document.createElement("div");
      roHint.className = "create-object-readonly-hint";
      roHint.textContent = st("newObjectReadOnlyHint");
      roBox.appendChild(roHint);

      const cmdRow = document.createElement("div");
      cmdRow.className = "cli-cmd-row";
      cliCodeEl = document.createElement("code");
      cliCodeEl.className = "cli-cmd-text";
      cliCodeEl.dataset.ui = "create-object-cli-text";
      cliCodeEl.textContent = currentCliCmd;
      cliCodeEl.title = currentCliCmd;
      cmdRow.appendChild(cliCodeEl);
      const copyBtn = makeIconBtn(ICONS.copy(), st("copyCmd"), () => copyText(currentCliCmd));
      copyBtn.dataset.ui = "create-object-copy-cli";
      cmdRow.appendChild(copyBtn);
      roBox.appendChild(cmdRow);
      body.appendChild(roBox);
    }

    panel.appendChild(body);

    const foot = document.createElement("div");
    foot.className = "composer-footer create-object-footer";
    const realmHint = document.createElement("span");
    realmHint.className = "create-object-realm-hint";
    realmHint.textContent = state.activeRealmPath;
    foot.appendChild(realmHint);

    let submitBtn = null;
    if (canWriteRealm) {
      submitBtn = document.createElement("button");
      submitBtn.type = "button";
      submitBtn.className = "meru-btn primary";
      submitBtn.dataset.ui = "create-object-submit";
      submitBtn.disabled = state.createObjectSubmitting;
      submitBtn.textContent = state.createObjectSubmitting ? st("newObjectSubmitting") : st("newObjectSubmit");
      submitBtn.addEventListener("click", () => { void submitCreateObject(); });
      foot.appendChild(submitBtn);
    }
    panel.appendChild(foot);

    function updateKindPreviewAndCli() {
      const k = String(state.createObjectKind || "").trim().toLowerCase();
      clearEl(iconPreview);
      iconPreview.appendChild(iconForObjectKind(k || "object", 16));
      const isValidKind = Boolean(k) && SAFE_OBJ_KIND_RE.test(k) && k !== "file";
      kindPreviewBadge.textContent = isValidKind ? objectKindLabel(k) : "—";
      kindPreviewBadge.title = k || "";
      kindInp.classList.toggle("is-invalid", Boolean(k) && !isValidKind);
      for (const cb of chipBtns) {
        cb.classList.toggle("active", cb.dataset.kindOption === k);
      }
      if (state.createObjectError) {
        state.createObjectError = null;
        inlineErr.textContent = "";
        inlineErr.style.display = "none";
      }
      if (!canWriteRealm && cliCodeEl) {
        currentCliCmd = buildCreateObjectCliCommand(
          state.activeRealmPath,
          k,
          state.createObjectName,
          state.createObjectParent,
        );
        cliCodeEl.textContent = currentCliCmd;
        cliCodeEl.title = currentCliCmd;
      }
    }

    kindInp.addEventListener("input", () => {
      state.createObjectKind = kindInp.value;
      updateKindPreviewAndCli();
    });
    nameInp.addEventListener("input", () => {
      state.createObjectName = nameInp.value;
      updateKindPreviewAndCli();
    });
    parentInp.addEventListener("input", () => {
      state.createObjectParent = parentInp.value;
      updateKindPreviewAndCli();
    });
    panel.addEventListener("keydown", (ev) => {
      if (isImeComposingEvent(ev)) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter" && canWriteRealm) {
        ev.preventDefault();
        void submitCreateObject();
      }
    });

    updateKindPreviewAndCli();
  } else if (state.modal === "settings") {
    const head = document.createElement("div");
    head.className = "inspector-head";
    const h = document.createElement("span");
    h.className = "inspector-heading";
    h.textContent = st("settings");
    head.appendChild(h);
    head.appendChild(makeIconBtn(ICONS.close(), st("closeSettings"), () => {
      closeModal();
    }));
    panel.appendChild(head);

    const grid = document.createElement("div");
    grid.className = "settings-grid";

    const nav = document.createElement("div");
    nav.className = "settings-nav";
    for (const item of [
      { id: "appearance", label: st("appearance") },
      { id: "realtime", label: st("realtimeAuth") },
      { id: "shortcuts", label: st("shortcuts") },
    ]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "settings-nav-btn" + (state.settingsTab === item.id ? " active" : "");
      b.textContent = item.label;
      b.addEventListener("click", () => {
        state.settingsTab = item.id;
        renderModalLayer();
      });
      nav.appendChild(b);
    }
    grid.appendChild(nav);

    const pane = document.createElement("div");
    pane.className = "settings-pane";

    const addSettingRow = (titleText, descText, controlEl) => {
      const r = document.createElement("div");
      r.className = "setting-row";
      const info = document.createElement("div");
      const t = document.createElement("div");
      t.className = "setting-title";
      t.textContent = titleText;
      const d = document.createElement("div");
      d.className = "setting-desc";
      d.textContent = descText;
      info.appendChild(t);
      info.appendChild(d);
      r.appendChild(info);
      r.appendChild(controlEl);
      pane.appendChild(r);
    };

    if (state.settingsTab === "appearance") {
      const currentTheme = document.documentElement.dataset.theme || "light";
      const themeControl = createChoiceGroup({
        uiId: "settings-theme-choice",
        ariaLabel: st("themeTitle"),
        activeKey: currentTheme,
        options: [
          { key: "light", label: st("themeLight") },
          { key: "dark", label: st("themeDark") },
        ],
        onChange: (val) => {
          applyTheme(val);
        },
      });
      addSettingRow(st("themeTitle"), st("themeDesc"), themeControl);

      const currentSurface = getCurrentSurface();
      const surfaceControl = createChoiceGroup({
        uiId: "settings-surface-choice",
        ariaLabel: st("surfaceTitle"),
        activeKey: currentSurface,
        options: [
          { key: "liquid-glass", label: st("surfaceLiquidGlass") },
          { key: "standard", label: st("surfaceStandard") },
        ],
        onChange: (val) => {
          applySurface(val);
        },
      });
      addSettingRow(st("surfaceTitle"), st("surfaceDesc"), surfaceControl);

      const langControl = createChoiceGroup({
        uiId: "settings-lang-choice",
        ariaLabel: st("language"),
        activeKey: state.lang,
        options: [
          { key: "zh-CN", label: "简体中文" },
          { key: "en", label: "English" },
        ],
        onChange: (val) => {
          state.lang = val;
          document.documentElement.lang = state.lang;
          localStorage.setItem("meru-studio-lang", state.lang);
          render();
        },
      });
      addSettingRow(st("language"), st("languageDesc"), langControl);
    } else if (state.settingsTab === "realtime") {
      const statusBadge = document.createElement("span");
      statusBadge.className = "meta-val";
      statusBadge.textContent = realtimeStatusLabel(state.pumpStatus) + " · #" + state.pumpCursorSeq;
      addSettingRow(st("transportTitle"), st("transportDesc"), statusBadge);

      const authBadge = document.createElement("span");
      authBadge.className = "meta-val";
      authBadge.textContent = st("sessionScopeVal");
      addSettingRow(st("sessionScopeTitle"), st("sessionScopeDesc"), authBadge);
    } else {
      for (const [k, desc] of [
        ["⌘K", st("scSearch")],
        ["C / N", st("scCompose")],
        ["J / K", st("scStep")],
        ["Enter", st("scOpen")],
        ["Esc", st("scEsc")],
        ["R", st("scRefresh")],
        ["[", st("scInspector")],
        ["⌘\\", st("scSidebar")],
        ["⌘,", st("scSettings")],
      ]) {
        const keycap = document.createElement("span");
        keycap.className = "kbd-hint";
        keycap.textContent = k;
        addSettingRow(desc, st("shortcutHint"), keycap);
      }
    }

    grid.appendChild(pane);
    panel.appendChild(grid);
  } else if (state.modal === "attachment-preview" && state.attachmentPreview?.ticket) {
    const { attachment, ticket } = state.attachmentPreview;
    if (!isSafeAttachmentUrl(ticket.url)) return null;
    const mode = String(ticket.previewMode || "download");
    const filename = String(ticket.filename || attachment?.filename || attachment?.id || "");
    const sizeText = formatBytes(ticket.bytes ?? attachment?.bytes);
    const caption = String(attachment?.caption || "").trim();

    backdrop.classList.add("attachment-preview-backdrop");
    backdrop.dataset.ui = "attachment-preview-backdrop";
    panel.classList.add("attachment-preview-panel");
    panel.dataset.ui = "attachment-preview-modal";
    panel.dataset.previewMode = mode;
    panel.setAttribute("aria-label", filename || st("attachmentsLabel"));
    if (mode === "image") {
      panel.classList.add("attachment-preview-image");
    } else if (mode === "video") {
      panel.classList.add("attachment-preview-video");
    } else if (mode === "audio") {
      panel.classList.add("attachment-preview-audio");
    } else if (mode === "html-sandbox") {
      panel.classList.add("attachment-preview-html");
    } else if (mode === "markdown") {
      panel.classList.add("attachment-preview-markdown");
    }

    const header = document.createElement("div");
    header.className = "attachment-preview-header";

    const meta = document.createElement("div");
    meta.className = "attachment-preview-meta";

    const iconBox = document.createElement("span");
    iconBox.className = "attachment-preview-icon";
    iconBox.appendChild(iconForAttachment({ previewMode: mode, mime: ticket.mime }, 15));
    meta.appendChild(iconBox);

    const nameEl = document.createElement("span");
    nameEl.className = "attachment-preview-filename";
    nameEl.dataset.ui = "attachment-preview-filename";
    nameEl.textContent = filename;
    nameEl.title = filename;
    meta.appendChild(nameEl);

    const sizeEl = document.createElement("span");
    sizeEl.className = "attachment-preview-size";
    sizeEl.textContent = sizeText;
    meta.appendChild(sizeEl);

    header.appendChild(meta);

    const actions = document.createElement("div");
    actions.className = "attachment-preview-actions";

    const previewEntryId = state.attachmentPreview?.entryId || null;
    const previewDive = Boolean(state.attachmentPreview?.includeDescendantSeabed);

    if (
      mode === "image" ||
      mode === "video" ||
      mode === "audio" ||
      mode === "html-sandbox" ||
      mode === "markdown"
    ) {
      const dlBtn = makeIconBtn(
        ICONS.download(15),
        st("attachmentDownload"),
        (ev) => {
          void downloadAttachmentByClick(
            attachment,
            previewEntryId,
            ev?.currentTarget || dlBtn,
            { includeDescendantSeabed: previewDive },
          );
        },
        "attachment-action-link",
      );
      dlBtn.dataset.ui = "attachment-preview-download";
      actions.appendChild(dlBtn);
    }

    if (mode === "image" || mode === "html-sandbox") {
      const tabLink = document.createElement("a");
      tabLink.className = "meru-icon-btn attachment-action-link";
      tabLink.dataset.ui = "attachment-preview-open-tab";
      tabLink.href = ticket.url;
      tabLink.target = "_blank";
      tabLink.rel = "noopener noreferrer";
      tabLink.title = st("attachmentOpenNewTab");
      tabLink.setAttribute("aria-label", st("attachmentOpenNewTab"));
      tabLink.appendChild(ICONS.externalLink(15));
      actions.appendChild(tabLink);
    }

    const closeBtn = makeIconBtn(
      ICONS.close(15),
      st("attachmentClosePreview"),
      () => { closeModal(); },
      "attachment-preview-close-btn",
    );
    closeBtn.dataset.ui = "attachment-preview-close";
    actions.appendChild(closeBtn);

    header.appendChild(actions);
    panel.appendChild(header);

    const stage = document.createElement("div");
    stage.className = "attachment-preview-stage";
    const showStageError = () => {
      clearEl(stage);
      const errP = document.createElement("p");
      errP.className = "attachment-preview-error";
      errP.dataset.ui = "attachment-preview-error";
      errP.setAttribute("role", "alert");
      errP.textContent = st("attachmentMediaError");
      stage.appendChild(errP);
    };

    if (mode === "image") {
      stage.classList.add("attachment-stage-image");
      const img = document.createElement("img");
      img.className = "attachment-preview-img";
      img.dataset.ui = "attachment-preview-img";
      img.alt = filename;
      img.setAttribute("referrerpolicy", "no-referrer");
      const revealImg = () => {
        if (img.classList) img.classList.remove("is-loading-img");
      };
      img.addEventListener("load", revealImg, { once: true });
      img.addEventListener("error", () => {
        revealImg();
        showStageError();
      }, { once: true });
      img.src = ticket.url;
      if (!img.complete && img.classList) {
        img.classList.add("is-loading-img");
      }
      stage.appendChild(img);
    } else if (mode === "video") {
      stage.classList.add("attachment-stage-video");
      const video = document.createElement("video");
      video.className = "attachment-preview-video-el";
      video.dataset.ui = "attachment-preview-video";
      video.controls = true;
      video.playsInline = true;
      video.setAttribute("playsinline", "");
      video.preload = "metadata";
      video.addEventListener("error", showStageError, { once: true });
      video.src = ticket.url;
      stage.appendChild(video);
    } else if (mode === "audio") {
      stage.classList.add("attachment-stage-audio");
      const audio = document.createElement("audio");
      audio.className = "attachment-preview-audio-el";
      audio.dataset.ui = "attachment-preview-audio";
      audio.controls = true;
      audio.preload = "metadata";
      audio.addEventListener("error", showStageError, { once: true });
      audio.src = ticket.url;
      stage.appendChild(audio);
    } else if (mode === "html-sandbox") {
      stage.classList.add("attachment-stage-html");
      const iframe = document.createElement("iframe");
      iframe.className = "attachment-html-iframe";
      iframe.dataset.ui = "attachment-html-iframe";
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.setAttribute("referrerpolicy", "no-referrer");
      iframe.title = filename || st("attachmentsLabel");
      iframe.src = ticket.url;
      stage.appendChild(iframe);
    } else if (mode === "markdown") {
      stage.classList.add("attachment-stage-markdown");
      stage.dataset.ui = "attachment-markdown-stage";

      const loadingEl = document.createElement("div");
      loadingEl.className = "attachment-preview-md-loading meru-loading-delayed";
      loadingEl.dataset.ui = "attachment-preview-loading";
      loadingEl.textContent = st("attachmentMarkdownLoading");
      stage.appendChild(loadingEl);

      const showMarkdownFallback = (msgText, uiTag = "attachment-preview-error", isError = true) => {
        clearEl(stage);
        const box = document.createElement("div");
        box.className = "attachment-preview-md-fallback";
        const msgP = document.createElement("p");
        msgP.className = isError ? "attachment-preview-error" : "attachment-preview-md-notice";
        msgP.dataset.ui = uiTag;
        if (isError) msgP.setAttribute("role", "alert");
        msgP.textContent = msgText;
        box.appendChild(msgP);
        const fallbackDlBtn = document.createElement("button");
        fallbackDlBtn.type = "button";
        fallbackDlBtn.className = "meru-btn attachment-preview-md-dl-btn";
        fallbackDlBtn.dataset.ui = "attachment-preview-fallback-download";
        fallbackDlBtn.appendChild(ICONS.download(14));
        const dlLbl = document.createElement("span");
        dlLbl.textContent = st("attachmentDownload");
        fallbackDlBtn.appendChild(dlLbl);
        fallbackDlBtn.addEventListener("click", (ev) => {
          void downloadAttachmentByClick(
            attachment,
            previewEntryId,
            ev?.currentTarget || fallbackDlBtn,
            { includeDescendantSeabed: previewDive },
          );
        });
        box.appendChild(fallbackDlBtn);
        stage.appendChild(box);
      };

      const maxMdBytes =
        typeof MAX_MARKDOWN_PREVIEW_BYTES === "number" ? MAX_MARKDOWN_PREVIEW_BYTES : 262144;
      if (state.attachmentMarkdownAbort) {
        try {
          state.attachmentMarkdownAbort.abort();
        } catch {}
        state.attachmentMarkdownAbort = null;
      }
      const mdFetchSeq = (state.attachmentMarkdownFetchSeq = (state.attachmentMarkdownFetchSeq || 0) + 1);
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      state.attachmentMarkdownAbort = controller;
      const myNavEpoch = state.navEpoch;
      const hasPreviewFreshnessGen =
        typeof state.attachmentPreview?.freshnessGen === "number";
      const myFreshnessGen = hasPreviewFreshnessGen
        ? state.attachmentPreview.freshnessGen
        : (state.previewFreshnessGen ?? 0);
      const myServerChangeGen = state.serverChangeGen ?? 0;
      const myAttId = String(attachment?.id || "");
      const isStillCurrent = () =>
        mdFetchSeq === state.attachmentMarkdownFetchSeq &&
        state.navEpoch === myNavEpoch &&
        (state.previewFreshnessGen ?? 0) ===
          (typeof state.attachmentPreview?.freshnessGen === "number"
            ? state.attachmentPreview.freshnessGen
            : myFreshnessGen) &&
        (hasPreviewFreshnessGen || (state.serverChangeGen ?? 0) === myServerChangeGen) &&
        state.modal === "attachment-preview" &&
        String(state.attachmentPreview?.attachment?.id || "") === myAttId &&
        state.attachmentPreview?.ticket?.url === ticket.url;

      const winOrigin =
        typeof window !== "undefined" && window.location && typeof window.location.origin === "string"
          ? window.location.origin
          : "";
      let sameOriginOk = false;
      if (winOrigin && winOrigin !== "null") {
        try {
          const parsedUrl = new URL(ticket.url, winOrigin);
          sameOriginOk =
            parsedUrl.origin === winOrigin &&
            (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:");
        } catch {
          sameOriginOk = false;
        }
      }

      if (!sameOriginOk) {
        if (state.attachmentMarkdownAbort === controller) state.attachmentMarkdownAbort = null;
        showMarkdownFallback(st("attachmentMarkdownFailed"), "attachment-preview-error", true);
      } else if (typeof ticket.bytes === "number" && Number.isFinite(ticket.bytes) && ticket.bytes > maxMdBytes) {
        if (state.attachmentMarkdownAbort === controller) state.attachmentMarkdownAbort = null;
        showMarkdownFallback(st("attachmentMarkdownTooLarge"), "attachment-preview-too-large", false);
      } else {
        void (async () => {
          let reader = null;
          try {
            const fetchOpts = {
              credentials: "omit",
              redirect: "error",
              cache: "no-store",
            };
            if (controller) fetchOpts.signal = controller.signal;
            const res = await fetch(ticket.url, fetchOpts);
            if (!isStillCurrent()) return;
            if (!res.ok) {
              const errMsg = res.status === 404
                ? st("attachmentNotFound")
                : (res.status === 403 || res.status === 401
                  ? st("attachmentForbidden")
                  : st("attachmentMarkdownFailed"));
              showMarkdownFallback(errMsg, "attachment-preview-error", true);
              return;
            }

            const clHeader = res.headers && typeof res.headers.get === "function"
              ? res.headers.get("content-length")
              : null;
            if (clHeader !== null && /^\d+$/.test(clHeader.trim()) && Number(clHeader.trim()) > maxMdBytes) {
              if (res.body && typeof res.body.cancel === "function") {
                try { await res.body.cancel(); } catch {}
              }
              if (controller) {
                try { controller.abort(); } catch {}
              }
              if (!isStillCurrent()) return;
              showMarkdownFallback(st("attachmentMarkdownTooLarge"), "attachment-preview-too-large", false);
              return;
            }

            let mergedBytes = null;
            let tooLarge = false;
            if (res.body && typeof res.body.getReader === "function") {
              reader = res.body.getReader();
              const chunks = [];
              let totalBytes = 0;
              while (true) {
                const step = await reader.read();
                if (!isStillCurrent()) {
                  chunks.length = 0;
                  try { await reader.cancel(); } catch {}
                  return;
                }
                if (step.done) break;
                const val = step.value;
                if (!val || !val.byteLength) continue;
                totalBytes += val.byteLength;
                if (totalBytes > maxMdBytes) {
                  tooLarge = true;
                  chunks.length = 0;
                  try { await reader.cancel(); } catch {}
                  if (controller) {
                    try { controller.abort(); } catch {}
                  }
                  break;
                }
                chunks.push(
                  val instanceof Uint8Array
                    ? val
                    : new Uint8Array(val.buffer, val.byteOffset, val.byteLength),
                );
              }
              reader = null;
              if (!isStillCurrent()) return;
              if (tooLarge) {
                showMarkdownFallback(st("attachmentMarkdownTooLarge"), "attachment-preview-too-large", false);
                return;
              }
              mergedBytes = new Uint8Array(totalBytes);
              let offset = 0;
              for (const c of chunks) {
                mergedBytes.set(c, offset);
                offset += c.byteLength;
              }
              chunks.length = 0;
            } else {
              if (res.body && typeof res.body.cancel === "function") {
                try { await res.body.cancel(); } catch {}
              }
              if (controller) {
                try { controller.abort(); } catch {}
              }
              if (!isStillCurrent()) return;
              showMarkdownFallback(st("attachmentMarkdownFailed"), "attachment-preview-error", false);
              return;
            }

            const decodedText = new TextDecoder("utf-8", { fatal: false }).decode(mergedBytes);
            mergedBytes = null;
            if (!isStillCurrent()) return;

            if (typeof loadMarkdownTools === "function") {
              try {
                await loadMarkdownTools();
              } catch {
                // <meru-markdown> preserves safe plain-text fallback on offline/load failure
              }
            }
            if (!isStillCurrent()) return;

            clearEl(stage);
            const mdWrap = document.createElement("div");
            mdWrap.className = "attachment-preview-md-body meru-panel-enter";
            mdWrap.dataset.ui = "attachment-preview-md-body";

            const mdEl = document.createElement("meru-markdown");
            mdEl.className = "attachment-preview-md-el";
            mdEl.dataset.ui = "attachment-preview-markdown";
            mdEl.setAttribute("data-mermaid", "off");
            mdEl.enableMermaid = false;
            mdEl.theme =
              typeof document !== "undefined" && document.documentElement?.dataset?.theme === "dark"
                ? "dark"
                : "light";
            mdEl.source = decodedText;
            mdWrap.appendChild(mdEl);
            stage.appendChild(mdWrap);
          } catch (err) {
            if (reader) {
              try { await reader.cancel(); } catch {}
            }
            if (err?.name === "AbortError" || !isStillCurrent()) return;
            showMarkdownFallback(st("attachmentMarkdownFailed"), "attachment-preview-error", true);
          } finally {
            if (state.attachmentMarkdownAbort === controller) {
              state.attachmentMarkdownAbort = null;
            }
          }
        })();
      }
    }
    panel.appendChild(stage);

    if (caption) {
      const cap = document.createElement("div");
      cap.className = "attachment-preview-caption";
      cap.dataset.ui = "attachment-preview-caption";
      cap.textContent = caption;
      panel.appendChild(cap);
    }
  }

  backdrop.appendChild(panel);
  return backdrop;
}

/* ==================== Root Render ==================== */

function getRenderViewKey() {
  return (
    (state.activeRealmPath || "/") +
    "|" +
    (state.canvasSearch?.active
      ? ("search:" + String(state.canvasSearch.q || "").trim())
      : (state.unfiledTriageOpen ? "unfiled" : (state.activeTab || "entries"))) +
    "|" +
    (state.openEntry?.id || "") +
    "|" +
    (state.selectedObject?.ref || "") +
    "|" +
    (state.actorActivity?.actorId || "")
  );
}

function render() {
  const isNavigationRender = Boolean(
    pendingNav !== null || state.navEpoch !== lastRenderedNavEpoch || !state.whoami,
  );
  if (
    !isNavigationRender &&
    ((activeEntranceEl && activeEntranceEl.isConnected) || isTabInkAnimationRunning())
  ) {
    deferredRenderPending = true;
    return;
  }
  deferredRenderPending = false;
  clearActiveEntrance();
  lastRenderedNavEpoch = state.navEpoch;

  const nav = pendingNav;
  pendingNav = null;
  const interruptedTabInk = captureActiveTabInkTransform();
  cancelAllSubtreeAnimations();
  state.sidebarResizing = false;
  if (!state.whoami) {
    closePopover();
    if (typeof invalidateAttachmentPreview === "function") invalidateAttachmentPreview();
    closeModal();
    renderAuthScreen();
    return;
  }

  const scrollSelectors = [
    ".workspace-scroll",
    ".reader-scroll",
    ".sidebar-scroll",
    ".presence-scroll",
    ".inspector-scroll",
  ];
  const scrollSnapshot = {};
  for (const sel of scrollSelectors) {
    const el = app.querySelector(sel);
    if (el) scrollSnapshot[sel] = el.scrollTop;
  }
  const prevViewKey = state.lastWorkspaceViewKey;
  const nextViewKey = getRenderViewKey();
  const viewKeyChanged = prevViewKey !== nextViewKey;
  state.lastWorkspaceViewKey = nextViewKey;
  // Render-time freshness invariant: transitioning onto any underlying surface with stale serverChangeGen
  // must clear stale cached rows BEFORE painting DOM and immediately revalidate (covers popstate & all paths).
  const autoRevalidateUnderlying =
    viewKeyChanged && typeof prepareUnderlyingSurfaceRevalidationIfStale === "function"
      ? prepareUnderlyingSurfaceRevalidationIfStale({ fromRender: true })
      : null;

  const activeScopedInput =
    typeof document !== "undefined" &&
    document.activeElement &&
    document.activeElement.tagName === "INPUT" &&
    (document.activeElement.dataset?.ui === "realm-entries-search-input" ||
      document.activeElement.dataset?.ui === "object-stream-search-input" ||
      document.activeElement.dataset?.ui === "objects-filter-input")
      ? {
          ui: document.activeElement.dataset.ui,
          start: document.activeElement.selectionStart,
          end: document.activeElement.selectionEnd,
        }
      : null;
  const existingSidebarEl = app.querySelector(".studio-sidebar");
  const sidebarFocusSnap = !activeScopedInput && existingSidebarEl
    ? captureSidebarFocusKey(existingSidebarEl)
    : null;

  clearEl(app);
  if (typeof SmoothSlots !== "undefined" && SmoothSlots && typeof SmoothSlots.pruneDisconnected === "function") {
    SmoothSlots.pruneDisconnected();
  }

  const shell = document.createElement("div");
  shell.className =
    "studio-shell" +
    (state.mobileNavOpen ? " mobile-nav-open" : "") +
    (state.sidebarCollapsed ? " sidebar-collapsed" : "");

  const scrim = document.createElement("div");
  scrim.className = "sidebar-scrim";
  scrim.addEventListener("click", () => {
    closeMobileNav({ returnFocus: true });
  });

  const sheet = document.createElement("div");
  sheet.className = "studio-sheet" + (state.inspectorOpen ? "" : " inspector-hidden");
  state.objectsFilterKeepMounted = Boolean(activeScopedInput?.ui === "objects-filter-input");
  try {
    sheet.appendChild(buildWorkspace());
  } finally {
    state.objectsFilterKeepMounted = false;
  }
  if (state.inspectorOpen) {
    sheet.appendChild(buildInspector());
  }

  const nextSidebarEl = buildSidebar();
  shell.appendChild(nextSidebarEl);
  shell.appendChild(buildSidebarResizeHandle(shell));
  shell.appendChild(scrim);
  shell.appendChild(buildTopbar());
  shell.appendChild(sheet);
  app.appendChild(shell);
  syncSidebarAccessibility(shell);

  for (const sel of scrollSelectors) {
    const el = shell.querySelector(sel);
    if (!el) continue;
    if (sel === ".workspace-scroll") {
      if (state.restoreListScrollPending) {
        state.restoreListScrollPending = false;
        el.scrollTop = state.savedListScrollTop;
      } else if (!viewKeyChanged && typeof scrollSnapshot[sel] === "number") {
        el.scrollTop = scrollSnapshot[sel];
      } else {
        el.scrollTop = 0;
      }
    } else if (sel === ".reader-scroll") {
      el.scrollTop = !viewKeyChanged && typeof scrollSnapshot[sel] === "number" ? scrollSnapshot[sel] : 0;
    } else if (typeof scrollSnapshot[sel] === "number") {
      el.scrollTop = scrollSnapshot[sel];
    }
  }

  if (state.pendingScrollActiveObjectIntoView) {
    state.pendingScrollActiveObjectIntoView = false;
    const activeObjRow = shell.querySelector('[data-ui="sidebar-object-row"].active');
    if (activeObjRow && typeof activeObjRow.scrollIntoView === "function") {
      activeObjRow.scrollIntoView({ block: "nearest" });
    }
  }

  if (activeScopedInput) {
    const restored = shell.querySelector('input[data-ui="' + activeScopedInput.ui + '"]');
    if (restored && typeof restored.focus === "function") {
      restored.focus({ preventScroll: true });
      if (
        typeof activeScopedInput.start === "number" &&
        typeof activeScopedInput.end === "number" &&
        typeof restored.setSelectionRange === "function"
      ) {
        try { restored.setSelectionRange(activeScopedInput.start, activeScopedInput.end); } catch {}
      }
    }
  } else if (sidebarFocusSnap) {
    restoreSidebarFocusKey(nextSidebarEl, sidebarFocusSnap);
  }

  syncTabInkBar(shell, nav, interruptedTabInk);
  if (typeof syncRealmActiveFade === "function") syncRealmActiveFade(shell);
  applyWorkspaceNavTransition(shell, nav);
  renderPopoverLayer(false);
  renderModalLayer(false);
  if (typeof autoRevalidateUnderlying === "function") {
    autoRevalidateUnderlying();
  }
}

/* ==================== Keyboard Shortcuts & Pump ==================== */

document.addEventListener("click", () => {
  if (state.popover) closePopover();
});

window.addEventListener("resize", () => {
  if (state.popover) closePopover();
  if (window.innerWidth > 780 && state.mobileNavOpen) {
    state.mobileNavOpen = false;
    const shell = document.querySelector(".studio-shell");
    if (shell) shell.classList.remove("mobile-nav-open");
  }
  syncSidebarAccessibility();
  snapTabInkBarSilently();
});

if (typeof document !== "undefined" && document.fonts && typeof document.fonts.ready?.then === "function") {
  document.fonts.ready.then(() => {
    snapTabInkBarSilently();
  }).catch(() => {});
}

document.addEventListener(
  "scroll",
  (ev) => {
    if (!state.popover) return;
    if (Date.now() - renderedPopoverOpenedAt < 180) return;
    const layer = document.getElementById("meru-popover-layer");
    if (layer && ev.target instanceof Node && layer.contains(ev.target)) return;
    closePopover();
  },
  true,
);

window.addEventListener(
  "keydown",
  (ev) => {
    if (ev.key !== "Escape" || isImeComposingEvent(ev)) return;
    if (!state.modal && !state.popover && state.presenceDrawerOpen) {
      ev.preventDefault();
      ev.stopPropagation();
      togglePresenceDrawer(false);
    }
  },
  true,
);

window.addEventListener("keydown", (ev) => {
  if (isImeComposingEvent(ev)) return;
  const tag = (ev.target && ev.target.tagName) ? ev.target.tagName.toLowerCase() : "";
  const inInput = tag === "input" || tag === "textarea" || Boolean(ev.target && ev.target.isContentEditable);

  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
    ev.preventDefault();
    if (state.modal === "search") {
      closeModal();
    } else {
      openSearchModal();
    }
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && ev.key === ",") {
    ev.preventDefault();
    closePopover();
    state.modal = state.modal === "settings" ? null : "settings";
    renderModalLayer();
    return;
  }
  if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && (ev.key === "\\" || ev.code === "Backslash")) {
    ev.preventDefault();
    toggleSidebarCollapsed();
    return;
  }
  if (ev.key === "Escape") {
    if (state.modal) {
      // Closing composer via Esc preserves state.writeTitle / state.writeBody draft
      closeModal();
      closePopover();
    } else if (state.popover) {
      closePopover();
    } else if (state.presenceDrawerOpen) {
      togglePresenceDrawer(false);
    } else if (state.mobileNavOpen) {
      closeMobileNav({ returnFocus: true });
    } else if (state.openEntry) {
      closeReaderToList();
    } else if (state.canvasSearch.active) {
      exitCanvasSearch();
    } else if (state.actorActivity) {
      closeActorActivityView();
    } else if (state.unfiledTriageOpen) {
      advanceNavEpoch();
      state.unfiledTriageOpen = false;
      syncUrlFromState(true);
      render();
    } else if (state.focusedEntryId || state.focusedObjectRef) {
      const hadSelectedObj = Boolean(state.selectedObject);
      advanceNavEpoch();
      if (typeof invalidateAttachmentPreview === "function") invalidateAttachmentPreview();
      state.focusedEntryId = null;
      state.focusedEntry = null;
      state.focusedObjectRef = null;
      state.selectedObject = null;
      state.objectSyncedChangeGen = -1;
      state.objectSyncedRef = null;
      state.selectedChain = null;
      if (!state.inspectorPinned) {
        state.inspectorOpen = false;
      }
      syncUrlFromState(true);
      render();
      if (hadSelectedObj) {
        void syncStudioSelfCursor({ refreshList: true });
      }
    }
    return;
  }
  if (inInput || state.modal) return;
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return;

  const lowKey = ev.key.toLowerCase();
  if (lowKey === "j" || lowKey === "k") {
    const list = getVisibleListEntries();
    if (list.length === 0) return;
    ev.preventDefault();
    const curId = state.openEntry?.id || state.focusedEntryId;
    const idx = curId ? list.findIndex((x) => x.id === curId) : -1;
    let nextIdx;
    if (lowKey === "j") {
      nextIdx = idx < 0 ? 0 : Math.min(list.length - 1, idx + 1);
    } else {
      nextIdx = idx < 0 ? list.length - 1 : Math.max(0, idx - 1);
    }
    const target = list[nextIdx];
    if (!target || target.id === curId) return;
    if (state.openEntry) {
      void openEntryInCenter(target.id);
    } else {
      void focusEntryInList(target.id, target);
    }
  } else if (ev.key === "Enter" && !state.openEntry && state.focusedEntryId) {
    if (tag !== "button" && tag !== "a") {
      ev.preventDefault();
      void openEntryInCenter(state.focusedEntryId);
    }
  } else if (lowKey === "r") {
    void refreshAll();
  } else if (lowKey === "c" || lowKey === "n") {
    ev.preventDefault();
    openWriteModal();
  } else if (ev.key === "[") {
    state.inspectorOpen = !state.inspectorOpen;
    state.inspectorPinned = state.inspectorOpen;
    render();
  }
});

window.addEventListener("popstate", () => {
  if (!state.whoami) return;
  void applyUrlStateFromLocation().catch(() => {});
});

function hydrateCanvasSearchFromUrl(parsed, resolvedContext = null) {
  const q = String(parsed?.searchQuery || "").trim();
  if (!q) {
    if (state.canvasSearch.active) {
      invalidateSearchGeneration(state.canvasSearch);
      state.canvasSearch.active = false;
      activeCanvasSearchUpdater = null;
      return true;
    }
    return false;
  }
  const wasActive = Boolean(state.canvasSearch.active);
  const targetRealmPath = resolvedContext?.realmPath || parsed.realmPath || state.activeRealmPath || "/";
  const targetObjectRef =
    resolvedContext && Object.prototype.hasOwnProperty.call(resolvedContext, "objectRef")
      ? (resolvedContext.objectRef || null)
      : (parsed.objectRef || null);

  state.canvasSearch.q = q;
  state.canvasSearch.scope = parsed.searchScope || "all";
  state.canvasSearch.kind = parsed.searchKind || "all";
  state.canvasSearch.history = Boolean(parsed.searchHistory);
  state.canvasSearch.seabed = Boolean(parsed.searchSeabed);
  state.canvasSearch.objectOnly = false;
  state.canvasSearch.targetRealmPath = targetRealmPath;
  state.canvasSearch.targetObjectRef = targetObjectRef;
  state.canvasSearch.scopedObjectRef = targetObjectRef;
  state.canvasSearch.active = true;

  const sig = buildSearchSignature(state.canvasSearch);
  if (!wasActive || state.canvasSearch.executedSignature !== sig || state.canvasSearch.status === "idle") {
    runCanvasSearch({ immediate: true, allowSingleChar: true });
  }
  return true;
}

function hydrateSearchFromUrl(parsed, resolvedContext = null) {
  return hydrateCanvasSearchFromUrl(parsed, resolvedContext);
}

async function applyUrlStateFromLocation() {
  const myNavEpoch = advanceNavEpoch();
  const parsed = parseUrlState();
  const hasUrlSearch = Boolean(String(parsed.searchQuery || "").trim());
  const targetRealm = state.realms.some((r) => r.path === parsed.realmPath)
    ? parsed.realmPath
    : (state.realms[0]?.path || "/");
  if (
    targetRealm !== state.activeRealmPath ||
    (!parsed.objectRef && !parsed.actorId && !hasUrlSearch && parsed.tab === "unfiled" && !state.unfiledTriageOpen) ||
    (!parsed.objectRef && !parsed.actorId && !hasUrlSearch && parsed.tab !== "unfiled" && state.unfiledTriageOpen) ||
    (!parsed.objectRef && !parsed.actorId && !hasUrlSearch && parsed.tab && parsed.tab !== state.activeTab)
  ) {
    await selectRealm(targetRealm, parsed.tab || undefined, {
      keepReader: Boolean(parsed.entryId),
      keepObject: Boolean(parsed.objectRef),
      keepActor: Boolean(parsed.actorId),
      keepSearch: hasUrlSearch,
      preserveNavEpoch: true,
      skipUrlSync: true,
      skipCursorSync: true,
    });
    if (myNavEpoch !== state.navEpoch) return;
  }

  // Resolve destination object scope BEFORE hydrating and running Canvas search
  if (hasUrlSearch) {
    if (parsed.objectRef) {
      const alreadyMatchedObj = parsed.entryId
        ? (state.selectedObject?.ref === parsed.objectRef || state.previousObject?.ref === parsed.objectRef)
        : (state.selectedObject?.ref === parsed.objectRef);
      if (!alreadyMatchedObj) {
        await selectObjectByRef(parsed.objectRef, false, {
          keepSearch: true,
          keepReader: Boolean(parsed.entryId),
          skipUrlSync: true,
          skipRender: true,
          skipCursorSync: true,
          silent: true,
          expectedNavEpoch: myNavEpoch,
        });
        if (myNavEpoch !== state.navEpoch) return;
      }
    } else if (state.selectedObject || state.previousObject) {
      teardownObjectNarrativeMarkdown();
      state.selectedObject = null;
      state.selectedObjectActivePeers = [];
      state.previousObject = null;
      state.objectSyncedChangeGen = -1;
      state.objectSyncedRef = null;
      state.focusedObjectRef = null;
    }
  }

  const resolvedObjRef = parsed.objectRef
    ? (state.selectedObject?.ref === parsed.objectRef
      ? state.selectedObject.ref
      : (state.previousObject?.ref === parsed.objectRef ? state.previousObject.ref : parsed.objectRef))
    : null;
  const searchChanged = hydrateCanvasSearchFromUrl(parsed, {
    realmPath: state.activeRealmPath || targetRealm,
    objectRef: resolvedObjRef,
  });

  if (parsed.entryId) {
    if (!hasUrlSearch && parsed.objectRef && state.previousObject?.ref !== parsed.objectRef && state.selectedObject?.ref !== parsed.objectRef) {
      await selectObjectByRef(parsed.objectRef, false, {
        keepSearch: false,
        skipUrlSync: true,
        skipRender: true,
        skipCursorSync: true,
        silent: true,
        expectedNavEpoch: myNavEpoch,
      });
      if (myNavEpoch !== state.navEpoch) return;
    } else if (
      !hasUrlSearch &&
      !parsed.objectRef &&
      parsed.actorId &&
      normalizeActorKey(state.actorActivity?.actorId) !== normalizeActorKey(parsed.actorId)
    ) {
      await openActorActivityInCenter(parsed.actorId, {
        keepReader: true,
        skipUrlSync: true,
        skipRender: true,
        silent: true,
        expectedNavEpoch: myNavEpoch,
      });
      if (myNavEpoch !== state.navEpoch) return;
    }
    const wantEntryDive = Boolean(parsed.entryDive || parsed.searchSeabed);
    if (
      state.openEntry?.id !== parsed.entryId ||
      Boolean(state.openEntry?.includeDescendantSeabed) !== wantEntryDive ||
      (parsed.view && parsed.view !== state.readerView)
    ) {
      await openEntryInCenter(parsed.entryId, {
        fromObject: Boolean(parsed.objectRef),
        fromActor: Boolean(!parsed.objectRef && parsed.actorId),
        fromSearch: hasUrlSearch,
        includeDescendantSeabed: wantEntryDive,
        requestedView: parsed.view,
        skipUrlSync: true,
        skipCursorSync: true,
        expectedNavEpoch: myNavEpoch,
      });
    }
  } else if (hasUrlSearch) {
    if (state.openEntry) {
      closeReaderToList({ skipUrlSync: true, skipCursorSync: true, ignorePreviousActor: true, preserveNavEpoch: true });
    } else {
      render();
    }
  } else if (parsed.objectRef) {
    if (state.openEntry && state.previousObject?.ref === parsed.objectRef) {
      closeReaderToList({ skipUrlSync: true, skipCursorSync: true, preserveNavEpoch: true });
    } else if (state.selectedObject?.ref === parsed.objectRef && !state.openEntry) {
      if (!state.inspectorPinned) state.inspectorOpen = false;
      const triggerUnderlying =
        typeof prepareUnderlyingSurfaceRevalidationIfStale === "function"
          ? prepareUnderlyingSurfaceRevalidationIfStale()
          : null;
      render();
      if (typeof triggerUnderlying === "function") triggerUnderlying();
    } else {
      await selectObjectByRef(parsed.objectRef, false, {
        skipUrlSync: true,
        skipCursorSync: true,
        expectedNavEpoch: myNavEpoch,
      });
    }
  } else if (parsed.actorId) {
    if (state.openEntry && normalizeActorKey(state.actorActivity?.actorId) === normalizeActorKey(parsed.actorId)) {
      closeReaderToList({ skipUrlSync: true, skipCursorSync: true, preserveNavEpoch: true });
    } else if (normalizeActorKey(state.actorActivity?.actorId) === normalizeActorKey(parsed.actorId) && !state.openEntry) {
      const aa = state.actorActivity;
      const actorStale = Boolean(aa && aa.syncedChangeGen !== state.serverChangeGen);
      if (actorStale) {
        aa.desiredCount = Math.max(
          ACTOR_ACTIVITY_PAGE_SIZE,
          aa.desiredCount || ACTOR_ACTIVITY_PAGE_SIZE,
          aa.items.length,
        );
        aa.items = [];
        aa.nextCursor = null;
        aa.hasMore = false;
        aa.revalidating = true;
        aa.status = "loading";
        aa.error = null;
      }
      render();
      if (actorStale) {
        void requestActorActivitySync(aa, { immediate: true, forceFullWindow: true });
      }
    } else {
      await openActorActivityInCenter(parsed.actorId, {
        skipUrlSync: true,
        silent: true,
        expectedNavEpoch: myNavEpoch,
      });
    }
  } else if (state.openEntry) {
    closeReaderToList({ skipUrlSync: true, skipCursorSync: true, ignorePreviousObject: true, ignorePreviousActor: true, preserveNavEpoch: true });
  } else if (state.actorActivity) {
    closeActorActivityView({ skipUrlSync: true, silent: true, preserveNavEpoch: true });
  } else if (state.selectedObject || state.previousObject) {
    teardownObjectNarrativeMarkdown();
    state.selectedObject = null;
    state.selectedObjectActivePeers = [];
    state.previousObject = null;
    state.objectSyncedChangeGen = -1;
    state.objectSyncedRef = null;
    state.focusedObjectRef = null;
    if (!state.inspectorPinned) state.inspectorOpen = false;
    const triggerUnderlying =
      typeof prepareUnderlyingSurfaceRevalidationIfStale === "function"
        ? prepareUnderlyingSurfaceRevalidationIfStale()
        : null;
    render();
    if (typeof triggerUnderlying === "function") triggerUnderlying();
  } else if (searchChanged) {
    const triggerUnderlying =
      typeof prepareUnderlyingSurfaceRevalidationIfStale === "function"
        ? prepareUnderlyingSurfaceRevalidationIfStale()
        : null;
    render();
    if (typeof triggerUnderlying === "function") triggerUnderlying();
  }

  // Unified popstate cursor sync: guarantees Browser Back / Forward always syncs the final
  // settled (realm, openEntry, selectedObject) cursor exactly once with zero branch drift.
  if (myNavEpoch === state.navEpoch && typeof syncStudioSelfCursor === "function") {
    void syncStudioSelfCursor({ refreshList: true });
  }
}

client.pump.subscribe((snap) => {
  const prevStatus = state.pumpStatus;
  const prevGeneration = state.pumpGeneration;
  const prevCursorSeq = state.pumpCursorSeq;
  const prevTopologyVersion =
    typeof state.pumpTopologyVersion === "number" ? state.pumpTopologyVersion : null;
  state.pumpStatus = snap.status;
  state.pumpGeneration = snap.generation ?? state.pumpGeneration;
  state.pumpCursorSeq = snap.cursorSeq ?? state.pumpCursorSeq;
  const topologyChanged =
    prevTopologyVersion !== null &&
    typeof snap.topologyVersion === "number" &&
    snap.topologyVersion !== prevTopologyVersion;
  if (typeof snap.topologyVersion === "number") {
    state.pumpTopologyVersion = snap.topologyVersion;
  }
  const nextPulseRefreshSeq = typeof snap.pulseRefreshSeq === "number" ? snap.pulseRefreshSeq : 0;
  const pulseRefreshAdvanced = nextPulseRefreshSeq > (state.pumpPulseRefreshSeq || 0);
  if (pulseRefreshAdvanced) {
    state.pumpPulseRefreshSeq = nextPulseRefreshSeq;
  }
  const nextResetSeq = typeof snap.resetSeq === "number" ? snap.resetSeq : 0;
  const resetAdvanced = nextResetSeq > (state.pumpResetSeq || 0);
  if (resetAdvanced) {
    state.pumpResetSeq = nextResetSeq;
  }
  if (snap.status === "auth-required") {
    advanceNavEpoch();
    state.whoami = null;
    render();
    return;
  }
  const lamp = document.querySelector('[data-ui="ws-connection-status"]');
  if (lamp) {
    lamp.dataset.status = snap.status;
    lamp.title = st("realtimeStatusPrefix") + ": " + realtimeStatusLabel(snap.status);
  } else if (prevStatus !== snap.status) {
    render();
  }
  const hasFrames = Array.isArray(snap.lastFrames) && snap.lastFrames.length > 0;
  const implicitReset =
    !hasFrames &&
    ((prevGeneration !== null &&
      prevGeneration !== undefined &&
      snap.generation !== undefined &&
      snap.generation !== prevGeneration) ||
      (typeof prevCursorSeq === "number" &&
        typeof snap.cursorSeq === "number" &&
        snap.cursorSeq > prevCursorSeq));
  const isReset = resetAdvanced || implicitReset || topologyChanged;
  if (hasFrames || isReset) {
    const prevServerChangeGen = state.serverChangeGen;
    state.serverChangeGen += 1;
    if (typeof SmoothSlots !== "undefined" && SmoothSlots) {
      SmoothSlots.failClosedAll();
    }
    if (typeof invalidateObjectMetadataCaches === "function") {
      invalidateObjectMetadataCaches();
    } else {
      const floorSeq = (state.objectMetaReqSeq = (state.objectMetaReqSeq || 0) + 1);
      state.objectMetaFloorSeq = Math.max(state.objectMetaFloorSeq || 0, floorSeq);
      if (state.objectScopeCache instanceof Map) state.objectScopeCache.clear();
      if (state.objectAliasesCache instanceof Map) state.objectAliasesCache.clear();
    }
    if (state.canvasSearch?.active && !state.openEntry && typeof activeCanvasSearchUpdater === "function") {
      activeCanvasSearchUpdater();
    }
    if (state.modal === "search" && typeof activeSearchModalUpdater === "function") {
      activeSearchModalUpdater();
    }
    // Dispatch independent record-search revalidation immediately (never gated behind /v1/tree or /v1/pulse)
    if (
      !state.openEntry &&
      state.canvasSearch?.active &&
      String(state.canvasSearch.q || "").trim() &&
      typeof runCanvasSearch === "function"
    ) {
      runCanvasSearch({ immediate: true, allowSingleChar: true, background: true });
    }
    if (
      state.modal === "search" &&
      !state.search?.objectOnly &&
      String(state.search?.q || "").trim() &&
      typeof scheduleGlobalSearch === "function"
    ) {
      scheduleGlobalSearch({ immediate: true, allowSingleChar: true, background: true });
    }
    const checkAffects = (target) =>
      typeof framesCouldAffectPreview === "function"
        ? framesCouldAffectPreview(snap.lastFrames, target, isReset)
        : true;
    const pendingAffected =
      Boolean(state.pendingAttachmentPreview) &&
      checkAffects(state.pendingAttachmentPreview);
    const openAffected =
      state.modal === "attachment-preview" &&
      checkAffects(state.attachmentPreview);
    if (pendingAffected || openAffected) {
      state.previewFreshnessGen = (state.previewFreshnessGen || 0) + 1;
    }
    if (pendingAffected) {
      state.attachmentTicketSeq = (state.attachmentTicketSeq || 0) + 1;
      if (
        !openAffected &&
        state.modal === "attachment-preview" &&
        state.attachmentPreview &&
        typeof state.attachmentPreview.freshnessGen === "number"
      ) {
        state.attachmentPreview.freshnessGen = state.previewFreshnessGen;
      }
    }
    if (openAffected) {
      state.attachmentMarkdownFetchSeq = (state.attachmentMarkdownFetchSeq || 0) + 1;
      if (state.attachmentMarkdownAbort) {
        try {
          state.attachmentMarkdownAbort.abort();
        } catch {}
        state.attachmentMarkdownAbort = null;
      }
      if (
        !pendingAffected &&
        state.pendingAttachmentPreview &&
        typeof state.pendingAttachmentPreview.freshnessGen === "number"
      ) {
        state.pendingAttachmentPreview.freshnessGen = state.previewFreshnessGen;
      }
      if (typeof closeAttachmentPreviewIfStale === "function") {
        closeAttachmentPreviewIfStale(null, { onlyOpenModal: true });
      }
    }
    if (state.actorActivity) {
      state.actorActivity.syncDirty = true;
    }
    const buildActiveEntryTarget = (entry) => {
      if (!entry || typeof entry.id !== "string" || !entry.id.trim()) return null;
      const eid = entry.id.trim();
      const pid = typeof entry.parentEntryId === "string" && entry.parentEntryId.trim()
        ? entry.parentEntryId.trim()
        : null;
      const isDirectAtt = eid.startsWith("att_");
      return {
        entryId: eid,
        parentEntryId: pid,
        hasResolvedParent: isDirectAtt ? Boolean(pid) : true,
        targetIds: Array.from(new Set([eid, pid].filter(Boolean))),
      };
    };
    const isOpenActive = Boolean(state.openEntry?.id);
    const activeEntryObj = isOpenActive
      ? state.openEntry
      : (state.focusedEntry?.id ? state.focusedEntry : null);
    const activeEntryTarget = buildActiveEntryTarget(activeEntryObj);
    const activeEntryHasPriorError = isOpenActive
      ? Boolean(state.readerRevalidatingError)
      : Boolean(state.focusedRevalidatingError);
    const activeEntryAffected =
      Boolean(activeEntryTarget) &&
      (activeEntryHasPriorError || checkAffects(activeEntryTarget));
    if (isOpenActive && activeEntryAffected) {
      void revalidateOpenEntryOnWsChange(state.openEntry.id);
    } else if (!isOpenActive && state.focusedEntry?.id && activeEntryAffected) {
      void revalidateFocusedEntryOnWsChange(state.focusedEntry.id);
    } else if (
      isOpenActive &&
      !activeEntryAffected &&
      !state.readerRevalidatingError &&
      state.readerSyncedEntryId === state.openEntry.id &&
      state.readerSyncedChangeGen === prevServerChangeGen
    ) {
      state.readerSyncedChangeGen = state.serverChangeGen;
    } else if (
      !isOpenActive &&
      state.focusedEntry?.id &&
      !activeEntryAffected &&
      !state.focusedRevalidatingError &&
      state.focusedSyncedEntryId === state.focusedEntry.id &&
      state.focusedSyncedChangeGen === prevServerChangeGen
    ) {
      state.focusedSyncedChangeGen = state.serverChangeGen;
    }
    const wsEntryRevalidated = Boolean(activeEntryTarget);
    void refreshAll({
      skipUrlSync: true,
      background: true,
      skipEntryRevalidate: wsEntryRevalidated,
    }).catch(() => {});
  }
  if (pulseRefreshAdvanced) {
    void studioPulseListPollTick();
  }
});

const PULSE_LIST_POLL_MS = 10_000;
const PULSE_SELF_HEARTBEAT_MS = 40_000;

async function studioPulseListPollTick() {
  if (!state.whoami || document.visibilityState !== "visible") return;
  const reqSeq = ++state.pulseListSeq;
  const pulseStartGen = state.serverChangeGen;
  const targetRefreshSeq = state.pumpPulseRefreshSeq || 0;
  try {
    const pulseRes = await client.pulse.list().catch(() => null);
    if (reqSeq !== state.pulseListSeq) return;
    let applyRes = null;
    if (pulseRes?.pulses) {
      applyRes = applyPulsePayload(pulseRes, true, pulseStartGen, targetRefreshSeq);
    } else {
      recomputeLocalPulseFreshness(Date.now());
    }
    state.presenceHovered = isPresencePaneHovered();
    if (!state.presenceHovered && !state.popover) {
      if (!applyRes?.revokedOrShrank) {
        updatePresencePanel();
      }
    }
    updateActorLiveSectionInPlace();
    if (typeof updateContextualPeerViewsInPlace === "function") {
      updateContextualPeerViewsInPlace();
    }
  } catch {
    // quiet failure on background pulse list poll
  }
}

async function studioPulseSelfHeartbeatTick() {
  if (!state.whoami || state.whoami.noPulse === true || document.visibilityState !== "visible") return;
  try {
    await syncStudioSelfCursor({ refreshList: false });
  } catch {
    // quiet failure on background pulse heartbeat
  }
}

async function studioPulseKeepaliveTick() {
  if (!state.whoami || document.visibilityState !== "visible") return;
  await studioPulseSelfHeartbeatTick();
  await studioPulseListPollTick();
}

setInterval(() => {
  void studioPulseListPollTick();
}, PULSE_LIST_POLL_MS);

setInterval(() => {
  void studioPulseSelfHeartbeatTick();
}, PULSE_SELF_HEARTBEAT_MS);

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    void studioPulseKeepaliveTick();
  }
});

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("pagehide", () => {
    if (state.whoami && state.whoami.noPulse !== true) {
      client.pulse.endSessionKeepalive();
    }
  });
}

async function boot() {
  try {
    const sessRes = await fetch("/_meru/session", { credentials: "same-origin" });
    const sess = sessRes.ok ? await sessRes.json() : { authenticated: false };
    state.oidcEnabled = Boolean(sess.oidcEnabled);
    state.oidcLoginUrl = typeof sess.oidcLoginUrl === "string" ? sess.oidcLoginUrl : null;
    if (!sess.authenticated) {
      state.whoami = null;
      render();
      return;
    }
    state.whoami = await client.whoami();
    const initialUrl = parseUrlState();
    const hasInitialSearch = Boolean(String(initialUrl.searchQuery || "").trim());
    await refreshAll({
      realmPath: initialUrl.realmPath,
      tab: initialUrl.tab || undefined,
      keepReader: Boolean(initialUrl.entryId),
      skipUrlSync: true,
    });
    if (hasInitialSearch) {
      if (initialUrl.objectRef) {
        await selectObjectByRef(initialUrl.objectRef, false, {
          keepSearch: true,
          skipUrlSync: true,
          skipRender: true,
          silent: true,
        });
      }
      hydrateCanvasSearchFromUrl(initialUrl, {
        realmPath: state.activeRealmPath || initialUrl.realmPath || "/",
        objectRef: initialUrl.objectRef ? (state.selectedObject?.ref || initialUrl.objectRef) : null,
      });
      if (initialUrl.entryId) {
        await openEntryInCenter(initialUrl.entryId, {
          fromObject: Boolean(initialUrl.objectRef),
          fromSearch: true,
          includeDescendantSeabed: Boolean(initialUrl.entryDive || initialUrl.searchSeabed),
          requestedView: initialUrl.view,
          replaceUrl: true,
        });
      } else {
        syncUrlFromState(true);
        render();
      }
    } else if (initialUrl.entryId) {
      if (initialUrl.objectRef) {
        await selectObjectByRef(initialUrl.objectRef, false, {
          skipUrlSync: true,
          skipRender: true,
          silent: true,
        });
      } else if (initialUrl.actorId) {
        await openActorActivityInCenter(initialUrl.actorId, {
          keepReader: true,
          skipUrlSync: true,
          skipRender: true,
          silent: true,
        });
      }
      await openEntryInCenter(initialUrl.entryId, {
        fromObject: Boolean(initialUrl.objectRef),
        fromActor: Boolean(!initialUrl.objectRef && initialUrl.actorId),
        includeDescendantSeabed: Boolean(initialUrl.entryDive || initialUrl.searchSeabed),
        requestedView: initialUrl.view,
        replaceUrl: true,
        silent: true,
        showProgress: true,
      });
    } else if (initialUrl.objectRef) {
      await selectObjectByRef(initialUrl.objectRef, false, { replaceUrl: true, silent: true, showProgress: true });
    } else if (initialUrl.actorId) {
      await openActorActivityInCenter(initialUrl.actorId, { replaceUrl: true, silent: true, showProgress: true });
    } else {
      syncUrlFromState(true);
    }
    if (initialUrl.entryId || initialUrl.objectRef) {
      void syncStudioSelfCursor({ refreshList: true });
    }
    state.pumpCursorSeq = state.whoami.latestSeq || 0;
    client.pump.start(state.pumpCursorSeq);
  } catch {
    state.whoami = null;
    render();
  }
}

/* ==================== Liquid Glass WebGL2 Runtime (A/B Theme Engine) ==================== */

const LG_VERT_SRC = `#version 300 es
in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const LG_FRAG_SRC = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uBack;
uniform vec2 uRes;
uniform vec2 uBackRes;
uniform vec2 uRectPos;
uniform vec2 uRectSize;
uniform float uRadius;
uniform float uBezel;
uniform float uRefract;
uniform float uDispersion;
uniform float uFrost;
uniform float uDark;
uniform vec2 uPointer;
uniform float uPointerOn;
uniform vec4 uTint;

float sdRoundBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

float bezelHeight(float d) {
  float x = clamp(-d / max(uBezel, 1.0), 0.0, 1.0);
  return sqrt(max(0.0, 1.0 - (1.0 - x) * (1.0 - x)));
}

vec3 sampleBack(vec2 worldPx) {
  vec2 uv = clamp(worldPx / max(uBackRes, vec2(1.0)), vec2(0.001), vec2(0.999));
  return texture(uBack, uv).rgb;
}

vec3 sampleFrosted(vec2 worldPx, float blurPx) {
  if (blurPx < 0.4) return sampleBack(worldPx);
  vec3 acc = vec3(0.0);
  float total = 0.0;
  const float GOLDEN = 2.39996323;
  for (int i = 0; i < 16; i++) {
    float fi = float(i) + 0.5;
    float r = sqrt(fi / 16.0) * blurPx;
    float a = fi * GOLDEN;
    float s = max(blurPx * 0.55, 0.5);
    float w = exp(-0.5 * (r / s) * (r / s));
    acc += sampleBack(worldPx + vec2(cos(a), sin(a)) * r) * w;
    total += w;
  }
  return acc / max(total, 0.0001);
}

void main() {
  vec2 localPx = vec2(vUv.x * uRes.x, (1.0 - vUv.y) * uRes.y);
  vec2 halfSize = uRectSize * 0.5;
  float r = min(uRadius, min(halfSize.x, halfSize.y));
  float d = sdRoundBox(localPx - uRes * 0.5, halfSize, r);

  if (d > 0.5) {
    float sd = sdRoundBox(localPx - vec2(0.0, 8.0) - uRes * 0.5, halfSize, r);
    float sh = exp(-max(sd, 0.0) * 0.11) * mix(0.18, 0.36, uDark);
    float edgeAA = 1.0 - smoothstep(0.0, 1.6, d);
    fragColor = vec4(0.0, 0.0, 0.0, sh * (1.0 - edgeAA));
    return;
  }

  float cov = 1.0 - smoothstep(-1.1, 0.6, d);
  float eps = 1.25;
  float hX = bezelHeight(sdRoundBox(localPx + vec2(eps, 0.0) - uRes * 0.5, halfSize, r))
           - bezelHeight(sdRoundBox(localPx - vec2(eps, 0.0) - uRes * 0.5, halfSize, r));
  float hY = bezelHeight(sdRoundBox(localPx + vec2(0.0, eps) - uRes * 0.5, halfSize, r))
           - bezelHeight(sdRoundBox(localPx - vec2(0.0, eps) - uRes * 0.5, halfSize, r));
  vec3 N = normalize(vec3(-hX * 1.45, -hY * 1.45, 0.74));

  float x = clamp(-d / max(uBezel, 1.0), 0.0, 1.0);
  float rimFactor = 1.0 - sqrt(max(0.0, (2.0 - x) * x));

  vec2 margin = (uRes - uRectSize) * 0.5;
  vec2 worldPx = uRectPos + (localPx - margin);
  vec2 refractVec = N.xy * uRefract * (0.32 + 1.35 * rimFactor);
  float blurPx = uFrost * mix(11.0, 2.0, rimFactor);
  vec2 dispVec = refractVec * (0.06 + uDispersion * 0.22 * rimFactor);

  vec3 col;
  if (uDispersion > 0.01 && rimFactor > 0.04) {
    float rCh = sampleFrosted(worldPx + refractVec + dispVec, blurPx).r;
    float gCh = sampleFrosted(worldPx + refractVec, blurPx).g;
    float bCh = sampleFrosted(worldPx + refractVec - dispVec, blurPx).b;
    col = vec3(rCh, gCh, bCh);
  } else {
    col = sampleFrosted(worldPx + refractVec, blurPx);
  }

  float luma = dot(col, vec3(0.299, 0.587, 0.114));
  col = mix(vec3(luma), col, mix(1.26, 1.18, uDark));
  col = mix(col, uTint.rgb, uTint.a);

  float fresnel = pow(clamp(1.0 - N.z, 0.0, 1.0), 4.0);
  vec3 lightTop = normalize(vec3(-0.55, -0.78, 0.36));
  vec3 lightBot = normalize(vec3(0.55, 0.78, 0.36));
  float specTop = pow(max(dot(N, lightTop), 0.0), 28.0);
  float specBot = pow(max(dot(N, lightBot), 0.0), 32.0);

  // Sculpted light-vs-dark bevel shadow (deep obsidian on shadow side, crisp glint on lit edge)
  float shadowSide = clamp(dot(N.xy, normalize(vec2(0.55, 0.78))), 0.0, 1.0);
  col *= 1.0 - shadowSide * mix(0.08, 0.42, uDark) * rimFactor;

  vec2 toPtr = uPointer - localPx;
  float ptrDist = length(toPtr);
  float ptrGlow = exp(-ptrDist * 0.014) * uPointerOn;
  vec3 ptrDir = normalize(vec3(toPtr / max(ptrDist, 1.0), 0.58));
  float ptrSpec = pow(max(dot(N, ptrDir), 0.0), 18.0) * ptrGlow;

  float hairline = exp(-abs(d + 1.05) * 2.1);
  float rimDir = clamp(
    0.16 + 0.84 * max(dot(N.xy, normalize(vec2(-0.55, -0.78))), 0.0)
         + 0.38 * max(dot(N.xy, normalize(vec2(0.55, 0.78))), 0.0),
    0.0,
    1.0
  );
  vec3 rimColor = vec3(1.0);
  col += rimColor * (fresnel * mix(0.28, 0.11, uDark));
  col += rimColor * (specTop * mix(0.62, 0.32, uDark) + specBot * mix(0.26, 0.14, uDark));
  col += rimColor * (ptrSpec * mix(0.36, 0.24, uDark) + ptrGlow * mix(0.03, 0.02, uDark));
  col += rimColor * hairline * rimDir * mix(0.46, 0.26, uDark);

  fragColor = vec4(col, cov);
}`;

const LG_SURFACE_SPECS = [
  { selector: ".search-trigger", radius: 999, bezel: 14, refract: 18, dispersion: 0.48, frost: 0.20, pad: 0, tintLight: [1, 1, 1, 0.42], tintDark: [0.024, 0.027, 0.034, 0.72] },
  { selector: ".modal-panel", radius: 20, bezel: 18, refract: 18, dispersion: 0.42, frost: 0.55, pad: 0, tintLight: [0.99, 0.995, 1.0, 0.76], tintDark: [0.028, 0.031, 0.039, 0.82] },
  { selector: "#meru-popover-layer > .floating-popover", fixedBackdrop: true, radius: 16, bezel: 16, refract: 18, dispersion: 0.48, frost: 0.42, pad: 0, tintLight: [0.99, 0.995, 1.0, 0.68], tintDark: [0.026, 0.029, 0.037, 0.78] },
  { selector: ".presence-pane", radius: 14, bezel: 18, refract: 20, dispersion: 0.36, frost: 0.26, pad: 0, tintLight: [1, 1, 1, 0.46], tintDark: [0.022, 0.025, 0.032, 0.78] },
];

class MeruLiquidGlassRuntime {
  constructor() {
    this.active = false;
    this.supported = null;
    this.initRetryCount = 0;
    this.contextLost = false;
    this.gl = null;
    this.offscreen = null;
    this.backCanvas = null;
    this.backCtx = null;
    this.backTexture = null;
    this.buffer = null;
    this.vShader = null;
    this.fShader = null;
    this.program = null;
    this.u = {};
    this.dirtyBack = true;
    this.dirtyGlass = true;
    this.rafId = 0;
    this.observer = null;
    this.ptrX = 0;
    this.ptrY = 0;
    this.hosts = new Map();
    this._onScroll = () => this.markDirty(true);
    this._onResize = () => this.markDirty(true);
    this._onAnimEnd = () => this.markDirty(true);
    this._onVisibility = () => {
      if (!document.hidden && this.active && !this.contextLost) {
        this.markDirty(true);
      }
    };
    this._onPointer = (e) => {
      if (document.hidden || this.contextLost) return;
      if (typeof prefersReducedMotion === "function" && prefersReducedMotion()) return;
      this.ptrX = e.clientX;
      this.ptrY = e.clientY;
      this.markDirty(false);
    };
    this._onContextLost = (e) => {
      if (e && typeof e.preventDefault === "function") e.preventDefault();
      this.contextLost = true;
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = 0;
      }
      for (const [el, rec] of this.hosts.entries()) {
        this._clearHostCanvas(el, rec);
      }
    };
    this._onContextRestored = () => {
      this._releaseGLResources();
      this.initRetryCount = 0;
      if (!this.active) return;
      const initialized = this._initGL();
      if (initialized || this.supported === null) {
        this.markDirty(true);
      }
    };
  }

  _clearHostCanvas(el, rec) {
    if (el && typeof el.removeAttribute === "function") {
      el.removeAttribute("data-lg-ready");
    }
    const canvas = rec && rec.canvas;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      if (canvas.style) canvas.style.visibility = "hidden";
    }
  }

  _drainGLErrors(gl) {
    if (!gl || typeof gl.getError !== "function") return 0;
    const noErr = typeof gl.NO_ERROR === "number" ? gl.NO_ERROR : 0;
    let firstErr = noErr;
    for (let i = 0; i < 8; i += 1) {
      const err = gl.getError();
      if (err === noErr || err === undefined || err === null) break;
      if (firstErr === noErr) firstErr = err;
    }
    return firstErr;
  }

  _releaseGLResources() {
    if (this.offscreen) {
      this.offscreen.removeEventListener("webglcontextlost", this._onContextLost);
      this.offscreen.removeEventListener("webglcontextrestored", this._onContextRestored);
    }
    const gl = this.gl;
    if (gl) {
      try {
        if (this.backTexture) gl.deleteTexture(this.backTexture);
        if (this.buffer) gl.deleteBuffer(this.buffer);
        if (this.program) gl.deleteProgram(this.program);
        if (this.vShader) gl.deleteShader(this.vShader);
        if (this.fShader) gl.deleteShader(this.fShader);
      } catch {
        // ignore lost-context deletion errors
      }
    }
    if (this.offscreen) {
      this.offscreen.width = 0;
      this.offscreen.height = 0;
    }
    if (this.backCanvas) {
      this.backCanvas.width = 0;
      this.backCanvas.height = 0;
    }
    this.gl = null;
    this.program = null;
    this.vShader = null;
    this.fShader = null;
    this.buffer = null;
    this.backTexture = null;
    this.backCtx = null;
    this.backCanvas = null;
    this.offscreen = null;
    this.u = {};
    this.supported = null;
    this.contextLost = false;
  }

  _initGL() {
    if (this.supported !== null) return this.supported;
    try {
      this.offscreen = document.createElement("canvas");
      const gl = this.offscreen.getContext("webgl2", {
        alpha: true,
        premultipliedAlpha: false,
        antialias: true,
        preserveDrawingBuffer: true,
      });
      if (!gl) {
        this._releaseGLResources();
        this.supported = false;
        return false;
      }
      const backCanvas = document.createElement("canvas");
      const backCtx = backCanvas.getContext("2d");
      if (!backCtx) {
        this._releaseGLResources();
        this.supported = false;
        return false;
      }
      const compile = (type, src) => {
        const s = gl.createShader(type);
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          throw new Error(gl.getShaderInfoLog(s) || "shader compile failed");
        }
        return s;
      };
      const vShader = compile(gl.VERTEX_SHADER, LG_VERT_SRC);
      const fShader = compile(gl.FRAGMENT_SHADER, LG_FRAG_SRC);
      const prog = gl.createProgram();
      gl.attachShader(prog, vShader);
      gl.attachShader(prog, fShader);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error(gl.getProgramInfoLog(prog) || "program link failed");
      }
      gl.useProgram(prog);
      const buf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, "aPos");
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

      for (const n of [
        "uBack", "uRes", "uBackRes", "uRectPos", "uRectSize",
        "uRadius", "uBezel", "uRefract", "uDispersion", "uFrost",
        "uDark", "uPointer", "uPointerOn", "uTint",
      ]) {
        this.u[n] = gl.getUniformLocation(prog, n);
      }
      this.backTexture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.backTexture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

      this.offscreen.addEventListener("webglcontextlost", this._onContextLost);
      this.offscreen.addEventListener("webglcontextrestored", this._onContextRestored);

      this.vShader = vShader;
      this.fShader = fShader;
      this.buffer = buf;
      this.backCanvas = backCanvas;
      this.backCtx = backCtx;
      this.gl = gl;
      this.program = prog;
      const noErr = typeof gl.NO_ERROR === "number" ? gl.NO_ERROR : 0;
      if (this._drainGLErrors(gl) !== noErr) {
        throw new Error("webgl init error");
      }
      this.initRetryCount = 0;
      this.supported = true;
      this.contextLost = false;
      return true;
    } catch {
      this._releaseGLResources();
      this.initRetryCount += 1;
      this.supported = this.initRetryCount <= 2 ? null : false;
      return false;
    }
  }

  enable() {
    if (this.active) {
      this.markDirty(true);
      return;
    }
    this.active = true;
    this.initRetryCount = 0;
    const initialized = this._initGL();
    if (!initialized && this.supported === false) return;
    window.addEventListener("scroll", this._onScroll, { passive: true, capture: true });
    window.addEventListener("resize", this._onResize, { passive: true });
    window.addEventListener("pointermove", this._onPointer, { passive: true });
    document.addEventListener("animationend", this._onAnimEnd, { passive: true, capture: true });
    document.addEventListener("visibilitychange", this._onVisibility);
    this.observer = new MutationObserver((records) => {
      const hasExternalChange = records.some((m) => {
        const tgt = m.target;
        if (tgt && tgt.classList && tgt.classList.contains("lg-canvas-layer")) return false;
        if (m.type === "attributes" && (m.attributeName === "data-lg-host" || m.attributeName === "data-lg-ready")) return false;
        if (m.type === "childList") {
          const allOwn = [...m.addedNodes, ...m.removedNodes].every(
            (n) => n && n.classList && n.classList.contains("lg-canvas-layer"),
          );
          if (allOwn) return false;
        }
        return true;
      });
      if (hasExternalChange) this.markDirty(true);
    });
    this.observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style", "data-theme"] });
    this.markDirty(true);
  }

  disable() {
    this.active = false;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    window.removeEventListener("scroll", this._onScroll, { capture: true });
    window.removeEventListener("resize", this._onResize);
    window.removeEventListener("pointermove", this._onPointer);
    document.removeEventListener("animationend", this._onAnimEnd, { capture: true });
    document.removeEventListener("visibilitychange", this._onVisibility);
    for (const [el, rec] of this.hosts.entries()) {
      if (rec.canvas) {
        rec.canvas.width = 0;
        rec.canvas.height = 0;
        if (rec.canvas.parentNode) rec.canvas.parentNode.removeChild(rec.canvas);
      }
      el.removeAttribute("data-lg-host");
      el.removeAttribute("data-lg-ready");
    }
    this.hosts.clear();
    this.initRetryCount = 0;
    this._releaseGLResources();
  }

  markDirty(backdropChanged = false) {
    if (!this.active || this.supported === false || this.contextLost || document.hidden) return;
    if (backdropChanged) this.dirtyBack = true;
    this.dirtyGlass = true;
    if (!this.rafId) {
      this.rafId = requestAnimationFrame(() => this._frame());
    }
  }

  _syncHosts() {
    const seen = new Set();
    for (const spec of LG_SURFACE_SPECS) {
      const nodes = document.querySelectorAll(spec.selector);
      for (const el of nodes) {
        const rect = el.getBoundingClientRect();
        if (rect.width < 12 || rect.height < 12) continue;
        seen.add(el);
        if (!this.hosts.has(el)) {
          const canvas = document.createElement("canvas");
          const enterCls = spec.fixedBackdrop && el.classList && el.classList.contains("meru-popover-enter")
            ? " meru-popover-enter"
            : "";
          canvas.className = (spec.fixedBackdrop ? "lg-canvas-layer lg-canvas-fixed" : "lg-canvas-layer") + enterCls;
          canvas.setAttribute("aria-hidden", "true");
          if (canvas.style) canvas.style.visibility = "hidden";
          el.setAttribute("data-lg-host", "1");
          if (spec.fixedBackdrop && el.parentNode) {
            el.parentNode.insertBefore(canvas, el);
          } else {
            el.insertBefore(canvas, el.firstChild);
          }
          this.hosts.set(el, { canvas, spec });
        }
      }
    }
    for (const [el, rec] of this.hosts.entries()) {
      if (!seen.has(el) || !el.isConnected) {
        if (rec.canvas && rec.canvas.parentNode) rec.canvas.parentNode.removeChild(rec.canvas);
        el.removeAttribute("data-lg-host");
        el.removeAttribute("data-lg-ready");
        this.hosts.delete(el);
      }
    }
  }

  _captureBackdrop(vw, vh, dark) {
    const scale = 0.5;
    const bw = Math.max(2, Math.round(vw * scale));
    const bh = Math.max(2, Math.round(vh * scale));
    if (this.backCanvas.width !== bw || this.backCanvas.height !== bh) {
      this.backCanvas.width = bw;
      this.backCanvas.height = bh;
    }
    const ctx = this.backCtx;
    const gl = this.gl;
    if (!ctx || !gl || (typeof gl.isContextLost === "function" && gl.isContextLost())) {
      for (const [el, rec] of this.hosts.entries()) this._clearHostCanvas(el, rec);
      return false;
    }
    const drawRoundedPath = (x, y, w, h, r) => {
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(x, y, w, h, r);
      } else {
        ctx.rect(x, y, w, h);
      }
    };
    ctx.save();
    ctx.scale(scale, scale);

    ctx.fillStyle = dark ? "#0B0D12" : "#F3F5F8";
    ctx.fillRect(0, 0, vw, vh);

    // Paint real visible Studio DOM blocks beneath glass surfaces (bounded total scan; zero text painting / zero stale leaks)
    const paintSelectors = [
      ".studio-sidebar",
      ".studio-sheet",
      ".workspace-header",
      ".studio-entry-row",
      ".rules-whisper-item",
      ".realm-row",
      ".obj-forest-row",
      ".studio-entry-status",
      ".freshness-badge",
      ".tab-btn",
      ".reader-toolbar",
    ].join(",");
    const nodes = document.querySelectorAll(paintSelectors);
    let scanned = 0;
    let visited = 0;
    let painted = 0;
    for (const el of nodes) {
      if (++scanned > 1200 || visited >= 240 || painted >= 160) break;
      if (el.closest('[data-lg-host="1"], [data-meru-stale="1"], .meru-slot-stale, [aria-hidden="true"]')) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.top > vh || r.right < 0 || r.left > vw) continue;
      visited++;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) <= 0.01) continue;
      const bg = cs.backgroundColor;
      const br = parseFloat(cs.borderTopLeftRadius) || 0;
      if (bg && bg !== "rgba(0, 0, 0, 0)" && bg !== "transparent") {
        drawRoundedPath(r.left, r.top, r.width, r.height, br);
        ctx.fillStyle = bg;
        ctx.fill();
        painted++;
      }
      const borderW = parseFloat(cs.borderTopWidth) || 0;
      const borderC = cs.borderTopColor;
      if (borderW > 0 && borderC && borderC !== "rgba(0, 0, 0, 0)") {
        drawRoundedPath(r.left, r.top, r.width, r.height, br);
        ctx.strokeStyle = borderC;
        ctx.lineWidth = borderW;
        ctx.stroke();
      }
    }
    ctx.restore();

    if (typeof gl.isContextLost === "function" && gl.isContextLost()) {
      for (const [el, rec] of this.hosts.entries()) this._clearHostCanvas(el, rec);
      return false;
    }
    try {
      const noErr = typeof gl.NO_ERROR === "number" ? gl.NO_ERROR : 0;
      this._drainGLErrors(gl);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.backTexture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, this.backCanvas);
      if (this._drainGLErrors(gl) !== noErr || (typeof gl.isContextLost === "function" && gl.isContextLost())) {
        for (const [el, rec] of this.hosts.entries()) this._clearHostCanvas(el, rec);
        return false;
      }
      this.backCssW = vw;
      this.backCssH = vh;
      return true;
    } catch {
      for (const [el, rec] of this.hosts.entries()) this._clearHostCanvas(el, rec);
      return false;
    }
  }

  _renderOne(el, rec, dark) {
    const gl = this.gl;
    if (!gl || (typeof gl.isContextLost === "function" && gl.isContextLost())) {
      this._clearHostCanvas(el, rec);
      return;
    }
    const rect = el.getBoundingClientRect();
    const { canvas, spec } = rec;
    let left = rect.left;
    let top = rect.top;
    let width = rect.width;
    let height = rect.height;
    if (spec.fixedBackdrop) {
      const styleLeft = parseFloat(el.style && el.style.left);
      const styleTop = parseFloat(el.style && el.style.top);
      const rawW = el.offsetWidth;
      const rawH = el.offsetHeight;
      if (Number.isFinite(styleLeft)) left = styleLeft;
      if (Number.isFinite(styleTop)) top = styleTop;
      if (Number.isFinite(rawW) && rawW >= 12) width = rawW;
      if (Number.isFinite(rawH) && rawH >= 12) height = rawH;
    }
    if (width < 12 || height < 12) return;
    const pad = spec.pad;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = width + pad * 2;
    const cssH = height + pad * 2;
    const pxW = Math.max(2, Math.round(cssW * dpr));
    const pxH = Math.max(2, Math.round(cssH * dpr));

    const cs = getComputedStyle(el);
    const computedRadius = parseFloat(cs.borderTopLeftRadius) || spec.radius;

    if (this.offscreen.width !== pxW || this.offscreen.height !== pxH) {
      this.offscreen.width = pxW;
      this.offscreen.height = pxH;
    }
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    if (spec.fixedBackdrop) {
      canvas.style.left = `${left - pad}px`;
      canvas.style.top = `${top - pad}px`;
      canvas.style.width = `${Math.floor(cssW)}px`;
      canvas.style.height = `${Math.floor(cssH)}px`;
      canvas.style.borderRadius = `${computedRadius}px`;
    } else {
      canvas.style.left = pad === 0 ? "0" : `${-pad}px`;
      canvas.style.top = pad === 0 ? "0" : `${-pad}px`;
      canvas.style.width = pad === 0 ? "100%" : `${cssW}px`;
      canvas.style.height = pad === 0 ? "100%" : `${cssH}px`;
    }

    try {
      const noErr = typeof gl.NO_ERROR === "number" ? gl.NO_ERROR : 0;
      this._drainGLErrors(gl);
      gl.viewport(0, 0, pxW, pxH);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(this.program);

      const inHost = this.ptrX >= left && this.ptrX <= left + width && this.ptrY >= top && this.ptrY <= top + height;
      const tint = dark ? spec.tintDark : spec.tintLight;

      gl.uniform1i(this.u.uBack, 0);
      gl.uniform2f(this.u.uRes, cssW, cssH);
      gl.uniform2f(this.u.uBackRes, this.backCssW || window.innerWidth, this.backCssH || window.innerHeight);
      gl.uniform2f(this.u.uRectPos, left, top);
      gl.uniform2f(this.u.uRectSize, width, height);
      gl.uniform1f(this.u.uRadius, computedRadius);
      gl.uniform1f(this.u.uBezel, spec.bezel);
      gl.uniform1f(this.u.uRefract, spec.refract);
      gl.uniform1f(this.u.uDispersion, spec.dispersion);
      gl.uniform1f(this.u.uFrost, spec.frost);
      gl.uniform1f(this.u.uDark, dark ? 1.0 : 0.0);
      gl.uniform2f(this.u.uPointer, this.ptrX - left + pad, this.ptrY - top + pad);
      gl.uniform1f(this.u.uPointerOn, inHost ? 1.0 : 0.2);
      gl.uniform4f(this.u.uTint, tint[0], tint[1], tint[2], tint[3]);

      gl.drawArrays(gl.TRIANGLES, 0, 6);

      if (this._drainGLErrors(gl) !== noErr || (typeof gl.isContextLost === "function" && gl.isContextLost())) {
        this._clearHostCanvas(el, rec);
        return;
      }

      const ctx2d = canvas.getContext("2d");
      if (!ctx2d) {
        this._clearHostCanvas(el, rec);
        return;
      }
      ctx2d.clearRect(0, 0, pxW, pxH);
      ctx2d.drawImage(this.offscreen, 0, 0);
      if (canvas.style) canvas.style.visibility = "";
      if (el.getAttribute("data-lg-ready") !== "1") {
        el.setAttribute("data-lg-ready", "1");
      }
    } catch {
      this._clearHostCanvas(el, rec);
    }
  }

  _frame() {
    this.rafId = 0;
    if (!this.active || this.supported === false || this.contextLost || document.hidden) return;
    if (this.supported === null && !this._initGL()) {
      if (this.supported === null) this.markDirty(true);
      return;
    }
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const dark = document.documentElement.dataset.theme === "dark";

    this._syncHosts();
    if (this.hosts.size === 0) return;

    if (this.dirtyBack) {
      const ok = this._captureBackdrop(vw, vh, dark);
      if (!ok) return;
      this.dirtyBack = false;
    }
    if (this.dirtyGlass) {
      for (const [el, rec] of this.hosts.entries()) {
        this._renderOne(el, rec, dark);
      }
      this.dirtyGlass = false;
    }
  }
}

const liquidGlassRuntime = typeof window !== "undefined" && typeof document !== "undefined" ? new MeruLiquidGlassRuntime() : null;
if (liquidGlassRuntime && savedSurface === "liquid-glass") {
  setTimeout(() => {
    if (typeof document !== "undefined" && getCurrentSurface() === "liquid-glass") {
      liquidGlassRuntime.enable();
    }
  }, 80);
}

void boot();
