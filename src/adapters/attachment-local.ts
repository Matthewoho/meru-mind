import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  buildContentCspHeader,
  buildContentDisposition,
  normalizeAttachmentMime,
  resolvePreviewMode,
  validateSha256Hex,
} from "../engine/attachments.js";
import type { AttachmentStoragePort, SignedUploadTarget } from "../ports.js";
import {
  MindError,
  type AttachmentChannel,
  type AttachmentPreviewMode,
  type AttachmentPromoteInput,
  type AttachmentStageLocalStreamInput,
} from "../types.js";

const SAFE_ATTACHMENT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function assertSafeAttachmentKey(
  key: string,
  label = "attachment key",
): string {
  if (
    typeof key !== "string" ||
    !key ||
    key === "." ||
    key === ".." ||
    key.includes("..") ||
    key.includes("/") ||
    key.includes("\\") ||
    !SAFE_ATTACHMENT_KEY_RE.test(key)
  ) {
    throw new MindError("INVALID_INPUT", `Invalid ${label}: "${String(key)}"`);
  }
  return key;
}

export interface UploadTicketPayload {
  v: 1;
  op: "put";
  id: string;
  k: string;
  sk?: string;
  b: number;
  m: string;
  s: string;
  exp: number;
}

export interface DownloadTicketPayload {
  v: 1;
  op: "get";
  id: string;
  k: string;
  b: number;
  fn: string;
  m: string;
  ch: AttachmentChannel;
  pm: AttachmentPreviewMode;
  exp: number;
}

export interface LocalSignedAttachmentAdapterOptions {
  /** Root attachments directory (typically `<homeDir>/attachments`). */
  rootDir: string;
  /** Optional base URL or dynamic callback (defaults to "" for relative `/_meru/content/...` paths). */
  baseUrl?: string | (() => string);
  /** Optional explicit 32-byte signing key for deterministic tests (defaults to process-ephemeral randomBytes(32)). */
  signingKey?: Buffer;
  /** Optional clock callback for deterministic expiry tests. */
  nowMs?: () => number;
  /** Optional logical revocation check invoked before serving bytes for a download ticket. */
  isAttachmentRevoked?: (attId: string) => boolean;
  /** Optional authoritative upload acceptance check invoked before accepting a PUT upload ticket. */
  canAcceptUpload?: (uploadId: string) => boolean;
}

export interface HandleContentPutOptions {
  /** Optional authoritative upload acceptance check invoked before accepting a PUT upload ticket. */
  canAcceptUpload?: (uploadId: string) => boolean;
}

export interface HandleContentGetOptions {
  /** Optional logical revocation check invoked before serving bytes for a download ticket. */
  isAttachmentRevoked?: (attId: string) => boolean;
}

interface ParsedByteRange {
  start: number;
  end: number;
}

function parseSingleByteRange(
  rawHeader: string,
  totalSize: number,
): ParsedByteRange | null {
  const trimmed = rawHeader.trim();
  if (!trimmed || trimmed.includes(",")) {
    return null;
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) {
    return null;
  }
  const startStr = match[1]!;
  const endStr = match[2]!;
  if (!startStr && !endStr) {
    return null;
  }
  if (totalSize <= 0) {
    return null;
  }

  if (!startStr) {
    // Suffix byte range: bytes=-N
    const suffixLen = Number(endStr);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
      return null;
    }
    const start = Math.max(0, totalSize - suffixLen);
    return { start, end: totalSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return null;
  }

  if (!endStr) {
    return { start, end: totalSize - 1 };
  }

  const rawEnd = Number(endStr);
  if (!Number.isSafeInteger(rawEnd) || rawEnd < start) {
    return null;
  }
  return { start, end: Math.min(rawEnd, totalSize - 1) };
}

function isBenignClientAbort(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return (
    code === "ERR_STREAM_PREMATURE_CLOSE" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ABORT_ERR"
  );
}

async function fsyncFile(filePath: string): Promise<void> {
  const fh = await fs.promises.open(filePath, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close().catch(() => {});
  }
}

async function fsyncDir(
  dirPath: string,
  options?: { allowMissingDir?: boolean },
): Promise<void> {
  const isWin = process.platform === "win32";
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(dirPath, "r");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (options?.allowMissingDir && code === "ENOENT") {
      return;
    }
    if (isWin && (code === "EINVAL" || code === "EPERM" || code === "EISDIR")) {
      return;
    }
    throw err;
  }
  try {
    await fh.sync();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (isWin && (code === "EINVAL" || code === "EPERM" || code === "EISDIR")) {
      return;
    }
    throw err;
  } finally {
    await fh.close().catch(() => {});
  }
}

async function hashFileSha256(filePath: string): Promise<string> {
  const hasher = crypto.createHash("sha256");
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) {
    hasher.update(chunk as Buffer);
  }
  return hasher.digest("hex");
}

/**
 * Default zero-config local attachment storage adapter with process-ephemeral
 * HMAC-SHA256 signed upload/download tickets, streaming SHA-256 verification,
 * single-range HTTP 206 support, and fail-closed CSP sandbox headers.
 */
export class LocalSignedAttachmentAdapter implements AttachmentStoragePort {
  readonly kind = "local" as const;
  private readonly rootDir: string;
  private readonly tmpDir: string;
  private readonly blobsDir: string;
  private readonly signingKey: Buffer;
  private readonly nowMs: () => number;
  private readonly isAttachmentRevoked?: (attId: string) => boolean;
  private readonly canAcceptUpload?: (uploadId: string) => boolean;
  private readonly inFlightUploads = new Set<string>();
  private dirsDurablySynced = false;
  private baseUrl: string | (() => string);

  constructor(optionsOrRootDir: string | LocalSignedAttachmentAdapterOptions) {
    const opts: LocalSignedAttachmentAdapterOptions =
      typeof optionsOrRootDir === "string"
        ? { rootDir: optionsOrRootDir }
        : optionsOrRootDir;
    this.rootDir = path.resolve(opts.rootDir);
    this.tmpDir = path.join(this.rootDir, "tmp");
    this.blobsDir = path.join(this.rootDir, "blobs");
    this.baseUrl = opts.baseUrl ?? "";
    this.signingKey = opts.signingKey
      ? Buffer.from(opts.signingKey)
      : crypto.randomBytes(32);
    this.nowMs = opts.nowMs ?? (() => Date.now());
    this.isAttachmentRevoked = opts.isAttachmentRevoked;
    this.canAcceptUpload = opts.canAcceptUpload;
    fs.mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.blobsDir, { recursive: true, mode: 0o700 });
  }

  /**
   * Durably creates and fsyncs the full attachment directory hierarchy
   * (`tmp/`, `blobs/`, `rootDir`, and `path.dirname(rootDir)`) before accepting
   * uploads or promotions so committed blobs remain reachable after a crash.
   */
  async ensureDurableDirs(): Promise<void> {
    if (this.dirsDurablySynced) {
      return;
    }
    await fs.promises.mkdir(this.rootDir, { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    await fs.promises.mkdir(this.blobsDir, { recursive: true, mode: 0o700 });
    await fsyncDir(this.tmpDir);
    await fsyncDir(this.blobsDir);
    await fsyncDir(this.rootDir);
    await fsyncDir(path.dirname(this.rootDir));
    this.dirsDurablySynced = true;
  }

  getBlobsDir(): string {
    return this.blobsDir;
  }

  hasCommittedObject(key: string, expectBytes: number): boolean {
    if (!Number.isSafeInteger(expectBytes) || expectBytes < 0) return false;
    try {
      const st = fs.statSync(this.blobPath(key));
      return st.isFile() && st.size === expectBytes;
    } catch {
      return false;
    }
  }

  hasStagedObject(tmpKey: string, expectBytes: number): boolean {
    if (!Number.isSafeInteger(expectBytes) || expectBytes < 0) return false;
    try {
      const st = fs.statSync(this.tmpPath(tmpKey));
      return st.isFile() && st.size === expectBytes;
    } catch {
      return false;
    }
  }

  hasObjectKey(key: string): boolean {
    let blobFile: string;
    let tmpFile: string;
    try {
      blobFile = this.blobPath(key);
      tmpFile = this.tmpPath(key);
    } catch {
      return false;
    }
    try {
      if (fs.statSync(blobFile).isFile()) return true;
    } catch {
      // not in blobsDir
    }
    try {
      if (fs.statSync(tmpFile).isFile()) return true;
    } catch {
      // not in tmpDir
    }
    return false;
  }

  private partPath(key: string): string {
    const safe = assertSafeAttachmentKey(key, "tmpKey");
    const name = `.part_${safe}_${crypto.randomBytes(8).toString("hex")}`;
    const full = path.join(this.tmpDir, name);
    if (path.dirname(full) !== this.tmpDir) {
      throw new MindError("INVALID_INPUT", `Invalid tmpKey: "${key}"`);
    }
    return full;
  }

  /**
   * Atomically publishes a SHA-256-verified partial file to `<tmpDir>/<tmpKey>` via hard link + unlink.
   * Flushes file data before publishing and syncs `tmpDir` after publishing for crash durability.
   * Using `link` guarantees atomic `EEXIST` with zero overwrite race if `<tmpKey>` already exists.
   */
  private async atomicPublishPart(
    partFilePath: string,
    targetPath: string,
  ): Promise<void> {
    await fsyncFile(partFilePath);
    try {
      await fs.promises.link(partFilePath, targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EXDEV") {
        // Impossible within the same tmpDir, included strictly as a safe fallback
        try {
          await fs.promises.stat(targetPath);
          const eexist = new Error("Staging file already exists") as NodeJS.ErrnoException;
          eexist.code = "EEXIST";
          throw eexist;
        } catch (statErr) {
          if ((statErr as NodeJS.ErrnoException).code !== "ENOENT") {
            throw statErr;
          }
        }
        await fs.promises.rename(partFilePath, targetPath);
        await fsyncDir(this.tmpDir);
        return;
      }
      throw err;
    }
    await fs.promises.unlink(partFilePath).catch(() => {});
    await fsyncDir(this.tmpDir);
  }

  setBaseUrl(baseUrl: string | (() => string)): void {
    this.baseUrl = baseUrl;
  }

  private resolveBaseUrlPrefix(): string {
    const raw =
      typeof this.baseUrl === "function" ? this.baseUrl() : this.baseUrl;
    return (raw ?? "").trim().replace(/\/+$/, "");
  }

  private tmpPath(key: string): string {
    const safe = assertSafeAttachmentKey(key, "tmpKey");
    const full = path.join(this.tmpDir, safe);
    if (path.dirname(full) !== this.tmpDir) {
      throw new MindError("INVALID_INPUT", `Invalid tmpKey: "${key}"`);
    }
    return full;
  }

  private blobPath(key: string): string {
    const safe = assertSafeAttachmentKey(key, "storageKey");
    const full = path.join(this.blobsDir, safe);
    if (path.dirname(full) !== this.blobsDir) {
      throw new MindError("INVALID_INPUT", `Invalid storageKey: "${key}"`);
    }
    return full;
  }

  private signTicket(
    payload: UploadTicketPayload | DownloadTicketPayload,
  ): string {
    const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
      "base64url",
    );
    const sig = crypto
      .createHmac("sha256", this.signingKey)
      .update(encoded)
      .digest("base64url");
    return `${encoded}.${sig}`;
  }

  private verifySignedPayload(rawTicket: string): unknown | null {
    if (typeof rawTicket !== "string" || !rawTicket) return null;
    const dot = rawTicket.indexOf(".");
    if (dot <= 0 || dot !== rawTicket.lastIndexOf(".")) return null;
    const body = rawTicket.slice(0, dot);
    const sigPart = rawTicket.slice(dot + 1);
    if (!body || !sigPart) return null;

    let actualSig: Buffer;
    try {
      actualSig = Buffer.from(sigPart, "base64url");
    } catch {
      return null;
    }
    const expectedSig = crypto
      .createHmac("sha256", this.signingKey)
      .update(body)
      .digest();
    if (
      actualSig.length !== expectedSig.length ||
      !crypto.timingSafeEqual(actualSig, expectedSig)
    ) {
      return null;
    }

    try {
      return JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    } catch {
      return null;
    }
  }

  verifyUploadTicket(
    ticket: string,
    expectedUploadId: string,
  ): UploadTicketPayload | null {
    const parsed = this.verifySignedPayload(ticket);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const p = parsed as Partial<UploadTicketPayload>;
    if (
      p.v !== 1 ||
      p.op !== "put" ||
      typeof p.id !== "string" ||
      p.id !== expectedUploadId ||
      typeof p.k !== "string" ||
      (p.sk !== undefined && typeof p.sk !== "string") ||
      typeof p.b !== "number" ||
      !Number.isSafeInteger(p.b) ||
      p.b < 0 ||
      typeof p.m !== "string" ||
      typeof p.s !== "string" ||
      typeof p.exp !== "number" ||
      !Number.isFinite(p.exp)
    ) {
      return null;
    }
    if (this.nowMs() > p.exp * 1000) {
      return null;
    }
    try {
      assertSafeAttachmentKey(p.k, "tmpKey");
      if (p.sk !== undefined) {
        assertSafeAttachmentKey(p.sk, "storageKey");
      }
      validateSha256Hex(p.s);
    } catch {
      return null;
    }
    return p as UploadTicketPayload;
  }

  verifyDownloadTicket(
    ticket: string,
    expectedAttId: string,
  ): DownloadTicketPayload | null {
    const parsed = this.verifySignedPayload(ticket);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const p = parsed as Partial<DownloadTicketPayload>;
    if (
      p.v !== 1 ||
      p.op !== "get" ||
      typeof p.id !== "string" ||
      p.id !== expectedAttId ||
      typeof p.k !== "string" ||
      typeof p.b !== "number" ||
      !Number.isSafeInteger(p.b) ||
      p.b < 0 ||
      typeof p.fn !== "string" ||
      typeof p.m !== "string" ||
      typeof p.ch !== "string" ||
      typeof p.pm !== "string" ||
      typeof p.exp !== "number" ||
      !Number.isFinite(p.exp)
    ) {
      return null;
    }
    if (this.nowMs() > p.exp * 1000) {
      return null;
    }
    try {
      assertSafeAttachmentKey(p.k, "storageKey");
    } catch {
      return null;
    }
    return p as DownloadTicketPayload;
  }

  signUpload(params: {
    uploadId?: string;
    tmpKey: string;
    storageKey?: string;
    bytes: number;
    mime: string;
    sha256: string;
    ttlSec: number;
  }): SignedUploadTarget {
    const safeTmpKey = assertSafeAttachmentKey(params.tmpKey, "tmpKey");
    const safeStorageKey =
      params.storageKey !== undefined
        ? assertSafeAttachmentKey(params.storageKey, "storageKey")
        : undefined;
    const uploadId = assertSafeAttachmentKey(
      params.uploadId ?? safeTmpKey,
      "uploadId",
    );
    if (!Number.isSafeInteger(params.bytes) || params.bytes < 0) {
      throw new MindError("INVALID_INPUT", "Upload bytes must be a non-negative integer");
    }
    if (!Number.isFinite(params.ttlSec) || params.ttlSec <= 0) {
      throw new MindError("INVALID_INPUT", "Upload ttlSec must be positive");
    }
    const normalizedSha = validateSha256Hex(params.sha256);
    const normalizedMime = normalizeAttachmentMime(params.mime).mime;
    const exp = Math.ceil(this.nowMs() / 1000) + Math.ceil(params.ttlSec);
    const ticket = this.signTicket({
      v: 1,
      op: "put",
      id: uploadId,
      k: safeTmpKey,
      ...(safeStorageKey !== undefined ? { sk: safeStorageKey } : {}),
      b: params.bytes,
      m: normalizedMime,
      s: normalizedSha,
      exp,
    });
    const prefix = this.resolveBaseUrlPrefix();
    return {
      method: "PUT",
      url: `${prefix}/_meru/content/${encodeURIComponent(uploadId)}?t=${encodeURIComponent(ticket)}`,
      headers: {
        "Content-Type": normalizedMime,
        "Content-Length": String(params.bytes),
      },
    };
  }

  signDownload(params: {
    key: string;
    attId: string;
    filename: string;
    mime: string;
    channel: AttachmentChannel;
    previewMode?: AttachmentPreviewMode;
    bytes: number;
    ttlSec: number;
  }): string {
    const safeKey = assertSafeAttachmentKey(params.key, "storageKey");
    const safeAttId = assertSafeAttachmentKey(params.attId, "attId");
    if (!Number.isSafeInteger(params.bytes) || params.bytes < 0) {
      throw new MindError(
        "INVALID_INPUT",
        "Download bytes must be a non-negative integer",
      );
    }
    if (!Number.isFinite(params.ttlSec) || params.ttlSec <= 0) {
      throw new MindError("INVALID_INPUT", "Download ttlSec must be positive");
    }
    const previewMode =
      params.previewMode ??
      resolvePreviewMode(params.mime, params.channel, false);
    const exp = Math.ceil(this.nowMs() / 1000) + Math.ceil(params.ttlSec);
    const ticket = this.signTicket({
      v: 1,
      op: "get",
      id: safeAttId,
      k: safeKey,
      b: params.bytes,
      fn: params.filename,
      m: params.mime,
      ch: params.channel,
      pm: previewMode,
      exp,
    });
    const prefix = this.resolveBaseUrlPrefix();
    return `${prefix}/_meru/content/${encodeURIComponent(safeAttId)}?t=${encodeURIComponent(ticket)}`;
  }

  private async checkPromotedFinal(
    finalFile: string,
    expectBytes: number,
    expectSha256?: string,
  ): Promise<boolean> {
    try {
      const existing = await fs.promises.stat(finalFile);
      if (existing.isFile()) {
        if (existing.size !== expectBytes) {
          throw new MindError(
            "CONFLICT",
            "Promoted attachment payload size does not match expected bytes",
          );
        }
        if (expectSha256 !== undefined) {
          const actualSha = await hashFileSha256(finalFile);
          if (actualSha !== expectSha256) {
            throw new MindError("INVALID_INPUT", "Uploaded file digest mismatch");
          }
        }
        return true;
      }
      throw new MindError(
        "CONFLICT",
        "Promoted attachment path is not a regular file",
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw err;
    }
  }

  private async syncPromotedFinal(finalFile: string): Promise<void> {
    await fsyncFile(finalFile);
    await fsyncDir(this.blobsDir);
    await fsyncDir(this.tmpDir);
  }

  async promote(params: AttachmentPromoteInput): Promise<void> {
    if (!Number.isSafeInteger(params.expectBytes) || params.expectBytes < 0) {
      throw new MindError("INVALID_INPUT", "expectBytes must be a non-negative integer");
    }
    const expectedSha =
      params.expectSha256 !== undefined
        ? validateSha256Hex(params.expectSha256)
        : undefined;
    const tmpFile = this.tmpPath(params.tmpKey);
    const finalFile = this.blobPath(params.finalKey);
    await this.ensureDurableDirs();

    // Idempotent check: already promoted with matching size (and digest if specified) -> sync & succeed
    if (await this.checkPromotedFinal(finalFile, params.expectBytes, expectedSha)) {
      await this.syncPromotedFinal(finalFile);
      return;
    }

    let tmpStat: fs.Stats;
    try {
      tmpStat = await fs.promises.stat(tmpFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // Concurrent writer may have promoted tmpFile -> finalFile between our two stat() calls
        if (await this.checkPromotedFinal(finalFile, params.expectBytes, expectedSha)) {
          await this.syncPromotedFinal(finalFile);
          return;
        }
        throw new MindError(
          "NOT_FOUND",
          "Uploaded attachment bytes not found; complete the upload before writing the entry",
        );
      }
      throw err;
    }

    if (!tmpStat.isFile() || tmpStat.size !== params.expectBytes) {
      throw new MindError(
        "INVALID_INPUT",
        "Uploaded attachment byte count does not match declared size",
      );
    }

    if (expectedSha !== undefined) {
      let actualSha: string;
      try {
        actualSha = await hashFileSha256(tmpFile);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          if (await this.checkPromotedFinal(finalFile, params.expectBytes, expectedSha)) {
            await this.syncPromotedFinal(finalFile);
            return;
          }
          throw new MindError(
            "NOT_FOUND",
            "Uploaded attachment bytes not found; complete the upload before writing the entry",
          );
        }
        throw err;
      }
      if (actualSha !== expectedSha) {
        throw new MindError("INVALID_INPUT", "Uploaded file digest mismatch");
      }
    }

    try {
      await fsyncFile(tmpFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        if (await this.checkPromotedFinal(finalFile, params.expectBytes, expectedSha)) {
          await this.syncPromotedFinal(finalFile);
          return;
        }
        throw new MindError(
          "NOT_FOUND",
          "Uploaded attachment bytes not found; complete the upload before writing the entry",
        );
      }
      throw err;
    }

    try {
      await fs.promises.rename(tmpFile, finalFile);
    } catch (err) {
      // Handle concurrent idempotent promote race
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EEXIST") {
        if (await this.checkPromotedFinal(finalFile, params.expectBytes, expectedSha)) {
          await this.syncPromotedFinal(finalFile);
          return;
        }
      }
      throw err;
    }
    await fsyncDir(this.blobsDir);
    await fsyncDir(this.tmpDir);
  }

  async delete(key: string): Promise<boolean> {
    let blobFile: string;
    let tmpFile: string;
    try {
      blobFile = this.blobPath(key);
      tmpFile = this.tmpPath(key);
    } catch {
      return false;
    }

    let ok = true;
    const dirsToSync = new Set<string>();
    for (const target of [blobFile, tmpFile]) {
      try {
        await fs.promises.unlink(target);
        dirsToSync.add(path.dirname(target));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          // Even when the target is already absent (concurrent purge or retry),
          // durably sync its parent directory before acknowledging deletion so
          // SQLite never records purged_at ahead of an unflushed earlier unlink.
          dirsToSync.add(path.dirname(target));
        } else {
          ok = false;
        }
      }
    }
    for (const dir of dirsToSync) {
      try {
        await fsyncDir(dir, { allowMissingDir: true });
      } catch {
        ok = false;
      }
    }
    return ok;
  }

  async sweepTmp(olderThanMs: number): Promise<number> {
    const cutoff = this.nowMs() - Math.max(0, olderThanMs);
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(this.tmpDir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return 0;
      }
      throw err;
    }

    let deleted = 0;
    // Includes both published staging files and stale `.part_*` partial files.
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const full = path.join(this.tmpDir, entry.name);
      try {
        const st = await fs.promises.stat(full);
        if (st.isFile() && st.mtimeMs <= cutoff) {
          await fs.promises.unlink(full);
          deleted += 1;
        }
      } catch {
        // ignore races or transient errors
      }
    }
    if (deleted > 0) {
      await fsyncDir(this.tmpDir).catch(() => {});
    }
    return deleted;
  }

  directOrigins(): string[] {
    return [];
  }

  async stageLocalStream(
    params: AttachmentStageLocalStreamInput,
  ): Promise<void> {
    if (!Number.isSafeInteger(params.expectBytes) || params.expectBytes < 0) {
      throw new MindError(
        "INVALID_INPUT",
        "expectBytes must be a non-negative integer",
      );
    }
    const expectedSha = validateSha256Hex(params.expectSha256);
    const targetPath = this.tmpPath(params.tmpKey);
    const finalKey =
      params.finalKey !== undefined
        ? assertSafeAttachmentKey(params.finalKey, "finalKey")
        : undefined;
    const uploadId =
      params.uploadId !== undefined
        ? assertSafeAttachmentKey(params.uploadId, "uploadId")
        : undefined;
    const canAccept = params.canAcceptUpload ?? this.canAcceptUpload;

    // Enforce single-use & post-promotion reservation lifecycle synchronously before any await
    if (
      this.inFlightUploads.has(params.tmpKey) ||
      (uploadId !== undefined && this.inFlightUploads.has(uploadId)) ||
      this.hasObjectKey(params.tmpKey) ||
      (finalKey !== undefined && this.hasObjectKey(finalKey)) ||
      (uploadId !== undefined &&
        canAccept !== undefined &&
        !canAccept(uploadId))
    ) {
      throw new MindError("CONFLICT", "Upload staging key already used");
    }

    this.inFlightUploads.add(params.tmpKey);
    if (uploadId !== undefined) {
      this.inFlightUploads.add(uploadId);
    }

    let stagingPartPath: string | null = null;
    try {
      await this.ensureDurableDirs();

      // Fail fast if verified staging or promoted file already exists (atomic link below still guards races)
      if (
        this.hasObjectKey(params.tmpKey) ||
        (finalKey !== undefined && this.hasObjectKey(finalKey)) ||
        (uploadId !== undefined &&
          canAccept !== undefined &&
          !canAccept(uploadId))
      ) {
        throw new MindError("CONFLICT", "Upload staging key already used");
      }

      stagingPartPath = this.partPath(params.tmpKey);
      const handle = await fs.promises.open(stagingPartPath, "wx", 0o600);

      let receivedBytes = 0;
      const hasher = crypto.createHash("sha256");
      let overflowed = false;
      const meter = new Transform({
        transform(chunk: Buffer | string, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          receivedBytes += buf.byteLength;
          if (receivedBytes > params.expectBytes) {
            overflowed = true;
            callback(new Error("ATTACHMENT_SIZE_OVERFLOW"));
            return;
          }
          hasher.update(buf);
          callback(null, buf);
        },
      });

      let writeStream: fs.WriteStream | null = null;
      try {
        writeStream = handle.createWriteStream({ autoClose: true });
        await pipeline(params.source, meter, writeStream);
      } catch (err) {
        if (!writeStream) {
          await handle.close().catch(() => {});
        }
        if (overflowed) {
          throw new MindError(
            "INVALID_INPUT",
            "Uploaded stream exceeded declared byte size",
          );
        }
        throw err;
      }

      if (receivedBytes !== params.expectBytes) {
        throw new MindError(
          "INVALID_INPUT",
          `Uploaded stream length (${receivedBytes}) does not match expected size (${params.expectBytes})`,
        );
      }
      const actualSha = hasher.digest("hex");
      if (actualSha !== expectedSha) {
        throw new MindError(
          "INVALID_INPUT",
          "Uploaded stream SHA-256 does not match declared sha256",
        );
      }

      // Re-check durable disk & DB acceptance immediately before atomic publish
      if (
        this.hasObjectKey(params.tmpKey) ||
        (finalKey !== undefined && this.hasObjectKey(finalKey)) ||
        (uploadId !== undefined &&
          canAccept !== undefined &&
          !canAccept(uploadId))
      ) {
        throw new MindError("CONFLICT", "Upload staging key already used");
      }

      try {
        await this.atomicPublishPart(stagingPartPath, targetPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          throw new MindError("CONFLICT", "Upload staging key already used");
        }
        throw err;
      }
    } finally {
      this.inFlightUploads.delete(params.tmpKey);
      if (uploadId !== undefined) {
        this.inFlightUploads.delete(uploadId);
      }
      if (stagingPartPath) {
        await fs.promises.unlink(stagingPartPath).catch(() => {});
      }
    }
  }

  openReadStream(key: string): NodeJS.ReadableStream {
    const filePath = this.blobPath(key);
    return fs.createReadStream(filePath);
  }

  // ---- HTTP Content Endpoint Handlers (`/_meru/content/:id?t=`) ----

  private applyMandatorySecurityHeaders(
    res: ServerResponse,
    channel: AttachmentChannel,
    previewMode: AttachmentPreviewMode,
    appOrigin?: string | null,
  ): void {
    res.setHeader(
      "Content-Security-Policy",
      buildContentCspHeader(channel, previewMode, appOrigin),
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "private, no-store");
  }

  private sendContentError(
    res: ServerResponse,
    status: number,
    code: string,
    message: string,
    appOrigin?: string | null,
    extraHeaders?: Record<string, string>,
  ): void {
    if (res.writableEnded) return;
    this.applyMandatorySecurityHeaders(res, "file", "download", appOrigin);
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        res.setHeader(k, v);
      }
    }
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify({ error: code, message }));
  }

  async handleContentPut(
    req: IncomingMessage,
    res: ServerResponse,
    uploadId: string,
    ticket: string,
    appOrigin?: string | null,
    options?: HandleContentPutOptions,
  ): Promise<void> {
    const payload = this.verifyUploadTicket(ticket, uploadId);
    if (!payload) {
      this.sendContentError(
        res,
        403,
        "forbidden",
        "Invalid or expired upload ticket",
        appOrigin,
      );
      return;
    }

    const canAccept = options?.canAcceptUpload ?? this.canAcceptUpload;
    if (
      this.inFlightUploads.has(uploadId) ||
      this.inFlightUploads.has(payload.k) ||
      this.hasObjectKey(payload.k) ||
      (payload.sk !== undefined && this.hasObjectKey(payload.sk)) ||
      (canAccept !== undefined && !canAccept(uploadId))
    ) {
      this.sendContentError(
        res,
        409,
        "conflict",
        "Upload ticket has already been used",
        appOrigin,
      );
      return;
    }

    const rawLength = req.headers["content-length"];
    if (typeof rawLength !== "string" || !rawLength.trim()) {
      this.sendContentError(
        res,
        411,
        "invalid_input",
        "Content-Length header is required",
        appOrigin,
      );
      return;
    }
    const trimmedLength = rawLength.trim();
    if (!/^\d+$/.test(trimmedLength)) {
      this.sendContentError(
        res,
        400,
        "invalid_input",
        "Invalid Content-Length header",
        appOrigin,
      );
      return;
    }
    const contentLength = Number(trimmedLength);
    if (!Number.isSafeInteger(contentLength) || contentLength < 0) {
      this.sendContentError(
        res,
        400,
        "invalid_input",
        "Invalid Content-Length header",
        appOrigin,
      );
      return;
    }
    if (contentLength > payload.b) {
      this.sendContentError(
        res,
        413,
        "invalid_input",
        "Payload exceeds authorized upload size",
        appOrigin,
      );
      return;
    }
    if (contentLength !== payload.b) {
      this.sendContentError(
        res,
        400,
        "invalid_input",
        "Content-Length does not match authorized upload size",
        appOrigin,
      );
      return;
    }

    const targetPath = this.tmpPath(payload.k);
    const stagingPartPath = this.partPath(payload.k);
    this.inFlightUploads.add(uploadId);
    this.inFlightUploads.add(payload.k);

    try {
      try {
        await this.ensureDurableDirs();
      } catch {
        this.sendContentError(
          res,
          500,
          "internal",
          "Failed to prepare upload staging directory",
          appOrigin,
        );
        return;
      }

      // Fail fast if verified staging file already exists (atomic link below still guards races)
      try {
        await fs.promises.stat(targetPath);
        this.sendContentError(
          res,
          409,
          "conflict",
          "Upload ticket has already been used",
          appOrigin,
        );
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          this.sendContentError(
            res,
            500,
            "internal",
            "Failed to inspect upload staging path",
            appOrigin,
          );
          return;
        }
      }

      let handle: fs.promises.FileHandle;
      try {
        handle = await fs.promises.open(stagingPartPath, "wx", 0o600);
      } catch {
        this.sendContentError(
          res,
          500,
          "internal",
          "Failed to allocate staging file",
          appOrigin,
        );
        return;
      }

      let receivedBytes = 0;
      let overflowed = false;
      const hasher = crypto.createHash("sha256");
      const meter = new Transform({
        transform(chunk: Buffer | string, _encoding, callback) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          receivedBytes += buf.byteLength;
          if (receivedBytes > payload.b) {
            overflowed = true;
            callback(new Error("ATTACHMENT_SIZE_OVERFLOW"));
            return;
          }
          hasher.update(buf);
          callback(null, buf);
        },
      });

      let writeStream: fs.WriteStream | null = null;
      try {
        writeStream = handle.createWriteStream({ autoClose: true });
        await pipeline(req, meter, writeStream);
      } catch (err) {
        if (!writeStream) {
          await handle.close().catch(() => {});
        }
        if (overflowed) {
          this.sendContentError(
            res,
            413,
            "invalid_input",
            "Uploaded body exceeded authorized byte size",
            appOrigin,
          );
          return;
        }
        if (isBenignClientAbort(err) || req.destroyed) {
          this.sendContentError(
            res,
            400,
            "invalid_input",
            "Upload stream aborted before completion",
            appOrigin,
          );
          return;
        }
        this.sendContentError(
          res,
          500,
          "internal",
          "Upload stream failed",
          appOrigin,
        );
        return;
      }

      if (receivedBytes !== payload.b) {
        this.sendContentError(
          res,
          400,
          "invalid_input",
          "Received byte count does not match Content-Length",
          appOrigin,
        );
        return;
      }

      const actualSha = hasher.digest("hex");
      if (actualSha !== payload.s) {
        this.sendContentError(
          res,
          422,
          "invalid_input",
          "Uploaded content SHA-256 does not match declared sha256",
          appOrigin,
        );
        return;
      }

      // Re-check durable disk & DB acceptance immediately before atomic publish
      if (
        this.hasObjectKey(payload.k) ||
        (payload.sk !== undefined && this.hasObjectKey(payload.sk)) ||
        (canAccept !== undefined && !canAccept(uploadId))
      ) {
        this.sendContentError(
          res,
          409,
          "conflict",
          "Upload ticket has already been used",
          appOrigin,
        );
        return;
      }

      try {
        await this.atomicPublishPart(stagingPartPath, targetPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") {
          this.sendContentError(
            res,
            409,
            "conflict",
            "Upload ticket has already been used",
            appOrigin,
          );
          return;
        }
        this.sendContentError(
          res,
          500,
          "internal",
          "Failed to publish verified upload",
          appOrigin,
        );
        return;
      }

      this.applyMandatorySecurityHeaders(res, "file", "download", appOrigin);
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(
        JSON.stringify({
          ok: true,
          uploadId: payload.id,
          bytes: receivedBytes,
          sha256: actualSha,
        }),
      );
    } finally {
      this.inFlightUploads.delete(uploadId);
      this.inFlightUploads.delete(payload.k);
      await fs.promises.unlink(stagingPartPath).catch(() => {});
    }
  }

  async handleContentGet(
    req: IncomingMessage,
    res: ServerResponse,
    attId: string,
    ticket: string,
    appOrigin?: string | null,
    options?: HandleContentGetOptions,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      this.sendContentError(
        res,
        405,
        "invalid_input",
        "Method not allowed",
        appOrigin,
        { Allow: "GET, HEAD" },
      );
      return;
    }

    const payload = this.verifyDownloadTicket(ticket, attId);
    if (!payload) {
      this.sendContentError(
        res,
        403,
        "forbidden",
        "Invalid or expired download ticket",
        appOrigin,
      );
      return;
    }

    const checkRevoked =
      options?.isAttachmentRevoked ?? this.isAttachmentRevoked;
    if (checkRevoked?.(attId)) {
      this.sendContentError(
        res,
        404,
        "not_found",
        "Attachment content not found",
        appOrigin,
      );
      return;
    }

    const filePath = this.blobPath(payload.k);
    let fh: fs.promises.FileHandle | null = null;
    try {
      fh = await fs.promises.open(filePath, "r");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        this.sendContentError(
          res,
          404,
          "not_found",
          "Attachment content not found",
          appOrigin,
        );
        return;
      }
      this.sendContentError(
        res,
        500,
        "internal",
        "Failed to read attachment metadata",
        appOrigin,
      );
      return;
    }

    try {
      let stat: fs.Stats;
      try {
        stat = await fh.stat();
      } catch {
        this.sendContentError(
          res,
          500,
          "internal",
          "Failed to read attachment metadata",
          appOrigin,
        );
        return;
      }

      if (!stat.isFile()) {
        this.sendContentError(
          res,
          404,
          "not_found",
          "Attachment content not found",
          appOrigin,
        );
        return;
      }

      // Reject truncated or corrupted on-disk blobs against HMAC-signed expected byte count
      if (stat.size !== payload.b) {
        this.sendContentError(
          res,
          500,
          "internal",
          "Attachment byte length mismatch",
          appOrigin,
        );
        return;
      }

      const totalSize = stat.size;
      const rawRange = req.headers.range;
      // RFC 9110 §13.1.5: signed content responses omit ETag/Last-Modified validators,
      // so any If-Range header fails to match and MUST fall back to a 200 OK full body.
      // RFC 9110 §14.2: ignore Range when method is not GET or range unit is not `bytes=`.
      const hasIfRange = req.headers["if-range"] !== undefined;
      let parsedRange: ParsedByteRange | null = null;
      if (method === "GET" && !hasIfRange && rawRange !== undefined) {
        const rangeVal = (
          Array.isArray(rawRange) ? rawRange.join(",") : rawRange
        ).trim();
        if (/^bytes=/i.test(rangeVal)) {
          parsedRange = parseSingleByteRange(rangeVal, totalSize);
          if (!parsedRange) {
            this.sendContentError(
              res,
              416,
              "invalid_input",
              "Requested range not satisfiable",
              appOrigin,
              { "Content-Range": `bytes */${totalSize}` },
            );
            return;
          }
        }
      }

      // Authoritative synchronous revocation check IMMEDIATELY before committing response headers
      // and streaming bytes — zero awaits between checkRevoked() and res.writeHead().
      if (checkRevoked?.(attId)) {
        this.sendContentError(
          res,
          404,
          "not_found",
          "Attachment content not found",
          appOrigin,
        );
        return;
      }

      const headers: Record<string, string> = {
        "Content-Security-Policy": buildContentCspHeader(
          payload.ch,
          payload.pm,
          appOrigin,
        ),
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "private, no-store",
        "Content-Type": payload.m,
        "Content-Disposition": buildContentDisposition(payload.fn, payload.pm),
        "Accept-Ranges": "bytes",
      };

      if (parsedRange) {
        const chunkLen = parsedRange.end - parsedRange.start + 1;
        headers["Content-Range"] = `bytes ${parsedRange.start}-${parsedRange.end}/${totalSize}`;
        headers["Content-Length"] = String(chunkLen);
        res.writeHead(206, headers);
        try {
          await pipeline(
            fh.createReadStream({
              start: parsedRange.start,
              end: parsedRange.end,
              autoClose: false,
            }),
            res,
          );
        } catch (err) {
          if (!isBenignClientAbort(err) && !res.writableEnded) {
            res.destroy();
          }
        }
        return;
      }

      headers["Content-Length"] = String(totalSize);
      res.writeHead(200, headers);
      if (method === "HEAD" || totalSize === 0) {
        res.end();
        return;
      }

      try {
        await pipeline(fh.createReadStream({ autoClose: false }), res);
      } catch (err) {
        if (!isBenignClientAbort(err) && !res.writableEnded) {
          res.destroy();
        }
      }
    } finally {
      await fh.close().catch(() => {});
    }
  }
}
