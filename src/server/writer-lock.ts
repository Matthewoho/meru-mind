import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MindError } from "../types.js";

export const SERVE_LOCK_FILENAME = "mind.serve.lock";

export interface ServeLockInfo {
  pid: number;
  url: string;
  startedAt: string;
  orgId?: string;
  instanceId?: string;
  lockProtocol?: number;
  storeKey?: string;
}

export interface ServeWriterLockHandle {
  readonly lockPath: string;
  readonly info: ServeLockInfo;
  updateInfo(patch: Partial<Pick<ServeLockInfo, "url" | "orgId">>): void;
  release(): void;
}

export interface StoreWriterLeaseHandle {
  readonly lockPath: string;
  readonly info: ServeLockInfo;
  release(): void;
}

interface ActiveStoreLockEntry {
  exclusive: {
    instanceId: string;
    info: ServeLockInfo;
    lockDb: DatabaseSync;
  } | null;
  shared: Map<string, ServeLockInfo>;
  sharedLockDb: DatabaseSync | null;
}

const ACTIVE_STORE_LOCKS = new Map<string, ActiveStoreLockEntry>();
const ACTIVE_IN_PROCESS_LOCK_IDS = new Set<string>();

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    // EPERM means the process exists and belongs to another user
    return code === "EPERM";
  }
}

function isSqliteBusyError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const errcode = (err as { errcode?: unknown }).errcode;
  if (errcode === 5 || errcode === 6) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /database is locked|SQLITE_BUSY/i.test(msg);
}

/**
 * Resolves and validates the writable OS lock control directory (`MERU_MIND_LOCK_DIR`,
 * or a stable user-scoped path under the OS user's home directory independent of `TMPDIR`).
 * Fails closed if the path is a symlink, non-directory, or owned by a different user on POSIX.
 */
export function resolveLockControlDir(): string {
  const custom = process.env.MERU_MIND_LOCK_DIR?.trim();
  let defaultBaseDir: string;
  if (custom) {
    defaultBaseDir = path.resolve(custom);
  } else {
    let userHome = "";
    try {
      userHome = os.userInfo().homedir || "";
    } catch {
      userHome = "";
    }
    if (!userHome) {
      userHome = os.homedir();
    }
    defaultBaseDir = userHome
      ? path.join(userHome, ".cache", "meru-mind", "locks")
      : path.join(
          os.tmpdir(),
          `meru-mind-locks-${typeof process.getuid === "function" ? process.getuid() : "local"}`,
        );
  }
  const controlDir = defaultBaseDir;
  const existing = fs.lstatSync(controlDir, { throwIfNoEntry: false });
  if (!existing) {
    fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  }
  const st = fs.lstatSync(controlDir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new MindError(
      "CONFLICT",
      `Store lock control directory must be a real directory (not a symlink): ${controlDir}`,
      { reason: "invalid_lock_control_dir" },
    );
  }
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new MindError(
      "CONFLICT",
      `Store lock control directory "${controlDir}" is not owned by the current user (uid ${process.getuid()}).`,
      { reason: "invalid_lock_control_dir" },
    );
  }
  if ((st.mode & 0o077) !== 0) {
    try {
      fs.chmodSync(controlDir, 0o700);
    } catch {
      if (typeof process.getuid === "function") {
        throw new MindError(
          "CONFLICT",
          `Store lock control directory "${controlDir}" has unsafe permissions.`,
          { reason: "invalid_lock_control_dir" },
        );
      }
    }
  }
  return controlDir;
}

function resolveStoreLockKey(
  homeDir: string,
  options?: { createDir?: boolean },
): { absHome: string; realHome: string; storeKey: string } | null {
  const absHome = path.resolve(homeDir);
  if (!fs.existsSync(absHome)) {
    if (options?.createDir) {
      fs.mkdirSync(absHome, { recursive: true });
    } else {
      return null;
    }
  }
  const realHome = fs.realpathSync(absHome);
  const st = fs.statSync(realHome);
  const storeKey = crypto
    .createHash("sha256")
    .update(`dev:${String(st.dev)}:ino:${String(st.ino)}`)
    .digest("hex")
    .slice(0, 32);
  return { absHome, realHome, storeKey };
}

/**
 * Ensures `<controlDir>/<storeKey>.lock.sqlite` exists as a stable, never-unlinked
 * regular SQLite anchor file initialized atomically via temp file + `linkSync`.
 */
function ensureControlLockDbFile(controlDir: string, lockDbPath: string): void {
  const existing = fs.lstatSync(lockDbPath, { throwIfNoEntry: false });
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new MindError(
        "CONFLICT",
        `Store lock anchor must be a regular file (not a symlink): ${lockDbPath}`,
        { reason: "invalid_lock_control_file" },
      );
    }
    if (existing.size > 0) {
      return;
    }
    const repairDb = new DatabaseSync(lockDbPath);
    try {
      repairDb.exec(
        "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = DELETE; CREATE TABLE IF NOT EXISTS lock_anchor (id INTEGER PRIMARY KEY);",
      );
    } finally {
      repairDb.close();
    }
    return;
  }

  const tmpPath = path.join(
    controlDir,
    `.init-${process.pid}-${crypto.randomUUID()}.sqlite`,
  );
  try {
    const initDb = new DatabaseSync(tmpPath);
    try {
      initDb.exec(
        "PRAGMA journal_mode = DELETE; CREATE TABLE IF NOT EXISTS lock_anchor (id INTEGER PRIMARY KEY);",
      );
    } finally {
      initDb.close();
    }
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // ignore chmod failures on platforms that disallow it
    }
    try {
      fs.linkSync(tmpPath, lockDbPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw err;
    }
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
  }

  const after = fs.lstatSync(lockDbPath, { throwIfNoEntry: false });
  if (!after || after.isSymbolicLink() || !after.isFile() || after.size <= 0) {
    throw new MindError(
      "CONFLICT",
      `Failed to initialize store lock anchor at ${lockDbPath}`,
      { reason: "invalid_lock_control_file" },
    );
  }
}

function writeFileAtomic(filePath: string, content: string, mode = 0o600): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const tmpPath = path.join(
    dir,
    `.${base}.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  const openFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(tmpPath, openFlags, mode);
  try {
    fs.writeFileSync(fd, content, "utf8");
    try {
      fs.fchmodSync(fd, mode);
    } catch {
      // ignore chmod failures on platforms that disallow it
    }
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function tryWriteMirrorLock(
  mirrorLockPath: string,
  payload: string,
  allowReadOnlyHome: boolean,
): void {
  try {
    writeFileAtomic(mirrorLockPath, payload, 0o600);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (
      allowReadOnlyHome &&
      (code === "EACCES" || code === "EROFS" || code === "EPERM")
    ) {
      return;
    }
    throw err;
  }
}

function readServeLockJsonFile(
  filePath: string,
  options?: { ignoreSelfPid?: boolean; ignoreProtocolV2?: boolean },
): ServeLockInfo | null {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<ServeLockInfo>;
    // Protocol v2 uses the OS-backed lock anchor as the sole authoritative lock check.
    // When the OS anchor is unlocked, a v2 mirror file is either a copied snapshot artifact
    // or a stale leftover whose PID may have been recycled, so never treat it as a lock.
    if (options?.ignoreProtocolV2 && parsed.lockProtocol === 2) {
      return null;
    }
    if (typeof parsed.pid === "number" && typeof parsed.url === "string") {
      // P0 #1: In containers, Node always starts as PID 1. A leftover lock file
      // with pid === process.pid whose instanceId is NOT active in this process
      // is stale from a previous crashed container and must be reclaimed.
      if (
        options?.ignoreSelfPid &&
        parsed.pid === process.pid &&
        !(
          typeof parsed.instanceId === "string" &&
          ACTIVE_IN_PROCESS_LOCK_IDS.has(parsed.instanceId)
        )
      ) {
        return null;
      }
      if (!isProcessAlive(parsed.pid)) {
        return null;
      }
      return {
        pid: parsed.pid,
        url: parsed.url,
        startedAt:
          typeof parsed.startedAt === "string" ? parsed.startedAt : "",
        ...(typeof parsed.orgId === "string" ? { orgId: parsed.orgId } : {}),
        ...(typeof parsed.instanceId === "string"
          ? { instanceId: parsed.instanceId }
          : {}),
        ...(typeof parsed.lockProtocol === "number"
          ? { lockProtocol: parsed.lockProtocol }
          : {}),
        ...(typeof parsed.storeKey === "string"
          ? { storeKey: parsed.storeKey }
          : {}),
      };
    }
  } catch {
    // Unparseable or vanished lock file -> treat as stale
  }
  return null;
}

function readActiveHolderMeta(
  metaPath: string,
  absHome: string,
  fallbackUrl: string,
): ServeLockInfo {
  return (
    readServeLockJsonFile(metaPath) ??
    readServeLockJsonFile(path.join(absHome, SERVE_LOCK_FILENAME)) ?? {
      pid: 0,
      url: fallbackUrl,
      startedAt: "",
    }
  );
}

function removeLockJsonIfOwned(filePath: string, instanceId: string): void {
  try {
    const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile()) return;
    const cur = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(cur) as Partial<ServeLockInfo>;
    if (
      parsed.instanceId === instanceId ||
      (!parsed.instanceId && parsed.pid === process.pid)
    ) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // already removed or read-only mirror
  }
}

function releaseSharedLeaseEntry(storeKey: string, instanceId: string): void {
  const entry = ACTIVE_STORE_LOCKS.get(storeKey);
  if (!entry) return;
  entry.shared.delete(instanceId);
  if (entry.shared.size === 0 && !entry.exclusive) {
    ACTIVE_STORE_LOCKS.delete(storeKey);
    const dbToClose = entry.sharedLockDb;
    entry.sharedLockDb = null;
    if (dbToClose) {
      try {
        dbToClose.exec("ROLLBACK;");
      } catch {
        // ignore rollback failure
      }
      try {
        dbToClose.close();
      } catch {
        // ignore close failure
      }
    }
  }
}

export function readLiveServeLock(
  homeDir: string,
  options?: { ignoreSelfPid?: boolean },
): ServeLockInfo | null {
  const resolvedKey = resolveStoreLockKey(homeDir, { createDir: false });
  if (!resolvedKey) return null;
  const { absHome, storeKey } = resolvedKey;
  const mirrorLockPath = path.join(absHome, SERVE_LOCK_FILENAME);

  // CRITICAL POSIX fcntl invariant: check in-process registry BEFORE ever opening
  // controlLockDbPath so closing a probe fd can never drop locks held in this PID.
  const existingInProc = ACTIVE_STORE_LOCKS.get(storeKey);
  if (existingInProc?.exclusive) {
    return existingInProc.exclusive.info;
  }
  if (existingInProc && existingInProc.shared.size > 0) {
    return readServeLockJsonFile(mirrorLockPath, {
      ...options,
      ignoreProtocolV2: true,
    });
  }

  const controlDir = resolveLockControlDir();
  const controlLockDbPath = path.join(controlDir, `${storeKey}.lock.sqlite`);
  const metaPath = path.join(controlDir, `${storeKey}.meta.json`);

  const anchorStat = fs.lstatSync(controlLockDbPath, { throwIfNoEntry: false });
  if (anchorStat) {
    if (anchorStat.isSymbolicLink() || !anchorStat.isFile()) {
      throw new MindError(
        "CONFLICT",
        `Store lock anchor must be a regular file (not a symlink): ${controlLockDbPath}`,
        { reason: "invalid_lock_control_file" },
      );
    }
    if (anchorStat.size > 0) {
      const probeDb = new DatabaseSync(controlLockDbPath);
      let lockedByExclusive = false;
      try {
        probeDb.exec("PRAGMA busy_timeout = 0; BEGIN DEFERRED;");
        probeDb.prepare("SELECT count(*) FROM lock_anchor").get();
        probeDb.exec("ROLLBACK;");
      } catch (err) {
        if (isSqliteBusyError(err)) {
          lockedByExclusive = true;
        } else {
          throw err;
        }
      } finally {
        try {
          probeDb.close();
        } catch {
          // ignore close failure
        }
      }
      if (lockedByExclusive) {
        return readActiveHolderMeta(
          metaPath,
          absHome,
          "locked://exclusive-writer",
        );
      }
    }
  }

  return readServeLockJsonFile(mirrorLockPath, {
    ...options,
    ignoreProtocolV2: true,
  });
}

/**
 * Throws CONFLICT when a live `meru-mind serve` or offline migration process holds the
 * exclusive writer lock on `homeDir`.
 * Prevents local CLI / stdio MCP processes from opening `mind.sqlite` directly and bypassing Principal auth.
 */
export function assertNoLiveServeLock(homeDir: string): void {
  const live = readLiveServeLock(homeDir);
  if (!live) return;
  const targetUrl = live.url?.trim() || "http://127.0.0.1:3800";
  throw new MindError(
    "CONFLICT",
    `Store "${path.resolve(homeDir)}" is exclusively locked by running meru-mind serve (pid ${live.pid} at ${targetUrl}). Direct local SQLite access is blocked while the server is running; connect over HTTP with MERU_MIND_URL and MERU_MIND_TOKEN.`,
    {
      reason: "serve_lock_active",
      pid: live.pid,
      url: targetUrl,
      try: `MERU_MIND_URL=${targetUrl} MERU_MIND_TOKEN=<token> meru-mind whoami`,
    },
  );
}

/**
 * Acquires the OS-backed single-writer exclusive lock on `homeDir` via a stable,
 * never-unlinked SQLite lock anchor in the writable control directory, mirroring owner
 * metadata atomically to `<controlDir>/<storeKey>.meta.json` and (when writable)
 * `<homeDir>/mind.serve.lock`.
 * Kernel-managed POSIX locks release immediately on crash / SIGKILL with zero stale locks.
 */
export function acquireServeWriterLock(params: {
  homeDir: string;
  url: string;
  orgId?: string;
  allowReadOnlyHome?: boolean;
}): ServeWriterLockHandle {
  const resolvedKey = resolveStoreLockKey(params.homeDir, {
    createDir: !params.allowReadOnlyHome,
  });
  if (!resolvedKey) {
    throw new MindError(
      "NOT_FOUND",
      `Store directory does not exist: ${path.resolve(params.homeDir)}`,
    );
  }
  const { absHome, storeKey } = resolvedKey;

  // CRITICAL POSIX fcntl invariant: check in-process locks BEFORE opening controlLockDbPath.
  const existingInProc = ACTIVE_STORE_LOCKS.get(storeKey);
  if (existingInProc?.exclusive) {
    const live = existingInProc.exclusive.info;
    const targetUrl = live.url?.trim() || "http://127.0.0.1:3800";
    throw new MindError(
      "CONFLICT",
      `Another meru-mind serve instance (pid ${live.pid}) already holds the exclusive writer lock on "${absHome}" (${targetUrl}).`,
      {
        reason: "serve_lock_active",
        pid: live.pid,
        url: targetUrl,
        try: `MERU_MIND_URL=${targetUrl} MERU_MIND_TOKEN=<token> meru-mind whoami`,
      },
    );
  }
  if (existingInProc && existingInProc.shared.size > 0) {
    const firstLease = existingInProc.shared.values().next().value!;
    const targetUrl = firstLease.url?.trim() || "local://engine";
    throw new MindError(
      "CONFLICT",
      `An active local writer engine (pid ${firstLease.pid}, ${targetUrl}) already holds a writer lease on "${absHome}". Close all local engines before acquiring the exclusive writer lock.`,
      {
        reason: "serve_lock_active",
        pid: firstLease.pid,
        url: targetUrl,
      },
    );
  }

  const controlDir = resolveLockControlDir();
  const controlLockDbPath = path.join(controlDir, `${storeKey}.lock.sqlite`);
  const metaPath = path.join(controlDir, `${storeKey}.meta.json`);
  const mirrorLockPath = path.join(absHome, SERVE_LOCK_FILENAME);

  ensureControlLockDbFile(controlDir, controlLockDbPath);

  // Two simultaneous processes calling `BEGIN EXCLUSIVE` with `busy_timeout = 0` can
  // transiently collide during SQLite's SHARED -> RESERVED -> EXCLUSIVE lock upgrade.
  // On transient SQLITE_BUSY (when no live exclusive metadata is published yet), close
  // the handle immediately so zero OS locks are held during backoff, sleep a short random
  // jitter, and retry so strictly one racer wins deterministically.
  const MAX_EXCLUSIVE_ATTEMPTS = 5;
  let lockDb: DatabaseSync | null = null;
  for (let attempt = 0; attempt < MAX_EXCLUSIVE_ATTEMPTS; attempt += 1) {
    const candidateDb = new DatabaseSync(controlLockDbPath);
    try {
      candidateDb.exec(
        "PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;",
      );
      lockDb = candidateDb;
      break;
    } catch (err) {
      try {
        candidateDb.close();
      } catch {
        // ignore close failure
      }
      if (!isSqliteBusyError(err)) {
        throw err;
      }
      // Fail fast immediately if another live exclusive holder already published metadata.
      if (readServeLockJsonFile(metaPath) !== null) {
        break;
      }
      if (attempt + 1 < MAX_EXCLUSIVE_ATTEMPTS) {
        const jitterMs = 5 + crypto.randomInt(25);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, jitterMs);
      }
    }
  }

  if (!lockDb) {
    const live = readActiveHolderMeta(
      metaPath,
      absHome,
      "locked://active-writer",
    );
    const targetUrl = live.url?.trim() || "locked://active-writer";
    throw new MindError(
      "CONFLICT",
      live.pid > 0
        ? `Another meru-mind serve instance (pid ${live.pid}) already holds the exclusive writer lock on "${absHome}" (${targetUrl}).`
        : `Another active local writer or server instance already holds the exclusive writer lock on "${absHome}" (${targetUrl}).`,
      {
        reason: "serve_lock_active",
        pid: live.pid,
        url: targetUrl,
        ...(live.pid > 0
          ? {
              try: `MERU_MIND_URL=${targetUrl} MERU_MIND_TOKEN=<token> meru-mind whoami`,
            }
          : {}),
      },
    );
  }

  let acquired = false;
  try {
    // While holding the OS exclusive lock, still respect any legacy pre-v0.10.0 mind.serve.lock
    // (without lockProtocol: 2) owned by a live non-self PID. Protocol v2 mirrors are ignored
    // here because the OS lock anchor just proved no v2 holder owns this store.
    const legacyLive = readServeLockJsonFile(mirrorLockPath, {
      ignoreSelfPid: true,
      ignoreProtocolV2: true,
    });
    if (legacyLive) {
      const targetUrl = legacyLive.url?.trim() || "http://127.0.0.1:3800";
      throw new MindError(
        "CONFLICT",
        `Another meru-mind serve instance (pid ${legacyLive.pid}) already holds the exclusive writer lock on "${absHome}" (${targetUrl}).`,
        {
          reason: "serve_lock_active",
          pid: legacyLive.pid,
          url: targetUrl,
          try: `MERU_MIND_URL=${targetUrl} MERU_MIND_TOKEN=<token> meru-mind whoami`,
        },
      );
    }

    const instanceId = crypto.randomUUID();
    const info: ServeLockInfo = {
      pid: process.pid,
      url: params.url,
      startedAt: new Date().toISOString(),
      instanceId,
      lockProtocol: 2,
      storeKey,
      ...(params.orgId ? { orgId: params.orgId } : {}),
    };
    const payload = JSON.stringify(info, null, 2) + "\n";

    writeFileAtomic(metaPath, payload, 0o600);
    tryWriteMirrorLock(
      mirrorLockPath,
      payload,
      Boolean(params.allowReadOnlyHome),
    );

    ACTIVE_STORE_LOCKS.set(storeKey, {
      exclusive: { instanceId, info, lockDb },
      shared: new Map(),
      sharedLockDb: null,
    });
    ACTIVE_IN_PROCESS_LOCK_IDS.add(instanceId);
    acquired = true;

    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      removeLockJsonIfOwned(mirrorLockPath, instanceId);
      removeLockJsonIfOwned(metaPath, instanceId);
      ACTIVE_IN_PROCESS_LOCK_IDS.delete(instanceId);
      const curEntry = ACTIVE_STORE_LOCKS.get(storeKey);
      if (curEntry?.exclusive?.instanceId === instanceId) {
        ACTIVE_STORE_LOCKS.delete(storeKey);
      }
      try {
        lockDb.exec("ROLLBACK;");
      } catch {
        // ignore rollback failure
      }
      try {
        lockDb.close();
      } catch {
        // ignore close failure
      }
    };

    const updateInfo = (
      patch: Partial<Pick<ServeLockInfo, "url" | "orgId">>,
    ) => {
      if (released) return;
      if (patch.url !== undefined) info.url = patch.url;
      if (patch.orgId !== undefined) info.orgId = patch.orgId;
      const nextPayload = JSON.stringify(info, null, 2) + "\n";
      writeFileAtomic(metaPath, nextPayload, 0o600);
      tryWriteMirrorLock(
        mirrorLockPath,
        nextPayload,
        Boolean(params.allowReadOnlyHome),
      );
    };

    return { lockPath: mirrorLockPath, info, updateInfo, release };
  } finally {
    if (!acquired) {
      try {
        lockDb.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      try {
        lockDb.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Acquires a lifetime OS-backed SHARED writer lease on `homeDir`.
 * Multiple local engines / CLI helpers may coexist concurrently, while ANY active shared
 * writer lease blocks `acquireServeWriterLock` (both `meru-mind serve` and `migrateV18StoreOffline`),
 * and ANY active exclusive lock blocks acquiring a shared writer lease.
 */
export function acquireStoreWriterLease(params: {
  homeDir: string;
  url: string;
  createDir?: boolean;
}): StoreWriterLeaseHandle {
  const createDir = params.createDir !== false;
  const resolvedKey = resolveStoreLockKey(params.homeDir, { createDir });
  if (!resolvedKey) {
    throw new MindError(
      "NOT_FOUND",
      `Store directory does not exist: ${path.resolve(params.homeDir)}`,
    );
  }
  const { absHome, storeKey } = resolvedKey;
  const mirrorLockPath = path.join(absHome, SERVE_LOCK_FILENAME);

  const throwExclusiveConflict = (live: ServeLockInfo): never => {
    const targetUrl = live.url?.trim() || "http://127.0.0.1:3800";
    throw new MindError(
      "CONFLICT",
      `Store "${absHome}" is exclusively locked by running meru-mind serve (pid ${live.pid} at ${targetUrl}). Direct local SQLite access is blocked while the server is running; connect over HTTP with MERU_MIND_URL and MERU_MIND_TOKEN.`,
      {
        reason: "serve_lock_active",
        pid: live.pid,
        url: targetUrl,
        try: `MERU_MIND_URL=${targetUrl} MERU_MIND_TOKEN=<token> meru-mind whoami`,
      },
    );
  };

  // CRITICAL POSIX fcntl invariant: check in-process locks BEFORE opening controlLockDbPath.
  const existingInProc = ACTIVE_STORE_LOCKS.get(storeKey);
  if (existingInProc?.exclusive) {
    throwExclusiveConflict(existingInProc.exclusive.info);
  }

  const instanceId = crypto.randomUUID();
  const info: ServeLockInfo = {
    pid: process.pid,
    url: params.url,
    startedAt: new Date().toISOString(),
    instanceId,
  };

  const controlDir = resolveLockControlDir();
  const controlLockDbPath = path.join(controlDir, `${storeKey}.lock.sqlite`);
  const metaPath = path.join(controlDir, `${storeKey}.meta.json`);

  if (
    existingInProc &&
    existingInProc.shared.size > 0 &&
    existingInProc.sharedLockDb
  ) {
    const legacyLive = readServeLockJsonFile(mirrorLockPath, {
      ignoreSelfPid: false,
      ignoreProtocolV2: true,
    });
    if (legacyLive) {
      throwExclusiveConflict(legacyLive);
    }
    existingInProc.shared.set(instanceId, info);
    let released = false;
    return {
      lockPath: controlLockDbPath,
      info,
      release() {
        if (released) return;
        released = true;
        releaseSharedLeaseEntry(storeKey, instanceId);
      },
    };
  }

  const legacyLive = readServeLockJsonFile(mirrorLockPath, {
    ignoreSelfPid: false,
    ignoreProtocolV2: true,
  });
  if (legacyLive) {
    throwExclusiveConflict(legacyLive);
  }

  ensureControlLockDbFile(controlDir, controlLockDbPath);
  const sharedLockDb = new DatabaseSync(controlLockDbPath);
  let acquired = false;
  try {
    try {
      sharedLockDb.exec("PRAGMA busy_timeout = 0; BEGIN DEFERRED;");
      sharedLockDb.prepare("SELECT count(*) FROM lock_anchor").get();
    } catch (err) {
      if (isSqliteBusyError(err)) {
        const live = readActiveHolderMeta(
          metaPath,
          absHome,
          "locked://exclusive-writer",
        );
        throwExclusiveConflict(live);
      }
      throw err;
    }

    ACTIVE_STORE_LOCKS.set(storeKey, {
      exclusive: null,
      shared: new Map([[instanceId, info]]),
      sharedLockDb,
    });
    acquired = true;

    let released = false;
    return {
      lockPath: controlLockDbPath,
      info,
      release() {
        if (released) return;
        released = true;
        releaseSharedLeaseEntry(storeKey, instanceId);
      },
    };
  } finally {
    if (!acquired) {
      try {
        sharedLockDb.exec("ROLLBACK;");
      } catch {
        // ignore
      }
      try {
        sharedLockDb.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Non-throwing wrapper around `acquireStoreWriterLease` that returns `null` when an
 * exclusive writer lock is currently active (`CONFLICT` / `serve_lock_active`).
 */
export function tryAcquireStoreWriterLease(params: {
  homeDir: string;
  url: string;
  createDir?: boolean;
}): StoreWriterLeaseHandle | null {
  try {
    return acquireStoreWriterLease(params);
  } catch (err) {
    if (
      err instanceof MindError &&
      err.code === "CONFLICT" &&
      err.details?.reason === "serve_lock_active"
    ) {
      return null;
    }
    throw err;
  }
}
