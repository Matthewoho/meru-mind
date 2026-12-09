# Meru Mind

**Scoped, versioned shared context for human-AI teams.**

[中文文档 (README.zh-CN.md)](./README.zh-CN.md) · [Realm Method](./docs/REALM_METHOD.md) · [Architecture](./ARCHITECTURE.md) · [Threat Model](./THREAT_MODEL.md) · [Cloud Deployment & Composable UI Guide](./docs/deployment-and-frontend.md) · [UI Builder Skill](./docs/UI_BUILDER_SKILL.md)

Meru Mind is a single-SQLite TypeScript engine (`CLI` + `MCP Server` + `HTTP/WS Server` + `Composable Web UI` + `SDK`) — **the engine itself runs zero-Docker with zero external databases** on Node.js 22+, with optional turnkey Docker Compose stacks provided for cloud team deployment. It separates **space & visibility (`MindRealm`)** from **time & truth depth (`MindSea`)** — so multiple humans and coding agents can share rules, decisions, and evidence without context flooding, stale-fact regressions, or cross-branch leakage.

```mermaid
flowchart LR
    subgraph REALM["MindRealm (Space & Visibility)"]
        ROOT["/ (Org Root)<br/>Human Rules inherit downward"]
        ENG["/engineering<br/>open or tree policy"]
        OPS["/ops<br/>sibling invisible in tree mode"]
        INBOX["/inbox<br/>auto-routed unassigned notes"]
        ROOT --> ENG
        ROOT --> OPS
        ROOT --> INBOX
    end

    subgraph SEA["MindSea (Single Truth Store: Evidence Seabed ⊥ Conclusions Ledger)"]
        SEABED["Seabed (Immutable Raw)<br/>messages · evidence · artifacts · 0o444 blobs"]
        LEDGER["Ledger (Append-Only Truth)<br/>rules · decisions · findings · proposals · supersedes CAS"]
        SEABED -. "distill / cite" .-> LEDGER
    end

    subgraph SURFACE["Compact Agent Surface"]
        CLI["7 Everyday CLI Verbs<br/>whoami · tree · ls · show · search · changes · write"]
        MCP["7-Tool MCP Server + 25-line Skill<br/>Claude Code · Codex · Cursor · Antigravity"]
    end

    REALM --> SEA --> SURFACE
```

---

## Why Meru Mind?

- **Tree-scoped visibility (`open | tree`)**: Every read, search, vector KNN query, and slice export passes through one pure policy engine (`src/policy.ts`). In `tree` mode, sibling branches are excluded **before Top-K**; ancestor rules inherit downward; cross-branch reads require explicit `@mount`.
- **Single truth store, layered into Evidence (`Seabed`) and Conclusions (`Ledger`)**: Inside one canonical SQLite store, immutable raw evidence (`seabed_entries` + `0o444` content-addressed `blobs/`) stays layered beneath structured conclusions (`records` with atomic `supersedes` chains and compliance-grade `redact`). All derived indexes (FTS5, optional `sqlite-vec`) can be destroyed and reconstructed via `admin rebuild`.
- **Zero-Docker engine, optional cloud stacks**: Built directly on Node.js 22+ built-in `node:sqlite` (WAL + FTS5 + local-passage windowed coverage) with optional `sqlite-vec` embeddings — no Docker or external DB required to run locally or bare-metal, plus optional Docker Compose stacks (Caddy HTTPS + Pocket ID / Dex SSO) for one-command cloud deployment.
- **Minimal 7-tool MCP + 25-line Skill**: Agents follow a deterministic `whoami -> tree -> show <realm> -> search` rhythm without burning context budget.

---

## 60-Second Quick Start

Requires **Node.js >= 22.13** (uses built-in `node:sqlite`, currently an experimental Node.js API tested in CI on Node 22 & 24).

```bash
pnpm install
pnpm build
pnpm test
```

Runtime data is **always stored outside the repository** (defaults to `~/.meru-mind`, or override via `MERU_MIND_HOME` / `--home`).

```bash
export MERU_MIND_HOME="$HOME/.meru-mind-quickstart"

# 1. Initialize an organization & root realm
node dist/cli.js admin init --org "Acme"

# 2. Create child realms (topology mutations require --as-human)
node dist/cli.js realm create --parent / --slug backend --name "Backend" --scope "Include: APIs, storage, deploys. Exclude: marketing." --as-human
node dist/cli.js realm create --parent / --slug marketing --name "Marketing" --scope "Include: launches, campaigns. Exclude: infra." --as-human

# 3. Record a human rule, a scoped decision, and an unassigned note (auto-routes to /inbox)
node dist/cli.js rule add --in / --title "Never deploy without green CI" --body "All production merges require passing tests." --as-human
node dist/cli.js write --in /backend --kind decision --title "Standardize on SQLite WAL for local state" --body "Single-writer WAL keeps solo workflows zero-Docker."
node dist/cli.js write --title "Investigate p95 spike" --body "Omitted --in lands cleanly in /inbox for triage."

# 4. Inspect identity, realm tree, and cold-start brief (inherits root rules automatically)
node dist/cli.js whoami
node dist/cli.js tree
node dist/cli.js show /backend

# 5. Scoped full-text search (local-passage windowed coverage + supersede suppression)
node dist/cli.js search "SQLite WAL" --in /backend

# 6. Triage /inbox and archive obsolete realms (human-only)
node dist/cli.js entry move <rec_id> --to /backend --dry-run --as-human
node dist/cli.js realm archive /marketing --as-human

# 7. Start the single-writer HTTP + Pump WS + Streamable HTTP MCP + Web UI server (isolated Northstar showcase demo)
MERU_MIND_HOME="$(mktemp -d)" node dist/cli.js serve --demo --host 127.0.0.1 --port 3800

# 8. Optional: eject the built-in shell for custom Agent-authored UI, or bind Linear/GitHub SSOT
node dist/cli.js ui eject ./my-custom-ui
node dist/cli.js work bind --in /backend --provider github --repo acme/api --token-env GITHUB_TOKEN --as-human
```

### Optional Cloud Self-Hosted Quick Start (Prebuilt GHCR Image + Caddy HTTPS)

For cloud team deployments, pull the prebuilt multi-arch (`linux/amd64`, `linux/arm64`) GHCR image directly via Docker Compose:

```bash
docker compose -f deploy/docker-compose.yml run --rm meru-mind admin init --org "MyTeam" --policy open
docker compose -f deploy/docker-compose.yml run --rm meru-mind token create --actor-id admin --kind human --role admin --as-human
MERU_DOMAIN=mind.example.com docker compose -f deploy/docker-compose.yml up -d
```

See [`docs/deployment-and-frontend.md`](./docs/deployment-and-frontend.md) for optional Pocket ID / Dex OIDC SSO stacks, disaster-recovery backups (`admin backup` runs `VACUUM INTO` on `mind.sqlite` only; SQLite uses WAL mode (`mind.sqlite-wal`/`mind.sqlite-shm`), so never copy `mind.sqlite` alone — for consistent attachment backups take an atomic filesystem/volume snapshot covering `<MERU_MIND_HOME>` or stop/quiesce `meru-mind serve`, run `admin backup` (`VACUUM INTO`), and copy `<MERU_MIND_HOME>/attachments/blobs/` while quiesced), `meru-mind upgrade`, and multi-harness `/swarm` session hooks.

---

## MCP Server & Official Agent Skill

`meru-mind-mcp` exposes **7 read/write tools** (`mind_whoami`, `mind_tree`, `mind_ls`, `mind_show`, `mind_search`, `mind_changes`, `mind_write`) with `actor.kind` hardcoded to `"agent"` (human-only governance commands remain CLI-only).

```json
{
  "mcpServers": {
    "meru-mind": {
      "command": "node",
      "args": ["/path/to/meru-mind/dist/mcp.js"],
      "env": {
        "MERU_MIND_HOME": "/path/to/your/data-dir"
      }
    }
  }
}
```

Pair it with the official 25-line everyday skill at [`skills/meru-mind/SKILL.md`](./skills/meru-mind/SKILL.md) for Claude Code, Codex, Cursor, or Antigravity. For bootstrapping realm trees, migrating legacy vaults, or periodic `admin doctor` hygiene, see [`docs/REALM_METHOD.md`](./docs/REALM_METHOD.md) and the on-demand curator skill at [`skills/meru-mind-curator/SKILL.md`](./skills/meru-mind-curator/SKILL.md).

### Optional Semantic Vector Search (`sqlite-vec`)

When unconfigured or offline, Meru Mind runs 100% deterministically on FTS5. Configure any OpenAI-compatible embedding endpoint to enable hybrid FTS5 + `sqlite-vec` RRF recall:

```bash
export MERU_MIND_EMBED_URL="https://api.openai.com/v1"
export MERU_MIND_EMBED_API_KEY="your-key"
export MERU_MIND_EMBED_MODEL="text-embedding-3-small"
export MERU_MIND_EMBED_DIM="1536"
```

### Agent Dispatch & Write Guardrails (`v0.8.2`)

- **Task-intent presence (`MERU_MIND_PULSE_NOTE`)**: Dispatchers can set `MERU_MIND_PULSE_NOTE="ENG-42 Investigate gateway timeout"` when spawning a sub-agent. `RemoteMindSurface` sends it percent-encoded via `X-Meru-Pulse-Note`, anchoring the note to the session's Home Realm and extracting deterministic keys (`ENG-42`) into MindPulse `inFlight` automatically while Studio displays unified session rows and flat 5-item provenanced trails (plus pinned `lastWrite`).
- **Strict entity linking (`--strict-about` / `MERU_MIND_STRICT_ABOUT`)**: Daily `write` resolves unique visible same-kind aliases and hyphen/underscore-normalized object names before falling back to `resource_tag`. Pass `--strict-about` (or set `MERU_MIND_STRICT_ABOUT=1` / HTTP `strictAbout: true`) to reject unknown or ambiguous `--about` refs pre-routing with zero DB or `/inbox` side effects.

---

## Stability Guarantees, Experimental Surfaces & Known Limitations

### Stability & Storage Guarantees (`0.x`)
- **Stable in `0.x`**: the **7 everyday CLI verb names** (`whoami`, `tree`, `ls`, `show`, `search`, `changes`, `write`), the **7 MCP tool names**, the **`MindSurface` TypeScript facade**, and **forward-only SQLite schema compatibility** (`mind.sqlite` files created by `v0.2.0` remain readable by newer releases, with automatic pre-migration `VACUUM INTO` backups; downgrades are unsupported).
- **Unstable in `0.x`**: Markdown output formatting, ranking weights, and lower-level internal adapter exports.
- **Experimental surfaces** (marked `[experimental]` in `--help`, excluded from the official Agent Skill): `file` (local shared drive), `raw` (direct seabed CLI capture), `settle` (distillation cards), and the `thing` record kind.
- **SQLite canonical backend**: SQLite (`node:sqlite` WAL) is the sole core backend and online source of truth. Migrating to Postgres is a future trigger-based project (not a zero-rewrite port swap).

### Known Limitations (`v0.9.1`)
1. **Lexical-only by default**: Without an external embedding endpoint configured, recall relies purely on CJK-bigram + Latin FTS5 and windowed coverage.
2. **Bulk import does not auto-link `supersedes`**: Imported Markdown/JSONL entries without explicit `supersedes` references remain active side-by-side until explicitly linked (live writes return a neutral related-active echo so agents can link them explicitly).
3. **Single-writer SQLite server model**: `meru-mind serve` takes an exclusive writer lock on `mind.sqlite` and expects persistent local block storage (avoid multi-replica containers over NFS/SMB).
4. **`node:sqlite` experimental runtime**: Node.js currently marks `node:sqlite` experimental; CI verifies both Node 22 and Node 24.
5. **`tree` mode write boundaries**: In `--policy tree`, writes default to the token's own bound realm (`--write-scope self`). Non-root domain tokens may opt in to `--write-scope subtree` at issuance time for content writes across descendants (rules remain strictly self-realm/human-only; root `/` tokens cannot use `subtree`, though verified org-root human admins using Bearer/local auth may administer descendant objects). Single teams sharing one workspace should use `--policy open`.
6. **`sensitivity: "secret"` entries are write-only**: Secret-classified entries are unconditionally excluded from all read, discovery, echo, and verification paths (`show`, `ls`, `search`, `changes`, write-time related echo, and `import verify`) and do not deduplicate on re-import (each re-import appends a new entry rather than matching sealed rows). Downgrading a `sourceRef` from `secret` to `internal` creates a new active non-secret record while leaving the sealed `secret` record untouched.
7. **Offline Mermaid rendering scope**: The vendored `mermaid@11.17.2` bundle adds ~3.57 MB (~2.75 MB minified core payload) to `dist/vendor/` and is lazy-loaded strictly inside Studio's main document reader when a Markdown document contains fenced `mermaid` blocks (capped at 50,000 chars per diagram and 20 diagrams per document). Search snippets, inspector previews, static HTML previews, and print/export outputs intentionally stay plain code blocks rather than mounting sandboxed iframes.
8. **Attachment backup & restore boundary**: `meru-mind admin backup` runs `VACUUM INTO` to snapshot `mind.sqlite` only (text memory and attachment metadata). SQLite runs in WAL mode (`mind.sqlite`, `mind.sqlite-wal`, `mind.sqlite-shm`) — **never** copy `mind.sqlite` alone while WAL may hold committed transactions, and copying `<MERU_MIND_HOME>/attachments/blobs/` online alongside `admin backup` can race with concurrent writes or `redact` purges and leave an inconsistent restore. For consistent disaster recovery when using immutable entry attachments, either (1) take an atomic filesystem/volume snapshot (APFS / ZFS / LVM / EBS) covering the entire `<MERU_MIND_HOME>` directory (`mind.sqlite`, `mind.sqlite-wal`, `mind.sqlite-shm`, and `<MERU_MIND_HOME>/attachments/blobs/`), or (2) stop/quiesce `meru-mind serve` (pausing attachment mutations), run `meru-mind admin backup` (`VACUUM INTO`), and copy `<MERU_MIND_HOME>/attachments/blobs/` while stopped/quiesced. On restore, verify every active row in `SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL` exists in `<MERU_MIND_HOME>/attachments/blobs/` and matches both exact byte length (`bytes`) and SHA-256 (`sha256`).

---

## Internal Benchmark Methodology & Results (With Full Caveats)

We evaluated Meru Mind (lexical-only, `vector_enabled: false`) against a real-world Markdown/JSONL file-based knowledge vault baseline across **7 zero-overlap holdout rounds (Rounds 2–8, 222 paired questions)** using air-gapped blind agents under equal tool-call and stdout-character budgets, graded by anonymized blind judges (Rounds 6–8 were pre-audited for blinding leaks, air-gapped from host memory/rules, and double-graded across independently flipped/shuffled A/B orders):

- **7-round cumulative (222 zero-overlap paired questions, R2–R8)**: Meru Mind **`181/222 (81.5%)`** full-correct vs baseline **`161/222 (72.5%)`** (`+9.0 pp`); strict paired score wins **`45W / 17L / 160T`** (exact two-sided binomial sign test **`p = 0.0005`**).
- **Latest Round 8 (`v0.5.1`, air-gapped Skill-vs-Skill, 31 valid paired questions; Meru Mind `0/32` errors, baseline `1/32` parser error isolated)**:
  - **Primary blind judge**: Meru Mind **`26/31 (83.9%)`** (`87.1%` avg score, `22/27` answerable, `4/4` negative abstention, `0/6` superseded regressions) vs baseline **`23/31 (74.2%)`** (`79.0%` avg score, `19/27` answerable, `4/4` negative abstention, `0/6` superseded regressions); strict paired **`6W / 2L / 23T`** (mechanical `v0.5.0` replay and exact CLI diff confirmed `0` regressions attributable to `v0.5.1`).
  - **Second blind judge (independently reversed/shuffled)**: Meru Mind **`24/31 (77.4%)`** (`83.9%` avg) vs baseline **`22/31 (71.0%)`** (`77.4%` avg), paired **`7W / 4L / 20T`**; strict order agreement **`28/31 (90.3%)`** (`12/14 = 85.7%` on opposite A/B flips).
  - **Kernel retrieval & latency**: Gold Hit@10 **`22/28 (78.6%)`** vs baseline **`18/28 (64.3%)`** (`+14.3 pp`), MCP warm **`p50 = 33.1 ms / p95 = 69.6 ms`**, CLI cold **`p50 = 155.4 ms`** vs **`5,092.5 ms`** (`32.8×` faster), average end-to-end tool time **`499 ms`** vs **`8,151 ms`** (`16.3×` faster), average stdout **`6,579` vs `8,531` chars** (`-22.9%`).

> **Honest Caveats**:
> 1. The evaluation corpus is a private personal/engineering vault (21,166 atoms + 2,104 Markdown docs) and cannot be redistributed publicly (benchmark scripts stay outside this repository).
> 2. Vector search was disabled throughout (`vector_enabled: false`) to isolate the deterministic SQLite FTS5 + realm/supersede kernel.
> 3. The 222-question cumulative result spans iterative releases (`v0.2a Slice 1` through `v0.5.1`, zero overlap across rounds) rather than a single frozen commit; single-round `n = 31` verifies no regression, while statistical significance comes from the 7-round cumulative set.
> 4. Both blind judges belong to the same model family (same-family dual audit with independent A/B reversal and batch shuffling, not cross-family independence).

---

## Shipped Capabilities (`v0.2.0` → `v0.9.1`)

See [`CHANGELOG.md`](./CHANGELOG.md), [`docs/deployment-and-frontend.md`](./docs/deployment-and-frontend.md), [`docs/UI_BUILDER_SKILL.md`](./docs/UI_BUILDER_SKILL.md), and [`THREAT_MODEL.md`](./THREAT_MODEL.md) for full release notes, deployment, security, and custom UI authoring details:

- **`v0.2.0`**: Scoped `MindRealm` (`open | tree` + `@mount`), single-store layered `MindSea` (`Seabed ⊥ Ledger`), 7-verb CLI, 7-tool stdio MCP + 23-line Skill, compliance `redact`, read-only slices, and Node 22/24 CI.
- **`v0.2.1`**: Directional cross-kind `supersedes`, neutral write-time related-entry echo, exact same-day timestamp preservation on import, deterministic L1 brief selection (rules never silently truncated), and automatic pre-migration `VACUUM INTO` backups.
- **`v0.3.0`**: Unified `MindSurface` (`LocalMindSurface` / `RemoteMindSurface`), single-writer `meru-mind serve` with exclusive lock, hashed Bearer tokens (`meru-mind token`), write-time Secret Guard, Pump Model + Long-Poll (`GET /v1/changes?wait=25`), Streamable HTTP MCP (`/mcp`), `meru-mind admin backup`, and Cloud Deploy Kit (`deploy/Dockerfile`, `docker-compose.yml`, `Caddyfile`, `fly.toml`).
- **`v0.4.0`**: 1.5-layer zero-extra-package composable Web Governance UI — server-hosted `/_meru/client.js` (Pump, CAS `inbox.triage()`, sanitized Shadow DOM `<meru-entry>`, visible-scope snapshots), built-in `/_meru/shell`, 7-condition Pump WebSocket (`WS /v1/ws`), in-process `MindPulse`, 60s single-use CLI browser login (`meru-mind ui login` -> weakened `HttpOnly; SameSite=Strict` Cookie), `meru-mind ui eject`, `--demo` adversarial sandbox, and 6 hard security guardrails.
- **`v0.5.0`**: Narrow SSOT `WorkProvider` contract (zero task tables in `mind-core`, MCP stays strictly 7 tools), official Linear & GitHub providers, `work_bindings` (`env:VAR` secret refs only), circuit-breaker degradation, `DeliveryRetryWorker` exponential backoff + dead-lettering, and local/remote `meru-mind work` CLI commands.
- **`v0.5.1`**: FTS5-aligned underscore (`_`) word boundary verification and coverage-first `<= 240`-char 2-segment snippet synthesis.
- **`v0.6.0`**: Standard OIDC SSO (PKCE + `nonce`, Pocket ID & Dex Compose stacks), self-issued Device-Code CLI login (`meru-mind login`), single-use invite links, redesigned built-in Studio UI (collapsible MindRealm tree, full-pane Markdown document reader, identity-grouped MindPulse presence).
- **`v0.6.1`**: Explicit organization actor RBAC (`admin` vs `member`, `meru-mind actor set-role|disable|enable`) and sanitized user-editable `displayName` (`POST /v1/me/profile` + Studio Profile Popover).
- **`v0.6.2`**: Automated multi-arch GHCR Docker publishing (`linux/amd64`, `linux/arm64` + SLSA provenance), prebuilt-image Compose stacks, `meru-mind upgrade` / `update` (with container self-upgrade guard), and zero-prompt multi-harness `/swarm` & subagent session propagation (`examples/hooks/` + `src/harness-session.ts`).
- **`v0.6.3`**: Verified GHCR Docker Compose one-shot bootstrap (`admin init` + `--role admin`), `MERU_MIND_PUBLIC_URL` wiring in base Compose, `meru-mind --version` / `-v`, and clear zero-organization guidance errors.
- **`v0.6.4`**: Studio UI UX & plain-language redesign — single `VOCAB` translation layer (`Entries` / `Objects` / `Rules` / `Inbox` & `记录` / `对象` / `规矩` / `待分拣`), direct-content workspace (removing the redundant Overview tab & 4-cell KPI strip), auto-collapsing right properties rail (moving `rec_xxx` off list cards), Linear-style certainty-circle segmented composer (replacing native `<select>`), and teaching empty states.
- **`v0.6.5`**: Opt-in non-root `--write-scope subtree` domain tokens (Schema v14, strict `content` vs `admin` write policy separation, automatic Cookie downgrade to `self`), full remote `object` lifecycle (`/v1/objects/*` with `--if-not-exists` drift reporting and human-only `object delete`), and unified transactional online/local batch import (`POST /v1/import/batch`) + independent zero-truncation SHA-256 verification (`POST /v1/import/verify`) with `--target record|seabed`, NFC normalization, fatal UTF-8 decoding, 1.2 MB per-item cap, and sealed tree-mode cross-realm `sourceRef` isolation. Note: seabed imports preserve exact raw UTF-8 bytes (pre-v0.6.5 trimmed seabed rows with leading/trailing whitespace append one byte-exact revision on first re-import), and `sensitivity: "secret"` entries remain excluded from discovery (`ls`/`search`/`changes`) and `import verify` (never readable or oracle-able through import/verify).
- **`v0.6.6`**: Studio UI sandboxed offline Mermaid rendering (SHA-256-verified vendored `mermaid@11.17.2` isolated in an HTTP `Content-Security-Policy: sandbox allow-scripts` opaque `null`-origin iframe with `securityLevel: "strict"`, `connect-src 'none'`, lazy `IntersectionObserver` + serial render queue, 50,000-char & 20-diagram caps, Diagram/Source/Expand/Copy toolbar, live Light/Dark theme sync, and source-first fallback), systemic scroll preservation via dedicated `#meru-popover-layer` / `#meru-modal-layer`, localized presence updates, pixel-exact incremental Load More pagination, real post-mount popover positioning, and plain-language Presence UX.
- **`v0.7.0`**: Zero-migration (Schema v14) Object-Centric Memory Kernel & Studio Center Object Page — Slice 0 visibility-first security hardening (visible-only object counts/entryIds, unified `filterVisibleChangeFrames` across `changes`, Pump, WebSocket, and write-time `collisionHints`, explicit `--target` in `import verify --check-realm`, and safe `show sea_<id>` dive hint), Slice 1 object-scoped rules & `show <object> [--with <objRef>...]` briefs (upward `within` ancestor inheritance, untruncated `realm > object > with` rule layering, realm brief `realmRules` vs `scopedObjectRules` split, complete governance-realm I4 subtractive guards, and I3 write-time bound-rule echo), Slice 3 L3 `card_object` narrative cards (`POST /v1/settle` with secret-guard & 32 KB cap, fail-closed L5 source closure, deterministic per-reader V3 freshness `fresh | soft_stale | hard_stale`, `hard_stale` suppression with human-only `?include_stale_narrative=1`, prompt-injection heading demotion/blockquoting, and SQL-level `changes --about <objRef>`), plus Studio's full-width Center Object Page (`?object=...`) with default-collapsed inspector, single-row linear SVG signal bar, capped Active Decisions, 3-state L3 Narrative Card, and scroll-preserving Record Stream.
- **`v0.8.0`**: Slice 2 Object Discovery, Unfiled Triage & Studio Object Forest (Schema v15: single nullable `objects.scope` column, zero new tables/indexes, `src/policy.ts` untouched, MCP strictly 7 tools `<= 6000` wire JSON) — human+admin `object set --scope` (280-char single-line NFC/bidi/secret-guard validation, Cookie `403`, omitted from `tree` and null-omitted for byte parity), relative-to-visibility `unfiled` predicate (SQL-excluding `rule`/`thing` with zero hidden-sibling existence oracle) powering `ls <realm> --unfiled`, `ls <object> --mentions` (90-day `created_at` window, 0-FTS empty-pool fast path, in-scope `>200` generic-alias breaker), and bounded `show /realm` `unfiledCount` (`1000+`), CLI/stdio-only default `--about` (`--about` > `MERU_MIND_DEFAULT_ABOUT` > non-symlink `.meru-mind-about`, opt-out `--about none` / `about: []`, isolated to daily `write`, unified `buildWriteEcho()` `unfiled: true` + `suggestedObjects`), isolated leading-`/` path-alias namespace with read-only `show`/`ls` fallback after opaque `NOT_FOUND` (V8), plus Studio's default-collapsed lazy-rendered Root-`kind` Object Forest sidebar, `未归位 N` per-item triage view (`POST /v1/objects/link` loop, concurrency `<= 4`), Object Page `scope` + clickable mentions pill with 1-click filing, instant `⌘K` Object Search, 25-line `SKILL.md`, curator Workflow 3, and `REALM_METHOD.md` §5.
- **`v0.8.1`**: Zero-migration SQLite cold-planner performance fix (Schema remains v15, zero `ANALYZE` / `sqlite_stat1`, `src/policy.ts` untouched) — eliminates single-org `(org_id=?)` index scans when no `sqlite_stat1` statistics exist by rewriting the 3 unfiled queries (`lsUnfiledRecords`, `countUnfiledRecordsBounded`, `listRecentUnfiledRecordIds`) around a shared `MATERIALIZED` visible-objects CTE with `+org_id` / `+eo.object_id`, forcing PK `entry_id` seeks across the 6 `entry_objects`/`resource_tags` lookup helpers, fixing cold-planner regressions in `lsRealmEntriesUnified`, `lsEntriesByIdsUnified`, `countVisibleLinkedEntriesForObject`, `countLinkedEntriesByObjectRealm`, and `listChangeLogForPump`, upgrading `v02a-perf` to run both cold (pre-`ANALYZE`) and warm EQP checks, and adding a dynamic cold-planner EQP + semantic-parity regression gate (`test/v081-cold-planner-gate.test.ts`).
- **`v0.8.2`**: Zero-migration MindPulse Home Realm & Provenanced Trail, `--about` Alias/Strict Resolution & Org-Root Human Admin Symmetry (Schema remains v15, `31` tables / `37` indexes / `0` `sqlite_stat%`, MCP strictly `7` tools `<= 6000` chars, `TOP_LEVEL_HELP <= 30` lines, `SKILL.md` `25` lines) — unified `resolveWriteAccess(category: "content")` + shared `effectiveWriteScope()` for MindPulse, Home Realm + 5-item provenanced `trail` + pinned `lastWrite` + per-viewer `sanitizeRealmsForScope` filtering + `lastActionAt` ranking + disposable snapshot `v2`, expanded passive observation (`settle`/`move`/object mutations) + human/root search query privacy, dispatcher `MERU_MIND_PULSE_NOTE` (`X-Meru-Pulse-Note`) intent propagation, redesigned Studio MindPulse (unified session rows across task & member views, collapsed actor preview, flat 5-item trail popover, zero-403 heartbeat, and server-side Cookie focus guard), unique visible same-kind `--about` alias/normalized-name resolution + cross-kind `suggestedObjects` + pre-routing `--strict-about` / `MERU_MIND_STRICT_ABOUT` (zero oracle & zero side effects), and verified 5-condition `orgAdmin` descendant object admin symmetry in `src/policy.ts` (Cookie strictly `false`, archive freeze intact) with ordinary-alias/`set --state` admin fallback.
- **`v0.8.3`**: Node 22 CLI test harness compatibility patch (`--no-warnings` for `ExperimentalWarning: SQLite` stderr) and clean multi-arch GHCR Docker release carrying all `v0.8.2` capabilities (zero runtime/schema changes).
- **`v0.8.4`**: MindPulse Hardening, Provenance Unification & Studio Clarity/Objects Redesign (Schema `v16`: `tokens.no_pulse`, `31` core tables / `37` core indexes / `0` `sqlite_stat%`, pre-migration `VACUUM INTO` backup; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` `25` lines) — admin-minted `--no-pulse` tokens, unlimited per-principal MindPulse sessions (`MAX_TOTAL_SESSIONS = 4096` with cross-principal fair eviction and `turn_ended` → `observing` → `working` priority), cold-navigation no-create empty shell guard, `N1–N4` unified projection provenance (`N1` `ownerRealmId` per key gated by `readableLedgerIds`, `N2` `settle` raw fallback removed, `N3` per-process HMAC derived `sessionTag` returning `null` externally, `N4` `assetClass: "drive"` gated by `readableDriveIds`, Snapshot `v3`) + `N5`/`N9` hardening, `examples/hooks/heartbeat.sh` throttle-before-git fast path, Studio 10s decoupled pulse polling with 5 zero-clutter self-explanation fixes (honest live/passive/turn-ended/collision dots, icon-text alignment, no contradictory empty state, plain-language tooltips & AI summary/rules polish), curated 26-icon linear SVG pack with custom category (`kind`) support + zero-403 New Object modal, and Linear-style `max-width: 960px` borderless Objects Directory.
- **`v0.8.5`**: Zero-migration Recent Proposals Semantics, Proposal Closure Flow, Clean Snippets & MindPulse Readability (Schema stays `v16`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` `25` lines) — unified 30-day `recentProposals` window (`olderCount` folding) across Object Card, Realm Brief, and Markdown, `finding -> proposal` supersede closure + neutral related-proposal write hint, markdown-free snippet synthesis, sanitized `actorDisplayName` propagation through MindPulse Snapshot `v3`, Studio calm `近期提议`/`Recent proposals` relocation after `现行决定`/`Active Decisions` with stream filtering, one-click `写结论…`/`Resolve…` closure flow in the Center Reader, dark-mode `color-scheme` + single-line pinned brief rows + POSIX control-char stripping, and MindPulse `actorDisplayName` rendering + session card primary/secondary label flip + monitor SVG browser glyph.
- **`v0.8.6`**: Zero-migration Hardening, Container-Math Objects Grid & Markdown/Tooltip Polish (Schema stays `v16`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` `25` lines) — full-width `.objects-directory` with pure container-math `.objects-compact-grid` (max 4 cols, >= 385px/col, immune to the 320px Inspector drawer toggle), ReDoS-safe code-aware `stripMarkdownForSnippet` (O(n) HTML comment scanner, bounded links/backticks, verbatim fenced code blocks, ASCII-boundary paired emphasis), unified server/Studio shell-arg C0/C1/bidi/invisible sanitization (preserving ZWJ/ZWNJ/VS16, always quoting leading `-`) + widened `CONTROL_CHAR_RE`, monotonic `min(occurredAt, createdAt)` proposal windowing with shared strict ISO-8601 UTC/offset parsing (`parseStrictSqlCompatibleIsoMs` + guarded `PROPOSAL_TS_SQL`) and matching Object Card sort order, bare `## 近期提议`/`## Recent Proposals` headings when only older proposals exist + Realm Brief proposal dates, flattened/deduplicated MindPulse tooltips, and updated `THREAT_MODEL.md` covering `v0.8.5` + `v0.8.6`.
- **`v0.8.7`**: Zero-migration Structured MindPulse Action Kernel, Full Studio MindPulse & `cardFreshness` i18n, and Structured Secret-Guard Errors (Schema stays `v16`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 3`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` `25` lines) — closed 20-operation `PulseActionDetail` discriminated union + atomic `settlePulseAction` dual-layer sanitizer (defeating zero-width obfuscation and post-char-96 secrets, surrogate-pair-safe truncation, compile-time removal of raw activity strings from `live-pulse.ts`, byte-exact `v0.8.6` English `summary` parity, and Snapshot `v3` `detail` re-validation/re-derivation), Studio EN/ZH-CN localization of all 20 MindPulse operations (instant zero-fetch language switching, localized deduplication, graceful fallback for legacy items) and `cardFreshness` banners strictly from structured `freshness.reasons` (zero CJK in English banners), plus structured `{ reason: "secret_detected", pattern }` error propagation through `toSurfaceError`, `/_meru/client.js`, and `parseSecretGuardError`.
- **`v0.8.8`**: Zero-migration Normative Search Ranking, CJK Stopword-Seam Fix, Authoritative Supplement Pool & Scope Ambiguity Transparency (Schema stays `v16`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 3`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` `25` lines) — splits contiguous CJK runs on stopword bigrams before bigram generation (`extractCjkNonFillerTerms`, eliminating cross-boundary seam garbage), deduplicates single-concept Pass-2 FTS queries, adds a bounded `rule`/`decision` authoritative supplement pass strictly when FTS is capped with no explicit `--kind`, introduces unary `authorityBand` / `authorityTier` ranking keys (preserving `coverageTier === 4` title-all-covered parity and strictly monotonic `computeDisplayScore`), surfaces visible sanitized `objectRefs` and multi-scope `scopeSummary` ambiguity hints across JSON, Markdown (`Scope:` line + per-hit `about`/`[unfiled]`), and Studio Search (reused `entry-object-chip` badges, dates/`undated`, and instant EN/ZH-CN `[data-ui="search-scope-banner"]`) with flat-or-lower uncapped SQL statement counts and zero hidden-object leakage.
- **`v0.8.9`**: Three-State Unfiled Model, Token-Level About Enforcement, Human Admin Link Channel & Studio Object Filing Ergonomics (Schema `v17`: `records.about_explicit_none`, `tokens.strict_about`, `tokens.require_about`; `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 3`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` 0-byte diff at `25` lines) — makes explicit no-object (`about: ["none"]` / retroactive `object link <id> --to none`) a first-class persisted state with automatic reset on object link, mutes imported records from default unfiled badges (`ls --unfiled --include-imported` & `--declared-none`), adds live root-human `token update` for token-level `strict_about` / `require_about` / `no_pulse` with zero-side-effect pre-routing `ABOUT_REQUIRED` rejections on authenticated daemon surfaces, extends `assertContentOrOrgAdminWrite` so verified root human Bearer/local admins can link/unlink descendant ledger records (Cookie, rule, and descendant seabed invariants preserved), and upgrades Studio's Client SDK (`objects.unlink`, `ls` flags, error `code`/`try`), Unfiled view (read-only Bearer CLI copy, N×M multi-select target objects, batch `"No object"`, clickable `resourceTags` batch-select pills, imported & declared-none filters), and Entry Detail editable object chips (`+`, hover `×`, quiet `"No object"` chip).
- **`v0.8.10`**: Zero-migration P0 Hotfix — Single-Source `isObjectInactive()` Predicate, Resolver Choke-Point Guard & Node 22 CI Parity (Schema stays `v17`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 3`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` 0-byte diff at `25` lines) — eliminates spurious `⚠ ... inactive` badges on active objects (`state === undefined`) in multi-realm `search`/`ls` and restores the zero-query `createInactiveBadgeResolver` fast path by introducing `isObjectInactive()` in `src/types.ts`, filtering `preloadedInactiveObjects` inside `createInactiveBadgeResolver`, unifying object-state read sites across `sea.ts`, `markdown.ts`, `surface-write.ts`, `refs.ts`, and `live-pulse.ts`, adding a CI source-scan regression guard, and bundling the Node 22 `--no-warnings` CLI test spawn fix for clean Node 22/24 CI and GHCR Docker publishing.
- **`v0.8.11`**: Zero-migration Northstar Showcase Demo, Demo Isolation Guardrail & Wildcard/Docker Ergonomics (Schema stays `v17`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 3`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` 0-byte diff at `25` lines) — upgrades `serve --demo` to a clean, realistic **Northstar** showcase dataset (nested `/engineering/api` realms, 5 distinct human rules, 2 scoped `service:*` objects, `decision -> decision` supersede chain, active proposal, and `/inbox` triage item) while isolating adversarial UI fixtures (`RULE-TAIL-SENTINEL`, XSS probe, redacted tombstone, unknown `extKind`) behind `serve --demo --fixtures` (`seedAdversarialFixtures`), adds fixed `DEMO_ORG_ID` refusal on real stores plus automatic isolated temp directories and fresh `Demo 60s Login URL` minting on `--demo` restarts, wires `MERU_MIND_HOST`/`MERU_MIND_PORT` in `serve`, and normalizes wildcard bind hosts (`0.0.0.0`/`::`) via `browserUrl` across login URLs, CLI endpoints, and Mermaid sandbox CSP without weakening `isOriginAllowed`.
- **`v0.8.12`**: Zero-migration Studio Sidebar Polish & Full-Power Search (`⌘K` Live Palette, Canvas `?q=...` Mode & Scoped In-Place Search) (Schema stays `v17`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 3`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` 0-byte diff at `25` lines) — upgrades the Studio sidebar (`272px` default resizable `232–420px`, `⌘\` collapse, `>= 12px` readable hierarchy, CSS chevron rotation & non-destructive `.nav-subtree` collapse/expand, sticky headers, persisted collapsed presence, and `revealObjectInSidebar()` auto-reveal) and turns Studio search into an IME-safe, debounced, `AbortController` + monotonic-`seq` live search engine across the upgraded `⌘K` palette (scope/kind/history/descendant-seabed controls, flat borderless rows, monochromatic `mark.meru-hl`, `aria-activedescendant` keyboard nav, cursor pagination), URL-synced Canvas `?q=...` results mode, server-backed Realm Entries & Object Page Record Stream search, and a Sidebar Objects quick-find icon.
- **`v0.8.13`**: Zero-migration Object-Scope Shadow Guard, Explicit-Realm `AMBIGUOUS_REF` Ranking & Non-Mutating Actionable Hints (Schema stays `v17`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 3`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` 0-byte diff at `25` lines) — prevents omitted-`--in` `object create` from creating shadow duplicates when a same-`(kind, name)` object already exists in another visible realm (explicit `--in` multi-realm creation preserved, zero hidden-sibling oracle), ranks `AMBIGUOUS_REF` candidates by explicit `--in` realm (never bound/fallback) and active state while avoiding blind candidate guessing in `try:`, adds zero-oracle same-kind near-name candidates (token-subset + >=4-code-point compact / >=2-char CJK substring with numeric-run guard) and non-mutating `try:` (`write --about <candidate>` or `ls <realm> --only objects`, MCP-native) on `strict-about` `NOT_FOUND` with `--in <realm>` `createObjectHint` moved into CLI/HTTP `details` (`create:` line, omitted on MCP), and adds actionable hints for `object ls|list` and supersede kind mismatches across CLI and MCP.
- **`v0.8.14`**: Zero-migration Non-Leaf Omitted-`--in` Object-Create Guard, Wire Details Parity & Linux CI Shell Portability (Schema stays `v17`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 3`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` 0-byte diff at `25` lines) — rejects omitted-`--in` `object create` whenever the implicit fallback realm has visible, active, non-`/inbox` (in `open` mode) direct child realms (`listVisibleActiveNonInboxChildRealms()`, zero hidden-child oracle, explicit `--in <parent>` & leaf omitted-`--in` preserved), fails fast on empty `--in ""` (`empty_realm_ref`), allowlists structured `details` on wire errors (`explicit_realm_required`, `empty_realm_ref`, and `object_exists_in_other_realm`), unifies `formatCreateObjectHint` (removing hardcoded `--in /ops`), and introduces portable `test/helpers/shells.ts` + CI `zsh` installation (`MERU_REQUIRE_ZSH=1`) + static release-gate shell-path enforcement.
- **`v0.8.15`**: Zero-migration Studio Elastic Tab Motion, Slide-Up Pulse Drawer & Center Actor Activity History (Schema stays `v17`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 3`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` 0-byte diff at `25` lines) — adds a GPU-composited interruptible elastic `.tab-ink` stretch-glide-settle indicator across center workspace tabs plus one-shot `pendingNav` view/reader entrance choreography (zero stray animations on background WebSocket or 10s Pulse refreshes, full `prefers-reduced-motion` support), adds a monochrome `1.5px` SVG upward-arrow toggle gliding the left sidebar Pulse panel into a full-height drawer between the anchored top brand bar and bottom account dock while preserving underlying realm/object tree scroll position, and adds read-only zero-oracle `GET /v1/actors/activity` (`client.actors.activity()`) powering a formal center Agent/Person Activity History page (`?actor=...`, live sessions + date-grouped paginated durable history, clickable entries with Reader Back continuity).
- **`v0.8.16`**: Zero-migration Studio `.tab-ink` crisp rasterization hotfix — sets `border-radius: 0` on the `1px × 2px` GPU-composited `.tab-ink` bar so horizontal WAAPI `scaleX` stretches stay razor-sharp across Retina displays with zero staircase aliasing.
- **`v0.8.17`**: Zero-migration MindPulse Non-Interference Rewrite, Cursor/Intent Split, Human Stealth Switch & Authoritative Snapshot `v5` (Schema stays `v17`: `31` core tables / `37` core indexes / `0` `sqlite_stat%`; `PULSE_SNAPSHOT_VERSION = 5`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` 0-byte diff at `25` lines) — enforces `Readers(R) ∩ Legal(S)` on observed `cursor` and read-kind `trail` items using per-equivalence-class `trailBuckets` (`realmId|assetClass|r/w`, `MAX_TRAIL_ITEMS = 5` per bucket, zero intra-session cross-bucket eviction, `MAX_TRAIL_ITEMS_PER_NAMESPACE = 1024` namespace budget) and per-`(realmId, assetClass)` `lastWriteBuckets` with pure viewer-scoped projection (zero global `lastSeenMs` reads, derived `turn_ended` resume/TTL so hidden browsing never shifts unauthorized `lastSeenAt`/`online`, evicts visible trail items, clobbers `lastWrite`, or extends expiration), adds configurable human `pulseVisibility` (`"scoped" | "private"`) via `POST /v1/me/profile` with instant WebSocket `pulse_refresh` revocation, hardens Cookie `POST /v1/pulse` to zero-intent `declareCursorOnly` with monotonic `cursorSeq` ordering and a `16`-tab per-principal cap, upgrades disposable shutdown snapshots to `v5` with authoritative DB token/OIDC/realm/actor verification on reload, and equips Studio with per-document in-memory tab IDs, unified navigation/search/Back-Forward cursor sync, structural background WS revalidation recognition (record, seabed, confidential), and immediate hover-safe revocation across Presence, Popover, Actor Activity, Realm `"Active here"`, Inspector `"Active Peers"`, and Object page peer surfaces.
- **`v0.9.0`**: Immutable Entry Attachments, Two-Stage Streaming Storage & Legacy Drive Hardening (Schema `v18`: `33` core tables / `38` core indexes / `0` `sqlite_stat%`, automatic `pre-v18-from-v17` `VACUUM INTO` backup; `src/policy.ts` 0-byte diff; `PULSE_SNAPSHOT_VERSION = 5`; MCP strictly `7` tools `<= 6000` chars; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` 0-byte diff at `25` lines) — adds additive `entry_blobs` and `pending_uploads` tables with parent-inherited entry visibility (opaque `404`, zero new `AssetKind`, `sensitivity: "secret"` rejected, max 10 attachments/entry, 20 files / 1 GiB unconsumed per-actor upload quota, single shared `entryAttachmentText()` across write FTS5 / `rebuild()` / `syncEmbeddings()`, metadata-only `exportSlice()`, retryable post-commit `redact` purge), `AttachmentStoragePort` + default `LocalSignedAttachmentAdapter` (Bearer-only `POST /v1/uploads`, streaming `Content-Length` & SHA-256 verification on `PUT /_meru/content/:id?t=`, HTTP `206` single-range streaming, mandatory HTTP `Content-Security-Policy: sandbox`, fail-closed `sandboxAllowed` on loopback vs `publicBaseUrl`, zero-oracle `/_meru/file/:id` Strict-Cookie bounce), CLI `--attach`/`--attach-caption` & `show att_... --out [--force]`, Studio click-to-ticket attachment strip with lightbox / native media / sandboxed self-contained HTML iframe preview, plus `FrozenDriveAdapter` default in `serve` mode and cross-realm `countBlobReferences` masking on `redact`.
- **`v0.9.1`**: Zero-migration Attachment Visibility, Unified `attachmentCount` & Cold-Start Discoverability (Schema stays `v18`: `33` core tables / `38` core indexes / `0` `sqlite_stat%`; `src/policy.ts` 0-byte diff; `PULSE_SNAPSHOT_VERSION = 5`; MCP strictly `7` tools `<= 6000` chars with full stdio/HTTP deep equality; `TOP_LEVEL_HELP <= 30` lines; `SKILL.md` strictly `25` lines) — renders `## Attachments (N)` (`att_id`, escaped filename, size, single-line caption) in default CLI `show rec_...` Markdown on non-continuation windows, adds parent-visibility/redaction-gated batched `attachmentCount` (omitted when 0; `superseded` parents supported) across `ls`, `search` (all stages), `show <realm>` brief, `show <object>`, `show --history`/`--context`, and `/v1/entry/:id/chain`, adds a pinned Inspector `Attachments (N)` section (`[data-ui="inspector-attachments"]`) and `1.5px` linear SVG paperclip count badges (`[data-ui="attachment-count-badge"]`) across Studio rows, search results, and supersede chains, and aligns `TOP_LEVEL_HELP`, subcommand helps, `refs.ts` invalid-ref errors, stdio/HTTP `mind_write` (`For files use CLI write --attach.`), and `skills/meru-mind/SKILL.md`.

## License

MIT
