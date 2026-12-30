# Cloud Deployment & Composable AI-Built Frontend Architecture

> Design reference for Meru Mind `v0.3` (Team Server), `v0.4` (Composable Web Governance Surface), and future Cloudflare Durable Objects SaaS Track.

---

## Part 1: Deploying `meru-mind serve` to Cloud Servers (`v0.3`)

### Core Physical Constraint: Single-Writer SQLite WAL
Meru Mind `v0.3+` runs as a **single Node.js 22+ process owning one SQLite WAL database with an exclusive lock**.
- **Best fit**: Single-instance compute with a **persistent local block volume** (VPS / ECS / GCE / Fly.io Machines / Railway / Render Disk).
- **Avoid**: Multi-replica stateless containers sharing SQLite over NFS/SMB (breaks WAL locking) or ephemeral disks without persistent volumes.

### Track 0 (Local Single-Machine Persistent Daemon: macOS `launchd` / Linux `systemd`, `v0.9.9`)

When multiple local coding-agent hosts (Claude Code, Codex, Antigravity, Cursor, or CLI scripts) share one machine, run a single loopback `meru-mind serve` daemon backed by an immutable release layout:

```text
<install-root>/              # e.g. $HOME/.local/share/meru-mind
├── releases/
│   ├── v0.10.3/             # previous pre-built release (instant binary rollback)
│   └── v0.10.4/             # current pre-built release (pnpm install --frozen-lockfile && pnpm build)
├── current -> releases/v0.10.4
└── logs/
<data-root>/                 # MERU_MIND_HOME, e.g. $HOME/.meru-mind-data (always outside repo)
<backup-root>/               # e.g. $HOME/.meru-mind-backups (mode 0700)
<secret-root>/               # e.g. $HOME/.config/meru-mind/secrets (mode 0700, tokens 0600)
```

> **Relationship with `meru-mind upgrade`**: `meru-mind upgrade` upgrades an in-place local git checkout. The `releases/<ver>` + `current` symlink layout is the immutable-release alternative that keeps the previous build intact for instant binary rollback.

**macOS `launchd` (`~/Library/LaunchAgents/io.meru-mind.serve.plist`)** — `launchd` does **not** expand `~` or `$HOME` at load time, so write the plist with a shell heredoc that expands `$HOME` and `$(command -v node)` at install time:

```bash
INSTALL_ROOT="$HOME/.local/share/meru-mind"
DATA_ROOT="$HOME/.meru-mind-data"
NODE_BIN="$(command -v node)"
mkdir -p "$HOME/Library/LaunchAgents" "$INSTALL_ROOT/logs" "$DATA_ROOT"

cat <<EOF > "$HOME/Library/LaunchAgents/io.meru-mind.serve.plist"
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>io.meru-mind.serve</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${INSTALL_ROOT}/current/dist/cli.js</string>
    <string>serve</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>MERU_MIND_HOME</key><string>${DATA_ROOT}</string>
    <key>MERU_MIND_HOST</key><string>127.0.0.1</string>
    <key>MERU_MIND_PORT</key><string>3800</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${INSTALL_ROOT}/logs/serve.out.log</string>
  <key>StandardErrorPath</key><string>${INSTALL_ROOT}/logs/serve.err.log</string>
</dict>
</plist>
EOF

launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/io.meru-mind.serve.plist"
```

**Linux `systemd --user` (`~/.config/systemd/user/meru-mind.service`)** — uses the `%h` user-home specifier:

```ini
[Unit]
Description=Meru Mind single-writer daemon
After=network.target

[Service]
Type=simple
UMask=0077
Environment=MERU_MIND_HOME=%h/.meru-mind-data
Environment=MERU_MIND_HOST=127.0.0.1
Environment=MERU_MIND_PORT=3800
ExecStart=/usr/bin/env node %h/.local/share/meru-mind/current/dist/cli.js serve
Restart=on-failure
RestartSec=2

[Install]
WantedBy=default.target
```

Enable and start with `systemctl --user daemon-reload && systemctl --user enable --now meru-mind.service`.

**Tokens, privilege boundaries & unattended admin backups**:
- Issue a **separate `actorId` token per host/domain** (for example `agent-eng-codex`, `agent-ops-claude`), stored in individual `0600` files inside `<secret-root>` outside any repository.
- Online backups (`meru-mind admin backup` / `POST /v1/admin/backup`) require a **root-realm human `admin` Bearer token** (normal agent or `member` tokens return `403`). **Be explicit about the risk**: on a single-user workstation, storing a long-lived human `admin` token on disk means any process running as the same OS user can read that file and act as an org admin (including minting tokens, adding rules, and redacting entries). Keep it strictly in a dedicated `0600` non-symlink file outside workspaces, rotate it on suspected exposure, or isolate the daemon/backup job under a dedicated OS user (or use stopped/quiesced backups instead of unattended online backups).
- Local CLI admin commands (run only while `meru-mind serve` is stopped) take `--as-human`; remote HTTP commands derive identity strictly from the Bearer token (and reject `--as-human`).

**Do NOT mix stdio MCP with a running daemon on the same `MERU_MIND_HOME`**:
- While `meru-mind serve` is running, **do not** point stdio `dist/mcp.js` at the same `MERU_MIND_HOME` — stdio MCP opens a local engine and hits the exclusive single-writer lock (`mind.serve.lock`).
- Connect every host either via HTTP CLI (`MERU_MIND_URL=http://127.0.0.1:3800` + `MERU_MIND_TOKEN`) or via Streamable HTTP MCP (`http://127.0.0.1:3800/mcp`).

**Sync the official skill across all hosts via symlink**:
Point each host's skill directory at `<install-root>/current/skills/meru-mind` (for example `~/.claude/skills/meru-mind`, `~/.codex/skills/meru-mind`, `~/.gemini/config/skills/meru-mind`, and `<workspace>/.agents/skills/meru-mind`) so flipping `current` updates every host's skill automatically.

**Backup & 4-surface coverage**:
- Use the reference script at [`examples/ops/backup.sh`](../examples/ops/backup.sh) (repository path: `examples/ops/backup.sh`; installed npm package path: `node_modules/@meru-mind/core/examples/ops/backup.sh`). It runs on the same machine as `meru-mind serve`, reads a `0600` regular non-symlink `MERU_MIND_TOKEN_FILE`, triggers `admin backup --json`, verifies byte size, SHA-256, and read-only `sqlite3` `PRAGMA quick_check`, publishes atomically, rotates only older script-managed snapshots, and reports honest 4-surface coverage:
  - `coverage.database: VERIFIED`
  - `coverage.attachments: METADATA_ONLY (active_count=<N>)`
  - `coverage.legacy_blobs: NOT_CAPTURED`
  - `coverage.drive: NOT_CAPTURED`
- Full SQLite backups contain the `meta` table (including `origin_session_hmac_key:v1:<orgId>`), so protect them at the same confidentiality level as live `mind.sqlite` (`exportSlice` strictly excludes `origin_session_hmac_key:*`).
- For complete disaster recovery covering `attachments/blobs/`, legacy `blobs/`, and `drive/`, follow Track 1's atomic filesystem/volume snapshot or quiesced backup procedure below, and run a periodic restore drill in an **isolated directory** checking every active row in `entry_blobs` (`storage_key`, `bytes`, `sha256`) alongside restored `blobs/` and `drive/` files.

**Upgrade & rollback sequence**:
```text
pre-build new release -> verified backup -> stop old daemon -> atomic switch current -> start daemon -> health-poll (version === <target>) -> whoami + read-only realm smoke check
```

- **Automatic `v0.10.2` FTS scrub**: On the first writable open of a pre-`v0.10.2` store, `meru-mind` automatically scrubs only records carrying internal Meru refs (`drive://`, `rec_`, `sea_`, etc.) from `fts_docs` and stamps `meta.fts_body_version = 2` while preserving `vec_embeddings` (read-only opens remain strictly read-only). For a manual full FTS rebuild, run `meru-mind admin rebuild --no-restore-drive` (note: full rebuild also clears vectors, so run `meru-mind admin sync-embeddings` afterward if vectors are enabled).

Switch `current` atomically by creating a sibling symlink and renaming it over `current` (`ln -s "$INSTALL_ROOT/releases/$TARGET" "$INSTALL_ROOT/current.next"`, then `mv -hf` on macOS/BSD or `mv -Tf` on GNU/Linux) after stopping the old daemon (`launchctl bootout` on macOS or `systemctl --user stop meru-mind.service` on Linux). After starting the new daemon, poll `/v1/health` with a timeout and parse `version === "<target>"` (do **not** rely on `sleep 2` or HTTP `200` alone):

```bash
TARGET_VERSION="0.10.4"
HEALTH_URL="http://127.0.0.1:3800/v1/health"
TIMEOUT_MS=30000

node -e '
  const [url, expected, totalMsStr] = process.argv.slice(1);
  const totalMs = Math.max(1, Number(totalMsStr));
  const deadline = Date.now() + totalMs;
  const hardTimer = setTimeout(() => {
    console.error(`Health check timed out waiting for version ${expected}`);
    process.exit(1);
  }, totalMs);
  (async () => {
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const reqMs = Math.min(2000, remaining);
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(reqMs) });
        if (r.ok) {
          const d = await r.json();
          if (Date.now() <= deadline && d && d.ok === true && d.version === expected) {
            clearTimeout(hardTimer);
            process.exit(0);
          }
        }
      } catch {
        // Retry until deadline expires.
      }
      const sleepMs = Math.min(500, deadline - Date.now());
      if (sleepMs <= 0) break;
      await new Promise((res) => setTimeout(res, sleepMs));
    }
    console.error(`Health check timed out waiting for version ${expected}`);
    process.exit(1);
  })();
' -- "$HEALTH_URL" "$TARGET_VERSION" "$TIMEOUT_MS"

MERU_MIND_URL="http://127.0.0.1:3800" MERU_MIND_TOKEN="$(cat "$HOME/.config/meru-mind/secrets/agent-smoke.token")" \
  node "$HOME/.local/share/meru-mind/current/dist/cli.js" whoami
MERU_MIND_URL="http://127.0.0.1:3800" MERU_MIND_TOKEN="$(cat "$HOME/.config/meru-mind/secrets/agent-smoke.token")" \
  node "$HOME/.local/share/meru-mind/current/dist/cli.js" show /
# Smoke-check linear-safe regex grep (since v0.10.4; -F for fixed text)
MERU_MIND_URL="http://127.0.0.1:3800" MERU_MIND_TOKEN="$(cat "$HOME/.config/meru-mind/secrets/agent-smoke.token")" \
  node "$HOME/.local/share/meru-mind/current/dist/cli.js" grep "smoke|health" --limit 3
```

**Pre-upgrade snapshot & offline `v18 -> v19` migration (`v0.9.11` Schema `v18` -> `v0.10.0` Schema `v19`)**: Because `v0.9.11` predates `admin backup --bundle` / `admin restore-verify` and Schema `v19` migrates vector storage off legacy `vec_items`, note the fail-closed upgrade contract: **if a `v18` store contains legacy `vec_items` and the `v0.10.0` runtime cannot load native `sqlite-vec`, starting `meru-mind serve` directly against the `v18` directory fails closed before migration** (leaving the `v18` store untouched). To upgrade safely and deterministically on every host (with or without native `sqlite-vec`), use the **offline staged migration workflow BEFORE cutover**:
1. **Stop `v0.9.11` & take a verified quiesced `v18` full-store snapshot**:
   - Stop the running `v0.9.11` daemon (`launchctl bootout` on macOS or `systemctl --user stop meru-mind.service` on Linux) and confirm no local writer holds `mind.sqlite`.
   - Create an isolated pre-upgrade snapshot directory (`PRE_V19_DIR="$BACKUP_DIR/pre-v0100-v18-$(date -u +%Y%m%dT%H%M%SZ)"`), run `env -u MERU_MIND_URL -u MERU_MIND_TOKEN MERU_MIND_HOME="$MERU_MIND_HOME" node "$INSTALL_ROOT/releases/v0.9.11/dist/cli.js" admin backup --out "$PRE_V19_DIR/mind.sqlite" --as-human` to materialize a standalone `v18` SQLite snapshot, and copy `attachments/`, `blobs/`, and `drive/` (whichever exist under `$MERU_MIND_HOME`) into `$PRE_V19_DIR/`.
   - Verify the quiesced `v18` snapshot BEFORE invoking `v0.10.0`: confirm `sqlite3 -init /dev/null -readonly "$PRE_V19_DIR/mind.sqlite" "PRAGMA integrity_check;"` returns `ok`, confirm `sqlite3 -init /dev/null -readonly "$PRE_V19_DIR/mind.sqlite" "SELECT MAX(version) FROM schema_migrations;"` stays `18`, and confirm active `entry_blobs` files exist under `$PRE_V19_DIR/attachments/blobs/`.
2. **Build a clean staged Schema `v19` store offline (`admin migrate`)**:
   - Choose a brand-new, uncontested, non-existent target directory (`NEW_V19_DIR="${MERU_MIND_HOME}-v19-$(date -u +%Y%m%dT%H%M%SZ)"`) and run:
     ```bash
     env -u MERU_MIND_URL -u MERU_MIND_TOKEN node "$INSTALL_ROOT/releases/v0.10.0/dist/cli.js" admin migrate --home "$MERU_MIND_HOME" --into "$NEW_V19_DIR"
     ```
   - This acquires an exclusive OS-backed store lock (also works against a read-only source directory once its WAL is quiesced), copies all canonical tables cleanly without legacy `vec_items`, enforces `0600` permissions on `mind.sqlite`, verifies every referenced `attachments/`, `blobs/`, and `drive/` file (exact size + SHA-256), enqueues `vec_pending` for background re-indexing, and atomically publishes `$NEW_V19_DIR` in one rename while leaving the original `v18` `$MERU_MIND_HOME` intact. Note: `admin migrate` is a single-operator quiesced maintenance step; do not run concurrent processes racing to create the same empty `--into` directory.
3. **Verify the staged `$NEW_V19_DIR` & capture a verified `bundle-v1` baseline**:
   - Confirm `sqlite3 -init /dev/null -readonly "$NEW_V19_DIR/mind.sqlite" "PRAGMA integrity_check;"` returns `ok` and `sqlite3 -init /dev/null -readonly "$NEW_V19_DIR/mind.sqlite" "SELECT MAX(version) FROM schema_migrations;"` returns `19`.
   - Take a verified `bundle-v1` backup of the newly migrated store and run `admin restore-verify`:
     ```bash
     POST_V19_BUNDLE="$BACKUP_DIR/post-v0100-v19-$(date -u +%Y%m%dT%H%M%SZ).mmb"
     env -u MERU_MIND_URL -u MERU_MIND_TOKEN node "$INSTALL_ROOT/releases/v0.10.0/dist/cli.js" --home "$NEW_V19_DIR" admin backup --out "$POST_V19_BUNDLE" --bundle --as-human
     env -u MERU_MIND_URL -u MERU_MIND_TOKEN node "$INSTALL_ROOT/releases/v0.10.0/dist/cli.js" --home "$NEW_V19_DIR" admin restore-verify --bundle "$POST_V19_BUNDLE"
     ```
4. **Cut over to `$NEW_V19_DIR` & `v0.10.0`, then smoke-check**:
   - Point the service `MERU_MIND_HOME` configuration at `$NEW_V19_DIR` (or move the intact `v18` `$MERU_MIND_HOME` aside for rollback/forensics and move `$NEW_V19_DIR` into `$MERU_MIND_HOME`).
   - Flip `current` to `v0.10.0`, start the `meru-mind serve` daemon, and run the `/v1/health` poll plus read-only `whoami` / `show /` smoke checks above.

**Rollback**: stop the new daemon first. **Do NOT automatically overwrite `mind.sqlite` on a failed health check** — the daemon may simply be slow to start or already have accepted valid writes. Schema migrations are **forward-only**:
- **Same-schema rollback** (for example `v0.10.4 -> v0.10.3 -> v0.10.2 -> v0.10.1`, all Schema `v19`; or `v0.9.11 -> v0.9.10`, both Schema `v18`): flip `current` back to the previous release, start the daemon, and re-run the health-poll and read-only smoke check.
- **Cross-migration rollback (`v0.10.0` Schema `v19` -> `v0.9.11` Schema `v18`)**: **NEVER start the old `v0.9.11` binary against a `v19` store.** While the `v0.10.0` daemon is stopped, move the `v19` `$MERU_MIND_HOME` directory aside intact for forensics, restore the **full verified `v18` store snapshot** (`mind.sqlite` + `attachments/` + `blobs/` + `drive/`, with no leftover `mind.sqlite-wal` or `mind.sqlite-shm` files — do **not** restore `mind.sqlite` alone if post-migration `redact` calls may have purged referenced blob files), re-verify `PRAGMA integrity_check` (`ok`) and `MAX(version) = 18` on the restored `$MERU_MIND_HOME/mind.sqlite`, and **only then** flip `current` back to `v0.9.11`, start the `v0.9.11` daemon, and run the health-poll and read-only smoke check. (For subsequent `v0.10.0+` releases that both support `bundle-v1`, take a pre-upgrade `meru-mind admin backup --bundle` verified with `meru-mind admin restore-verify` and restore into a clean directory with `meru-mind admin restore`.)

### Track 1 (Open-Source Self-Hosted Primary): Prebuilt GHCR Docker Compose + Caddy / Fly.io

A 1 vCPU / 1 GB RAM instance handles a small-to-medium human-AI team comfortably with zero heavy middleware (no Kafka, no Elasticsearch, no Neo4j, no CockroachDB).

All Compose files (`deploy/docker-compose.yml`, `deploy/docker-compose.oidc-pocketid.yml`, `deploy/docker-compose.oidc-dex.yml`) pull the multi-arch (`linux/amd64`, `linux/arm64`) prebuilt image `ghcr.io/matthewoho/meru-mind:${MERU_MIND_TAG:-v0.10.4}` automatically published on release tags by `.github/workflows/docker-publish.yml`. For local source builds during development, layer `deploy/docker-compose.build.yml`:

```bash
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.build.yml up -d --build
```

Bind address & port environment variables (`v0.8.11`):
- `meru-mind serve` reads `MERU_MIND_HOST` (default `127.0.0.1`) and `MERU_MIND_PORT` (default `3800`, strict integer `0..65535`) whenever `--host` / `--port` are omitted (`deploy/Dockerfile` sets `MERU_MIND_HOST=0.0.0.0` and `MERU_MIND_PORT=3800`, so `docker run --rm -p 127.0.0.1:3800:3800 ghcr.io/matthewoho/meru-mind:v0.10.4 serve --demo` binds `0.0.0.0:3800` and prints browser-ready `http://localhost:3800` URLs automatically).
- When mapping a non-`3800` host port (e.g. `-p 127.0.0.1:8080:3800`), pass `-e MERU_MIND_PUBLIC_URL=http://localhost:8080` so printed UI, REST, WS, MCP, Mermaid CSP, and 60-second login URLs match the external host port:
  ```bash
  docker run --rm -p 127.0.0.1:8080:3800 -e MERU_MIND_PUBLIC_URL=http://localhost:8080 \
    ghcr.io/matthewoho/meru-mind:v0.10.4 serve --demo
  ```

Upgrading CLI & Server (`v0.6.2`):
- **Check both CLI and remote server versions side-by-side**: `meru-mind upgrade --check --url https://mind.example.com`
- **Host CLI self-upgrade** (local git checkout): `meru-mind upgrade` (alias `meru-mind update`); inside containers, `meru-mind upgrade` refuses in-place self-upgrade and prints the safe host `meru-mind admin backup` + `docker compose pull meru-mind && docker compose up -d meru-mind` sequence.
- **Multi-harness `/swarm` & subagent session propagation**: `RemoteMindSurface` and `examples/hooks/` automatically detect `ANTIGRAVITY_CONVERSATION_ID`, `CLAUDE_SESSION_ID`, `CODEX_THREAD_ID`, `OPENCODE_SESSION_ID`, and `~/.cache/meru-mind/parent-map.json` (populated by `examples/hooks/subagent-link.sh` and wired in `examples/hooks/agy-hooks.json`).

```
Internet (HTTPS / WSS)
   │
   ▼
[Caddy Reverse Proxy]  (auto Let's Encrypt TLS + WS Upgrade + Origin pass-through)
   │  http://meru-mind:3800
   ▼
[meru-mind serve]      (non-root Node 22-slim container, single writer, exclusive lock)
   ├── /v1/*           REST API (MindSurface + Long-Poll)
   ├── /mcp            Streamable HTTP MCP (7 tools)
   ├── /v1/ws          v0.4 Pump WebSocket (same-origin HttpOnly Cookie + Origin check)
   ├── /_meru/client.js  Zero-dependency framework-agnostic client (version-locked to server)
   ├── /_meru/shell    Built-in official Default Shell (always available as fallback)
   └── /               Active UI (--web-dir on loopback, or built-in default shell)
   │
   ▼
[Persistent Disk Volume: /var/lib/meru-mind]
   ├── mind.sqlite (+ -wal / -shm)
   ├── attachments/blobs/  (immutable entry attachments; attachments/tmp/ during upload)
   ├── blobs/              (0o444 immutable legacy seabed/drive evidence)
   ├── drive/              (local shared drive working tree; frozen by default in serve mode)
   └── backups/            (scheduled VACUUM INTO snapshots; optional Litestream → S3/R2/GCS)
```

Key operational guardrails:
1. **Safe one-shot first-token bootstrap (NEVER leave `--init-token` in `docker-compose.yml` logs)**:
   `deploy/Dockerfile` already sets `ENTRYPOINT ["node", "/app/dist/cli.js"]`, so pass subcommands directly to `docker compose run`. On a fresh volume, initialize the org first and pass `--role admin` when minting the bootstrap human token:
   ```bash
   # 1. Initialize the organization in the persistent volume (use --policy open for single teams,
   #    or --policy tree when strict hard-wall isolation is needed — note: in tree mode, tokens
   #    write strictly to their own bound realm and read ancestors/descendants)
   docker compose -f deploy/docker-compose.yml run --rm meru-mind \
     admin init --org "MyTeam" --policy open

   # 2. Mint the first root-realm human admin token (printed once)
   docker compose -f deploy/docker-compose.yml run --rm meru-mind \
     token create --actor-id admin --kind human --role admin --as-human

   # 3. Start the persistent server + Caddy automatic HTTPS proxy
   MERU_DOMAIN=mind.example.com docker compose -f deploy/docker-compose.yml up -d
   ```
   Mint teammate tokens and 60-second browser login links remotely with your saved admin token:
   ```bash
   MERU_MIND_URL=https://mind.example.com MERU_MIND_TOKEN=<admin-token> \
     meru-mind token create --actor-id teammate --kind human
   MERU_MIND_URL=https://mind.example.com MERU_MIND_TOKEN=<your-token> \
     meru-mind ui login
   ```
2. **Secrets stay in environment variables** (`MERU_MIND_ORIGIN`, `LINEAR_API_KEY`, etc.) — never stored in SQLite tables or `work_bindings.config_json`.
3. **Disaster-recovery backups & attachment consistency**: Trigger an atomic `VACUUM INTO` snapshot of `mind.sqlite` over the live server with a human Bearer token:
   ```bash
   MERU_MIND_URL=https://mind.example.com MERU_MIND_TOKEN=<admin-token> \
     meru-mind admin backup
   ```
   Snapshots land in `<MERU_MIND_HOME>/backups/` with SHA-256 verification and can be paired with [Litestream](https://litestream.io/) for continuous WAL replication to S3 / R2 / GCS.
   **Attachment bytes coverage, SQLite WAL mode & online copy race**: `admin backup` runs `VACUUM INTO` to materialize `mind.sqlite` (including committed WAL transactions) into a standalone SQLite snapshot, covering text memory and attachment metadata in `entry_blobs` only (the command reports `activeAttachmentCount`, `attachmentsDir`, and `attachmentsNote` whenever active attachments exist). SQLite opens `mind.sqlite` in WAL mode (`mind.sqlite`, `mind.sqlite-wal`, `mind.sqlite-shm`) — **never** copy `mind.sqlite` alone while WAL may hold committed transactions, and copying `<MERU_MIND_HOME>/attachments/blobs/` online alongside `admin backup` is **not** point-in-time atomic (a `redact` between the SQLite snapshot and the blob copy can remove a file the snapshot still references, while copying blobs first races with newly committed uploads). When using immutable entry attachments, use one of these two race-free procedures:
   - **Option 1 — Atomic filesystem/volume snapshot**: Take an atomic snapshot (APFS / ZFS / LVM / EBS) covering the entire `<MERU_MIND_HOME>` directory (including `mind.sqlite`, `mind.sqlite-wal`, `mind.sqlite-shm`, `<MERU_MIND_HOME>/attachments/blobs/`, legacy `<MERU_MIND_HOME>/blobs/`, and `<MERU_MIND_HOME>/drive/`).
   - **Option 2 — Stopped or fully quiesced SQLite + directory backup**: Stop `meru-mind serve` (recommended — or, if keeping it online, freeze **every** writer, upload, `drive` edit, and `redact`/purge path across **all** captured surfaces, because pausing attachment mutations alone still allows legacy `redact` calls to delete `blobs/` between the SQLite snapshot and directory copy). Then run offline `MERU_MIND_HOME=<data-dir> meru-mind admin backup --out <snapshot.sqlite> --as-human` (`VACUUM INTO`, `--out` required when stopped; if running while fully quiesced instead, run `MERU_MIND_URL=<url> MERU_MIND_TOKEN=<admin-token> meru-mind admin backup`), and copy `<MERU_MIND_HOME>/attachments/blobs/` plus legacy `<MERU_MIND_HOME>/blobs/` and `<MERU_MIND_HOME>/drive/` (if present) before resuming writes or restarting the daemon.
   - **Restore integrity check**: After restoring the SQLite snapshot together with `<MERU_MIND_HOME>/attachments/blobs/` (and any copied `blobs/` and `drive/` directories), verify that every active row returned by `SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL` exists as a file under `<MERU_MIND_HOME>/attachments/blobs/` and matches both exact byte length (`bytes`) and SHA-256 (`sha256`) before bringing the server back online.

### Optional Standard OIDC SSO, Roles, Editable Display Names & Device-Code CLI Login (`v0.6.0` / `v0.6.1`)

Meru Mind supports standard OpenID Connect (PKCE + `nonce` + `(issuer, subject)` identity binding) with **zero IdP-specific adapters**:

- **Recommended (passkey-first lightweight IdP)**: `deploy/docker-compose.oidc-pocketid.yml` (Caddy + Meru Mind + [Pocket ID v2](https://github.com/pocket-id/pocket-id) on port `1411`, volume `/app/data`, requires `POCKET_ID_ENCRYPTION_KEY`)
- **Secondary (existing Google Workspace / GitHub SSO)**: `deploy/docker-compose.oidc-dex.yml` (Caddy + Meru Mind + [Dex v2.46.0+](https://github.com/dexidp/dex) for native `max_age` / `auth_time` support)

Configure via 4 environment variables:
- `MERU_OIDC_ISSUER` (e.g. `https://id.example.com`)
- `MERU_OIDC_CLIENT_ID`
- `MERU_OIDC_CLIENT_SECRET` (optional for public PKCE clients)
- `MERU_MIND_PUBLIC_URL` (e.g. `https://mind.example.com`; register `https://mind.example.com/_meru/oidc/callback` as redirect URI)
- Optional `MERU_OIDC_TRUST_ISSUER=true` for dedicated single-tenant IdPs (default `false`: invite-only). Auto-provisioned users under `MERU_OIDC_TRUST_ISSUER=true` are **always** created with `role: "member"` (never `"admin"`).

Organization roles (`admin` vs `member`, `v0.6.1`):
- **`member`** (default for invites and auto-provisioned SSO users): full everyday memory/ledger access within bound realm scope; can edit their own display name; receives `403` on organization admin endpoints (`/v1/tokens*`, `/v1/invites*`, `/v1/identities`, `/v1/actors/*`, `/v1/admin/backup`).
- **`admin`** (root-realm human only): manages invites, tokens, actor roles, offboarding (`actor disable`), and online backups. Self-demotion and disabling/demoting the last active admin are blocked.
- **Editable `displayName`**: authenticated users (Studio UI Profile Popover or `POST /v1/me/profile`) can customize their display name (sanitized, max 64 chars, empty resets to `null`) without mutating their stable `@actorId`.

Team member lifecycle & CLI onboarding (works over SSH / headless servers):
```bash
# 1. Admin creates a single-use invite link bound to an actorId (72h default TTL; defaults to --role member)
MERU_MIND_URL=https://mind.example.com MERU_MIND_TOKEN=<admin-token> \
  meru-mind invite create --actor-id alice --kind human --role member

# Optional: invite a co-admin explicitly, or promote/demote an existing actor later
MERU_MIND_URL=https://mind.example.com MERU_MIND_TOKEN=<admin-token> \
  meru-mind invite create --actor-id bob --kind human --role admin
MERU_MIND_URL=https://mind.example.com MERU_MIND_TOKEN=<admin-token> \
  meru-mind actor set-role alice --role admin

# 2. Teammate authenticates terminal via self-issued Device-Code flow (saves 90d token in ~/.config/meru-mind/credentials mode 0600)
meru-mind login --url https://mind.example.com

# 3. Offboarding: immediately disables account, revokes all Bearer tokens, and kills browser sessions
MERU_MIND_URL=https://mind.example.com MERU_MIND_TOKEN=<admin-token> \
  meru-mind actor disable alice --reason "offboarded"
```

### Track 2 (Future Managed Cloud / SaaS Edition): Cloudflare Workers + Durable Objects

**One tenant = One Durable Object = One isolated single-writer SQLite database**:
- **Official DO SQLite limits**: up to **10 GB per DO** (Workers Paid), native synchronous `ctx.storage.sql.exec()`, native **FTS5** (including `fts5vocab` and JSON), and **WebSocket Hibernation** (free idle connections after 10s inactivity, 0 GB-s idle billing).
- **Required adaptations when launching the hosted track**:
  - Store `blobs/` in Cloudflare R2 (async) and optional vectors in Cloudflare Vectorize (`sqlite-vec` native C extension is unavailable in V8 isolates).
  - Adapt visible-realm `IN (...)` predicates past DO's 100-bound-parameter limit (`json_each` / batching).
  - Keep `MindPulse` in an **in-process `Map` + `ws.serializeAttachment()`** (never write high-frequency heartbeats to DO SQLite — preserves hibernation and avoids row-write billing).
  - **Open compliance question to resolve before hosted launch**: verify DO SQLite PRAGMA support (`secure_delete`, `wal_checkpoint`) and how Cloudflare's 30-day Point-in-Time Recovery interacts with `redact` byte-purge guarantees.

---

## Part 2: Composable Frontend Architecture (`v0.4`) — "1.5-Layer Zero-Package Model"

Reviewed & hardened via red-team security critique: instead of shipping separate React npm packages (`@meru-mind/client`, `@meru-mind/ui-atoms`) that cause version drift and lock users into React, Meru Mind stays a **single `@meru-mind/core` package** with a **1.5-layer architecture**:

```
Browser (v0.4: --web-dir custom shell strictly loopback-only; team servers serve official shell)
 ├─ /                  Active UI (--web-dir custom shell OR built-in default shell)
 ├─ /_meru/client.js   Server-hosted zero-dependency ES module client (framework-agnostic, always version-matched)
 ├─ /_meru/shell       Built-in official Default Shell (always reachable as safe fallback)
 └─ /v1/*              REST + Pump WS (wire protocol stays private to server + /_meru/client.js)
        │ Cookie Session = READ + REVERSIBLE VERBS ONLY (inbox triage, pulse focus)
        ▼
   MindSurface Choke Point: redact / mount / org policy / token management require CLI Bearer (Cookie -> 403 + copyable CLI command)
```

### Only 4 True Primitives (Zero Styled Component Lock-In)
1. **Pump** (`pump.status` + `subscribe/getSnapshot` — React, Svelte, Vue, or zero-build `index.html` + ES module all work natively).
2. **Write Actions** (`inbox.triage()` state machine with CAS, idempotency keys, and optimistic rollback).
3. **Safe Renderer** (`<meru-entry>` framework-agnostic Web Component with built-in XSS sanitization, `[REDACTED]` placeholders, and CSS custom properties for full skinning).
4. **Visible Scope Snapshots** (`realms`, untruncated `brief.rules`, server-computed `chain(id)`, and `search()` returning highlight index ranges instead of raw HTML).

### 6 Mandatory Security Guardrails (Preventing Agent-Written UI Privilege Escalation)
1. **Weakened Cookie Sessions**: Browser Cookie sessions only allow reads and reversible actions; irreversible or scope-widening mutations (`redact`, `mount`, `org policy`, `token`) strictly return `403` with a copyable CLI command.
2. **No Browser Login Page**: `meru-mind ui login` issues a 60-second single-use CLI code exchanged for an `HttpOnly; SameSite=Strict` Cookie — long-lived tokens never enter DOM inputs.
3. **Strict Server-Enforced CSP**: `default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`.
4. **Reserved Prefixes**: `/_meru/*` and `/v1/*` can never be shadowed by files inside `--web-dir`.
5. **No Service Workers**: Requests carrying `Service-Worker: script` return `404` so custom bundles can never hijack the origin after `--web-dir` is removed.
6. **Loopback-Only `--web-dir` in `v0.4`**: Binding `--web-dir` on a non-loopback address fails fast at startup.

### Agent Custom UI Workflow
- `meru-mind serve --demo` boots an isolated Northstar showcase sandbox (automatically using a temporary directory if `--home` / `MERU_MIND_HOME` is unset and refusing to mutate non-demo stores). Pass `--demo --fixtures` to overlay adversarial UI edge cases (`RULE-TAIL-SENTINEL`, stored-XSS probe, redacted tombstone, unknown `extKind`) when verifying custom shells.
- `meru-mind ui eject ./my-ui` copies the built-in official shell source (which imports only `/_meru/client.js`), paired with `UI_BUILDER_SKILL.md` so the user's Agent can craft a bespoke zero-build or framework shell without breaking upgrades.
