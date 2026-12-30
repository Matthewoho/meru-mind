# Recall and Redaction Specification

## Purpose

Define intact CJK bigram query parsing with exact JS identifier boundaries, comparable staged FTS5/vector retrieval, strict total-order lexicographic ranking, shared match-centered snippets, exact SQL counts, full-chain human-only redaction, global exact-match content-hash blocklist enforcement across all write paths, and open-source hygiene scanning.

## Requirements

### Requirement: CJK Bigram Single-Token Indexing, Prefix Queries, and Exact Identifier Boundaries
`normalizeForFts()` SHALL space CJK/Latin boundaries and emit overlapping 2-char bigrams plus trailing 1-char for contiguous Han/Hiragana/Katakana/Hangul runs (`L >= 2`), or 1-char for `L === 1`. `parseSearchQuery()` SHALL NOT call `normalizeForFts()`, mapping 1-char CJK to FTS5 prefix `"c"*`, 2-char to `"bg"`, and `>= 3` to filtered bigrams. Non-CJK identifiers enforce `-`, `/`, `:` boundaries (`1.0`/`0.0`); CJK segments count covered at `>= 0.75`.

#### Scenario: Intra-word CJK compounds, 1-char prefix queries, Hangul, and cross-punctuation precision
- **WHEN** a caller searches `"现在上线东京生产了吗"`, `"锁"`, Hangul `"배포"`, `"发布"`, `"agent-worker"`, `"api/v2/auth"`, or `"redis:6379"`
- **THEN** intact CJK/Hangul compounds and 1-char queries match at start, middle, and end of words, while `"开发，布局"` does not match `"发布"` and longer identifiers (`"agent-worker-bridge"`, `"redis:63790"`) are excluded

### Requirement: Opt-In Query-Side Date Concepts in Search
`parseSearchQuery(rawQuery, { extractDates })` SHALL default `extractDates` to `false` (leaving `show --around` untouched) and when `true` SHALL extract validated `YYYY-MM-DD`, `YYYY年M月D日/号`, and `M月D日/号` without slicing identifiers or changing FTS indexing. `recall()`/`search()` SHALL combine `±1 day` UTC `occurred_at` windows with literal-date FTS unions (deduping overlap in `totalMatched`), count `occurred_at` hits toward `titleAllCovered`, and echo `interpretedDates`.

#### Scenario: Mixed and pure-date queries recall beyond-top-100 occurred_at and body-literal records accurately
- **WHEN** a caller searches mixed (`"部署 2026-10-10"`, `"上线 10月10号"`) or pure-date (`"2026-10-10"`, `"查一下10月10日"`) queries over >100 same-keyword records, contiguous `"10月10日上线"`, `日`↔`号`, leap `3月1日`, Dec 31↔Jan 1 rollover, and `2026-10-11T23:00:00Z`
- **THEN** both `occurred_at`-window and distant body-literal hits are recalled and ranked cleanly without double-counting overlapping records, while `2025年10月10日` (for `2026-10-10`), `2010-10-05`, `"月度日志"`, and `backup_2026-10-10` slicing are rejected

### Requirement: Comparable Staged Retrieval and Strict Total-Order Lexicographic Ranking
`SeaEngine.recall()` and `search()` SHALL run Pass-1 (`AND`), Pass-2 (`OR`) FTS5, and optional vector queries with `O(1)` batched hydration, normalizing `-bm25` within each `(coverageTier, matchSource)` group. Ranking SHALL sort lexicographically by `coverageTier`, `coverageRatioBand`, `lexicalMatchFlag`, `statusPriority` (3 active > 2 raw > 1 superseded), `relevanceBand`, `isOlderSameObjectSibling` ASC, SDK-only `focusFlag` (OFF on `search`), and recency DESC.

#### Scenario: Active record and stronger non-focus match rank strictly ahead while preserving sort transitivity
- **WHEN** an active record competes with a superseded record or a strong non-focus match competes with a weak focus match
- **THEN** the active record and stronger non-focus match rank strictly higher, and same-object sibling demotion produces identical order across all input permutations

### Requirement: Single-Statement Unified FTS Retrieval, Strict Scope/Filter Pushdown, and Authorized Descendant Seabed Visibility
`SeaEngine.recall()` and `search()` SHALL execute at most 2 unified FTS5 evaluations (`WITH m AS MATERIALIZED` joining `fts_index` and `fts_docs`, `ROW_NUMBER()` per bucket) plus optional vector search. Realm scope SHALL isolate `ledgerRealmIds` and `seabedRealmIds` strictly without unioning; `kind`, `since`, `until`, and `about` (`json_each`, with `[]` short-circuiting to 0 before FTS and vector) SHALL enforce SQL and JS parity. Default `search` SHALL discover non-archived authorized descendant seabed strictly inside caller visibility (excluding sibling realms, archived realms unless requested, and `ledger`-only `@mount` realms), while explicit `includeDescendantSeabed: false` SHALL exclude descendant seabed. Exact-ID `show sea_<id>` and `show att_<id>` SHALL treat `includeDescendantSeabed` as tri-state defaulting to `true` for authorized descendant seabed (strictly preserving `scopeCeiling`, org isolation, `@mount` scope, `sensitivity: "secret"`, redaction, and explicit `false` refusal), while `show <realm>` and `show <object>` SHALL retain default `false`.

#### Scenario: Strict scope isolation, empty about short-circuit, and --kind parity across SQL and vector
- **WHEN** tree-mode search runs with explicit `includeDescendantSeabed: false` (or against sibling / `ledger`-only `@mount` seabed), `--about` matching 0 entries, or `--kind message`/`--kind decision` (including with vector enabled)
- **THEN** unauthorized or excluded descendant seabed never leaks into items or `totalMatched`, empty `--about` short-circuits to 0 results, and `--kind` excludes non-matching source types across both SQL and vector paths

#### Scenario: Exact-ID show sea_ and show att_ open authorized descendant seabed by default and honor explicit false
- **WHEN** a parent-bound caller invokes `show sea_<child_id>` or `show att_<child_seabed_att>` without specifying `includeDescendantSeabed`, versus passing explicit `includeDescendantSeabed: false`, versus targeting a sibling or `ledger`-only `@mount` seabed entry (or outside `scopeCeiling`)
- **THEN** default exact-ID `show` succeeds for authorized descendant seabed, while explicit `includeDescendantSeabed: false` and any unauthorized/sibling/ledger-only-mount/ceiling-excluded target fail closed with opaque `NOT_FOUND` (and `show <realm>` / `show <object>` still exclude descendant seabed by default)

### Requirement: 1-Hop Current Head Resolution, Match-Centered Snippets, and Truncation Metadata
Superseded records via `--history` or exact lookup SHALL include `currentHeadId` (visible active head or `null` if retracted/invisible/orphan) and `orphanSuperseded`. `src/format/snippet.ts` SHALL extract readable prose (omitting internal metadata), center ~240-char excerpts, and populate `RecallItem` with `contentChars`, `shownChars`, and `truncated` (true iff snippet elided readable text). `formatSearchMarkdown()` SHALL render `[shown/total chars]` and a 1-line legend iff truncated.

#### Scenario: Redacted chain head clears currentHeadId and snippets omit metadata blobs
- **WHEN** the active head `v3` of `v1 -> v2 -> v3` is redacted or a record with `contentSha256` metadata is returned
- **THEN** lookup of `v1` reports `currentHeadId: null, orphanSuperseded: false`, and snippets contain clean centered text with zero raw `contentSha256` JSON

#### Scenario: Truncation badge and legend appear only on genuinely excerpted hits
- **WHEN** `search` returns both a short record whose full prose fits in the snippet and a long record whose prose is excerpted
- **THEN** only the long record sets `truncated: true` and displays `[shownChars/contentChars chars]`, while the short record sets `truncated: false` and displays no badge

### Requirement: Exact SQL Counting Without Silent Truncation
`SeaEngine.recall()`, `SeaEngine.search()`, and `SeaEngine.brief()` SHALL compute `totalMatched`/`totalCount` and `omittedCount` from exact SQL `COUNT(*)` queries constrained to readable realms and excluding `secret` rows, with zero silent 200/500/1000 caps.

#### Scenario: More than 500 visible records report exact omittedCount without leaking hidden counts
- **WHEN** a visible realm holds 525 normal records and 5 `secret` records while a hidden sibling holds 40 records
- **THEN** unfiltered `recall({ limit: 10 })` reports `totalMatched = 525` and `omittedCount = 515`

### Requirement: Full-Chain Human-Only Redaction and Byte-Level Purge
`LedgerEngine.redact()` SHALL require `actor.kind === 'human'` and atomically wipe target rows, purge `fts_index`/`fts_docs`/`vec_*`/`entry_objects`/`resource_tags`, clear `state_label`/`state_evidence_id` on citing inactive objects (keeping `state`/`state_since`, logging `object_evidence_redacted`), sanitize `change_log`, retract citing `distillations`, and record `redacted_blocklist`. Post-commit, it SHALL unlink unused blobs, optimize FTS5, checkpoint WAL, and return `clearedObjectIds`.

#### Scenario: Byte-level sweep finds zero residual plaintext or CJK bigrams after redaction
- **WHEN** a human redacts a record containing English and CJK canary tokens, a blob-backed seabed entry, and their citing distillation and closes all DB handles
- **THEN** raw byte inspection of `.sqlite`, `-wal`, `-shm`, and `blobs/` finds zero redacted English tokens, CJK phrases, CJK bigrams, or tag plaintext
- **AND** if a drive file still references a blob, `deletedBlobSha256` is `null` and `residualLocations` lists the live drive path

#### Scenario: Redacting an object's state evidence clears label and pointer without resurrecting the object
- **WHEN** a human redacts a record cited as `state_evidence_id` on an `inactive` object
- **THEN** the object remains `state = 'inactive'` with `state_since` intact, `state_label` and `state_evidence_id` become `null`, `change_log` records `object_evidence_redacted` with `entityId = object.id`, `RedactResult.clearedObjectIds` lists the object, and badges degrade cleanly to `<kind>:<name> inactive[ <since>]`

### Requirement: Global Exact-Match Content-Hash Blocklist Across All Write Paths
One shared helper (`src/engine/content-hash.ts`: `computeRecordContentSha256`, `computeSeabedContentSha256`, `computeFileContentSha256`, `buildWriteRecordPayload`) SHALL be used by `redact()` and all write paths (`appendRecord`, `captureSeabed`, `writeDriveFile`, `importMd`, `importJsonl`). Every path SHALL check `db.isContentShaBlocked(orgId, sha)` ignoring `source_ref`: interactive writes fail with `ACCESS_DENIED` (unless CLI `--as-human`), while importers skip (`skippedRedacted += 1`).

#### Scenario: Post-redact writes are blocked across all write paths and pre-v5 rows remain enforced
- **WHEN** a human redacts a record, seabed entry, or file artifact (including pre-v5 blocklist rows after migration v5)
- **THEN** same-minute `mind_write`, later-minute `mind_write`, `raw add`, `file write`, and renamed-file `import md`/`import jsonl` are all blocked
- **AND** sanitized content with the redacted portion removed succeeds, while CLI `--as-human` can explicitly override

### Requirement: Cooperative Exact-Match Safeguard Scope (Non-DLP Boundary)
The global `(org_id, content_sha256)` blocklist SHALL be documented and treated strictly as a cooperative safeguard preventing accidental exact-match re-ingestion of human-redacted content (such as agent retries or re-imports). A 1-character modification changes the SHA-256 hash and bypasses the blocklist; it is NOT a cryptographic security or DLP boundary.

#### Scenario: Editing redacted content produces a new hash and succeeds
- **WHEN** an author removes or modifies text from a previously redacted record and writes the sanitized revision
- **THEN** the new SHA-256 does not match `redacted_blocklist` and the sanitized write succeeds as `active`

### Requirement: Externalized Private Denylist for Open-Source Hygiene Checks
`scripts/check-oss.mjs` SHALL keep only generic hygiene rules in the repository and dynamically load optional private literal denylist terms from `MERU_MIND_OSS_DENYLIST_FILE` or `~/.config/meru-mind/oss-denylist.txt`, ignoring blank lines and `#` comments and skipping silently when absent.

#### Scenario: External denylist blocks matching repository files and skips cleanly when absent
- **WHEN** `scripts/check-oss.mjs` runs with `MERU_MIND_OSS_DENYLIST_FILE` matching a repo file
- **THEN** it exits with code `1`, and when absent or non-matching it exits with code `0`

### Requirement: Full-Layer Distillation Source Closure, Retrieval Precision & Read-Time Object Discovery (`v0.10.3`)
`canSeeDistillation()` SHALL enforce source-ID visibility closure uniformly across all 8 distillation layers (`card_realm`, `card_object`, `card_person`, `card_progress`, `slice_*`), excluding invisible distillations BEFORE SQL term-frequency stats, FTS5 candidate pools, vector search, counts, and `resultsCapped`. `search` SHALL rescue rare-term and selective intersection candidates from 500-row FTS5 cap starvation, preserve CJK negation (`没有`), and bridge eligible visible canonical multi-token object names alongside explicit aliases strictly inside caller visibility. `show <object>` SHALL compute read-time derived `relatedMentions` (up to 5 unbound visible active mentions, honoring `about_explicit_none = 0`, 90d / 5,000-candidate / 4,000-char / `> 200` guardrails, and tracking `skippedAmbiguousAliases`, strictly isolated from `entry_objects`, object-scoped rules, `Active Decisions`, guidance `digest`, and bound counts while leaving `ls --mentions` unfiled semantics intact) and read-time `crossRealmEvidence` (up to 5 other visible realms with zero hidden-realm oracle).

#### Scenario: Project-bound mention and cross-realm bound conclusion surface on show without polluting governance or leaking hidden realms
- **WHEN** a visible `project:*`-bound finding mentions `service:canvas-service` and another visible realm binds an active finding to `service:billing-center` (while an invisible sibling realm also binds a finding)
- **THEN** `show service:canvas-service` surfaces the unbound finding in `relatedMentions` without adding it to `entry_objects`, `Active Decisions`, object-scoped rules, or `digest`, and `show service:billing-center` lists only visible cross-realm evidence with zero indicator of invisible sibling realms

### Requirement: Linear-Safe Restricted RE2JS Regex `grep`, Single Lazy Worker, Final-Page Hydration & Deterministic Recall Precision (`v0.10.4`)
Default `grep` SHALL execute restricted linear-time RE2JS regex (`dialect: "re2-v1"`, pinned `re2js@2.13.1`) while `-F` / `--literal` executes fixed-string matching (`dialect: "fixed-v1"`), completing all-branch AST budget checks before compiling any branch and rejecting invalid, unsupported, or too-broad regex patterns with `INVALID_INPUT` and `-F` recovery hints (never silently falling back to literal matching), treating `\|` as a literal pipe, normalizing leading `(?i)` / `(?-i)` while rejecting conflicts with explicit `-s` / `--case-sensitive`, splitting multiline titles and filenames consistently across prefilter, Worker, and hydration, isolating non-trivial regex execution in a single lazily spawned pure-ESM `worker_threads` worker (`dist/engine/grep-worker.mjs`) with batches bounded by both `<= 512 KiB` and `<= 4,096` lines and uniform `AbortSignal` cancellation across Engine, HTTP, and MCP, hydrating only final-page entries (and only descriptor-referenced attachment IDs) from lightweight scan descriptors (`lineHash` + deferred final-page NFKC offset mapping) inside an atomic `S0 == S1` snapshot check (sharing a single Page-1 retry budget of at most 1 retry across `LocalMindSurface` and `SeaEngine`, failing with `cursor_stale` when a cursor is present, binding `g2:` cursors to `dialect` and effective `caseSensitive`, and failing closed in `RemoteMindSurface` when older servers omit `dialect: "re2-v1"` while backfilling `fixed-v1` on verified legacy `-F` responses), and slicing long spans with two-window head+tail excerpts (`<= 160` code points). `search` SHALL decouple object-link scoring from the newest-200 recall cap across all pooled candidates and perform 2-round shared `<= 128` rare-term budget recovery across Passes A1 and B (retaining Pass D) with zero hidden-realm differential leakage.

#### Scenario: Linear-safe regex grep, final-page snapshot verification, and decoupled object-link / rare-term recall uphold zero-oracle isolation
- **WHEN** a caller runs `grep "cc-connect.*(关掉|停用)"` across visible realms with hidden sibling realms present, or runs multi-term / object-linked `search` beyond the newest-200 object-link window
- **THEN** `grep` returns `dialect: "re2-v1"`, `g2:` cursors, exact `countsByKind` / `totalMatched` / off-page seabed tracking, and zero hidden-realm delta, while `search` credits true object links across all pooled candidates and rescues truncated rare-term hits without altering scores or leaking hidden realms
