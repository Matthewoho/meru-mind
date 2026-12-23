import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertSafeAttachmentKey } from "../adapters/attachment-local.js";
import {
  assertSafeIdentifier,
  normalizeSafeRelPath,
} from "../adapters/local-drive.js";
import { CURRENT_SCHEMA_VERSION } from "../adapters/sqlite-db.js";
import type { DbPort } from "../ports.js";
import { MindError } from "../types.js";
import { MERU_MIND_VERSION } from "../version.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const COPY_CHUNK_BYTES = 64 * 1024;

export type BackupBundleFormat = "bundle-v1";
export type BackupBundleSurfaceCoverage = "complete" | "absent";

export interface BackupBundleAttachmentEntry {
  id: string;
  storageKey: string;
  bytes: number;
  sha256: string;
  relativePath: string;
}

export interface BackupBundleLegacyBlobEntry {
  sha256: string;
  bytes: number;
  relativePath: string;
}

export interface BackupBundleDriveEntry {
  realmId: string;
  relPath: string;
  version: number;
  updatedBy: string;
  updatedAt: string;
  bytes: number;
  sha256: string;
  relativePath: string;
}

export interface BackupBundleCoverage {
  database: "complete";
  attachments: BackupBundleSurfaceCoverage;
  legacyBlobs: BackupBundleSurfaceCoverage;
  drive: BackupBundleSurfaceCoverage;
}

export interface BackupBundleManifest {
  format: BackupBundleFormat;
  createdAt: string;
  schemaVersion: number;
  appVersion: string;
  database: {
    bytes: number;
    sha256: string;
  };
  attachments: BackupBundleAttachmentEntry[];
  legacyBlobs: BackupBundleLegacyBlobEntry[];
  drive: BackupBundleDriveEntry[];
  coverage: BackupBundleCoverage;
}

export interface CreateBackupBundleParams {
  db: Pick<DbPort, "vacuumInto" | "getMeta" | "setMeta">;
  homeDir: string;
  destDir: string;
  attachmentsDir?: string;
  appVersion?: string;
}

export interface BackupBundleResult {
  format: BackupBundleFormat;
  bundleDir: string;
  createdAt: string;
  schemaVersion: number;
  appVersion: string;
  database: {
    bytes: number;
    sha256: string;
  };
  activeAttachmentCount: number;
  legacyBlobCount: number;
  driveFileCount: number;
  coverage: BackupBundleCoverage;
  manifest: BackupBundleManifest;
}

export interface RestoreBackupBundleParams {
  bundleDir: string;
  intoDir: string;
}

export interface RestoreBackupBundleResult {
  restored: true;
  format: BackupBundleFormat;
  bundleDir: string;
  bundleId: string;
  bundleSha256: string;
  intoDir: string;
  schemaVersion: number;
  recordCount: number;
  activeAttachmentCount: number;
  legacyBlobCount: number;
  driveFileCount: number;
  clearedPendingUploads: number;
  coverage: BackupBundleCoverage;
}

export interface VerifyBackupBundleParams {
  bundleDir: string;
  recordMetaDb?: Pick<DbPort, "recordRestoreVerification">;
}

export interface VerifyBackupBundleResult {
  verified: true;
  format: BackupBundleFormat;
  bundleDir: string;
  bundleId: string;
  bundleSha256: string;
  verifiedAt: string;
  schemaVersion: number;
  recordCount: number;
  activeAttachmentCount: number;
  legacyBlobCount: number;
  driveFileCount: number;
  clearedPendingUploads: number;
  coverage: BackupBundleCoverage;
}

function tableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare(
      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1`,
    )
    .get(tableName) as { ok: number } | undefined;
  return Boolean(row);
}

function columnExists(
  db: DatabaseSync,
  tableName: string,
  columnName: string,
): boolean {
  const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
    name: string;
  }>;
  return rows.some((r) => String(r.name) === columnName);
}

function assertSnapshotPragmas(
  db: DatabaseSync,
  label: string,
  fullIntegrityCheck = false,
): void {
  if (fullIntegrityCheck) {
    const icRows = db.prepare(`PRAGMA integrity_check;`).all() as Array<{
      integrity_check: string;
    }>;
    if (icRows.length !== 1 || String(icRows[0]?.integrity_check) !== "ok") {
      throw new MindError(
        "CONFLICT",
        `${label} failed PRAGMA integrity_check: ${icRows.map((r) => r.integrity_check).join("; ") || "empty result"}`,
      );
    }
  } else {
    const qcRows = db.prepare(`PRAGMA quick_check;`).all() as Array<{
      quick_check: string;
    }>;
    if (qcRows.length !== 1 || String(qcRows[0]?.quick_check) !== "ok") {
      throw new MindError(
        "CONFLICT",
        `${label} failed PRAGMA quick_check: ${qcRows.map((r) => r.quick_check).join("; ") || "empty result"}`,
      );
    }
  }
  const fkRows = db.prepare(`PRAGMA foreign_key_check;`).all();
  if (fkRows.length > 0) {
    throw new MindError(
      "CONFLICT",
      `${label} failed PRAGMA foreign_key_check (${fkRows.length} violation(s))`,
    );
  }
}

function readSnapshotSchemaVersion(db: DatabaseSync): number {
  if (!tableExists(db, "schema_migrations")) {
    return 0;
  }
  const row = db
    .prepare(`SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations`)
    .get() as { v: number | null } | undefined;
  const v = Number(row?.v ?? 0);
  if (!Number.isSafeInteger(v) || v < 0) {
    throw new MindError(
      "CONFLICT",
      `Invalid schema_migrations version in snapshot: ${String(row?.v)}`,
    );
  }
  return v;
}

function assertSnapshotSchemaCompatible(schemaVersion: number): void {
  if (schemaVersion > CURRENT_SCHEMA_VERSION) {
    throw new MindError(
      "INVALID_INPUT",
      `Database schema version v${schemaVersion} is newer than this meru-mind binary supports (max v${CURRENT_SCHEMA_VERSION}). Upgrade meru-mind or restore a compatible backup.`,
    );
  }
}

function fsyncFileStrict(filePath: string): void {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new MindError(
        "CONFLICT",
        `Expected regular file for fsync at ${filePath}`,
      );
    }
    fs.fsyncSync(fd);
  } catch (err) {
    if (err instanceof MindError) throw err;
    throw new MindError(
      "CONFLICT",
      `Failed to fsync file ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

function isAncestorPermissionError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "EACCES" || code === "EPERM";
}

function fsyncDirStrict(
  dirPath: string,
  noFollow = false,
  options?: { stopOnPermissionError?: boolean },
): boolean {
  const openFlags =
    fs.constants.O_RDONLY | (noFollow ? (fs.constants.O_NOFOLLOW ?? 0) : 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(dirPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isDirectory()) {
      throw new MindError(
        "CONFLICT",
        `Expected directory for fsync at ${dirPath}`,
      );
    }
    fs.fsyncSync(fd);
    return true;
  } catch (err) {
    if (err instanceof MindError) throw err;
    if (options?.stopOnPermissionError && isAncestorPermissionError(err)) {
      return false;
    }
    throw new MindError(
      "CONFLICT",
      `Failed to fsync directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

interface DurableDirChain {
  dirs: string[];
  strictEndIdx: number;
}

function collectDurableDirChain(
  targetDir: string,
  createdDirs: readonly string[],
  durableRoot?: string,
  nearestExisting?: string,
): DurableDirChain {
  const resolvedTarget = path.resolve(targetDir);
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(resolvedTarget);
  } catch (err) {
    throw new MindError(
      "CONFLICT",
      `Failed to resolve physical directory path at ${resolvedTarget}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const allAncestors: string[] = [];
  let cur = realTarget;
  while (true) {
    allAncestors.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) {
      break;
    }
    cur = parent;
  }

  let targetDev: number | bigint;
  try {
    const targetStat = fs.statSync(realTarget);
    if (!targetStat.isDirectory()) {
      throw new MindError("CONFLICT", `Expected directory at ${realTarget}`);
    }
    targetDev = targetStat.dev;
  } catch (err) {
    if (err instanceof MindError) throw err;
    throw new MindError(
      "CONFLICT",
      `Failed to stat directory ${realTarget}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Strictly mandatory durability floor on the physical ancestor chain: at minimum
  // realTarget AND its immediate physical parent, every newly created directory through
  // realNearestExisting, and every directory at or below realDurableRoot (when provided
  // and a physical ancestor). Any stat/open/fsync error up through effectiveStrictEndIdx
  // MUST throw fatally.
  let strictEndIdx = Math.min(1, allAncestors.length - 1);

  if (nearestExisting) {
    try {
      const realNearest = fs.realpathSync(path.resolve(nearestExisting));
      const nearestIdx = allAncestors.indexOf(realNearest);
      if (nearestIdx > strictEndIdx) {
        strictEndIdx = nearestIdx;
      }
    } catch {
      // ignore unresolvable nearestExisting
    }
  } else if (createdDirs.length > 0) {
    let shallowestReal: string;
    try {
      shallowestReal = fs.realpathSync(path.resolve(createdDirs[0]!));
    } catch {
      shallowestReal = path.resolve(createdDirs[0]!);
    }
    const derivedNearest = path.dirname(shallowestReal);
    const nearestIdx = allAncestors.indexOf(derivedNearest);
    if (nearestIdx > strictEndIdx) {
      strictEndIdx = nearestIdx;
    }
  }

  if (durableRoot) {
    try {
      const realRoot = fs.realpathSync(path.resolve(durableRoot));
      const rootIdx = allAncestors.indexOf(realRoot);
      if (rootIdx > strictEndIdx) {
        strictEndIdx = rootIdx;
      }
    } catch {
      // durableRoot does not exist or cannot be resolved
    }
  }

  // On EVERY call (including retries where all dirs already exist), walk upward through
  // EVERY physical ancestor on the same filesystem device (`st.dev === targetDev` checked
  // at EVERY step `i >= 1`) up to the mount boundary / root `/`. Never ignore EIO/EROFS/
  // other errors; stop only on EACCES/EPERM strictly above `strictEndIdx`.
  const dirs: string[] = [realTarget];
  for (let i = 1; i < allAncestors.length; i += 1) {
    const candidate = allAncestors[i]!;
    const isStrict = i <= strictEndIdx;
    let st: fs.Stats;
    try {
      st = fs.statSync(candidate);
    } catch (err) {
      if (!isStrict && isAncestorPermissionError(err)) {
        break;
      }
      throw new MindError(
        "CONFLICT",
        `Failed to stat ancestor directory ${candidate}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (st.dev !== targetDev) {
      break;
    }
    dirs.push(candidate);
  }

  return {
    dirs,
    strictEndIdx: Math.min(strictEndIdx, dirs.length - 1),
  };
}

function fsyncDurableDirChain(
  targetDir: string,
  createdDirs: readonly string[],
  durableRoot?: string,
  nearestExisting?: string,
): void {
  const createdSet = new Set<string>();
  for (const d of createdDirs) {
    try {
      createdSet.add(fs.realpathSync(path.resolve(d)));
    } catch {
      createdSet.add(path.resolve(d));
    }
  }
  const { dirs, strictEndIdx } = collectDurableDirChain(
    targetDir,
    createdDirs,
    durableRoot,
    nearestExisting,
  );
  for (let i = 0; i < dirs.length; i += 1) {
    const dir = dirs[i]!;
    const isStrict = i <= strictEndIdx;
    const synced = fsyncDirStrict(dir, createdSet.has(dir), {
      stopOnPermissionError: !isStrict,
    });
    if (!synced) {
      break;
    }
  }
}

/**
 * Ensures `targetDir` exists and durably fsyncs `realTarget` and its full same-device
 * physical ancestor directory chain bottom-up through `durableRoot` and up to the filesystem
 * mount boundary / root `/` — EVEN ON RETRIES WHEN `targetDir` ALREADY EXISTED.
 * Returns the list of newly created directories (canonical physical paths) ordered from
 * shallowest to deepest.
 */
export function ensureDirDurable(
  targetDir: string,
  mode = 0o700,
  durableRoot?: string,
): string[] {
  const resolved = path.resolve(targetDir);
  const missingDeepestFirst: string[] = [];
  let cur = resolved;
  let nearestExisting = "";

  while (true) {
    const lstat = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (lstat) {
      const stat = lstat.isSymbolicLink()
        ? fs.statSync(cur, { throwIfNoEntry: false })
        : lstat;
      if (!stat || !stat.isDirectory()) {
        throw new MindError("CONFLICT", `Expected directory at ${cur}`);
      }
      nearestExisting = cur;
      break;
    }
    const parent = path.dirname(cur);
    if (parent === cur) {
      throw new MindError(
        "CONFLICT",
        `Filesystem root does not exist while creating directory: ${resolved}`,
      );
    }
    missingDeepestFirst.push(cur);
    cur = parent;
  }

  const realNearestExisting = fs.realpathSync(nearestExisting);
  const createdDirs = [...missingDeepestFirst].reverse();
  if (createdDirs.length > 0) {
    fs.mkdirSync(resolved, { recursive: true, mode });
  }
  const realTarget = fs.realpathSync(resolved);
  const realCreatedDirs = createdDirs.map((d) => fs.realpathSync(d));
  const realDurableRoot =
    durableRoot !== undefined && fs.existsSync(path.resolve(durableRoot))
      ? fs.realpathSync(path.resolve(durableRoot))
      : durableRoot;

  fsyncDurableDirChain(
    realTarget,
    realCreatedDirs,
    realDurableRoot,
    realCreatedDirs.length > 0 ? realNearestExisting : undefined,
  );
  return realCreatedDirs;
}

function fsyncParentChainAfterPublish(
  parentDir: string,
  createdParentDirs: readonly string[],
  durableRoot?: string,
): void {
  fsyncDurableDirChain(parentDir, createdParentDirs, durableRoot);
}

/**
 * Recursively fsyncs every regular file and nested directory bottom-up before
 * fsyncing `rootDir` itself. Refuses symlinks and fails fatally on any fsync error.
 */
export function fsyncTreeBottomUp(rootDir: string): void {
  const rootStat = fs.lstatSync(rootDir, { throwIfNoEntry: false });
  if (!rootStat) {
    throw new MindError(
      "CONFLICT",
      `Directory missing during bottom-up fsync: ${rootDir}`,
    );
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new MindError(
      "CONFLICT",
      `Refusing to fsync non-directory or symbolic link: ${rootDir}`,
    );
  }

  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    const st = fs.lstatSync(fullPath);
    if (st.isSymbolicLink()) {
      throw new MindError(
        "CONFLICT",
        `Refusing to fsync symbolic link inside staged tree: ${fullPath}`,
      );
    }
    if (st.isDirectory()) {
      fsyncTreeBottomUp(fullPath);
    } else if (st.isFile()) {
      fsyncFileStrict(fullPath);
    } else {
      throw new MindError(
        "CONFLICT",
        `Refusing to fsync unsupported file type at ${fullPath}`,
      );
    }
  }
  fsyncDirStrict(rootDir, true);
}

function assertNoSymlinkSegments(rootDir: string, relSegments: string[]): void {
  let cur = rootDir;
  for (const seg of relSegments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid path segment "${seg}" under ${rootDir}`,
      );
    }
    cur = path.join(cur, seg);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) {
      throw new MindError("CONFLICT", `Referenced file or directory is missing: ${cur}`);
    }
    if (st.isSymbolicLink()) {
      throw new MindError("CONFLICT", `Refusing to traverse symbolic link: ${cur}`);
    }
  }
}

function assertDirNotSymlinkIfExists(dirPath: string): void {
  const st = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink()) {
    throw new MindError("CONFLICT", `Refusing to traverse symbolic link directory: ${dirPath}`);
  }
  if (!st.isDirectory()) {
    throw new MindError("CONFLICT", `Expected directory at ${dirPath}`);
  }
}

function hashRegularFileNoFollow(filePath: string): { bytes: number; sha256: string } {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new MindError("CONFLICT", `Refusing to read symbolic link: ${filePath}`);
    }
    if (code === "ENOENT") {
      throw new MindError("CONFLICT", `Referenced file is missing: ${filePath}`);
    }
    throw new MindError(
      "CONFLICT",
      `Failed to open ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new MindError("CONFLICT", `Expected regular file at ${filePath}`);
    }
    const hasher = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let totalBytes = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hasher.update(buf.subarray(0, n));
      totalBytes += n;
    }
    return { bytes: totalBytes, sha256: hasher.digest("hex") };
  } finally {
    fs.closeSync(fd);
  }
}

function readSmallRegularFileUtf8NoFollow(filePath: string, label: string): string {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(filePath, openFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new MindError("INVALID_INPUT", `${label} must not be a symbolic link`);
    }
    if (code === "ENOENT") {
      throw new MindError("INVALID_INPUT", `Missing ${label} in backup bundle`);
    }
    throw new MindError(
      "INVALID_INPUT",
      `Failed to read ${label}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      throw new MindError("INVALID_INPUT", `${label} must be a regular file`);
    }
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function copyRegularFileVerifiedNoFollow(
  srcPath: string,
  destPath: string,
  mode = 0o600,
): { bytes: number; sha256: string } {
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let inFd: number;
  try {
    inFd = fs.openSync(srcPath, readFlags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ELOOP") {
      throw new MindError("CONFLICT", `Refusing to read symbolic link: ${srcPath}`);
    }
    if (code === "ENOENT") {
      throw new MindError("CONFLICT", `Referenced file is missing: ${srcPath}`);
    }
    throw new MindError(
      "CONFLICT",
      `Failed to open ${srcPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });

  let outFd: number | undefined;
  try {
    const st = fs.fstatSync(inFd);
    if (!st.isFile()) {
      throw new MindError("CONFLICT", `Expected regular file at ${srcPath}`);
    }
    const writeFlags =
      fs.constants.O_WRONLY |
      fs.constants.O_CREAT |
      fs.constants.O_EXCL |
      (fs.constants.O_NOFOLLOW ?? 0);
    outFd = fs.openSync(destPath, writeFlags, mode);
    const hasher = crypto.createHash("sha256");
    const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    let totalBytes = 0;
    while (true) {
      const n = fs.readSync(inFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      hasher.update(slice);
      let written = 0;
      while (written < n) {
        written += fs.writeSync(outFd, slice, written, n - written);
      }
      totalBytes += n;
    }
    fs.fsyncSync(outFd);
    try {
      fs.fchmodSync(outFd, mode);
    } catch {
      // ignore chmod failure on platforms that disallow it
    }
    return { bytes: totalBytes, sha256: hasher.digest("hex") };
  } finally {
    fs.closeSync(inFd);
    if (outFd !== undefined) {
      fs.closeSync(outFd);
    }
  }
}

function writeFileExclusiveSynced(filePath: string, content: string, mode = 0o600): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const writeFlags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, writeFlags, mode);
  try {
    const buf = Buffer.from(content, "utf8");
    let written = 0;
    while (written < buf.length) {
      written += fs.writeSync(fd, buf, written, buf.length - written);
    }
    fs.fsyncSync(fd);
    try {
      fs.fchmodSync(fd, mode);
    } catch {
      // ignore chmod failure on platforms that disallow it
    }
  } finally {
    fs.closeSync(fd);
  }
}

interface SnapshotAttachmentRow {
  id: string;
  storageKey: string;
  bytes: number;
  sha256: string;
}

interface SnapshotDriveRow {
  realmId: string;
  relPath: string;
  sha256: string;
  version: number;
  updatedBy: string;
  updatedAt: string;
}

function querySnapshotAttachments(db: DatabaseSync): SnapshotAttachmentRow[] {
  if (!tableExists(db, "entry_blobs")) {
    return [];
  }
  const rows = db
    .prepare(
      `SELECT id, storage_key, bytes, sha256
       FROM entry_blobs
       WHERE redacted_at IS NULL AND purged_at IS NULL
       ORDER BY storage_key ASC`,
    )
    .all() as Array<{
    id: string;
    storage_key: string;
    bytes: number;
    sha256: string;
  }>;
  return rows.map((r) => {
    const id = String(r.id);
    const storageKey = assertSafeAttachmentKey(String(r.storage_key), "storage_key");
    const bytes = Number(r.bytes);
    const sha256 = String(r.sha256).toLowerCase();
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new MindError(
        "CONFLICT",
        `Invalid bytes value for attachment ${id}: ${String(r.bytes)}`,
      );
    }
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new MindError(
        "CONFLICT",
        `Invalid sha256 digest for attachment ${id}: ${String(r.sha256)}`,
      );
    }
    return { id, storageKey, bytes, sha256 };
  });
}

function querySnapshotLegacyBlobDigests(db: DatabaseSync): string[] {
  const digests = new Set<string>();
  if (tableExists(db, "seabed_entries")) {
    const hasRedactedAt = columnExists(db, "seabed_entries", "redacted_at");
    const sql = hasRedactedAt
      ? `SELECT DISTINCT blob_sha256 FROM seabed_entries WHERE blob_sha256 IS NOT NULL AND blob_sha256 != '' AND redacted_at IS NULL`
      : `SELECT DISTINCT blob_sha256 FROM seabed_entries WHERE blob_sha256 IS NOT NULL AND blob_sha256 != ''`;
    const seaRows = db.prepare(sql).all() as Array<{ blob_sha256: string }>;
    for (const r of seaRows) {
      const sha = String(r.blob_sha256).toLowerCase();
      if (!SHA256_HEX_RE.test(sha)) {
        throw new MindError(
          "CONFLICT",
          `Invalid seabed_entries.blob_sha256 digest in snapshot: ${String(r.blob_sha256)}`,
        );
      }
      digests.add(sha);
    }
  }
  if (tableExists(db, "drive_files")) {
    const driveRows = db
      .prepare(
        `SELECT DISTINCT sha256 FROM drive_files WHERE sha256 IS NOT NULL AND sha256 != ''`,
      )
      .all() as Array<{ sha256: string }>;
    for (const r of driveRows) {
      const sha = String(r.sha256).toLowerCase();
      if (!SHA256_HEX_RE.test(sha)) {
        throw new MindError(
          "CONFLICT",
          `Invalid drive_files.sha256 digest in snapshot: ${String(r.sha256)}`,
        );
      }
      digests.add(sha);
    }
  }
  return Array.from(digests).sort();
}

function querySnapshotDriveFiles(db: DatabaseSync): SnapshotDriveRow[] {
  if (!tableExists(db, "drive_files")) {
    return [];
  }
  const rows = db
    .prepare(
      `SELECT realm_id, rel_path, sha256, version, updated_by, updated_at
       FROM drive_files
       ORDER BY realm_id ASC, rel_path ASC`,
    )
    .all() as Array<{
    realm_id: string;
    rel_path: string;
    sha256: string;
    version: number;
    updated_by: string;
    updated_at: string;
  }>;
  return rows.map((r) => {
    const realmId = String(r.realm_id);
    assertSafeIdentifier(realmId, "realm_id");
    const relPath = normalizeSafeRelPath(String(r.rel_path));
    const sha256 = String(r.sha256).toLowerCase();
    const version = Number(r.version);
    if (!SHA256_HEX_RE.test(sha256)) {
      throw new MindError(
        "CONFLICT",
        `Invalid sha256 digest for drive file ${realmId}/${relPath}`,
      );
    }
    if (!Number.isSafeInteger(version) || version < 1) {
      throw new MindError(
        "CONFLICT",
        `Invalid version for drive file ${realmId}/${relPath}: ${String(r.version)}`,
      );
    }
    return {
      realmId,
      relPath,
      sha256,
      version,
      updatedBy: String(r.updated_by),
      updatedAt: String(r.updated_at),
    };
  });
}

function parseAndValidateManifest(rawJson: string): BackupBundleManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new MindError("INVALID_INPUT", "Invalid JSON in backup bundle manifest.json");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MindError("INVALID_INPUT", "Backup bundle manifest.json must be an object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.format !== "bundle-v1") {
    throw new MindError(
      "INVALID_INPUT",
      `Unsupported backup bundle format: ${String(obj.format)}`,
    );
  }
  if (typeof obj.createdAt !== "string" || !obj.createdAt.trim()) {
    throw new MindError("INVALID_INPUT", "Invalid manifest.createdAt");
  }
  if (
    typeof obj.schemaVersion !== "number" ||
    !Number.isSafeInteger(obj.schemaVersion) ||
    obj.schemaVersion < 0
  ) {
    throw new MindError("INVALID_INPUT", "Invalid manifest.schemaVersion");
  }
  if (typeof obj.appVersion !== "string" || !obj.appVersion.trim()) {
    throw new MindError("INVALID_INPUT", "Invalid manifest.appVersion");
  }

  const databaseRaw = obj.database;
  if (!databaseRaw || typeof databaseRaw !== "object" || Array.isArray(databaseRaw)) {
    throw new MindError("INVALID_INPUT", "Invalid manifest.database");
  }
  const dbRec = databaseRaw as Record<string, unknown>;
  if (
    typeof dbRec.bytes !== "number" ||
    !Number.isSafeInteger(dbRec.bytes) ||
    dbRec.bytes <= 0 ||
    typeof dbRec.sha256 !== "string" ||
    !SHA256_HEX_RE.test(dbRec.sha256)
  ) {
    throw new MindError("INVALID_INPUT", "Invalid manifest.database bytes or sha256");
  }

  if (
    !Array.isArray(obj.attachments) ||
    !Array.isArray(obj.legacyBlobs) ||
    !Array.isArray(obj.drive)
  ) {
    throw new MindError(
      "INVALID_INPUT",
      "manifest.attachments, manifest.legacyBlobs, and manifest.drive must be arrays",
    );
  }

  const seenAttKeys = new Set<string>();
  const seenAttIds = new Set<string>();
  const attachments: BackupBundleAttachmentEntry[] = obj.attachments.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MindError("INVALID_INPUT", `Invalid manifest.attachments[${idx}]`);
    }
    const r = item as Record<string, unknown>;
    if (typeof r.id !== "string" || !r.id.trim()) {
      throw new MindError("INVALID_INPUT", `Invalid manifest.attachments[${idx}].id`);
    }
    const storageKey = assertSafeAttachmentKey(
      typeof r.storageKey === "string" ? r.storageKey : "",
      `manifest.attachments[${idx}].storageKey`,
    );
    if (
      typeof r.bytes !== "number" ||
      !Number.isSafeInteger(r.bytes) ||
      r.bytes < 0 ||
      typeof r.sha256 !== "string" ||
      !SHA256_HEX_RE.test(r.sha256)
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid bytes or sha256 in manifest.attachments[${idx}]`,
      );
    }
    const expectedRel = `attachments/blobs/${storageKey}`;
    if (r.relativePath !== expectedRel) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid relativePath in manifest.attachments[${idx}]: expected "${expectedRel}"`,
      );
    }
    if (seenAttKeys.has(storageKey) || seenAttIds.has(r.id)) {
      throw new MindError(
        "INVALID_INPUT",
        `Duplicate attachment entry in manifest: ${storageKey}`,
      );
    }
    seenAttKeys.add(storageKey);
    seenAttIds.add(r.id);
    return {
      id: r.id,
      storageKey,
      bytes: r.bytes,
      sha256: r.sha256,
      relativePath: expectedRel,
    };
  });

  const seenLegacy = new Set<string>();
  const legacyBlobs: BackupBundleLegacyBlobEntry[] = obj.legacyBlobs.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MindError("INVALID_INPUT", `Invalid manifest.legacyBlobs[${idx}]`);
    }
    const r = item as Record<string, unknown>;
    if (
      typeof r.sha256 !== "string" ||
      !SHA256_HEX_RE.test(r.sha256) ||
      typeof r.bytes !== "number" ||
      !Number.isSafeInteger(r.bytes) ||
      r.bytes < 0
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid sha256 or bytes in manifest.legacyBlobs[${idx}]`,
      );
    }
    const expectedRel = `blobs/${r.sha256.slice(0, 2)}/${r.sha256}`;
    if (r.relativePath !== expectedRel) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid relativePath in manifest.legacyBlobs[${idx}]: expected "${expectedRel}"`,
      );
    }
    if (seenLegacy.has(r.sha256)) {
      throw new MindError(
        "INVALID_INPUT",
        `Duplicate legacy blob in manifest: ${r.sha256}`,
      );
    }
    seenLegacy.add(r.sha256);
    return {
      sha256: r.sha256,
      bytes: r.bytes,
      relativePath: expectedRel,
    };
  });

  const seenDrive = new Set<string>();
  const drive: BackupBundleDriveEntry[] = obj.drive.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MindError("INVALID_INPUT", `Invalid manifest.drive[${idx}]`);
    }
    const r = item as Record<string, unknown>;
    const realmId = typeof r.realmId === "string" ? r.realmId : "";
    assertSafeIdentifier(realmId, `manifest.drive[${idx}].realmId`);
    const rawRelPath = typeof r.relPath === "string" ? r.relPath : "";
    const normalizedRel = normalizeSafeRelPath(rawRelPath);
    if (normalizedRel !== rawRelPath) {
      throw new MindError(
        "INVALID_INPUT",
        `Non-canonical relPath in manifest.drive[${idx}]: "${rawRelPath}"`,
      );
    }
    if (
      typeof r.version !== "number" ||
      !Number.isSafeInteger(r.version) ||
      r.version < 1 ||
      typeof r.updatedBy !== "string" ||
      typeof r.updatedAt !== "string" ||
      typeof r.bytes !== "number" ||
      !Number.isSafeInteger(r.bytes) ||
      r.bytes < 0 ||
      typeof r.sha256 !== "string" ||
      !SHA256_HEX_RE.test(r.sha256)
    ) {
      throw new MindError("INVALID_INPUT", `Invalid fields in manifest.drive[${idx}]`);
    }
    const expectedRel = `drive/realms/${realmId}/${normalizedRel}`;
    if (r.relativePath !== expectedRel) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid relativePath in manifest.drive[${idx}]: expected "${expectedRel}"`,
      );
    }
    const key = `${realmId}\0${normalizedRel}`;
    if (seenDrive.has(key)) {
      throw new MindError(
        "INVALID_INPUT",
        `Duplicate drive entry in manifest: ${realmId}/${normalizedRel}`,
      );
    }
    seenDrive.add(key);
    return {
      realmId,
      relPath: normalizedRel,
      version: r.version,
      updatedBy: r.updatedBy,
      updatedAt: r.updatedAt,
      bytes: r.bytes,
      sha256: r.sha256,
      relativePath: expectedRel,
    };
  });

  const covRaw = obj.coverage;
  if (!covRaw || typeof covRaw !== "object" || Array.isArray(covRaw)) {
    throw new MindError("INVALID_INPUT", "Invalid manifest.coverage");
  }
  const cov = covRaw as Record<string, unknown>;
  const expectedAttCov: BackupBundleSurfaceCoverage =
    attachments.length > 0 ? "complete" : "absent";
  const expectedBlobCov: BackupBundleSurfaceCoverage =
    legacyBlobs.length > 0 ? "complete" : "absent";
  const expectedDriveCov: BackupBundleSurfaceCoverage =
    drive.length > 0 ? "complete" : "absent";
  if (
    cov.database !== "complete" ||
    cov.attachments !== expectedAttCov ||
    cov.legacyBlobs !== expectedBlobCov ||
    cov.drive !== expectedDriveCov
  ) {
    throw new MindError(
      "INVALID_INPUT",
      "manifest.coverage does not match manifest entries",
    );
  }

  return {
    format: "bundle-v1",
    createdAt: obj.createdAt,
    schemaVersion: obj.schemaVersion,
    appVersion: obj.appVersion,
    database: {
      bytes: dbRec.bytes,
      sha256: dbRec.sha256,
    },
    attachments,
    legacyBlobs,
    drive,
    coverage: {
      database: "complete",
      attachments: expectedAttCov,
      legacyBlobs: expectedBlobCov,
      drive: expectedDriveCov,
    },
  };
}

/**
 * Creates a self-contained, verified 4-surface atomic backup bundle (`bundle-v1`) covering:
 * 1. SQLite snapshot (`mind.sqlite` via `VACUUM INTO` + `PRAGMA quick_check` + `foreign_key_check`)
 * 2. Active immutable entry attachments (`attachments/blobs/<storage_key>`) verified 1:1 against snapshot
 * 3. Referenced legacy content-addressed blobs (`blobs/<p>/<sha256>`)
 * 4. Tracked drive files (`drive/realms/<realmId>/<relPath>`)
 *
 * Publishes atomically via staging directory rename after writing `manifest.json` and `COMPLETE`.
 * Never overwrites an existing `destDir` and fails closed with zero partial artifacts on any mismatch.
 */
export function createBackupBundle(
  params: CreateBackupBundleParams,
): BackupBundleResult {
  const resolvedHomeDir = path.resolve(params.homeDir);
  const resolvedDestDir = path.resolve(params.destDir);
  const resolvedAttachmentsDir = path.resolve(
    params.attachmentsDir ?? path.join(resolvedHomeDir, "attachments", "blobs"),
  );
  const appVersion = params.appVersion?.trim() || MERU_MIND_VERSION;

  if (fs.lstatSync(resolvedDestDir, { throwIfNoEntry: false })) {
    throw new MindError(
      "CONFLICT",
      `Backup bundle destination already exists: ${resolvedDestDir}`,
    );
  }

  const parentDir = path.dirname(resolvedDestDir);
  const createdParentDirs = ensureDirDurable(parentDir, 0o700, resolvedHomeDir);

  const stagingDir = path.join(
    parentDir,
    `.meru-bundle-staging-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
  );
  fs.mkdirSync(stagingDir, { mode: 0o700 });

  let published = false;
  try {
    const snapPath = path.join(stagingDir, "mind.sqlite");
    params.db.vacuumInto(snapPath);
    try {
      fs.chmodSync(snapPath, 0o600);
    } catch {
      // ignore chmod failure
    }
    fsyncFileStrict(snapPath);

    const databaseInfo = hashRegularFileNoFollow(snapPath);
    const createdAt = new Date().toISOString();

    let schemaVersion = 0;
    const attachments: BackupBundleAttachmentEntry[] = [];
    const legacyBlobs: BackupBundleLegacyBlobEntry[] = [];
    const drive: BackupBundleDriveEntry[] = [];

    const snapDb = new DatabaseSync(snapPath, { readOnly: true });
    try {
      assertSnapshotPragmas(snapDb, "Backup SQLite snapshot");
      schemaVersion = readSnapshotSchemaVersion(snapDb);

      // Surface 2: active non-redacted, non-purged entry attachments
      const snapAttachments = querySnapshotAttachments(snapDb);
      if (snapAttachments.length > 0) {
        assertDirNotSymlinkIfExists(resolvedAttachmentsDir);
      }
      for (const row of snapAttachments) {
        const srcAttPath = path.join(resolvedAttachmentsDir, row.storageKey);
        if (path.dirname(srcAttPath) !== resolvedAttachmentsDir) {
          throw new MindError(
            "CONFLICT",
            `Invalid attachment storage_key path: ${row.storageKey}`,
          );
        }
        const relPath = `attachments/blobs/${row.storageKey}`;
        const destAttPath = path.join(stagingDir, "attachments", "blobs", row.storageKey);
        const copied = copyRegularFileVerifiedNoFollow(srcAttPath, destAttPath, 0o600);
        if (copied.bytes !== row.bytes || copied.sha256 !== row.sha256) {
          throw new MindError(
            "CONFLICT",
            `Attachment ${row.id} (${row.storageKey}) integrity mismatch during backup: expected ${row.bytes}B/${row.sha256}, got ${copied.bytes}B/${copied.sha256}`,
          );
        }
        attachments.push({
          id: row.id,
          storageKey: row.storageKey,
          bytes: copied.bytes,
          sha256: copied.sha256,
          relativePath: relPath,
        });
      }

      // Surface 3: referenced legacy blobs (`seabed_entries.blob_sha256` + `drive_files.sha256`)
      const legacyDigests = querySnapshotLegacyBlobDigests(snapDb);
      if (legacyDigests.length > 0) {
        const blobsRoot = path.join(resolvedHomeDir, "blobs");
        assertDirNotSymlinkIfExists(blobsRoot);
        for (const digest of legacyDigests) {
          const prefix = digest.slice(0, 2);
          assertNoSymlinkSegments(blobsRoot, [prefix, digest]);
          const srcBlobPath = path.join(blobsRoot, prefix, digest);
          const relPath = `blobs/${prefix}/${digest}`;
          const destBlobPath = path.join(stagingDir, "blobs", prefix, digest);
          const copied = copyRegularFileVerifiedNoFollow(srcBlobPath, destBlobPath, 0o600);
          if (copied.sha256 !== digest) {
            throw new MindError(
              "CONFLICT",
              `Legacy blob ${digest} integrity mismatch during backup: got ${copied.sha256}`,
            );
          }
          legacyBlobs.push({
            sha256: digest,
            bytes: copied.bytes,
            relativePath: relPath,
          });
        }
      }

      // Surface 4: tracked drive files (`drive_files`)
      const driveRows = querySnapshotDriveFiles(snapDb);
      if (driveRows.length > 0) {
        const driveRoot = path.join(resolvedHomeDir, "drive");
        const driveRealmsRoot = path.join(driveRoot, "realms");
        assertDirNotSymlinkIfExists(driveRoot);
        assertDirNotSymlinkIfExists(driveRealmsRoot);
        for (const row of driveRows) {
          const relSegments = [row.realmId, ...row.relPath.split("/")];
          assertNoSymlinkSegments(driveRealmsRoot, relSegments);
          const srcDrivePath = path.join(driveRealmsRoot, ...relSegments);
          const relPath = `drive/realms/${row.realmId}/${row.relPath}`;
          const destDrivePath = path.join(stagingDir, "drive", "realms", ...relSegments);
          const copied = copyRegularFileVerifiedNoFollow(srcDrivePath, destDrivePath, 0o600);
          if (copied.sha256 !== row.sha256) {
            throw new MindError(
              "CONFLICT",
              `Drive file ${row.realmId}/${row.relPath} integrity mismatch during backup: expected ${row.sha256}, got ${copied.sha256}`,
            );
          }
          drive.push({
            realmId: row.realmId,
            relPath: row.relPath,
            version: row.version,
            updatedBy: row.updatedBy,
            updatedAt: row.updatedAt,
            bytes: copied.bytes,
            sha256: copied.sha256,
            relativePath: relPath,
          });
        }
      }
    } finally {
      snapDb.close();
    }

    const coverage: BackupBundleCoverage = {
      database: "complete",
      attachments: attachments.length > 0 ? "complete" : "absent",
      legacyBlobs: legacyBlobs.length > 0 ? "complete" : "absent",
      drive: drive.length > 0 ? "complete" : "absent",
    };

    const manifest: BackupBundleManifest = {
      format: "bundle-v1",
      createdAt,
      schemaVersion,
      appVersion,
      database: databaseInfo,
      attachments,
      legacyBlobs,
      drive,
      coverage,
    };

    writeFileExclusiveSynced(
      path.join(stagingDir, "manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      0o600,
    );
    writeFileExclusiveSynced(path.join(stagingDir, "COMPLETE"), "ok\n", 0o600);

    // Strict bottom-up fsync of every staged file and nested directory prior to atomic publish
    fsyncTreeBottomUp(stagingDir);

    if (fs.lstatSync(resolvedDestDir, { throwIfNoEntry: false })) {
      throw new MindError(
        "CONFLICT",
        `Backup bundle destination already exists: ${resolvedDestDir}`,
      );
    }

    try {
      fs.renameSync(stagingDir, resolvedDestDir);
    } catch (err) {
      throw new MindError(
        "CONFLICT",
        `Atomic backup bundle publish to ${resolvedDestDir} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    published = true;
    fsyncParentChainAfterPublish(parentDir, createdParentDirs, resolvedHomeDir);

    params.db.setMeta("last_backup_at", createdAt);
    params.db.setMeta("last_backup_format", "bundle-v1");

    return {
      format: "bundle-v1",
      bundleDir: resolvedDestDir,
      createdAt,
      schemaVersion,
      appVersion,
      database: databaseInfo,
      activeAttachmentCount: attachments.length,
      legacyBlobCount: legacyBlobs.length,
      driveFileCount: drive.length,
      coverage,
      manifest,
    };
  } finally {
    if (!published) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore staging cleanup failure
      }
    }
  }
}

/**
 * Validates a `bundle-v1` backup bundle end-to-end (COMPLETE marker, manifest, SQLite integrity,
 * 1:1 exact match between snapshot tables and manifest, and byte/SHA-256 verification of every
 * archived file), then restores it cleanly into a new or empty `intoDir`.
 */
export function restoreBackupBundle(
  params: RestoreBackupBundleParams,
): RestoreBackupBundleResult {
  const resolvedBundleDir = path.resolve(params.bundleDir);
  const resolvedIntoDir = path.resolve(params.intoDir);

  if (resolvedBundleDir === resolvedIntoDir) {
    throw new MindError(
      "CONFLICT",
      "Restore destination directory cannot be the same as the backup bundle directory",
    );
  }

  // 1. Validate bundle directory itself (must exist, be a real non-symlink directory)
  const bundleStat = fs.lstatSync(resolvedBundleDir, { throwIfNoEntry: false });
  if (!bundleStat) {
    throw new MindError(
      "NOT_FOUND",
      `Backup bundle directory does not exist: ${resolvedBundleDir}`,
    );
  }
  if (bundleStat.isSymbolicLink() || !bundleStat.isDirectory()) {
    throw new MindError(
      "INVALID_INPUT",
      `Backup bundle path must be a real directory (not a symlink): ${resolvedBundleDir}`,
    );
  }

  // 2. Validate COMPLETE marker & manifest.json
  const completeText = readSmallRegularFileUtf8NoFollow(
    path.join(resolvedBundleDir, "COMPLETE"),
    "COMPLETE marker",
  );
  if (completeText.trim() !== "ok") {
    throw new MindError(
      "INVALID_INPUT",
      "Backup bundle COMPLETE marker is invalid",
    );
  }
  const manifestRaw = readSmallRegularFileUtf8NoFollow(
    path.join(resolvedBundleDir, "manifest.json"),
    "manifest.json",
  );
  const manifest = parseAndValidateManifest(manifestRaw);
  assertSnapshotSchemaCompatible(manifest.schemaVersion);

  // 3. Advisory early pre-check of intoDir (atomicity is enforced at publish time via sibling staging + single-syscall renameSync)
  const intoStat = fs.lstatSync(resolvedIntoDir, { throwIfNoEntry: false });
  if (intoStat) {
    if (intoStat.isSymbolicLink() || !intoStat.isDirectory()) {
      throw new MindError(
        "CONFLICT",
        `Restore destination exists and is not an empty directory: ${resolvedIntoDir}`,
      );
    }
    const existingEntries = fs.readdirSync(resolvedIntoDir);
    if (existingEntries.length > 0) {
      throw new MindError(
        "CONFLICT",
        `Restore destination directory is not empty: ${resolvedIntoDir}`,
      );
    }
  }

  // 4. Verify bundle mind.sqlite bytes, SHA-256, PRAGMAs, schema compatibility, and 1:1 match with manifest
  const bundleDbPath = path.join(resolvedBundleDir, "mind.sqlite");
  const actualDbHash = hashRegularFileNoFollow(bundleDbPath);
  if (
    actualDbHash.bytes !== manifest.database.bytes ||
    actualDbHash.sha256 !== manifest.database.sha256
  ) {
    throw new MindError(
      "CONFLICT",
      `Backup bundle mind.sqlite integrity mismatch: expected ${manifest.database.bytes}B/${manifest.database.sha256}, got ${actualDbHash.bytes}B/${actualDbHash.sha256}`,
    );
  }

  const snapDb = new DatabaseSync(bundleDbPath, { readOnly: true });
  try {
    assertSnapshotPragmas(snapDb, "Bundle mind.sqlite", true);
    const snapSchemaVersion = readSnapshotSchemaVersion(snapDb);
    assertSnapshotSchemaCompatible(snapSchemaVersion);
    if (snapSchemaVersion !== manifest.schemaVersion) {
      throw new MindError(
        "CONFLICT",
        `Manifest schemaVersion (v${manifest.schemaVersion}) does not match mind.sqlite (v${snapSchemaVersion})`,
      );
    }

    // 1:1 exact match: snapshot active entry_blobs vs manifest.attachments
    const snapAttachments = querySnapshotAttachments(snapDb);
    const manifestAttByKey = new Map(
      manifest.attachments.map((a) => [a.storageKey, a]),
    );
    if (snapAttachments.length !== manifest.attachments.length) {
      throw new MindError(
        "CONFLICT",
        `Snapshot active attachment count (${snapAttachments.length}) does not match manifest (${manifest.attachments.length})`,
      );
    }
    for (const row of snapAttachments) {
      const m = manifestAttByKey.get(row.storageKey);
      if (!m || m.id !== row.id || m.bytes !== row.bytes || m.sha256 !== row.sha256) {
        throw new MindError(
          "CONFLICT",
          `Manifest attachment mismatch for storage_key "${row.storageKey}"`,
        );
      }
    }

    // 1:1 exact match: snapshot legacy blobs vs manifest.legacyBlobs
    const snapLegacyDigests = querySnapshotLegacyBlobDigests(snapDb);
    const manifestLegacySet = new Set(manifest.legacyBlobs.map((b) => b.sha256));
    if (snapLegacyDigests.length !== manifest.legacyBlobs.length) {
      throw new MindError(
        "CONFLICT",
        `Snapshot legacy blob count (${snapLegacyDigests.length}) does not match manifest (${manifest.legacyBlobs.length})`,
      );
    }
    for (const sha of snapLegacyDigests) {
      if (!manifestLegacySet.has(sha)) {
        throw new MindError(
          "CONFLICT",
          `Snapshot legacy blob ${sha} missing from manifest`,
        );
      }
    }

    // 1:1 exact match: snapshot drive_files vs manifest.drive
    const snapDrive = querySnapshotDriveFiles(snapDb);
    const manifestDriveByKey = new Map(
      manifest.drive.map((d) => [`${d.realmId}\0${d.relPath}`, d]),
    );
    if (snapDrive.length !== manifest.drive.length) {
      throw new MindError(
        "CONFLICT",
        `Snapshot drive file count (${snapDrive.length}) does not match manifest (${manifest.drive.length})`,
      );
    }
    for (const row of snapDrive) {
      const m = manifestDriveByKey.get(`${row.realmId}\0${row.relPath}`);
      if (
        !m ||
        m.sha256 !== row.sha256 ||
        m.version !== row.version ||
        m.updatedBy !== row.updatedBy ||
        m.updatedAt !== row.updatedAt
      ) {
        throw new MindError(
          "CONFLICT",
          `Manifest drive file mismatch for "${row.realmId}/${row.relPath}"`,
        );
      }
    }
  } finally {
    snapDb.close();
  }

  // 5. Verify EVERY archived payload file in bundleDir BEFORE touching intoDir
  if (manifest.attachments.length > 0) {
    assertNoSymlinkSegments(resolvedBundleDir, ["attachments", "blobs"]);
    for (const att of manifest.attachments) {
      assertNoSymlinkSegments(resolvedBundleDir, ["attachments", "blobs", att.storageKey]);
      const fullPath = path.join(resolvedBundleDir, "attachments", "blobs", att.storageKey);
      const checked = hashRegularFileNoFollow(fullPath);
      if (checked.bytes !== att.bytes || checked.sha256 !== att.sha256) {
        throw new MindError(
          "CONFLICT",
          `Bundle attachment ${att.id} (${att.storageKey}) failed integrity check: expected ${att.bytes}B/${att.sha256}, got ${checked.bytes}B/${checked.sha256}`,
        );
      }
    }
  }

  if (manifest.legacyBlobs.length > 0) {
    assertNoSymlinkSegments(resolvedBundleDir, ["blobs"]);
    for (const blob of manifest.legacyBlobs) {
      const prefix = blob.sha256.slice(0, 2);
      assertNoSymlinkSegments(resolvedBundleDir, ["blobs", prefix, blob.sha256]);
      const fullPath = path.join(resolvedBundleDir, "blobs", prefix, blob.sha256);
      const checked = hashRegularFileNoFollow(fullPath);
      if (checked.bytes !== blob.bytes || checked.sha256 !== blob.sha256) {
        throw new MindError(
          "CONFLICT",
          `Bundle legacy blob ${blob.sha256} failed integrity check: expected ${blob.bytes}B/${blob.sha256}, got ${checked.bytes}B/${checked.sha256}`,
        );
      }
    }
  }

  if (manifest.drive.length > 0) {
    assertNoSymlinkSegments(resolvedBundleDir, ["drive", "realms"]);
    for (const df of manifest.drive) {
      const segments = ["drive", "realms", df.realmId, ...df.relPath.split("/")];
      assertNoSymlinkSegments(resolvedBundleDir, segments);
      const fullPath = path.join(resolvedBundleDir, ...segments);
      const checked = hashRegularFileNoFollow(fullPath);
      if (checked.bytes !== df.bytes || checked.sha256 !== df.sha256) {
        throw new MindError(
          "CONFLICT",
          `Bundle drive file ${df.realmId}/${df.relPath} failed integrity check: expected ${df.bytes}B/${df.sha256}, got ${checked.bytes}B/${checked.sha256}`,
        );
      }
    }
  }

  // 6. ALWAYS stage & verify inside a private sibling staging directory before atomic publish.
  // Never write into or delete resolvedIntoDir on failure so concurrent writers can never be wiped.
  const parentDir = path.dirname(resolvedIntoDir);
  const createdParentDirs = ensureDirDurable(parentDir, 0o700);

  const stagingDir = fs.mkdtempSync(
    path.join(parentDir, ".meru-restore-staging-"),
  );
  try {
    fs.chmodSync(stagingDir, 0o700);
  } catch {
    // ignore chmod failure
  }

  let published = false;
  try {
    // Copy mind.sqlite
    const restoredDbPath = path.join(stagingDir, "mind.sqlite");
    const dbCopied = copyRegularFileVerifiedNoFollow(bundleDbPath, restoredDbPath, 0o600);
    if (
      dbCopied.bytes !== manifest.database.bytes ||
      dbCopied.sha256 !== manifest.database.sha256
    ) {
      throw new MindError(
        "CONFLICT",
        "Restored mind.sqlite digest changed during copy",
      );
    }

    // Always prepare attachments/blobs and attachments/tmp with mode 0o700
    fs.mkdirSync(path.join(stagingDir, "attachments", "blobs"), {
      recursive: true,
      mode: 0o700,
    });
    fs.mkdirSync(path.join(stagingDir, "attachments", "tmp"), {
      recursive: true,
      mode: 0o700,
    });

    // Copy attachments
    for (const att of manifest.attachments) {
      const src = path.join(resolvedBundleDir, "attachments", "blobs", att.storageKey);
      const dst = path.join(stagingDir, "attachments", "blobs", att.storageKey);
      const copied = copyRegularFileVerifiedNoFollow(src, dst, 0o600);
      if (copied.bytes !== att.bytes || copied.sha256 !== att.sha256) {
        throw new MindError(
          "CONFLICT",
          `Restored attachment ${att.storageKey} digest changed during copy`,
        );
      }
    }

    // Copy legacy blobs
    for (const blob of manifest.legacyBlobs) {
      const prefix = blob.sha256.slice(0, 2);
      const src = path.join(resolvedBundleDir, "blobs", prefix, blob.sha256);
      const dst = path.join(stagingDir, "blobs", prefix, blob.sha256);
      const copied = copyRegularFileVerifiedNoFollow(src, dst, 0o600);
      if (copied.bytes !== blob.bytes || copied.sha256 !== blob.sha256) {
        throw new MindError(
          "CONFLICT",
          `Restored legacy blob ${blob.sha256} digest changed during copy`,
        );
      }
    }

    // Copy drive files + reconstruct .meta sidecars from canonical snapshot metadata
    for (const df of manifest.drive) {
      const relParts = df.relPath.split("/");
      const src = path.join(resolvedBundleDir, "drive", "realms", df.realmId, ...relParts);
      const dst = path.join(stagingDir, "drive", "realms", df.realmId, ...relParts);
      const copied = copyRegularFileVerifiedNoFollow(src, dst, 0o600);
      if (copied.bytes !== df.bytes || copied.sha256 !== df.sha256) {
        throw new MindError(
          "CONFLICT",
          `Restored drive file ${df.realmId}/${df.relPath} digest changed during copy`,
        );
      }
      const metaDst = path.join(
        stagingDir,
        "drive",
        ".meta",
        df.realmId,
        `${df.relPath}.json`,
      );
      writeFileExclusiveSynced(
        metaDst,
        JSON.stringify(
          {
            version: df.version,
            sha256: df.sha256,
            updatedBy: df.updatedBy,
            updatedAt: df.updatedAt,
          },
          null,
          2,
        ),
        0o600,
      );
    }

    // Clear stale unconsumed pending_uploads rows (attachments/tmp is ephemeral and not backed up)
    let clearedPendingUploads = 0;
    const rwDb = new DatabaseSync(restoredDbPath);
    try {
      if (tableExists(rwDb, "pending_uploads")) {
        const res = rwDb
          .prepare(`DELETE FROM pending_uploads WHERE consumed_at IS NULL`)
          .run();
        clearedPendingUploads = Number(res.changes ?? 0);
      }
    } finally {
      rwDb.close();
    }
    fsyncFileStrict(restoredDbPath);

    // Final read-only verification of restored mind.sqlite (full integrity_check + schema compatibility)
    let recordCount = 0;
    let activeAttachmentCount = 0;
    const roDb = new DatabaseSync(restoredDbPath, { readOnly: true });
    try {
      assertSnapshotPragmas(roDb, "Restored mind.sqlite", true);
      assertSnapshotSchemaCompatible(readSnapshotSchemaVersion(roDb));
      if (tableExists(roDb, "records")) {
        const row = roDb.prepare(`SELECT COUNT(*) AS c FROM records`).get() as {
          c: number;
        };
        recordCount = Number(row?.c ?? 0);
      }
      const restoredAtts = querySnapshotAttachments(roDb);
      activeAttachmentCount = restoredAtts.length;
      if (activeAttachmentCount !== manifest.attachments.length) {
        throw new MindError(
          "CONFLICT",
          `Restored activeAttachmentCount (${activeAttachmentCount}) does not match manifest (${manifest.attachments.length})`,
        );
      }
    } finally {
      roDb.close();
    }

    // Strict bottom-up fsync of the entire staging tree BEFORE atomic publication
    fsyncTreeBottomUp(stagingDir);

    // Atomic publish to resolvedIntoDir via a single POSIX rename(2) syscall:
    // - If target already exists, verify it is a real empty directory (never a symlink or file)
    //   without removing it beforehand.
    // - POSIX rename(stagingDir, target) atomically replaces an empty directory in one syscall
    //   and atomically fails with ENOTEMPTY/EEXIST (or ENOTDIR) if another process populated or
    //   replaced target concurrently.
    const destStat = fs.lstatSync(resolvedIntoDir, { throwIfNoEntry: false });
    if (destStat) {
      if (destStat.isSymbolicLink() || !destStat.isDirectory()) {
        throw new MindError(
          "CONFLICT",
          `Restore destination exists and is not an empty directory: ${resolvedIntoDir}`,
        );
      }
      if (fs.readdirSync(resolvedIntoDir).length > 0) {
        throw new MindError(
          "CONFLICT",
          `Restore destination directory is not empty: ${resolvedIntoDir}`,
        );
      }
    }
    try {
      fs.renameSync(stagingDir, resolvedIntoDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOTEMPTY" || code === "EEXIST") {
        throw new MindError(
          "CONFLICT",
          `Restore destination directory is not empty: ${resolvedIntoDir}`,
        );
      }
      if (code === "ENOTDIR") {
        throw new MindError(
          "CONFLICT",
          `Restore destination exists and is not an empty directory: ${resolvedIntoDir}`,
        );
      }
      throw new MindError(
        "CONFLICT",
        `Atomic restore publish to ${resolvedIntoDir} failed (concurrent writer or non-empty destination): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    published = true;
    fsyncParentChainAfterPublish(parentDir, createdParentDirs);

    return {
      restored: true,
      format: "bundle-v1",
      bundleDir: resolvedBundleDir,
      bundleId: path.basename(resolvedBundleDir),
      bundleSha256: manifest.database.sha256,
      intoDir: resolvedIntoDir,
      schemaVersion: manifest.schemaVersion,
      recordCount,
      activeAttachmentCount,
      legacyBlobCount: manifest.legacyBlobs.length,
      driveFileCount: manifest.drive.length,
      clearedPendingUploads,
      coverage: manifest.coverage,
    };
  } finally {
    // ONLY ever remove our private sibling staging directory; NEVER touch resolvedIntoDir.
    if (!published && fs.lstatSync(stagingDir, { throwIfNoEntry: false })) {
      try {
        fs.rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // ignore staging cleanup failure
      }
    }
  }
}

/**
 * Performs a real end-to-end restore drill of a `bundle-v1` backup bundle into an isolated
 * temporary directory, verifies SQLite integrity, record counts, and full byte/SHA-256 readback
 * of every restored attachment, legacy blob, and drive file, then cleans up the temporary directory.
 * Optionally records atomic monotonic restore-verification metadata via `recordMetaDb.recordRestoreVerification`.
 */
export function verifyBackupBundle(
  params: VerifyBackupBundleParams,
): VerifyBackupBundleResult {
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "meru-mind-restore-verify-"),
  );
  try {
    fs.chmodSync(tempRoot, 0o700);
  } catch {
    // ignore chmod failure
  }
  const restoredDir = path.join(tempRoot, "restored");

  try {
    const restored = restoreBackupBundle({
      bundleDir: params.bundleDir,
      intoDir: restoredDir,
    });
    const bundleId = restored.bundleId;
    const bundleSha256 = restored.bundleSha256;

    // Independent readback check directly from the restored store
    const roDb = new DatabaseSync(path.join(restoredDir, "mind.sqlite"), {
      readOnly: true,
    });
    try {
      assertSnapshotPragmas(roDb, "Restore-verify mind.sqlite", true);
      assertSnapshotSchemaCompatible(readSnapshotSchemaVersion(roDb));
      const attRows = querySnapshotAttachments(roDb);
      if (attRows.length !== restored.activeAttachmentCount) {
        throw new MindError(
          "CONFLICT",
          `Restore-verify attachment count mismatch (${attRows.length} vs ${restored.activeAttachmentCount})`,
        );
      }
      for (const att of attRows) {
        const readback = hashRegularFileNoFollow(
          path.join(restoredDir, "attachments", "blobs", att.storageKey),
        );
        if (readback.bytes !== att.bytes || readback.sha256 !== att.sha256) {
          throw new MindError(
            "CONFLICT",
            `Restore-verify attachment readback mismatch for ${att.id} (${att.storageKey})`,
          );
        }
      }

      const legacyDigests = querySnapshotLegacyBlobDigests(roDb);
      for (const sha of legacyDigests) {
        const readback = hashRegularFileNoFollow(
          path.join(restoredDir, "blobs", sha.slice(0, 2), sha),
        );
        if (readback.sha256 !== sha) {
          throw new MindError(
            "CONFLICT",
            `Restore-verify legacy blob readback mismatch for ${sha}`,
          );
        }
      }

      const driveRows = querySnapshotDriveFiles(roDb);
      for (const df of driveRows) {
        const readback = hashRegularFileNoFollow(
          path.join(restoredDir, "drive", "realms", df.realmId, ...df.relPath.split("/")),
        );
        if (readback.sha256 !== df.sha256) {
          throw new MindError(
            "CONFLICT",
            `Restore-verify drive file readback mismatch for ${df.realmId}/${df.relPath}`,
          );
        }
      }
    } finally {
      roDb.close();
    }

    const verifiedAt = new Date().toISOString();
    if (params.recordMetaDb) {
      params.recordMetaDb.recordRestoreVerification({
        verifiedAt,
        bundleId,
        bundleSha256,
      });
    }

    return {
      verified: true,
      format: restored.format,
      bundleDir: restored.bundleDir,
      bundleId,
      bundleSha256,
      verifiedAt,
      schemaVersion: restored.schemaVersion,
      recordCount: restored.recordCount,
      activeAttachmentCount: restored.activeAttachmentCount,
      legacyBlobCount: restored.legacyBlobCount,
      driveFileCount: restored.driveFileCount,
      clearedPendingUploads: restored.clearedPendingUploads,
      coverage: restored.coverage,
    };
  } finally {
    try {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}
