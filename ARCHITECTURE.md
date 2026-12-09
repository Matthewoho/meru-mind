# Architecture

Meru Mind separates **space & visibility (`MindRealm`)** from **time & memory depth (`MindSea`)** inside a single cohesive core with five thin ports.

## Layer Overview

```
+-------------------------------------------------------------------+
| Entrypoints: CLI (meru-mind) | stdio MCP | HTTP/WS/MCP Server     |
|              Composable Web UI (/_meru/client.js + /_meru/shell)  |
+-------------------------------------------------------------------+
| Unified Policy Choke Point: MindSurface (Local | Remote)          |
|   Tokens / Weakened Cookie / ChangeWakeBus + MindPump / MindPulse |
|   WorkProvider SSOT Registry (Linear | GitHub) + DeliveryWorker   |
+-------------------------------------------------------------------+
| Core Engine:                                                      |
|   VisibilityPolicy (open | tree access & scope intersection)      |
|   LedgerEngine     (append-only records, rules, redact)           |
|   SeaEngine        (brief, 4-stage recall, settle, rebuild)       |
|   SliceExporter    (read-only .mindrealm/ & tamper check)         |
+-------------------------------------------------------------------+
| Thin Ports:  DbPort | DrivePort | BlobPort | EmbedderPort |         |
|              AttachmentStoragePort                                  |
+-------------------------------------------------------------------+
| Adapters:                                                         |
|   SqliteDb (Node 22+ node:sqlite + WAL + FTS5 + sqlite-vec)       |
|   LocalSignedAttachmentAdapter (streaming signed /_meru/content)  |
|   FrozenDriveAdapter (serve default) / LocalFsDriveAdapter (local)|
|   LocalBlobStore (sha256, 0o444 immutable)                        |
|   OpenAICompatibleEmbedder (off-write-path batch sync)            |
+-------------------------------------------------------------------+
```

## Core Invariants

1. **Single Visibility Policy (`open` | `tree`)**: Every read, write, search, vector KNN query, drive operation, and slice export resolves access through `src/policy.ts`. Cross-organization boundaries are hard walls in both modes. In `tree` mode, sibling realms are excluded before Top-K selection (`realm_id` partition key in `sqlite-vec` and `IN (...)` in SQLite/FTS5), and all cross-references (`refs`, `sourceRefs`, `sourceIds`, `supersedes*`, `drive://<realmId>/...`) are filtered against visible scope. In `open` mode, all realms within the same organization are readable while `computeVisibleScope()` acts as opt-in `focusRealmIds` for recall ranking boost.
2. **Single Truth Store, Layered into Evidence (`Seabed`) and Conclusions (`Ledger`)**: One canonical SQLite store layers raw immutable evidence (`seabed_entries` + `blobs/`) beneath structured conclusions (`records`). Decisions live once in `records` with explicit `supersedesId` / `supersededById` links updated via atomic CAS inside `BEGIN IMMEDIATE` transactions.
3. **Human-Only Privileged Operations**: `kind = "rule"` writes, `redact()`, `setOrgPolicy()`, realm topology and lifecycle mutations (`createRealm`, `mountRealm`, `unmountRealm`, `setRealm`, `archiveRealm`, `unarchiveRealm`) in **both `open` and `tree` modes**, and cross-realm `moveEntries` reject non-human actors inside the database/policy boundary.
4. **Archived Realm Write Freeze**: Archiving a realm freezes writes across that realm and all of its descendants (computed from raw org realms in `src/policy.ts`), returning `CONFLICT` (`reason: "realm_archived"`) on ledger, seabed, object, and drive writes while keeping `redact()` allowed for compliance. Archived realms are hidden from `tree` and `realm list` by default (`--all` reveals them), while their existing entries remain searchable in default `search` with an `[archived]` badge.
5. **Deterministic 4-Tier Write Routing & Lazy `/inbox`**: When `--in` / `in` is omitted on CLI `write` / `raw add` or MCP `mind_write`, `resolveWriteTargetRealm` routes deterministically in order: (1) explicit `--in`/`in`, (2) explicit bound realm or hardened `.meru-mind-realm` marker in `open` mode (rejecting symlinks, non-regular files, files over 512 bytes, and invalid syntax, with upward traversal stopping at `.git` or home), (3) unanimous non-root, non-archived `--about` object owner realm, (4) lazy-created `/inbox` realm for human triage.
6. **Atomic Cross-Realm `entry move` & Importer Preservation**: `entry move` updates `realm_id` across `records`/`seabed_entries`, `fts_docs`, `vec_items`/`vec_pending`, and `idempotency_keys` inside one transaction with `move_out`/`move_in` `change_log` events (closing the full supersede chain in `tree` mode). Re-running `import-md` preserves prior human `entry move` decisions across multi-revision lineages.
7. **Local-Passage Windowed Coverage in Search**: For long documents (`> 2000` chars), lexical and query-side date coverage is evaluated over fixed-stride overlapping local windows (`W = 2000`, `stride = 1000`) with seam year-prefix and word-boundary protection so long multi-topic documents cannot inflate coverage scores by scattering unrelated terms across distant sections.
8. **Deterministic Hard Facts in Distillations**: Counts, IDs, and participants in `distillations.hardFacts` are computed solely by code; narrative text references verified `sourceIds`.
9. **Sensitivity Enforcement**: `secret` entries bypass FTS5, `vec_pending`, `vec_items`, `brief`, `exportSlice`, `change_log` summaries, and all list/timeline paths; they are only readable by exact ID lookup within visible scope. `confidential` entries participate in in-org recall and `brief`, but are strictly excluded from `exportSlice`.
10. **Crash-Safe Drive Mirroring & Durable Change Log**: Every committed local drive file (`LocalFsDriveAdapter`, experimental) is mirrored into immutable `blobs/<sha256>` and indexed in `drive_files`. Calling `rebuild()` restores FTS5, `sqlite-vec`, and the entire local drive working tree from canonical truth while preserving `change_log` and `change_log_generation`.
11. **Zero Data Inside Repository**: `createMindEngine` refuses to initialize a runtime home inside the `@meru-mind/core` source tree.
12. **SQLite Canonical Backend, Forward-Only Migrations & Truth-Source Ownership**: SQLite (`node:sqlite` + WAL) is the sole core storage backend and canonical online source of truth (switching to Postgres/remote DB is a future trigger-based migration project, not a zero-rewrite swap). Every `mind.sqlite` created by `v0.2.0` is guaranteed to remain forward-compatible with newer releases (downgrades are unsupported). Note that `node:sqlite` is currently a Node.js experimental built-in module tested in CI on Node 22 and Node 24.
    - **Ownership Rule (`v0.5.5`)**: Records created interactively via `write` (CLI/MCP/WebUI) have their canonical source of truth in SQLite. External Markdown documents ingested via `import md` keep their canonical source of truth in their source files (edit the source file and re-import; SHA-256 + `sourceRef` keep re-imports idempotent). `admin export-md` produces a **strictly one-way** human-readable / Git-auditable Markdown projection (excludes `secret` always and `confidential` by default; never syncs edits back into SQLite).
    - **Zero Secondary Body Duplication (`v0.5.5`)**: `fts_index` is `content=''` (contentless), and `vec_pending` stores pointer metadata only (`text = ''`) — `syncEmbeddings()` hydrates canonical text on demand from `records` / `seabed_entries` / `distillations` only when vectors are enabled. Both local `import md` and remote HTTP writes enforce the same 2 MB per-document limit (`MAX_IMPORT_MD_BYTES`).
13. **Immutable Entry Attachments (`v0.9.0`, Schema `v18`) & Serve-Mode Drive Freeze**:
    - **Storage & Schema (`entry_blobs`, `pending_uploads`)**: Binary/rich attachments live behind `AttachmentStoragePort` (default `LocalSignedAttachmentAdapter` under `<home>/attachments/{tmp,blobs}`) and are indexed by two pure-additive Schema `v18` tables (`33` core tables, `38` core indexes): `entry_blobs` (`att_<uuid>`, unique random `storage_key`, server-normalized `mime`/`channel`, required `sha256` & `companion_text`, `redacted_at`, `purged_at`) and `pending_uploads` (`upl_<uuid>`, pre-allocated `storage_key`, `expires_at`, CAS `consumed_at` / `consumed_entry_id`, indexed by `idx_pending_uploads_actor`). Uploads use a two-stage streaming contract (`POST /v1/uploads` -> `PUT /_meru/content/:id?t=` -> idempotent `promote()` before the short SQLite CAS write transaction), with DB-driven lazy `sweepAttachments()` cleanup (zero timers).
    - **Parent-Inherited Visibility (`src/policy.ts` 0 diff)**: Attachments have no independent realm, ACL, or `AssetKind`; read/ticket visibility equals the parent `record`/`seabed` entry's visibility, `entry move` transfers attachments with zero byte relocation, `entryAttachmentText()` feeds write FTS5 / `rebuild()` / `syncEmbeddings()` uniformly, `exportSlice()` emits metadata-only `AttachmentCard[]`, `redact()` wipes metadata, blacklists attachment `sha256`, and purges backing bytes asynchronously with retryable `residualLocations`, and (`v0.9.1`) batched `attachmentCount` discovery across `ls`/`search`/`brief`/`show`/`chain` runs strictly behind `isRecordEligibleForAttachments()` / `isSeabedEligibleForAttachments()` (same-org, visible, non-redacted, non-retracted, non-`secret`).
    - **Serve-Mode Legacy Drive Freeze (`FrozenDriveAdapter`)**: `startMindServer()` injects `FrozenDriveAdapter` by default so remote/Studio reads hide legacy `drive_files` and writes fail with `ACCESS_DENIED`, while leaving on-disk `drive/` files and `drive_files` rows untouched for local engine recovery.

## Threat Model & Operational Semantics

### Single-Machine Cooperative Threat Model
- In local single-machine SQLite mode, any process running under the same OS user physically shares filesystem access to `mind.sqlite` and `blobs/`. The local access model guards against accidental agent misreads, cross-realm context pollution, and unauthorized tool invocations — it is **not** a kernel-level boundary against a hostile local process. Strong physical isolation requires a dedicated server process owning the SQLite file exclusively (planned for multi-tenant/centralized deployments).
- **MCP Process-Level Binding**: `meru-mind-mcp` binds `MERU_MIND_ORG_ID`, `MERU_MIND_VIEWER_REALM_ID` (required for `tree` orgs, optional default focus for `open` orgs), `MERU_MIND_ACTOR_ID`, and `MERU_MIND_ACTOR_FAMILY` at process startup. `actorKind` is hardcoded to `"agent"` and removed from all MCP tool schemas. Narrowing a call to a child `viewerRealmId` always evaluates effective visibility as `scope(requestedViewer) ∩ scope(boundViewer)` so a child's `@mount` or seabed can never widen past the bound viewer. Human-only and high-impact maintenance tools (`rule` writes, `redact`, `setOrgPolicy`, tree mutations, `rebuild`, `exportSlice`) are excluded from MCP and exposed only via CLI.

### `confirmedByHuman` Is a Cooperative Marker
- The CLI defaults to `--actor-kind agent` so automated hooks and scripts never acquire human privilege implicitly. Human-privileged CLI commands require explicit `--as-human`.
- Because any agent with unrestricted local shell/PTY access can still invoke `--as-human`, `confirmedByHuman` in single-machine mode is strictly a **cooperative provenance marker**, not a cryptographic or kernel-enforced human approval guarantee. Host orchestrators that rely on human sign-off for hard gates must assert actor identity inside their own trusted control plane.

### Organization-Scoped Idempotency Keys
- `idempotency_keys` uses `PRIMARY KEY (org_id, key)` shared across `records` and `seabed_entries`. In `tree` mode, hitting an existing key that belongs to an invisible sibling realm returns an opaque `NOT_FOUND` (zero payload or ID disclosure). However, because the namespace is org-wide, a caller could still distinguish key collision (`NOT_FOUND`) from successful creation of a fresh key. Callers that require zero key-existence signaling across sibling branches should prefix keys with their own `realmId`.

### `rebuild()` Embedding Re-computation Cost
- `rebuild()` clears `fts_index`, `vec_items`, and `vec_pending`, re-indexes all non-secret, non-redacted canonical rows, and then runs `syncEmbeddings()`. When a remote OpenAI-compatible embedding provider is configured, `rebuild()` will re-embed the entire corpus and incur API token/billing cost proportional to total database size. Use `sync-embeddings` for routine incremental indexing and reserve `rebuild()` for index corruption or drive recovery.

### `redact` Chain-Head & Residual Semantics
- `redact()` is human-only and runs with connection-level `PRAGMA secure_delete = ON`. Within a single transaction it wipes target content (`[REDACTED]`), removes FTS5 / `vec_items` / `vec_pending` rows, retracts every `distillation` citing the redacted ID (setting `narrative_md = '[REDACTED]'`, `status = 'retracted'`, pruning the ID from `hard_facts_json`, and removing its FTS5/vector rows), deletes the backing blob from `blobs/` when no `seabed_entries` or `drive_files` still reference its SHA-256, records `(org_id, source_ref, content_sha256)` in `redacted_blocklist`, and appends `op = 'redact'` to `change_log`.
- **Chain-Head Semantics**: Redacting the `active` head of a supersede chain sets its status to `retracted`. That chain thereafter has **no active current version** (`currentHeadId` resolves to `null`), and any subsequent attempt to `supersede` a `retracted` record fails with `CONFLICT`.
- **Post-Commit Hygiene & Residuals**: After commit, `redact()` unlinks unreferenced blobs, runs FTS5 `'optimize'` and `PRAGMA wal_checkpoint(TRUNCATE)`, and returns the exact `walCheckpoint: { busy, log, checkpointed }` status (non-zero `busy` warns that another open reader prevented WAL truncation) along with `residualLocations` (e.g., live `drive_files` paths or external snapshots still containing the content).
