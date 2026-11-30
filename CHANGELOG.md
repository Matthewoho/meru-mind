# Changelog

All notable changes to `@meru-mind/core` are documented in this file.

## [0.8.6] - 2026-12-01

Zero SQLite schema migration release (Schema stays `v16`: `31` core tables, `37` core indexes, `0` `sqlite_stat%` rows; MCP stays strictly `7` tools `<= 6000` wire JSON chars; `TOP_LEVEL_HELP <= 30` lines; `skills/meru-mind/SKILL.md` stays strictly `25` lines).

### Kernel — ReDoS-Safe Code-Aware Snippets, Unified Shell Sanitization, Monotonic Proposal Window & Markdown Polish
- **ReDoS-Safe, Code-Aware Markdown Snippet Stripping (`src/format/snippet.ts`)**: Replaced the backtracking HTML comment regex with an O(n) `indexOf` scanner (removing unclosed `<!--` openers without swallowing trailing prose), bounded link/image and backtick matchers for guaranteed linear-time execution on malformed inputs, preserved fenced code block lines verbatim (` ``` ` / `~~~`), and restricted inline emphasis (`**`, `__`, `~~`) to paired spans at ASCII identifier boundaries so code identifiers/operators (`window.__xss=1`, `__init__.py`, `obj.__dict__`, `2**10`, `**kwargs`, `src/**/*.ts`) stay intact while CJK emphasis (`这是**重点**内容`) strips cleanly.
- **Unified Safe Shell-Arg Sanitization & Widened `CONTROL_CHAR_RE` (`src/engine/refs.ts`)**: Updated `formatShellSafeArg` to flatten `[\t\n\r\u2028\u2029]+` to spaces and strip explicit C0/C1/bidi/invisible control characters (intentionally preserving emoji ZWJ, VS16, and Persian ZWNJ) BEFORE testing `SAFE_SHELL_ARG_RE` (which now always quotes leading `-` tokens to match browser `posixShellQuote`), and widened `CONTROL_CHAR_RE` on object names so server validation and CLI hints cannot diverge.
- **Monotonic `min(occurredAt, createdAt)` Proposal Window, Shared Strict ISO Parser & Consistent Sorting (`src/engine/proposals.ts`, `src/adapters/sqlite-db.ts`, `src/engine/sea.ts`)**: Clamped effective proposal window timestamps to `min(occurredAt, createdAt)` using a strict shared ISO-8601 UTC/offset grammar (`parseStrictSqlCompatibleIsoMs` in JS + `GLOB`/calendar-validated `PROPOSAL_TS_SQL` across both `listPendingHumanQuestions` and `countPendingQuestionsByRealm`), eliminating JS-vs-SQLite parser divergence (non-ISO dates, Julian-day bare numbers like `"2099"`, calendar rollovers like `"2026-02-31"`, local-TZ drift on timezone-less timestamps) and preventing future `occurredAt` values or `"now"` from extending expiry, resurrecting after 30 days, or pinning #1 in Object Cards (now sorted descending by effective monotonic timestamp to match Realm Brief SQL).
- **Markdown Heading & Proposal Date Symmetry (`src/format/markdown.ts`, `src/engine/slice.ts`)**: Omitted redundant `(0/0)` counts on `## 近期提议` / `## Recent Proposals` when `totalCount === 0 && olderCount > 0`, and added `@ <occurredAt>` date labels to Realm Brief proposal lines matching Active Decisions and Recent Findings.

### Studio UI — Full-Width Container-Math Objects Grid, Aligned Shell Quoting & Tooltip Deduplication
- **Full-Width Objects Directory & Pure Container-Math Compact Grid (`src/ui/shell/styles.css`)**: Removed `.objects-directory { max-width: 960px; }` so Objects aligns 100% full-width with sibling realm tabs, replaced viewport `@media` overrides on `.objects-compact-grid` with pure container-width CSS (`repeat(auto-fill, minmax(min(100%, max(385px, calc((100% - 60px) / 4))), 1fr))` — max 4 columns, >= 385px/col, immune to the 320px Inspector drawer toggle), while keeping narrow-screen `.object-dir-ident` rules intact.
- **Aligned Browser `posixShellQuote` & MindPulse Tooltip Deduplication (`src/ui/shell/app.js`)**: Aligned Studio's read-only CLI fallback control/bidi stripping to the exact server `formatShellSafeArg` character classes and added `dedupTooltipParts` (splitting on `" · "` and deduplicating preserving order) across MindPulse session, actor, work-flight, and peer-chip tooltips so nested and non-nested idle browser rows render zero repeated segments.

### Security & Documentation
- **Updated `THREAT_MODEL.md`**: Documented `v0.8.5` server-authoritative two-layer `actorDisplayName` sanitization & snapshot restore, plus `v0.8.6` shell-arg/control-char hardening, monotonic proposal window semantics, and linear-time snippet stripping (including the bare-prose `__init__` known limitation).

## [0.8.5] - 2026-12-01

Zero SQLite schema migration release (Schema stays `v16`: `31` core tables, `37` core indexes, `0` `sqlite_stat%` rows; MCP stays strictly `7` tools `<= 6000` wire JSON chars; `TOP_LEVEL_HELP <= 30` lines; `skills/meru-mind/SKILL.md` stays strictly `25` lines).

### Kernel — Recent Proposals Semantics, Proposal Closure, Clean Snippets & Pulse Display Names
- **Unified 30-Day Recent Proposals (`C1`)**: Unified unresolved proposal windowing (`RECENT_PROPOSAL_WINDOW_DAYS = 30`, anchored on `occurredAt ?? createdAt`) across Object Card (`recentProposals`, with backward-compatible `pendingDecisions` mirror), Realm Brief (`upperLedger.recentProposals`, mirrored to `pendingQuestions`), and Markdown rendering, folding older unresolved proposals into `olderCount` and placing `近期提议` calmly after `现行决定` (removing `待拍板`).
- **`finding -> proposal` Closure, Related-Proposal Write Hint & Markdown-Free Snippets (`C2`)**: Extended `isAllowedSupersedeKind()` so both `decision` and `finding` can supersede active `proposal` records, added a neutral `proposalHint` echo when writing entries related to active proposals, and upgraded snippet synthesis (`src/format/snippet.ts`) to strip Markdown formatting cleanly before excerpting.
- **MindPulse `actorDisplayName` Propagation (`C3`)**: Propagated sanitized `actorDisplayName` (`sanitizeActorDisplayName`, control/bidi/credential filtering, surrogate-safe 80-char cap) across MindPulse `observe`, `declare`, `ActivePeerSummary`, and Snapshot `v3` persistence.

### Studio UI — Recent Proposals Flow, `写结论…`/`Resolve…` Closure, Polish & MindPulse Labels
- **Recent Proposals Relocation, `写结论…`/`Resolve…` Closure & 3 Polish Fixes (`C4`)**:
  - Replaced `待拍板`/`Pending Decisions` and the amber `signal-warn` pill with a calm `近期提议`/`Recent proposals` section placed after `现行决定`/`Active Decisions` (omitted when both `totalCount` and `olderCount` are 0; shows up to 5 recent proposals with `+N` overflow link and a muted `olderCount` footer that filters the object's Record Stream to `proposal` and scrolls smoothly to it).
  - Added a `写结论…`/`Resolve…` action button (`1.5px` linear SVG icon) in the Center Reader for active unsuperseded proposals in writable realms, pre-filling the Composer with `realmPath`, `decision` (switchable to `finding`), `supersedes: [entry.id]` (removable context bar), and linked `about` object refs, wired end-to-end through `POST /v1/write` with immediate view refresh.
  - Applied 3 UI polish fixes: explicit `color-scheme: light` / `color-scheme: dark` for native dark-mode controls, compact single-line pinned brief summary rows contrasting with the chronological Record Stream underneath, and full control-character stripping (`[\u0000-\u001f\u007f-\u009f\u2028\u2029]`) inside `posixShellQuote` for read-only CLI fallback commands.
- **MindPulse `actorDisplayName`, Primary/Secondary Label Flip & Browser Icon (`C5`)**:
  - Rendered human-friendly `actorDisplayName` across People actor group headers, popovers, and peer chips while preserving strict `actorId` grouping and exposing `@actorId` in tooltips/subtitles when distinct; replaced ambiguous bare multi-session numbers with clear `N 个会话`/`N sessions` counts.
  - Flipped MindPulse popover session cards to elevate active work (`note` → `keys[0]` → `trail[0].summary` → `lastWrite.summary` → `activity` → realm path) as the crisp primary line and demote `actorLabel · client #handle` to subtle muted secondary metadata.
  - Replaced the hollow idle circle icon on browser sessions with a crisp `1.5px` linear monitor SVG icon so live browser rows never render two adjacent circles.

## [0.8.4] - 2026-11-30

Minimal single-column SQLite migration release (Schema `v16`: `tokens.no_pulse`, preserving `31` core tables, `37` core indexes, `0` `sqlite_stat%` rows, and automatic pre-migration `VACUUM INTO` backup; MCP strictly `7` tools `<= 6000` wire JSON chars; `TOP_LEVEL_HELP <= 30` lines; `skills/meru-mind/SKILL.md` strictly `25` lines).

### Kernel — MindPulse Reliability, Provenance Hardening & Hook Performance
- **Schema `v16` & Admin-Minted `tokens.no_pulse` (`C1`)**: Added `NOT NULL DEFAULT 0` `tokens.no_pulse` column (`meru-mind token create --no-pulse`, admin-minted at token creation time; zero client opt-out headers) so monitoring/parity probes execute with identical visibility scope while remaining invisible to MindPulse presence, trail, and `inFlight` feeds. Automatic pre-migration `VACUUM INTO` backup protects live upgrades.
- **Unlimited Per-Principal Sessions & Cross-Principal Fair Priority Eviction (`C2`)**: Removed the `16`-session per-principal cap that caused multi-session agents sharing one token to evict each other, enforcing a global `MAX_TOTAL_SESSIONS = 4096` ceiling with cross-principal noisy-neighbor fair eviction (evicting from the highest-count principal namespace first) and deterministic tier priority (`turn_ended` → `observing` → `working`, oldest first).
- **Cold Navigation No-Create Empty Shell Guard (`C2`)**: Cold read-only navigation calls (`tree`, `ls`, `show <realm>`) refresh existing MindPulse entries without spawning empty navigation-only session shells.
- **Unified Projection Provenance (`N1–N4`), `N5`/`N9` Hardening & Snapshot `v3` (`C3`)**:
  - Tracked per-key `ownerRealmId` on server-resolved object keys gated strictly by `readableLedgerIds` across session projection and `inFlight` aggregation (`N1`).
  - Removed the `settle` raw `params.about` fallback path so unresolved/hidden settle references never leak into pulse activity (`N2`).
  - Replaced predictable derived workspace `sessionTag` exposure with per-process HMAC derivation (`~derived:*`, skipped in shutdown snapshots; leading `~` reserved against client spoofing) returning `sessionTag: null` externally (`N3`).
  - Tagged drive-backed actions with `assetClass: "drive"` gated strictly by `readableDriveIds` (`N4`), upgraded shutdown snapshots to `v3` (discarding older snapshots cleanly), and completed `N5`/`N9` pulse hardening (including Unicode `\p{Default_Ignorable_Code_Point}` stripping prior to credential checks).
- **Hook Throttle Fast Path (`C4`)**: Reordered `examples/hooks/heartbeat.sh` to check the local throttle timestamp before spawning `git` subprocesses.

### Studio UI — MindPulse Clarity, 26-Icon Pack, Custom Categories & Objects Directory
- **10s Decoupled Pulse Polling & 5 Zero-Clutter Self-Explanation Fixes (`C5`)**:
  - Decoupled visible-tab `GET /v1/pulse` list polling (`10s`, monotonic `pulseListSeq` + hover/popover deferral) from `POST /v1/pulse` self-heartbeat (`40s`, skipped cleanly for `noPulse` tokens) with local relative-time and online/active freshness recomputation between polls (preserving `turn_ended` as `online: false`).
  - Made status dots honest with concise hover meanings: solid green (live human/self), solid blue (live working agent), hollow muted dot (passive recent CLI memory activity without live heartbeat), crisp hollow teal ring (`turn_ended`), and amber reserved exclusively for collision (`hasCollision`).
  - Aligned unified session row SVG icons strictly to the primary displayed text (`note` → task/activity glyph with latest trail preserved in hover tooltip; `trail[0]`/`lastWrite` → matching action glyph).
  - Removed the contradictory "No active tasks" banner above unkeyed sessions and limited default presence tab selection to initial load only (background polls never flip the user's tab).
  - Added plain-language hover meanings for `未归位`/`Unfiled`, `待分拣`/`Inbox`, `提及`/`Mentions` (including 90-day scope when `+`), compact `1.5px` SVG `AI 摘要`/`AI Summary` + `有新记录`/`Newer entries` freshness pill, and plain-language rule group headers (`识界规矩`/`Realm rules`, `关联对象规矩`/`Related object rules`).
- **Curated 26-Icon Linear SVG Pack, Custom Categories & Linear-Style Objects Directory (`C6`)**:
  - Added 27 monochrome `1.5px` stroke (`16×16`) linear SVG icons (`26` curated categories + default `object` cube) with a smart semantic keyword matcher (`iconForObjectKind`) and bilingual/formatted labels so any agent-created custom `kind` (such as `pg-cluster`, `cloud-account`, `lark-channel`, `llm-model`) automatically gets a fitting icon across Sidebar Object Forest, Objects tab, Object Page header, and `⌘K` search.
  - Added a `+` New Object modal supporting freeform custom categories (`kind`) with live icon preview: submits `POST /v1/objects` (`200 OK`) in writable realms and switches to a copyable `meru-mind object create` CLI command in read-only realms (zero `403`s).
  - Replaced the unbounded multi-column `.object-chip-grid` with a constrained `max-width: 960px` Linear/GitHub-style borderless Objects Directory featuring search, category filter pills, grouped hairline sections, 1-column aligned `scope` rows for scoped/small categories, and a calm 3-column hairline directory for large bare-name lists (such as `person`).

## [0.8.3] - 2026-11-30

- **Node 22 CI & GHCR Release Patch**: Passed `--no-warnings` in `v0.8.2` CLI child-process test helpers (`test/v082-track2-about-alias-and-strict.test.ts`, `test/v082-track3-root-human-org-admin.test.ts`) so Node 22's `ExperimentalWarning: SQLite` on `stderr` does not break remote CLI JSON-error assertions; publishes the complete multi-arch GHCR Docker image (`v0.8.3` / `latest`) carrying all `v0.8.2` MindPulse, `--about` alias/strict, and verified org-root human admin symmetry features with zero SQLite schema changes (Schema stays `v15`).

## [0.8.2] - 2026-11-30

Zero SQLite schema migration release (Schema stays `v15`: `31` core tables, `37` core indexes, `0` `sqlite_stat%` rows; MCP stays strictly `7` tools `<= 6000` wire JSON chars; `TOP_LEVEL_HELP <= 30` lines; `skills/meru-mind/SKILL.md` stays `25` lines).

### Track 1 — MindPulse Home Realm, Provenanced Trail, Task Intent & Studio Redesign
- **Unified write-permission & Cookie downgrade**: Replaced legacy `resolveAccess` presence checks with `resolveWriteAccess(category: "content")` and shared `effectiveWriteScope()` so `--write-scope subtree` agents accept descendant-realm presence/activity while Cookie sessions remain strictly `self` and `@mount`/ancestor/sibling writes stay denied.
- **Home Realm + 5-item provenanced `trail` + pinned `lastWrite`**: Anchored `note`, `focus`, and declared keys permanently to `homeRealmId` (zero cross-realm drift). Each substantive action appends a realm-provenanced item to `trail` (capped at `5`, newest first) and pins `lastWrite` so reads/navigation never evict the latest write. `GET /v1/pulse` filters every trail item, `lastWrite`, and aggregated `inFlight` key per viewer through `sanitizeRealmsForScope` and ranks sessions by `lastActionAt` descending. Disposable shutdown snapshot upgraded to `v2` (older snapshots cleanly discarded).
- **Expanded passive coverage & search privacy**: Observed `settle`, `move`, and object mutations in their actual writable realm; navigation calls (`tree`, `ls`, `show <realm>`) refresh liveness only without entering `trail` or bumping `lastActionAt`. Human search queries and `tree`-mode root-bound agent searches never publish raw search terms.
- **Dispatcher-injected intent (`MERU_MIND_PULSE_NOTE`)**: Added percent-encoded UTF-8 `X-Meru-Pulse-Note` propagation on `RemoteMindSurface` with control/bidi stripping, credential-pattern dropping, surrogate-safe truncation, and deterministic key extraction into `inFlight`.
- **Studio MindPulse UI & zero-403 heartbeat**:
  - Fixed `getWritablePulseRealm` and `buildStudioPulsePayload` so Studio Cookie sessions never POST read-only child realms or descendant object/entry refs (zero `POST /v1/pulse 403` errors across navigation and 40s heartbeats).
  - Added server-side Cookie focus guard on `POST /v1/pulse` that silently drops cross-realm or unverified `focus` references without returning `403` or broadcasting them.
  - Replaced plain-name unkeyed actor rows (`buildFlatActorRow`) with a unified single-line session row (`status dot` + `1.5px` linear SVG action glyph + `note || trail[0].summary` + muted `lastActionAt` time) shared across both task and member views, surfaced the latest session's summary in collapsed actor headers, and upgraded the member-card popover to a flat hairline up-to-5-item trail (plus pinned `lastWrite` indicator) with zero card-in-card nesting.

### Track 2 — `--about` Alias Resolution & Strict Mode
- **Unique same-kind alias & normalized-name resolution**: Inside `resolveAboutRefsForWrite` (shared across routing votes, daily `write`, and `rule add`), unmatched `--about` refs now resolve unique visible same-kind aliases and hyphen/underscore-normalized names before falling back to `resource_tag` (excluding leading-`/` path aliases; counting uniqueness strictly over visible objects; binding inactive objects with an inactive echo badge; preserving exact match for `.meru-mind-about` and `MERU_MIND_DEFAULT_ABOUT`).
- **Cross-kind suggestions**: Unmatched `--about` refs whose name/alias matches a visible object of another kind now surface in `suggestedObjects`.
- **Pre-routing strict mode**: Added optional CLI `--strict-about`, HTTP `strictAbout`, and dispatcher env var `MERU_MIND_STRICT_ABOUT` validated strictly before routing (zero DB rows, zero `change_log`, zero lazy `/inbox` creation on reject; byte-identical `NOT_FOUND` for hidden vs nonexistent objects; visible-only candidates on `AMBIGUOUS_REF`).

### Track 3 — Verified Org-Root Human Admin Symmetry
- **Policy-layer `orgAdmin` rule**: Added an explicit 5-condition descendant rule in `resolveWriteAccess()` (`category === "admin"`, `assetKind !== "rule"`, `actor.kind === "human"`, `viewer.parentId === null`, `orgAdmin === true` with Cookie strictly `false`), enabling verified org-root human admins (Bearer/local) to administer descendant objects (`set --scope`, `move`, `delete`, alias removal, path-alias addition) while preserving archive-freeze enforcement, `content`/`rule` isolation, and non-root `subtree` boundaries.
- **Inverted-cliff fallback**: Ordinary object alias addition and `object set --state` now fall back to `category: "admin"` when a verified org-root human admin is denied under `content`.

## [0.8.1] - 2026-11-30

- Zero-migration SQLite cold-planner performance fix (Schema remains `v15`, zero `ANALYZE` / `sqlite_stat1`): eliminated single-org `(org_id=?)` index scans across unfiled queries, `entry_id` lookup helpers, unified realm/entry listing, and pump change-log queries, with dynamic cold/warm EQP and semantic-parity regression gates.

## [0.8.0] - 2026-11-29

- Slice 2 Object Discovery, Unfiled Triage & Studio Object Forest (Schema `v15`: single nullable `objects.scope` column): `object set --scope`, relative-to-visibility `ls --unfiled` and `ls --mentions`, CLI/stdio default `--about`, isolated leading-`/` path aliases, Studio Object Forest + Unfiled Triage + instant `⌘K` object search, and 25-line `skills/meru-mind/SKILL.md`.
