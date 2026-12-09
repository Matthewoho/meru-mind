import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  HARD_MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_ENTRY,
  sanitizeAttachmentFilename,
  validateAttachmentCaption,
} from "./engine/attachments.js";
import { formatShellSafeArg } from "./engine/refs.js";
import type { MindEngine } from "./index.js";
import type { MindSurface } from "./surface.js";
import type { LocalMindSurface } from "./surface-local.js";
import {
  MindError,
  type AttachmentInput,
  type MindErrorCode,
  type Sensitivity,
} from "./types.js";

const EXT_TO_MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".html": "text/html",
  ".htm": "text/html",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".log": "text/plain",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
};

export interface PreparedCliAttachment {
  filePath: string;
  filename: string;
  mime: string;
  bytes: number;
  sha256: string;
  caption: string;
}

export function inferAttachmentMimeFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return EXT_TO_MIME[ext] ?? "application/octet-stream";
}

function mapHttpStatusToMindErrorCode(statusCode: number): MindErrorCode {
  if (statusCode === 401 || statusCode === 403) return "ACCESS_DENIED";
  if (statusCode === 404) return "NOT_FOUND";
  if (statusCode === 409) return "CONFLICT";
  return "INVALID_INPUT";
}

async function hashLocalFileStreaming(
  filePath: string,
  maxBytes: number,
): Promise<{ bytes: number; sha256: string }> {
  const hasher = crypto.createHash("sha256");
  let bytes = 0;
  const stream = fs.createReadStream(filePath);
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.byteLength;
      if (bytes > maxBytes) {
        stream.destroy();
        throw new MindError(
          "INVALID_INPUT",
          `Attachment "${path.basename(filePath)}" exceeds maximum size of ${maxBytes} bytes`,
        );
      }
      hasher.update(buf);
    }
  } finally {
    if (!stream.destroyed) {
      stream.destroy();
    }
  }
  return { bytes, sha256: hasher.digest("hex") };
}

/**
 * Validates paired `--attach` and `--attach-caption` flags before touching any storage,
 * and streams each local file once to compute exact byte size and SHA-256 (zero whole-file RAM reads).
 */
export async function prepareCliAttachments(params: {
  attachPaths: string[];
  attachCaptions: string[];
  sensitivity?: Sensitivity;
  maxBytes?: number;
  commandLabel: "write" | "raw add";
}): Promise<PreparedCliAttachment[]> {
  const { attachPaths, attachCaptions, sensitivity, commandLabel } = params;
  if (attachPaths.length !== attachCaptions.length) {
    throw new MindError(
      "INVALID_INPUT",
      `Mismatched attachment flags for "${commandLabel}": received ${attachPaths.length} --attach and ${attachCaptions.length} --attach-caption (counts must match and pair in order)`,
      {
        try:
          commandLabel === "write"
            ? 'meru-mind write --title "<title>" --body "<body>" --attach <path> --attach-caption "<description>"'
            : 'meru-mind raw add --kind artifact --text "<text>" --attach <path> --attach-caption "<description>"',
      },
    );
  }
  if (attachPaths.length === 0) {
    return [];
  }
  if (sensitivity === "secret") {
    throw new MindError(
      "INVALID_INPUT",
      "Secret entries cannot accept file attachments",
    );
  }
  if (attachPaths.length > MAX_ATTACHMENTS_PER_ENTRY) {
    throw new MindError(
      "INVALID_INPUT",
      `Too many attachments: received ${attachPaths.length}, maximum is ${MAX_ATTACHMENTS_PER_ENTRY} per entry`,
    );
  }

  const maxBytes = params.maxBytes ?? HARD_MAX_ATTACHMENT_BYTES;
  const validatedMeta: Array<{
    filePath: string;
    filename: string;
    mime: string;
    caption: string;
  }> = [];

  // Pass 1: fail fast on any invalid caption, missing file, directory, or oversized file before hashing/uploading
  for (let i = 0; i < attachPaths.length; i += 1) {
    const rawPath = attachPaths[i] ?? "";
    const rawCaption = attachCaptions[i] ?? "";
    const caption = validateAttachmentCaption(rawCaption);
    const trimmedPath = rawPath.trim();
    if (!trimmedPath) {
      throw new MindError(
        "INVALID_INPUT",
        `Attachment path at --attach #${i + 1} cannot be empty`,
      );
    }
    const filePath = path.resolve(trimmedPath);
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(filePath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new MindError("NOT_FOUND", `Attachment file not found: ${filePath}`);
      }
      throw new MindError(
        "INVALID_INPUT",
        `Cannot read attachment file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!st.isFile()) {
      throw new MindError(
        "INVALID_INPUT",
        `Attachment path is not a regular file: ${filePath}`,
      );
    }
    const filename = sanitizeAttachmentFilename(path.basename(filePath));
    if (st.size > maxBytes) {
      throw new MindError(
        "INVALID_INPUT",
        `Attachment "${filename}" (${st.size} bytes) exceeds maximum size of ${maxBytes} bytes`,
      );
    }
    validatedMeta.push({
      filePath,
      filename,
      mime: inferAttachmentMimeFromFilename(filename),
      caption,
    });
  }

  // Pass 2: stream-hash each file once
  const prepared: PreparedCliAttachment[] = [];
  for (const item of validatedMeta) {
    const { bytes, sha256 } = await hashLocalFileStreaming(
      item.filePath,
      maxBytes,
    );
    prepared.push({
      ...item,
      bytes,
      sha256,
    });
  }
  return prepared;
}

/**
 * Streams a local file to a signed upload URL using `node:http` / `node:https` with an explicit
 * `Content-Length` header (never chunked transfer-encoding, zero whole-file RAM buffering).
 */
export async function streamFilePutToUrl(params: {
  url: string;
  headers: Record<string, string>;
  filePath: string;
  bytes: number;
}): Promise<void> {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(params.url);
  } catch {
    throw new MindError("INVALID_INPUT", "Invalid upload URL returned by server");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new MindError(
      "INVALID_INPUT",
      `Unsupported upload URL protocol: ${parsedUrl.protocol}`,
    );
  }

  const reqHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers)) {
    if (k.toLowerCase() === "content-length") continue;
    reqHeaders[k] = v;
  }
  reqHeaders["Content-Length"] = String(params.bytes);

  const client = parsedUrl.protocol === "https:" ? https : http;
  const req = client.request(parsedUrl, {
    method: "PUT",
    headers: reqHeaders,
  });

  const responsePromise = new Promise<{
    statusCode: number;
    bodyText: string;
  }>((resolve, reject) => {
    req.once("response", (res) => {
      const chunks: Buffer[] = [];
      let bodyBytes = 0;
      res.on("data", (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (bodyBytes < 65_536) {
          chunks.push(buf);
          bodyBytes += buf.byteLength;
        }
      });
      res.once("end", () => {
        resolve({
          statusCode: res.statusCode ?? 0,
          bodyText: Buffer.concat(chunks).toString("utf8"),
        });
      });
      res.once("error", reject);
    });
    req.once("error", reject);
  });
  // Prevent unhandled rejection if streaming fails before response settles
  responsePromise.catch(() => {});

  let pipeErr: unknown = null;
  try {
    await pipeline(fs.createReadStream(params.filePath), req);
  } catch (err) {
    pipeErr = err;
  }

  let response: { statusCode: number; bodyText: string };
  try {
    response = await responsePromise;
  } catch (reqErr) {
    throw new MindError(
      "INVALID_INPUT",
      `Attachment upload PUT failed: ${
        reqErr instanceof Error
          ? reqErr.message
          : pipeErr instanceof Error
            ? pipeErr.message
            : String(reqErr)
      }`,
    );
  }

  if (response.statusCode < 200 || response.statusCode >= 300) {
    let serverMsg = `Attachment upload PUT failed with HTTP ${response.statusCode}`;
    if (response.bodyText.trim()) {
      try {
        const parsed = JSON.parse(response.bodyText) as { message?: string };
        if (typeof parsed.message === "string" && parsed.message.trim()) {
          serverMsg = parsed.message.trim();
        }
      } catch {
        // ignore non-JSON error body
      }
    }
    throw new MindError(
      mapHttpStatusToMindErrorCode(response.statusCode),
      serverMsg,
    );
  }

  if (pipeErr) {
    throw new MindError(
      "INVALID_INPUT",
      `Attachment upload stream error: ${pipeErr instanceof Error ? pipeErr.message : String(pipeErr)}`,
    );
  }
}

export async function uploadCliAttachmentsRemote(
  surface: MindSurface,
  specs: PreparedCliAttachment[],
): Promise<AttachmentInput[]> {
  const uploaded: AttachmentInput[] = [];
  for (const spec of specs) {
    const ticket = await surface.createUploadTicket({
      filename: spec.filename,
      mime: spec.mime,
      bytes: spec.bytes,
      sha256: spec.sha256,
    });
    await streamFilePutToUrl({
      url: ticket.uploadUrl,
      headers: ticket.headers,
      filePath: spec.filePath,
      bytes: spec.bytes,
    });
    uploaded.push({
      uploadId: ticket.uploadId,
      caption: spec.caption,
    });
  }
  return uploaded;
}

export async function uploadCliAttachmentsLocal(params: {
  surface: LocalMindSurface;
  engine: MindEngine;
  specs: PreparedCliAttachment[];
}): Promise<AttachmentInput[]> {
  const { surface, engine, specs } = params;
  if (!engine.attachmentStorage.stageLocalStream) {
    throw new MindError(
      "INVALID_INPUT",
      "Configured attachment storage adapter does not support local direct staging; use remote serve mode.",
    );
  }
  const uploaded: AttachmentInput[] = [];
  for (const spec of specs) {
    const ticket = await surface.createUploadTicket({
      filename: spec.filename,
      mime: spec.mime,
      bytes: spec.bytes,
      sha256: spec.sha256,
    });
    const pending = engine.db.getPendingUpload(ticket.uploadId);
    if (!pending) {
      throw new MindError(
        "NOT_FOUND",
        "Pending upload record disappeared before local staging",
      );
    }
    await engine.attachmentStorage.stageLocalStream({
      uploadId: pending.uploadId,
      tmpKey: pending.tmpKey,
      finalKey: pending.storageKey,
      canAcceptUpload: (id) => {
        const row = engine.db.getPendingUpload(id);
        return Boolean(
          row &&
            row.consumedAt === null &&
            Date.parse(row.expiresAt) > Date.now(),
        );
      },
      source: fs.createReadStream(spec.filePath),
      expectBytes: spec.bytes,
      expectSha256: spec.sha256,
    });
    uploaded.push({
      uploadId: ticket.uploadId,
      caption: spec.caption,
    });
  }
  return uploaded;
}

/**
 * Validates `--out <path>` and `--force` BEFORE any download or network call.
 */
export function prepareAttachmentOutputPath(params: {
  outFlag: string;
  attachmentId: string;
  force: boolean;
}): string {
  const trimmed = params.outFlag.trim();
  if (!trimmed) {
    throw new MindError("INVALID_INPUT", "Flag --out requires a non-empty file path");
  }
  const outPath = path.resolve(trimmed);
  if (fs.existsSync(outPath)) {
    const st = fs.statSync(outPath);
    if (st.isDirectory()) {
      throw new MindError(
        "INVALID_INPUT",
        `Output path is a directory: ${outPath}`,
      );
    }
    if (!params.force) {
      throw new MindError(
        "CONFLICT",
        `Output file already exists: ${outPath} (pass --force to overwrite)`,
        {
          try: `meru-mind show ${params.attachmentId} --out ${formatShellSafeArg(trimmed)} --force`,
        },
      );
    }
  }
  return outPath;
}

export async function streamReadableToOutputFile(params: {
  openSource: () => NodeJS.ReadableStream;
  outPath: string;
  force: boolean;
  expectedBytes?: number;
}): Promise<number> {
  const { openSource, outPath, force, expectedBytes } = params;
  if (
    expectedBytes !== undefined &&
    (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0)
  ) {
    throw new MindError(
      "INVALID_INPUT",
      "Expected attachment byte size must be a non-negative integer",
    );
  }
  await fs.promises.mkdir(path.dirname(outPath), { recursive: true });

  // Fail fast before opening source stream if destination already exists and --force is not set.
  if (!force) {
    try {
      await fs.promises.access(outPath);
      throw new MindError(
        "CONFLICT",
        `Output file already exists: ${outPath} (pass --force to overwrite)`,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  }

  // Always stream into a private sibling temp file first so truncated/corrupted downloads
  // NEVER publish a partial file at outPath (regardless of --force).
  const tmpPath = `${outPath}.meru-dl-${crypto.randomBytes(6).toString("hex")}.tmp`;

  const handle = await fs.promises.open(tmpPath, "wx", 0o600);

  let writtenBytes = 0;
  let overflowed = false;
  const counter = new Transform({
    transform(chunk: Buffer | string, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      writtenBytes += buf.byteLength;
      if (expectedBytes !== undefined && writtenBytes > expectedBytes) {
        overflowed = true;
        callback(new Error("ATTACHMENT_DOWNLOAD_OVERFLOW"));
        return;
      }
      callback(null, buf);
    },
  });

  let source: NodeJS.ReadableStream | null = null;
  let writeStream: fs.WriteStream | null = null;
  let published = false;
  try {
    writeStream = handle.createWriteStream({ autoClose: true });
    source = openSource();
    await pipeline(source, counter, writeStream);
    if (expectedBytes !== undefined && writtenBytes !== expectedBytes) {
      throw new MindError(
        "INVALID_INPUT",
        `Downloaded attachment byte count (${writtenBytes}) does not match expected size (${expectedBytes})`,
      );
    }
    if (force) {
      await fs.promises.rename(tmpPath, outPath);
      published = true;
    } else {
      try {
        await fs.promises.link(tmpPath, outPath);
        published = true;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST") {
          throw new MindError(
            "CONFLICT",
            `Output file already exists: ${outPath} (pass --force to overwrite)`,
          );
        }
        if (code === "EXDEV") {
          // Same-directory fallback if hard-link is unsupported on filesystem
          try {
            await fs.promises.access(outPath);
            throw new MindError(
              "CONFLICT",
              `Output file already exists: ${outPath} (pass --force to overwrite)`,
            );
          } catch (accErr) {
            if ((accErr as NodeJS.ErrnoException).code !== "ENOENT") {
              throw accErr;
            }
          }
          await fs.promises.rename(tmpPath, outPath);
          published = true;
        } else {
          throw err;
        }
      }
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
  } catch (err) {
    if (
      source &&
      "destroy" in source &&
      typeof (source as { destroy?: unknown }).destroy === "function"
    ) {
      try {
        (source as { destroy: () => void }).destroy();
      } catch {
        // ignore stream destroy errors
      }
    }
    if (writeStream) {
      try {
        writeStream.destroy();
      } catch {
        // ignore writeStream destroy errors
      }
    } else {
      await handle.close().catch(() => {});
    }
    if (!published) {
      await fs.promises.unlink(tmpPath).catch(() => {});
    }
    if (overflowed && expectedBytes !== undefined) {
      throw new MindError(
        "INVALID_INPUT",
        `Downloaded attachment exceeded expected size (${expectedBytes} bytes)`,
      );
    }
    throw err;
  }

  return writtenBytes;
}

/**
 * Streams a signed attachment download URL directly to disk without ever logging or printing the URL.
 */
export async function streamUrlGetToOutputFile(params: {
  url: string;
  outPath: string;
  force: boolean;
  expectedBytes?: number;
  maxRedirects?: number;
}): Promise<number> {
  const maxRedirects = params.maxRedirects ?? 3;
  let currentUrl = params.url;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(currentUrl);
    } catch {
      throw new MindError("INVALID_INPUT", "Invalid attachment download URL");
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new MindError(
        "INVALID_INPUT",
        `Unsupported download URL protocol: ${parsedUrl.protocol}`,
      );
    }

    const client = parsedUrl.protocol === "https:" ? https : http;
    let res: http.IncomingMessage;
    try {
      res = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = client.request(parsedUrl, { method: "GET" }, resolve);
        req.once("error", reject);
        req.end();
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      throw new MindError(
        "INVALID_INPUT",
        `Attachment download request failed${code ? ` (${code})` : ""}`,
      );
    }

    const status = res.statusCode ?? 0;
    if (
      (status === 301 ||
        status === 302 ||
        status === 303 ||
        status === 307 ||
        status === 308) &&
      typeof res.headers.location === "string" &&
      res.headers.location.trim()
    ) {
      res.resume();
      if (hop === maxRedirects) {
        throw new MindError(
          "INVALID_INPUT",
          "Too many redirects while downloading attachment",
        );
      }
      currentUrl = new URL(res.headers.location.trim(), parsedUrl).toString();
      continue;
    }

    if (status !== 200) {
      res.resume();
      throw new MindError(
        mapHttpStatusToMindErrorCode(status),
        `Attachment download failed with HTTP ${status}`,
      );
    }

    if (params.expectedBytes !== undefined) {
      const rawCl = res.headers["content-length"];
      if (typeof rawCl === "string" && /^\d+$/.test(rawCl.trim())) {
        const declaredCl = Number(rawCl.trim());
        if (declaredCl !== params.expectedBytes) {
          res.resume();
          throw new MindError(
            "INVALID_INPUT",
            `Attachment download Content-Length (${declaredCl}) does not match expected size (${params.expectedBytes})`,
          );
        }
      }
    }

    res.pause();
    let earlyResErr: unknown = null;
    const onEarlyResErr = (err: unknown) => {
      earlyResErr = err;
    };
    res.on("error", onEarlyResErr);
    try {
      return await streamReadableToOutputFile({
        openSource: () => {
          res.off("error", onEarlyResErr);
          if (earlyResErr) {
            throw earlyResErr;
          }
          return res;
        },
        outPath: params.outPath,
        force: params.force,
        expectedBytes: params.expectedBytes,
      });
    } catch (err) {
      res.off("error", onEarlyResErr);
      res.destroy();
      if (err instanceof MindError) {
        throw err;
      }
      const code = (err as NodeJS.ErrnoException | null)?.code;
      throw new MindError(
        "INVALID_INPUT",
        `Attachment download stream failed${code ? ` (${code})` : ""}`,
      );
    }
  }

  throw new MindError("INVALID_INPUT", "Attachment download failed");
}
