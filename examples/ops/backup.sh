#!/usr/bin/env bash
{ set +x +v; } 2>/dev/null || true
set -euo pipefail
umask 077

# Reference online backup script for a local single-machine `meru-mind serve` daemon.
#
# Prerequisites & trust boundaries:
# - Must run on the SAME machine/filesystem as the running `meru-mind serve` daemon:
#   online `admin backup` writes into `$MERU_MIND_HOME/backups/` and does not stream bytes over HTTP.
# - Requires a root-realm human `admin` Bearer token (NOT a normal agent token) stored as a single
#   line in a regular, non-symlink file with exact mode `0600` at `MERU_MIND_TOKEN_FILE`.
# - Reads the token strictly from `MERU_MIND_TOKEN_FILE` (never executes a token command, never
#   dynamically interprets strings, never passes the token in CLI arguments, and never prints it to
#   stdout, stderr, or logs). Passes `MERU_MIND_TOKEN` strictly to the single CLI subprocess.
# - Default mode (`MERU_MIND_BACKUP_FORMAT=sqlite`) covers the SQLite database snapshot ONLY
#   (see honest 4-surface coverage lines on stdout).
# - Full 4-surface mode (`MERU_MIND_BACKUP_FORMAT=bundle-v1`) produces an atomic `.mmb` bundle
#   covering SQLite (`mind.sqlite`), active entry attachments (`attachments/blobs/`), referenced
#   legacy `blobs/`, and tracked `drive/` files, verifies `COMPLETE` + `manifest.json` + a full
#   `admin restore-verify` drill before atomic publish, and rotates managed `*.mmb` bundles.
#
# Environment variables:
#   MERU_MIND_URL                 Daemon base URL (default: http://127.0.0.1:3800)
#   MERU_MIND_HOME                Required. Daemon data directory containing `backups/`.
#   MERU_MIND_TOKEN_FILE          Required. Regular, non-symlink `0600` file with human admin token.
#   MERU_MIND_BACKUP_DIR          Required. Local destination directory for verified snapshots/bundles.
#   MERU_MIND_BACKUP_FORMAT       Optional. `sqlite` (default) or `bundle-v1`.
#   MERU_MIND_CLI                 Optional. CLI executable or `.js` entry (default: meru-mind;
#                                 if ending in `.js`, executed via `${NODE_BIN:-node}`).
#   NODE_BIN                      Optional. Node.js binary for JSON parsing & `.js` CLI (default: node).
#   MERU_MIND_BACKUP_PREFIX       Optional. Filename prefix matching `^[A-Za-z0-9_][A-Za-z0-9._-]*$`
#                                 without `..` (default: mind-auto).
#   MERU_MIND_RETENTION_DAYS      Optional. Non-negative integer days to retain managed snapshots
#                                 (default: 7). Rotates ONLY managed `.sqlite` files (sqlite mode)
#                                 or managed `.mmb` directories (bundle-v1 mode) strictly older than
#                                 `RETENTION_DAYS` and NEVER deletes the just-created or newest backup.
#   MERU_MIND_CLEANUP_SERVER_COPY Optional. Set to `1` to remove `$MERU_MIND_HOME/backups/<entry>`
#                                 after durable atomic publish + fsync succeeds (when distinct from
#                                 destination; default: 0). When `MERU_MIND_BACKUP_DIR` equals
#                                 `$MERU_MIND_HOME/backups`, the script requests a hidden
#                                 `.meru-staging-*` name and removes it ONLY after durable atomic
#                                 publish + parent/ancestor fsync succeeds (`PUBLISHED_DURABLY == 1`).
#   MERU_MIND_OFFSITE_DIR         Optional. Secondary off-disk/mounted destination directory; copies
#                                 and verifies the published backup into this directory atomically.
#   MERU_MIND_OFFSITE_CMD         Optional. Explicit shell command executed after atomic publish
#                                 with `MERU_MIND_PUBLISHED_BACKUP` and `MERU_MIND_BACKUP_FORMAT`
#                                 set (and `MERU_MIND_TOKEN` strictly unset).

unset MERU_MIND_TOKEN

PUBLISHED_DURABLY=0
SERVER_BACKUP_PATH=""
same_dir="0"
tmp_file=""
tmp_dir=""
offsite_tmp=""
resp_file=""
published_dest=""
backup_dir_ancestors_json=""
offsite_dir_ancestors_json=""
child_pid=""

cleanup_server_backup_if_published() {
  local ignore_err="${1:-0}"
  # NEVER delete SERVER_BACKUP_PATH unless durable publication + parent/ancestor fsync succeeded.
  if [[ "${PUBLISHED_DURABLY:-0}" != "1" ]]; then
    return 0
  fi
  if [[ -z "${SERVER_BACKUP_PATH:-}" ]]; then
    return 0
  fi
  if [[ "${same_dir:-0}" != "1" && "${MERU_MIND_CLEANUP_SERVER_COPY:-0}" != "1" ]]; then
    return 0
  fi
  if [[ ! -e "$SERVER_BACKUP_PATH" && ! -L "$SERVER_BACKUP_PATH" ]]; then
    SERVER_BACKUP_PATH=""
    return 0
  fi
  if [[ -n "${published_dest:-}" ]]; then
    if [[ "$SERVER_BACKUP_PATH" == "$published_dest" ]]; then
      SERVER_BACKUP_PATH=""
      return 0
    fi
    if [[ -e "$published_dest" ]]; then
      if ! "$NODE_BIN" -e '
        const fs = require("node:fs");
        process.exit(fs.realpathSync(process.argv[1]) !== fs.realpathSync(process.argv[2]) ? 0 : 1);
      ' -- "$SERVER_BACKUP_PATH" "$published_dest" 2>/dev/null; then
        SERVER_BACKUP_PATH=""
        return 0
      fi
    fi
  fi
  if [[ "$ignore_err" == "1" ]]; then
    rm -rf -- "$SERVER_BACKUP_PATH" || true
  else
    rm -rf -- "$SERVER_BACKUP_PATH"
  fi
  SERVER_BACKUP_PATH=""
}

cleanup() {
  unset MERU_MIND_TOKEN || true
  # Local private scratch artifacts only (never SERVER_BACKUP_PATH).
  if [[ -n "${tmp_file:-}" && ( -e "$tmp_file" || -L "$tmp_file" ) ]]; then
    rm -f -- "$tmp_file" || true
  fi
  if [[ -n "${tmp_dir:-}" && ( -e "$tmp_dir" || -L "$tmp_dir" ) ]]; then
    rm -rf -- "$tmp_dir" || true
  fi
  if [[ -n "${offsite_tmp:-}" && ( -e "$offsite_tmp" || -L "$offsite_tmp" ) ]]; then
    rm -rf -- "$offsite_tmp" || true
  fi
  if [[ -n "${resp_file:-}" && ( -e "$resp_file" || -L "$resp_file" ) ]]; then
    rm -f -- "$resp_file" || true
  fi
  # ONLY delete SERVER_BACKUP_PATH when PUBLISHED_DURABLY == 1 AND (same_dir == 1 OR MERU_MIND_CLEANUP_SERVER_COPY == 1).
  cleanup_server_backup_if_published 1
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

fsync_target_tree() {
  local target="$1"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const target = process.argv[1];
    const openNoFollow = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const fsyncFd = (p, expectDir) => {
      const fd = fs.openSync(p, openNoFollow);
      try {
        const st = fs.fstatSync(fd);
        if (expectDir ? !st.isDirectory() : !st.isFile()) {
          throw new Error(`Unexpected file type during fsync: ${p}`);
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    };
    const walk = (p) => {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to fsync symbolic link: ${p}`);
      }
      if (st.isDirectory()) {
        for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
          walk(path.join(p, entry.name));
        }
        fsyncFd(p, true);
      } else if (st.isFile()) {
        fsyncFd(p, false);
      } else {
        throw new Error(`Unsupported file type during fsync: ${p}`);
      }
    };
    walk(target);
  ' -- "$target"
}

ensure_dir_durable() {
  local target_dir="$1"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const resolved = path.resolve(process.argv[1]);
    const openNoFollow = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const isPermErr = (err) => Boolean(err && (err.code === "EACCES" || err.code === "EPERM"));
    const fsyncDir = (dirPath, noFollow, stopOnPerm) => {
      let fd;
      try {
        fd = fs.openSync(dirPath, noFollow ? openNoFollow : fs.constants.O_RDONLY);
        const st = fs.fstatSync(fd);
        if (!st.isDirectory()) {
          throw new Error(`Expected directory for fsync: ${dirPath}`);
        }
        fs.fsyncSync(fd);
        return true;
      } catch (err) {
        if (stopOnPerm && isPermErr(err)) return false;
        throw err;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    };
    const missingDeepestFirst = [];
    let cur = resolved;
    let nearestExisting = "";
    while (true) {
      const lst = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (lst) {
        const st = lst.isSymbolicLink() ? fs.statSync(cur, { throwIfNoEntry: false }) : lst;
        if (!st || !st.isDirectory()) {
          throw new Error(`Expected directory at ${cur}`);
        }
        nearestExisting = cur;
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) {
        throw new Error(`Filesystem root does not exist for ${resolved}`);
      }
      missingDeepestFirst.push(cur);
      cur = parent;
    }
    const realNearestExisting = fs.realpathSync(nearestExisting);
    const created = missingDeepestFirst.reverse();
    if (created.length > 0) {
      fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    }
    const realTarget = fs.realpathSync(resolved);
    const realCreated = created.map((d) => fs.realpathSync(d));
    const createdSet = new Set(realCreated);
    const allAncestors = [];
    let walk = realTarget;
    while (true) {
      allAncestors.push(walk);
      const p = path.dirname(walk);
      if (p === walk) break;
      walk = p;
    }
    const targetStat = fs.statSync(realTarget);
    if (!targetStat.isDirectory()) {
      throw new Error(`Expected directory at ${realTarget}`);
    }
    const targetDev = targetStat.dev;
    // Strictly mandatory floor on the physical ancestor chain: realTarget, immediate physical parent,
    // and all newly created directories through realNearestExisting.
    let strictEndIdx = Math.min(1, allAncestors.length - 1);
    if (realCreated.length > 0 && realNearestExisting) {
      const nearestIdx = allAncestors.indexOf(realNearestExisting);
      if (nearestIdx > strictEndIdx) {
        strictEndIdx = nearestIdx;
      }
    }
    // Walk upward through EVERY physical same-device ancestor (`st.dev === targetDev` checked
    // at EVERY step `i >= 1`) up to the mount boundary / root `/`, even on retry when all
    // directories already exist. Stop ONLY on EACCES/EPERM strictly above strictEndIdx; NEVER
    // ignore EIO/EROFS/other errors.
    const chain = [realTarget];
    for (let i = 1; i < allAncestors.length; i += 1) {
      const candidate = allAncestors[i];
      const isStrict = i <= strictEndIdx;
      let st;
      try {
        st = fs.statSync(candidate);
      } catch (err) {
        if (!isStrict && isPermErr(err)) break;
        throw err;
      }
      if (st.dev !== targetDev) break;
      chain.push(candidate);
    }
    const effectiveStrictEndIdx = Math.min(strictEndIdx, chain.length - 1);
    for (let i = 0; i < chain.length; i += 1) {
      const d = chain[i];
      const isStrict = i <= effectiveStrictEndIdx;
      if (!fsyncDir(d, createdSet.has(d), !isStrict)) break;
    }
    process.stdout.write(JSON.stringify({ nearestExisting: realNearestExisting, created: realCreated }));
  ' -- "$target_dir"
}

fsync_published_dir_chain() {
  local dir="$1"
  local chain_json="${2:-}"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const realDir = fs.realpathSync(path.resolve(process.argv[1]));
    const rawChain = process.argv[2] || "";
    const openNoFollow = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    const isPermErr = (err) => Boolean(err && (err.code === "EACCES" || err.code === "EPERM"));
    const fsyncDir = (dirPath, noFollow, stopOnPerm) => {
      let fd;
      try {
        fd = fs.openSync(dirPath, noFollow ? openNoFollow : fs.constants.O_RDONLY);
        const st = fs.fstatSync(fd);
        if (!st.isDirectory()) {
          throw new Error(`Expected directory for parent fsync: ${dirPath}`);
        }
        fs.fsyncSync(fd);
        return true;
      } catch (err) {
        if (stopOnPerm && isPermErr(err)) return false;
        throw err;
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    };
    const toReal = (p) => {
      try { return fs.realpathSync(path.resolve(p)); } catch { return path.resolve(p); }
    };
    let created = [];
    let nearestExisting = "";
    if (rawChain) {
      const parsed = JSON.parse(rawChain);
      created = Array.isArray(parsed.created) ? parsed.created.map((p) => toReal(p)) : [];
      nearestExisting =
        typeof parsed.nearestExisting === "string" && parsed.nearestExisting
          ? toReal(parsed.nearestExisting)
          : "";
    }
    const createdSet = new Set(created);
    const allAncestors = [];
    let walk = realDir;
    while (true) {
      allAncestors.push(walk);
      const p = path.dirname(walk);
      if (p === walk) break;
      walk = p;
    }
    const targetStat = fs.statSync(realDir);
    if (!targetStat.isDirectory()) {
      throw new Error(`Expected directory for parent fsync: ${realDir}`);
    }
    const targetDev = targetStat.dev;
    // Strictly mandatory floor on the physical ancestor chain: realDir, immediate physical parent,
    // and all newly created directories through nearestExisting.
    let strictEndIdx = Math.min(1, allAncestors.length - 1);
    if (created.length > 0 && nearestExisting) {
      const nearestIdx = allAncestors.indexOf(nearestExisting);
      if (nearestIdx > strictEndIdx) {
        strictEndIdx = nearestIdx;
      }
    }
    // Walk upward through EVERY physical same-device ancestor (`st.dev === targetDev` checked
    // at EVERY step `i >= 1`) up to the mount boundary / root `/`, even on retry when all
    // directories already exist. Stop ONLY on EACCES/EPERM strictly above strictEndIdx; NEVER
    // ignore EIO/EROFS/other errors.
    const chain = [realDir];
    for (let i = 1; i < allAncestors.length; i += 1) {
      const candidate = allAncestors[i];
      const isStrict = i <= strictEndIdx;
      let st;
      try {
        st = fs.statSync(candidate);
      } catch (err) {
        if (!isStrict && isPermErr(err)) break;
        throw err;
      }
      if (st.dev !== targetDev) break;
      chain.push(candidate);
    }
    const effectiveStrictEndIdx = Math.min(strictEndIdx, chain.length - 1);
    for (let i = 0; i < chain.length; i += 1) {
      const d = chain[i];
      const isStrict = i <= effectiveStrictEndIdx;
      if (!fsyncDir(d, createdSet.has(d), !isStrict)) break;
    }
  ' -- "$dir" "$chain_json"
}

# 1. Validate configuration & required binaries.
MERU_MIND_URL="${MERU_MIND_URL:-http://127.0.0.1:3800}"
MERU_MIND_CLI="${MERU_MIND_CLI:-meru-mind}"
NODE_BIN="${NODE_BIN:-node}"
MERU_MIND_BACKUP_FORMAT="${MERU_MIND_BACKUP_FORMAT:-sqlite}"
MERU_MIND_BACKUP_PREFIX="${MERU_MIND_BACKUP_PREFIX:-mind-auto}"
MERU_MIND_RETENTION_DAYS="${MERU_MIND_RETENTION_DAYS:-7}"
MERU_MIND_CLEANUP_SERVER_COPY="${MERU_MIND_CLEANUP_SERVER_COPY:-0}"
MERU_MIND_OFFSITE_DIR="${MERU_MIND_OFFSITE_DIR:-}"
MERU_MIND_OFFSITE_CMD="${MERU_MIND_OFFSITE_CMD:-}"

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

if [[ "$MERU_MIND_BACKUP_FORMAT" != "sqlite" && "$MERU_MIND_BACKUP_FORMAT" != "bundle-v1" ]]; then
  die "MERU_MIND_BACKUP_FORMAT must be sqlite or bundle-v1 (got: $MERU_MIND_BACKUP_FORMAT)."
fi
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
if [[ "$MERU_MIND_BACKUP_FORMAT" == "sqlite" ]]; then
  if ! command -v sqlite3 >/dev/null 2>&1; then
    die "Required binary not found: sqlite3 (cannot run PRAGMA quick_check integrity verification)."
  fi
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

# 3. Prepare destination directory and unique backup name.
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
backup_dir_ancestors_json="$(ensure_dir_durable "$MERU_MIND_BACKUP_DIR")" || die "Failed to durably create MERU_MIND_BACKUP_DIR: $MERU_MIND_BACKUP_DIR"
chmod -- 700 "$MERU_MIND_BACKUP_DIR"
[[ -d "$MERU_MIND_BACKUP_DIR" ]] || die "MERU_MIND_BACKUP_DIR is not a directory."

if [[ -n "$MERU_MIND_OFFSITE_DIR" ]]; then
  while [[ "$MERU_MIND_OFFSITE_DIR" != "/" && "$MERU_MIND_OFFSITE_DIR" == */ ]]; do
    MERU_MIND_OFFSITE_DIR="${MERU_MIND_OFFSITE_DIR%/}"
  done
  case "$MERU_MIND_OFFSITE_DIR" in
    -*) MERU_MIND_OFFSITE_DIR="./$MERU_MIND_OFFSITE_DIR" ;;
  esac
  [[ ! -L "$MERU_MIND_OFFSITE_DIR" ]] || die "MERU_MIND_OFFSITE_DIR must not be a symlink."
  if [[ -e "$MERU_MIND_OFFSITE_DIR" && ! -d "$MERU_MIND_OFFSITE_DIR" ]]; then
    die "MERU_MIND_OFFSITE_DIR is not a directory."
  fi
fi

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
if [[ "$MERU_MIND_BACKUP_FORMAT" == "bundle-v1" ]]; then
  ext="mmb"
else
  ext="sqlite"
fi
backup_name="${MERU_MIND_BACKUP_PREFIX}-${stamp}-${uniq}.${ext}"
if [[ "$same_dir" == "1" ]]; then
  request_name=".meru-staging-${stamp}-${uniq}.${ext}"
else
  request_name="$backup_name"
fi
if [[ -e "$MERU_MIND_BACKUP_DIR/$backup_name" || -L "$MERU_MIND_BACKUP_DIR/$backup_name" || -e "$MERU_MIND_HOME/backups/$request_name" || -L "$MERU_MIND_HOME/backups/$request_name" ]]; then
  die "Backup target already exists: $backup_name"
fi

# 4. Trigger online backup via CLI.
# Node reads MERU_MIND_TOKEN_FILE directly (with O_NOFOLLOW + fstat 0600) so the token never enters
# a shell variable or xtrace output, and runs interruptibly in the background so INT/TERM cancel promptly.
resp_file="$(mktemp "$MERU_MIND_BACKUP_DIR/.${backup_name}.resp.XXXXXX")"
chmod -- 600 "$resp_file"

run_backup_cli() {
  exec "$NODE_BIN" -e '
    const fs = require("node:fs");
    const { spawn } = require("node:child_process");
    const [tokenFile, url, cliPath, nodeBin, requestName, respPath, format] = process.argv.slice(1);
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
    const subArgs = format === "bundle-v1"
      ? ["admin", "backup", "--bundle", "--name", requestName, "--json"]
      : ["admin", "backup", "--name", requestName, "--json"];
    const args = cliPath.endsWith(".js") ? [cliPath, ...subArgs] : subArgs;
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
  ' -- "$MERU_MIND_TOKEN_FILE" "$MERU_MIND_URL" "$MERU_MIND_CLI" "$NODE_BIN" "$request_name" "$resp_file" "$MERU_MIND_BACKUP_FORMAT"
}

run_restore_verify_cli() {
  local target_bundle="$1"
  local out_file="$2"
  if [[ "$MERU_MIND_CLI" == *.js ]]; then
    exec env -u MERU_MIND_URL -u MERU_MIND_TOKEN "$NODE_BIN" "$MERU_MIND_CLI" admin restore-verify --bundle "$target_bundle" --json > "$out_file"
  else
    exec env -u MERU_MIND_URL -u MERU_MIND_TOKEN "$MERU_MIND_CLI" admin restore-verify --bundle "$target_bundle" --json > "$out_file"
  fi
}

report_verify_complete() {
  local bundle_id="$1"
  local bundle_sha256="$2"
  local verified_at="$3"
  exec "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [tokenFile, baseUrl, bundleId, bundleSha256, verifiedAt] = process.argv.slice(1);
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    let token = "";
    let fd;
    try {
      fd = fs.openSync(tokenFile, flags);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || (st.mode & 0o7777) !== 0o600) {
        process.stderr.write("backup.warning: skipping verify-complete report (token file mode check failed).\n");
        process.exit(0);
      }
      const buf = fs.readFileSync(fd);
      if (buf.includes(0)) process.exit(0);
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
      token = text.replace(/(?:\r\n|\n)$/, "");
      if (!token) process.exit(0);
    } catch {
      process.stderr.write("backup.warning: skipping verify-complete report (unable to read token file).\n");
      process.exit(0);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    const endpoint = `${baseUrl.replace(/\/+$/, "")}/v1/admin/backup/verify-complete`;
    (async () => {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ bundleId, bundleSha256, verifiedAt }),
          signal: AbortSignal.timeout(10_000),
        });
        if (res.status === 404) {
          process.stderr.write(
            "backup.warning: daemon does not support POST /v1/admin/backup/verify-complete (HTTP 404); skipping restore-verify report.\n",
          );
        } else if (!res.ok) {
          process.stderr.write(
            `backup.warning: POST /v1/admin/backup/verify-complete returned HTTP ${res.status}; continuing non-destructively.\n`,
          );
        }
      } catch (err) {
        const msg = err && typeof err === "object" && "message" in err ? String(err.message) : "request failed";
        process.stderr.write(
          `backup.warning: failed to report verify-complete to daemon (${msg}); continuing non-destructively.\n`,
        );
      }
      process.exit(0);
    })();
  ' -- "$MERU_MIND_TOKEN_FILE" "$MERU_MIND_URL" "$bundle_id" "$bundle_sha256" "$verified_at"
}

run_offsite_sync() {
  local published_path="$1"
  local expected_db_sha="$2"
  offsite_dest_printed=""
  offsite_cmd_ran="0"

  if [[ -n "$MERU_MIND_OFFSITE_DIR" ]]; then
    offsite_dir_ancestors_json="$(ensure_dir_durable "$MERU_MIND_OFFSITE_DIR")" || die "Failed to durably create MERU_MIND_OFFSITE_DIR: $MERU_MIND_OFFSITE_DIR"
    chmod -- 700 "$MERU_MIND_OFFSITE_DIR"
    [[ -d "$MERU_MIND_OFFSITE_DIR" ]] || die "MERU_MIND_OFFSITE_DIR is not a directory."
    local offsite_dest="$MERU_MIND_OFFSITE_DIR/$backup_name"
    if [[ -e "$offsite_dest" || -L "$offsite_dest" ]]; then
      die "Offsite destination already exists: $offsite_dest"
    fi

    if [[ "$MERU_MIND_BACKUP_FORMAT" == "bundle-v1" ]]; then
      offsite_tmp="$(mktemp -d "$MERU_MIND_OFFSITE_DIR/.${backup_name}.tmp.XXXXXX")"
      chmod -- 700 "$offsite_tmp"
      if command -v rsync >/dev/null 2>&1; then
        rsync -a -- "$published_path/" "$offsite_tmp/" || die "Offsite rsync copy failed."
      else
        cp -R -- "$published_path/." "$offsite_tmp/" || die "Offsite bundle copy failed."
      fi
      resp_file="$(mktemp "$MERU_MIND_BACKUP_DIR/.${backup_name}.offsite-verify.XXXXXX")"
      chmod -- 600 "$resp_file"
      if ! run_interruptible run_restore_verify_cli "$offsite_tmp" "$resp_file"; then
        die "Offsite bundle restore-verify failed."
      fi
      if ! "$NODE_BIN" -e '
        const fs = require("node:fs");
        const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
        if (!data || data.verified !== true || data.format !== "bundle-v1") process.exit(2);
      ' -- "$resp_file"; then
        die "Offsite bundle restore-verify returned invalid JSON."
      fi
      rm -f -- "$resp_file"
      resp_file=""
      if ! fsync_target_tree "$offsite_tmp"; then
        die "Offsite bundle bottom-up fsync failed."
      fi
      if ! "$NODE_BIN" -e '
        const fs = require("node:fs");
        const [src, dst] = process.argv.slice(1);
        if (fs.lstatSync(dst, { throwIfNoEntry: false })) process.exit(2);
        fs.renameSync(src, dst);
      ' -- "$offsite_tmp" "$offsite_dest"; then
        die "Offsite atomic publish failed: $offsite_dest"
      fi
      offsite_tmp=""
      if ! fsync_published_dir_chain "$MERU_MIND_OFFSITE_DIR" "$offsite_dir_ancestors_json"; then
        die "Offsite parent directory fsync failed: $MERU_MIND_OFFSITE_DIR"
      fi
    else
      offsite_tmp="$(mktemp "$MERU_MIND_OFFSITE_DIR/.${backup_name}.tmp.XXXXXX")"
      cp -- "$published_path" "$offsite_tmp"
      local offsite_sha
      offsite_sha="$(compute_sha256 "$offsite_tmp")"
      [[ "$offsite_sha" == "$expected_db_sha" ]] || die "Offsite SHA-256 mismatch (expected $expected_db_sha, got $offsite_sha)."
      chmod -- 600 "$offsite_tmp"
      if ! fsync_target_tree "$offsite_tmp"; then
        die "Offsite snapshot fsync failed."
      fi
      if ! "$NODE_BIN" -e '
        const fs = require("node:fs");
        const [src, dst] = process.argv.slice(1);
        fs.linkSync(src, dst);
        fs.unlinkSync(src);
      ' -- "$offsite_tmp" "$offsite_dest"; then
        die "Offsite atomic publish failed: $offsite_dest"
      fi
      offsite_tmp=""
      if ! fsync_published_dir_chain "$MERU_MIND_OFFSITE_DIR" "$offsite_dir_ancestors_json"; then
        die "Offsite parent directory fsync failed: $MERU_MIND_OFFSITE_DIR"
      fi
    fi
    offsite_dest_printed="$offsite_dest"
  fi

  if [[ -n "$MERU_MIND_OFFSITE_CMD" ]]; then
    run_offsite_cmd_exec() {
      exec env -u MERU_MIND_TOKEN MERU_MIND_PUBLISHED_BACKUP="$published_path" MERU_MIND_BACKUP_FORMAT="$MERU_MIND_BACKUP_FORMAT" bash -c "$MERU_MIND_OFFSITE_CMD" -- "$published_path"
    }
    if ! run_interruptible run_offsite_cmd_exec; then
      die "MERU_MIND_OFFSITE_CMD failed."
    fi
    offsite_cmd_ran="1"
  fi
}

if ! run_interruptible run_backup_cli; then
  die "Online admin backup command failed."
fi

if [[ "$MERU_MIND_BACKUP_FORMAT" == "bundle-v1" ]]; then
  parsed=""
  if ! parsed="$("$NODE_BIN" -e '
    const fs = require("node:fs");
    const raw = fs.readFileSync(process.argv[2], "utf8");
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      process.stderr.write("backup.error: admin backup --bundle did not return valid JSON.\n");
      process.exit(2);
    }
    const fail = (msg) => {
      process.stderr.write(`backup.error: invalid admin backup --bundle JSON (${msg}).\n`);
      process.exit(3);
    };
    if (!data || typeof data !== "object" || Array.isArray(data)) fail("expected object");
    if (data.backedUp !== true) fail("backedUp !== true");
    if (data.format !== "bundle-v1") fail("format !== bundle-v1");
    const expectedName = process.argv[1];
    if (
      typeof data.bundleName !== "string" ||
      !/^[A-Za-z0-9._-]+\.mmb$/.test(data.bundleName) ||
      data.bundleName.includes("/") ||
      data.bundleName.includes("\\") ||
      data.bundleName.includes("..")
    ) {
      fail("invalid bundleName");
    }
    if (data.bundleName !== expectedName) fail("bundleName does not match requested name");
    if (data.relativePath !== `backups/${data.bundleName}`) fail("relativePath mismatch");
    if (!data.database || typeof data.database !== "object") fail("missing database");
    if (!Number.isSafeInteger(data.database.bytes) || data.database.bytes <= 0) fail("invalid database.bytes");
    if (typeof data.database.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.database.sha256)) fail("invalid database.sha256");
    if (!Number.isSafeInteger(data.activeAttachmentCount) || data.activeAttachmentCount < 0) fail("invalid activeAttachmentCount");
    const cov = data.coverage;
    if (!cov || typeof cov !== "object" || cov.database !== "complete") fail("invalid coverage");
    for (const k of ["attachments", "legacyBlobs", "drive"]) {
      if (cov[k] !== "complete" && cov[k] !== "absent") fail(`invalid coverage.${k}`);
    }
    const legacyCount = Number.isSafeInteger(data.legacyBlobCount) ? data.legacyBlobCount : 0;
    const driveCount = Number.isSafeInteger(data.driveFileCount) ? data.driveFileCount : 0;
    process.stdout.write(
      `${data.bundleName}\n${data.database.bytes}\n${data.database.sha256}\n${data.activeAttachmentCount}\n${cov.legacyBlobs}\n${cov.drive}\n${legacyCount}\n${driveCount}\n`,
    );
  ' -- "$request_name" "$resp_file")"; then
    exit 1
  fi
  rm -f -- "$resp_file"
  resp_file=""

  bundle_name=""
  size_bytes=""
  expected_sha256=""
  active_attachment_count=""
  cov_legacy_blobs=""
  cov_drive=""
  legacy_blob_count=""
  drive_file_count=""
  {
    IFS= read -r bundle_name
    IFS= read -r size_bytes
    IFS= read -r expected_sha256
    IFS= read -r active_attachment_count
    IFS= read -r cov_legacy_blobs
    IFS= read -r cov_drive
    IFS= read -r legacy_blob_count
    IFS= read -r drive_file_count
  } <<< "$parsed"
  unset parsed

  # Record the single server-created backup path immediately when POST /v1/admin/backup returns it.
  SERVER_BACKUP_PATH="$MERU_MIND_HOME/backups/$bundle_name"

  # 5. Verify server-side bundle directory exists, is a real non-symlink dir, and has COMPLETE + manifest.json.
  [[ ! -L "$MERU_MIND_HOME/backups" && -d "$MERU_MIND_HOME/backups" ]] || die "MERU_MIND_HOME/backups must be a real directory, not a symlink."
  [[ -e "$SERVER_BACKUP_PATH" || -L "$SERVER_BACKUP_PATH" ]] || die "Server backup bundle missing at $SERVER_BACKUP_PATH"
  [[ ! -L "$SERVER_BACKUP_PATH" ]] || die "Server backup bundle must not be a symlink: $SERVER_BACKUP_PATH"
  [[ -d "$SERVER_BACKUP_PATH" ]] || die "Server backup bundle is not a directory: $SERVER_BACKUP_PATH"
  [[ ! -L "$SERVER_BACKUP_PATH/COMPLETE" && -f "$SERVER_BACKUP_PATH/COMPLETE" ]] || die "Server backup bundle missing COMPLETE marker."
  [[ ! -L "$SERVER_BACKUP_PATH/manifest.json" && -f "$SERVER_BACKUP_PATH/manifest.json" ]] || die "Server backup bundle missing manifest.json."

  # 6. Copy bundle to a local private staging directory inside MERU_MIND_BACKUP_DIR and verify manifest + database SHA-256.
  tmp_dir="$(mktemp -d "$MERU_MIND_BACKUP_DIR/.${backup_name}.tmp.XXXXXX")"
  chmod -- 700 "$tmp_dir"
  cp -R -- "$SERVER_BACKUP_PATH/." "$tmp_dir/"

  [[ ! -L "$tmp_dir/COMPLETE" && -f "$tmp_dir/COMPLETE" ]] || die "Staged bundle missing COMPLETE marker."
  [[ ! -L "$tmp_dir/manifest.json" && -f "$tmp_dir/manifest.json" ]] || die "Staged bundle missing manifest.json."
  actual_sha256="$(compute_sha256 "$tmp_dir/mind.sqlite")"
  [[ "$actual_sha256" == "$expected_sha256" ]] || die "Bundle mind.sqlite SHA-256 mismatch (expected $expected_sha256, got $actual_sha256)."

  # 7. Run full standalone restore-verify drill on the staged bundle.
  resp_file="$(mktemp "$MERU_MIND_BACKUP_DIR/.${backup_name}.verify.XXXXXX")"
  chmod -- 600 "$resp_file"
  if ! run_interruptible run_restore_verify_cli "$tmp_dir" "$resp_file"; then
    die "admin restore-verify failed for staged bundle."
  fi
  verified_at=""
  if ! verified_at="$("$NODE_BIN" -e '
    const fs = require("node:fs");
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (!data || data.verified !== true || data.format !== "bundle-v1") {
      process.stderr.write("backup.error: restore-verify did not confirm bundle-v1.\n");
      process.exit(2);
    }
    const ts = typeof data.verifiedAt === "string" && data.verifiedAt.trim()
      ? data.verifiedAt.trim()
      : new Date().toISOString();
    process.stdout.write(ts);
  ' -- "$resp_file")"; then
    exit 1
  fi
  rm -f -- "$resp_file"
  resp_file=""

  # 7b. Bottom-up fsync every staged file & directory BEFORE atomic publish, server cleanup, or rotation.
  if ! fsync_target_tree "$tmp_dir"; then
    die "Bottom-up fsync failed for staged bundle."
  fi

  # 8. Atomically publish verified bundle without overwriting any existing entry, then fsync parent/ancestor chain.
  dest_bundle="$MERU_MIND_BACKUP_DIR/$backup_name"
  if ! "$NODE_BIN" -e '
    const fs = require("node:fs");
    const [src, dst] = process.argv.slice(1);
    if (fs.lstatSync(dst, { throwIfNoEntry: false })) process.exit(2);
    fs.renameSync(src, dst);
  ' -- "$tmp_dir" "$dest_bundle"; then
    die "Atomic bundle publish failed (destination may already exist): $dest_bundle"
  fi
  tmp_dir=""
  published_dest="$dest_bundle"
  if ! fsync_published_dir_chain "$MERU_MIND_BACKUP_DIR" "$backup_dir_ancestors_json"; then
    die "Parent directory fsync failed after bundle publish: $MERU_MIND_BACKUP_DIR"
  fi
  PUBLISHED_DURABLY=1

  # 8b. Report verified online restore drill back to daemon (best-effort, non-destructive).
  if [[ -n "${MERU_MIND_URL:-}" && -n "${MERU_MIND_TOKEN_FILE:-}" ]]; then
    run_interruptible report_verify_complete "$backup_name" "$expected_sha256" "$verified_at" || true
  fi

  # 9. Remove SERVER_BACKUP_PATH ONLY after PUBLISHED_DURABLY == 1 AND (same_dir == 1 OR MERU_MIND_CLEANUP_SERVER_COPY == 1).
  cleanup_server_backup_if_published 0

  # 10. Optional off-disk sync (verified before rotating older local bundles).
  run_offsite_sync "$dest_bundle" "$expected_sha256"

  # 11. Rotate older managed `.mmb` bundles ONLY after publish (and offsite sync) succeeded.
  rotated_count="$("$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [dir, prefix, currentName, retentionStr] = process.argv.slice(1);
    const retentionDays = Number(retentionStr);
    const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const managedRe = new RegExp(`^${escaped}-\\d{8}T\\d{6}Z(?:-(?:\\d+|[0-9a-f]{12}))?\\.mmb$`);
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    const managed = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!managedRe.test(entry.name)) continue;
      const full = path.join(dir, entry.name);
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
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
      fs.rmSync(item.full, { recursive: true, force: true });
      removed += 1;
    }
    process.stdout.write(String(removed));
  ' -- "$MERU_MIND_BACKUP_DIR" "$MERU_MIND_BACKUP_PREFIX" "$backup_name" "$MERU_MIND_RETENTION_DAYS")"

  # 12. Print crisp summary with honest 4-surface coverage.
  printf 'backup.status: OK\n'
  printf 'backup.format: bundle-v1\n'
  printf 'backup.bundle: %s\n' "$dest_bundle"
  printf 'backup.size_bytes: %s\n' "$size_bytes"
  printf 'backup.sha256: %s\n' "$expected_sha256"
  printf 'backup.restore_verify: ok\n'
  printf 'backup.rotated_count: %s\n' "$rotated_count"
  printf 'coverage.database: VERIFIED\n'
  printf 'coverage.attachments: VERIFIED (active_count=%s)\n' "$active_attachment_count"
  printf 'coverage.legacy_blobs: VERIFIED (status=%s, count=%s)\n' "$cov_legacy_blobs" "$legacy_blob_count"
  printf 'coverage.drive: VERIFIED (status=%s, count=%s)\n' "$cov_drive" "$drive_file_count"
  if [[ -n "${offsite_dest_printed:-}" ]]; then
    printf 'backup.offsite_dir: %s\n' "$offsite_dest_printed"
    printf 'backup.offsite_status: VERIFIED\n'
  fi
  if [[ "${offsite_cmd_ran:-0}" == "1" ]]; then
    printf 'backup.offsite_cmd_status: OK\n'
  fi
  exit 0
fi

# ---- Default `sqlite` mode (100% backward compatible) ----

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

# Record the single server-created backup path immediately when POST /v1/admin/backup returns it.
SERVER_BACKUP_PATH="$MERU_MIND_HOME/backups/$filename"

# 5. Verify server-side snapshot file exists, is a regular non-symlink, and matches sizeBytes.
[[ ! -L "$MERU_MIND_HOME/backups" && -d "$MERU_MIND_HOME/backups" ]] || die "MERU_MIND_HOME/backups must be a real directory, not a symlink."
[[ -e "$SERVER_BACKUP_PATH" || -L "$SERVER_BACKUP_PATH" ]] || die "Server snapshot missing at $SERVER_BACKUP_PATH"
[[ ! -L "$SERVER_BACKUP_PATH" ]] || die "Server snapshot must not be a symlink: $SERVER_BACKUP_PATH"
[[ -f "$SERVER_BACKUP_PATH" ]] || die "Server snapshot is not a regular file: $SERVER_BACKUP_PATH"

src_size="$(get_file_size "$SERVER_BACKUP_PATH")" || die "Unable to stat server snapshot."
[[ "$src_size" == "$size_bytes" ]] || die "Server snapshot size mismatch (expected $size_bytes, got $src_size)."

# 6. Copy snapshot to a local private staging temp file inside MERU_MIND_BACKUP_DIR and verify size.
tmp_file="$(mktemp "$MERU_MIND_BACKUP_DIR/.${backup_name}.tmp.XXXXXX")"
cp -- "$SERVER_BACKUP_PATH" "$tmp_file"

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

# 9. Fsync staged snapshot, atomically publish (POSIX link + unlink), then fsync parent/ancestor chain.
dest_file="$MERU_MIND_BACKUP_DIR/$backup_name"
chmod -- 600 "$tmp_file"
if ! fsync_target_tree "$tmp_file"; then
  die "Failed to fsync staged SQLite snapshot before publish."
fi
if ! "$NODE_BIN" -e '
  const fs = require("node:fs");
  const [src, dst] = process.argv.slice(1);
  fs.linkSync(src, dst);
  fs.unlinkSync(src);
' -- "$tmp_file" "$dest_file"; then
  die "Atomic publish failed (destination may already exist): $dest_file"
fi
tmp_file=""
published_dest="$dest_file"
if ! fsync_published_dir_chain "$MERU_MIND_BACKUP_DIR" "$backup_dir_ancestors_json"; then
  die "Parent directory fsync failed after SQLite snapshot publish: $MERU_MIND_BACKUP_DIR"
fi
PUBLISHED_DURABLY=1

# 10. Remove SERVER_BACKUP_PATH ONLY after PUBLISHED_DURABLY == 1 AND (same_dir == 1 OR MERU_MIND_CLEANUP_SERVER_COPY == 1).
cleanup_server_backup_if_published 0

# 10b. Optional off-disk sync (verified before rotating older local backups).
run_offsite_sync "$dest_file" "$expected_sha256"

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
if [[ -n "${offsite_dest_printed:-}" ]]; then
  printf 'backup.offsite_dir: %s\n' "$offsite_dest_printed"
  printf 'backup.offsite_status: VERIFIED\n'
fi
if [[ "${offsite_cmd_ran:-0}" == "1" ]]; then
  printf 'backup.offsite_cmd_status: OK\n'
fi
