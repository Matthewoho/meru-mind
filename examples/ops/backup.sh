#!/usr/bin/env bash
{ set +x +v; } 2>/dev/null || true
set -euo pipefail
umask 077

# Reference online SQLite backup script for a local single-machine `meru-mind serve` daemon.
#
# Prerequisites & trust boundaries:
# - Must run on the SAME machine/filesystem as the running `meru-mind serve` daemon:
#   online `admin backup` writes into `$MERU_MIND_HOME/backups/` and does not stream bytes over HTTP.
# - Requires a root-realm human `admin` Bearer token (NOT a normal agent token) stored as a single
#   line in a regular, non-symlink file with exact mode `0600` at `MERU_MIND_TOKEN_FILE`.
# - Reads the token strictly from `MERU_MIND_TOKEN_FILE` (never executes a token command, never
#   dynamically interprets strings, never passes the token in CLI arguments, and never prints it to
#   stdout, stderr, or logs). Passes `MERU_MIND_TOKEN` strictly to the single CLI subprocess.
# - Covers the SQLite database snapshot ONLY (see honest 4-surface coverage lines on stdout).
#   Full disaster recovery covering `attachments/blobs/`, legacy `blobs/`, and `drive/` requires an
#   atomic filesystem/volume snapshot or a quiesced backup (see `docs/deployment-and-frontend.md`).
#
# Environment variables:
#   MERU_MIND_URL                 Daemon base URL (default: http://127.0.0.1:3800)
#   MERU_MIND_HOME                Required. Daemon data directory containing `backups/`.
#   MERU_MIND_TOKEN_FILE          Required. Regular, non-symlink `0600` file with human admin token.
#   MERU_MIND_BACKUP_DIR          Required. Local destination directory for verified snapshots.
#   MERU_MIND_CLI                 Optional. CLI executable or `.js` entry (default: meru-mind;
#                                 if ending in `.js`, executed via `${NODE_BIN:-node}`).
#   NODE_BIN                      Optional. Node.js binary for JSON parsing & `.js` CLI (default: node).
#   MERU_MIND_BACKUP_PREFIX       Optional. Filename prefix matching `^[A-Za-z0-9_][A-Za-z0-9._-]*$`
#                                 without `..` (default: mind-auto).
#   MERU_MIND_RETENTION_DAYS      Optional. Non-negative integer days to retain managed snapshots
#                                 (default: 7). Rotates ONLY
#                                 `${PREFIX}-YYYYMMDDTHHMMSSZ(-(PID|<12hex>))?.sqlite`
#                                 strictly older than `RETENTION_DAYS` and NEVER deletes the
#                                 just-created backup or the newest managed backup.
#   MERU_MIND_CLEANUP_SERVER_COPY Optional. Set to `1` to remove `$MERU_MIND_HOME/backups/<file>`
#                                 after atomic publish succeeds (when distinct from destination;
#                                 default: 0). When `MERU_MIND_BACKUP_DIR` equals
#                                 `$MERU_MIND_HOME/backups`, the script always requests a hidden
#                                 `.meru-staging-*.sqlite` filename and removes it on exit so the
#                                 final pathname is never exposed before verification completes.

unset MERU_MIND_TOKEN

tmp_file=""
resp_file=""
server_staging_file=""
child_pid=""

cleanup() {
  unset MERU_MIND_TOKEN || true
  if [[ -n "${tmp_file:-}" && ( -e "$tmp_file" || -L "$tmp_file" ) ]]; then
    rm -f -- "$tmp_file" || true
  fi
  if [[ -n "${resp_file:-}" && ( -e "$resp_file" || -L "$resp_file" ) ]]; then
    rm -f -- "$resp_file" || true
  fi
  if [[ -n "${server_staging_file:-}" && ( -e "$server_staging_file" || -L "$server_staging_file" ) ]]; then
    rm -f -- "$server_staging_file" || true
  fi
}

on_signal() {
  local code="$1"
  if [[ -n "${child_pid:-}" ]]; then
    # Send TERM even for INT because POSIX non-interactive shells ignore INT in background jobs.
    kill -TERM "$child_pid" 2>/dev/null || true
    wait "$child_pid" 2>/dev/null || true
    child_pid=""
  fi
  exit "$code"
}

run_interruptible() {
  "$@" &
  child_pid=$!
  local rc=0
  wait "$child_pid" || rc=$?
  child_pid=""
  return "$rc"
}

trap cleanup EXIT
trap 'on_signal 130' INT
trap 'on_signal 143' TERM

die() {
  printf 'backup.error: %s\n' "$1" >&2
  exit 1
}

get_octal_mode() {
  local target="$1"
  local raw=""
  case "$(uname -s)" in
    Darwin|*BSD)
      raw="$(stat -f '%Mp%Lp' "$target" 2>/dev/null || stat -f '%Lp' "$target" 2>/dev/null)" || return 1
      ;;
    *)
      raw="$(stat -c '%a' "$target" 2>/dev/null || stat -f '%Lp' "$target" 2>/dev/null)" || return 1
      ;;
  esac
  printf '%s' "$raw"
}

get_file_size() {
  local target="$1"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const st = fs.lstatSync(process.argv[1]);
    if (!st.isFile()) process.exit(2);
    process.stdout.write(String(st.size));
  ' -- "$target"
}

compute_sha256() {
  local target="$1"
  local line=""
  if [[ "$hash_tool" == "sha256sum" ]]; then
    line="$(sha256sum < "$target")"
  else
    line="$(shasum -a 256 < "$target")"
  fi
  printf '%s' "${line%%[[:space:]]*}" | tr '[:upper:]' '[:lower:]'
}

# 1. Validate configuration & required binaries.
MERU_MIND_URL="${MERU_MIND_URL:-http://127.0.0.1:3800}"
MERU_MIND_CLI="${MERU_MIND_CLI:-meru-mind}"
NODE_BIN="${NODE_BIN:-node}"
MERU_MIND_BACKUP_PREFIX="${MERU_MIND_BACKUP_PREFIX:-mind-auto}"
MERU_MIND_RETENTION_DAYS="${MERU_MIND_RETENTION_DAYS:-7}"
MERU_MIND_CLEANUP_SERVER_COPY="${MERU_MIND_CLEANUP_SERVER_COPY:-0}"

[[ -n "$MERU_MIND_URL" ]] || die "MERU_MIND_URL must be non-empty."
[[ "$MERU_MIND_URL" =~ ^https?:// ]] || die "MERU_MIND_URL must start with http:// or https://."
[[ -n "${MERU_MIND_HOME:-}" ]] || die "MERU_MIND_HOME is required."
case "$MERU_MIND_HOME" in
  -*) MERU_MIND_HOME="./$MERU_MIND_HOME" ;;
esac
[[ -d "$MERU_MIND_HOME" ]] || die "MERU_MIND_HOME does not exist or is not a directory."
[[ -n "${MERU_MIND_TOKEN_FILE:-}" ]] || die "MERU_MIND_TOKEN_FILE is required."
case "$MERU_MIND_TOKEN_FILE" in
  -*) MERU_MIND_TOKEN_FILE="./$MERU_MIND_TOKEN_FILE" ;;
esac
[[ -n "${MERU_MIND_BACKUP_DIR:-}" ]] || die "MERU_MIND_BACKUP_DIR is required."

if [[ ! "$MERU_MIND_BACKUP_PREFIX" =~ ^[A-Za-z0-9_][A-Za-z0-9._-]*$ || "$MERU_MIND_BACKUP_PREFIX" == *".."* ]]; then
  die "MERU_MIND_BACKUP_PREFIX must match ^[A-Za-z0-9_][A-Za-z0-9._-]*$ without '..'."
fi
if [[ ! "$MERU_MIND_RETENTION_DAYS" =~ ^[0-9]+$ ]]; then
  die "MERU_MIND_RETENTION_DAYS must be a non-negative integer."
fi
if [[ "$MERU_MIND_CLEANUP_SERVER_COPY" != "0" && "$MERU_MIND_CLEANUP_SERVER_COPY" != "1" ]]; then
  die "MERU_MIND_CLEANUP_SERVER_COPY must be 0 or 1."
fi

command -v "$NODE_BIN" >/dev/null 2>&1 || die "Required binary not found: $NODE_BIN"
if ! command -v sqlite3 >/dev/null 2>&1; then
  die "Required binary not found: sqlite3 (cannot run PRAGMA quick_check integrity verification)."
fi

hash_tool=""
if command -v sha256sum >/dev/null 2>&1; then
  hash_tool="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  hash_tool="shasum"
else
  die "Required binary not found: sha256sum or shasum (cannot verify SHA-256 checksum)."
fi

if [[ "$MERU_MIND_CLI" == *.js ]]; then
  [[ -f "$MERU_MIND_CLI" && -r "$MERU_MIND_CLI" ]] || die "MERU_MIND_CLI script not readable: $MERU_MIND_CLI"
else
  command -v "$MERU_MIND_CLI" >/dev/null 2>&1 || die "MERU_MIND_CLI executable not found: $MERU_MIND_CLI"
fi

# 2. Validate token file (regular, non-symlink, readable, exact mode 0600, single-line token).
[[ -e "$MERU_MIND_TOKEN_FILE" || -L "$MERU_MIND_TOKEN_FILE" ]] || die "MERU_MIND_TOKEN_FILE does not exist."
[[ ! -L "$MERU_MIND_TOKEN_FILE" ]] || die "MERU_MIND_TOKEN_FILE must not be a symlink."
[[ -f "$MERU_MIND_TOKEN_FILE" ]] || die "MERU_MIND_TOKEN_FILE must be a regular file."
[[ -r "$MERU_MIND_TOKEN_FILE" ]] || die "MERU_MIND_TOKEN_FILE is not readable."

token_mode="$(get_octal_mode "$MERU_MIND_TOKEN_FILE")" || die "Unable to read octal mode of MERU_MIND_TOKEN_FILE."
if [[ ! "$token_mode" =~ ^[0-7]{3,4}$ ]] || (( 8#$token_mode != 8#0600 )); then
  die "MERU_MIND_TOKEN_FILE must have exact mode 0600 (got: ${token_mode})."
fi

if ! "$NODE_BIN" -e '
  const fs = require("node:fs");
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(process.argv[1], flags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || (st.mode & 0o7777) !== 0o600) process.exit(2);
    const buf = fs.readFileSync(fd);
    if (buf.includes(0)) process.exit(3);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
    const trimmed = text.replace(/(?:\r\n|\n)$/, "");
    if (
      !trimmed ||
      /[\s\u0000-\u001f\u007f-\u009f\ufeff]/u.test(trimmed) ||
      /[\p{White_Space}\p{Zl}\p{Zp}\p{Cc}\p{Cf}]/u.test(trimmed)
    ) {
      process.exit(4);
    }
  } finally {
    fs.closeSync(fd);
  }
' -- "$MERU_MIND_TOKEN_FILE" 2>/dev/null; then
  die "MERU_MIND_TOKEN_FILE must be a regular 0600 file containing a single non-empty UTF-8 token with no whitespace, control characters, or extra newlines."
fi

# 3. Prepare destination directory and unique snapshot filename.
while [[ "$MERU_MIND_BACKUP_DIR" != "/" && "$MERU_MIND_BACKUP_DIR" == */ ]]; do
  MERU_MIND_BACKUP_DIR="${MERU_MIND_BACKUP_DIR%/}"
done
case "$MERU_MIND_BACKUP_DIR" in
  -*) MERU_MIND_BACKUP_DIR="./$MERU_MIND_BACKUP_DIR" ;;
esac
[[ ! -L "$MERU_MIND_BACKUP_DIR" ]] || die "MERU_MIND_BACKUP_DIR must not be a symlink."
if [[ -e "$MERU_MIND_BACKUP_DIR" && ! -d "$MERU_MIND_BACKUP_DIR" ]]; then
  die "MERU_MIND_BACKUP_DIR is not a directory."
fi
[[ ! -L "$MERU_MIND_HOME/backups" ]] || die "MERU_MIND_HOME/backups must be a real directory, not a symlink."
mkdir -p -- "$MERU_MIND_BACKUP_DIR"
chmod -- 700 "$MERU_MIND_BACKUP_DIR"
[[ -d "$MERU_MIND_BACKUP_DIR" ]] || die "MERU_MIND_BACKUP_DIR is not a directory."

same_dir="$("$NODE_BIN" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const [homeDir, backupDir] = process.argv.slice(1);
  const homeReal = fs.realpathSync(homeDir);
  const backupReal = fs.realpathSync(backupDir);
  const serverBackups = path.join(homeReal, "backups");
  let serverReal = serverBackups;
  if (fs.existsSync(serverBackups) || fs.lstatSync(serverBackups, { throwIfNoEntry: false })) {
    const st = fs.lstatSync(serverBackups);
    if (st.isSymbolicLink() || !st.isDirectory()) process.exit(2);
    serverReal = fs.realpathSync(serverBackups);
  }
  process.stdout.write(serverReal === backupReal ? "1" : "0");
' -- "$MERU_MIND_HOME" "$MERU_MIND_BACKUP_DIR")" || die "MERU_MIND_HOME/backups must be a real directory, not a symlink."

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
uniq="$("$NODE_BIN" -e 'process.stdout.write(require("node:crypto").randomBytes(6).toString("hex"))')"
backup_name="${MERU_MIND_BACKUP_PREFIX}-${stamp}-${uniq}.sqlite"
if [[ "$same_dir" == "1" ]]; then
  request_name=".meru-staging-${stamp}-${uniq}.sqlite"
else
  request_name="$backup_name"
fi
if [[ -e "$MERU_MIND_BACKUP_DIR/$backup_name" || -L "$MERU_MIND_BACKUP_DIR/$backup_name" || -e "$MERU_MIND_HOME/backups/$request_name" || -L "$MERU_MIND_HOME/backups/$request_name" ]]; then
  die "Backup target already exists: $backup_name"
fi
if [[ "$same_dir" == "1" ]]; then
  server_staging_file="$MERU_MIND_HOME/backups/$request_name"
fi

# 4. Trigger online VACUUM INTO backup via CLI.
# Node reads MERU_MIND_TOKEN_FILE directly (with O_NOFOLLOW + fstat 0600) so the token never enters
# a shell variable or xtrace output, and runs interruptibly in the background so INT/TERM cancel promptly.
resp_file="$(mktemp "$MERU_MIND_BACKUP_DIR/.${backup_name}.resp.XXXXXX")"
chmod -- 600 "$resp_file"

run_backup_cli() {
  exec "$NODE_BIN" -e '
    const fs = require("node:fs");
    const { spawn } = require("node:child_process");
    const [tokenFile, url, cliPath, nodeBin, requestName, respPath] = process.argv.slice(1);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    let token = "";
    let fd;
    try {
      fd = fs.openSync(tokenFile, flags);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || (st.mode & 0o7777) !== 0o600) process.exit(2);
      const buf = fs.readFileSync(fd);
      if (buf.includes(0)) process.exit(3);
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
      const trimmed = text.replace(/(?:\r\n|\n)$/, "");
      if (
        !trimmed ||
        /[\s\u0000-\u001f\u007f-\u009f\ufeff]/u.test(trimmed) ||
        /[\p{White_Space}\p{Zl}\p{Zp}\p{Cc}\p{Cf}]/u.test(trimmed)
      ) {
        process.exit(4);
      }
      token = trimmed;
    } catch {
      process.stderr.write("backup.error: failed to read validated 0600 token file.\n");
      process.exit(5);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    const outFd = fs.openSync(respPath, fs.constants.O_WRONLY | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), 0o600);
    const cmd = cliPath.endsWith(".js") ? nodeBin : cliPath;
    const args = cliPath.endsWith(".js")
      ? [cliPath, "admin", "backup", "--name", requestName, "--json"]
      : ["admin", "backup", "--name", requestName, "--json"];
    const childEnv = Object.assign({}, process.env, {
      MERU_MIND_URL: url,
      MERU_MIND_TOKEN: token,
    });
    const child = spawn(cmd, args, { stdio: ["ignore", outFd, "inherit"], env: childEnv });
    fs.closeSync(outFd);
    let terminating = false;
    const abortChild = (code) => {
      if (terminating) return;
      terminating = true;
      try { child.kill("SIGTERM"); } catch {}
      const killTimer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        process.exit(code);
      }, 100);
      killTimer.unref();
      child.once("exit", () => process.exit(code));
    };
    process.on("SIGTERM", () => abortChild(143));
    process.on("SIGINT", () => abortChild(130));
    child.on("error", () => process.exit(127));
    child.on("exit", (code, sig) => {
      if (terminating) return;
      if (sig) process.exit(sig === "SIGINT" ? 130 : 143);
      process.exit(code === null ? 1 : code);
    });
  ' -- "$MERU_MIND_TOKEN_FILE" "$MERU_MIND_URL" "$MERU_MIND_CLI" "$NODE_BIN" "$request_name" "$resp_file"
}

if ! run_interruptible run_backup_cli; then
  die "Online admin backup command failed."
fi

parsed=""
if ! parsed="$("$NODE_BIN" -e '
  const fs = require("node:fs");
  const raw = fs.readFileSync(process.argv[2], "utf8");
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    process.stderr.write("backup.error: admin backup did not return valid JSON.\n");
    process.exit(2);
  }
  const fail = (msg) => {
    process.stderr.write(`backup.error: invalid admin backup JSON (${msg}).\n`);
    process.exit(3);
  };
  if (!data || typeof data !== "object" || Array.isArray(data)) fail("expected object");
  if (data.backedUp !== true) fail("backedUp !== true");
  const expectedName = process.argv[1];
  if (
    typeof data.filename !== "string" ||
    !/^[A-Za-z0-9._-]+\.sqlite$/.test(data.filename) ||
    data.filename.includes("/") ||
    data.filename.includes("\\") ||
    data.filename.includes("..")
  ) {
    fail("invalid filename");
  }
  if (data.filename !== expectedName) fail("filename does not match requested name");
  if (data.relativePath !== `backups/${data.filename}`) fail("relativePath mismatch");
  if (!Number.isSafeInteger(data.sizeBytes) || data.sizeBytes <= 0) fail("invalid sizeBytes");
  if (typeof data.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.sha256)) fail("invalid sha256");
  if (!Number.isSafeInteger(data.activeAttachmentCount) || data.activeAttachmentCount < 0) {
    fail("missing or invalid activeAttachmentCount");
  }
  process.stdout.write(`${data.filename}\n${data.sizeBytes}\n${data.sha256}\n${data.activeAttachmentCount}\n`);
' -- "$request_name" "$resp_file")"; then
  exit 1
fi
rm -f -- "$resp_file"
resp_file=""

filename=""
size_bytes=""
expected_sha256=""
active_attachment_count=""
{
  IFS= read -r filename
  IFS= read -r size_bytes
  IFS= read -r expected_sha256
  IFS= read -r active_attachment_count
} <<< "$parsed"
unset parsed

# 5. Verify server-side snapshot file exists, is a regular non-symlink, and matches sizeBytes.
[[ ! -L "$MERU_MIND_HOME/backups" && -d "$MERU_MIND_HOME/backups" ]] || die "MERU_MIND_HOME/backups must be a real directory, not a symlink."
src_file="$MERU_MIND_HOME/backups/$filename"
[[ -e "$src_file" || -L "$src_file" ]] || die "Server snapshot missing at $src_file"
[[ ! -L "$src_file" ]] || die "Server snapshot must not be a symlink: $src_file"
[[ -f "$src_file" ]] || die "Server snapshot is not a regular file: $src_file"

src_size="$(get_file_size "$src_file")" || die "Unable to stat server snapshot."
[[ "$src_size" == "$size_bytes" ]] || die "Server snapshot size mismatch (expected $size_bytes, got $src_size)."

# 6. Copy snapshot to a staging temp file inside MERU_MIND_BACKUP_DIR and verify size.
tmp_file="$(mktemp "$MERU_MIND_BACKUP_DIR/.${backup_name}.tmp.XXXXXX")"
cp -- "$src_file" "$tmp_file"

tmp_size="$(get_file_size "$tmp_file")" || die "Unable to stat staged snapshot."
[[ "$tmp_size" == "$size_bytes" ]] || die "Staged snapshot size mismatch (expected $size_bytes, got $tmp_size)."

# 7. Verify SHA-256 against server response.
actual_sha256="$(compute_sha256 "$tmp_file")"
[[ "$actual_sha256" == "$expected_sha256" ]] || die "SHA-256 mismatch (expected $expected_sha256, got $actual_sha256)."

# 8. Verify SQLite integrity read-only (ignore user ~/.sqliterc), interruptibly.
tmp_file_arg="$tmp_file"
case "$tmp_file_arg" in
  -*) tmp_file_arg="./$tmp_file_arg" ;;
esac
resp_file="$(mktemp "$MERU_MIND_BACKUP_DIR/.${backup_name}.qc.XXXXXX")"
chmod -- 600 "$resp_file"
run_sqlite_qc() {
  exec sqlite3 -init /dev/null -readonly "$tmp_file_arg" "PRAGMA quick_check;" > "$resp_file"
}
if ! run_interruptible run_sqlite_qc; then
  die "sqlite3 PRAGMA quick_check failed."
fi
qc="$(cat -- "$resp_file")"
rm -f -- "$resp_file"
resp_file=""
[[ "$qc" == "ok" ]] || die "SQLite PRAGMA quick_check did not return ok."

# 9. Atomically publish verified snapshot without overwriting any existing file (POSIX link + unlink).
dest_file="$MERU_MIND_BACKUP_DIR/$backup_name"
chmod -- 600 "$tmp_file"
if ! "$NODE_BIN" -e '
  const fs = require("node:fs");
  const [src, dst] = process.argv.slice(1);
  fs.linkSync(src, dst);
  fs.unlinkSync(src);
' -- "$tmp_file" "$dest_file"; then
  die "Atomic publish failed (destination may already exist): $dest_file"
fi
tmp_file=""

# 10. Remove same-directory server staging file, or distinct server copy when requested.
if [[ "$same_dir" == "1" ]]; then
  rm -f -- "$server_staging_file"
  server_staging_file=""
elif [[ "$MERU_MIND_CLEANUP_SERVER_COPY" == "1" ]]; then
  if "$NODE_BIN" -e '
    const fs = require("node:fs");
    process.exit(fs.realpathSync(process.argv[1]) !== fs.realpathSync(process.argv[2]) ? 0 : 1);
  ' -- "$src_file" "$dest_file"; then
    rm -f -- "$src_file"
  fi
fi

# 11. Rotate older managed backups ONLY after atomic publish succeeded.
rotated_count="$("$NODE_BIN" -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const [dir, prefix, currentName, retentionStr] = process.argv.slice(1);
  const retentionDays = Number(retentionStr);
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const managedRe = new RegExp(`^${escaped}-\\d{8}T\\d{6}Z(?:-(?:\\d+|[0-9a-f]{12}))?\\.sqlite$`);
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const managed = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!managedRe.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    managed.push({ name: entry.name, full, mtimeMs: st.mtimeMs });
  }
  managed.sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    if (a.name === currentName && b.name !== currentName) return -1;
    if (b.name === currentName && a.name !== currentName) return 1;
    return b.name.localeCompare(a.name);
  });
  const nowMs = Date.now();
  const maxAgeMs = retentionDays * 86_400_000;
  let removed = 0;
  for (let i = 0; i < managed.length; i += 1) {
    const item = managed[i];
    if (item.name === currentName || i === 0) continue;
    if (nowMs - item.mtimeMs <= maxAgeMs) continue;
    try {
      fs.unlinkSync(item.full);
      removed += 1;
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  }
  process.stdout.write(String(removed));
' -- "$MERU_MIND_BACKUP_DIR" "$MERU_MIND_BACKUP_PREFIX" "$backup_name" "$MERU_MIND_RETENTION_DAYS")"

# 12. Print crisp summary with honest 4-surface coverage.
printf 'backup.status: OK\n'
printf 'backup.file: %s\n' "$dest_file"
printf 'backup.size_bytes: %s\n' "$size_bytes"
printf 'backup.sha256: %s\n' "$expected_sha256"
printf 'backup.quick_check: ok\n'
printf 'backup.rotated_count: %s\n' "$rotated_count"
printf 'coverage.database: VERIFIED\n'
printf 'coverage.attachments: METADATA_ONLY (active_count=%s)\n' "$active_attachment_count"
printf 'coverage.legacy_blobs: NOT_CAPTURED\n'
printf 'coverage.drive: NOT_CAPTURED\n'
