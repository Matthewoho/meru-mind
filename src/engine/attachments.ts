import crypto from "node:crypto";
import {
  buildDiacriticFoldMap,
  formatCjkFtsTerm,
  normalizeForFts,
  parseSearchQuery,
  type DiacriticFoldMap,
} from "../query/fts-query.js";
import {
  MindError,
  type AttachmentCard,
  type AttachmentChannel,
  type AttachmentInput,
  type AttachmentPreviewMode,
  type EntryAttachmentRecord,
  type MatchedAttachmentHint,
} from "../types.js";

export const DEFAULT_MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const HARD_MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const MAX_MARKDOWN_PREVIEW_BYTES = 262_144;
export const MAX_INDEXABLE_ATTACHMENT_BODY_CHARS = 128 * 1024;
export const MAX_INDEXABLE_ATTACHMENT_READ_BYTES =
  MAX_INDEXABLE_ATTACHMENT_BODY_CHARS * 4 + 16;
export const MAX_INDEXABLE_ATTACHMENT_BODY_BYTES =
  MAX_INDEXABLE_ATTACHMENT_READ_BYTES;
export const MAX_MATCHED_ATTACHMENTS_PER_ITEM = 3;
export const MAX_ATTACHMENTS_PER_ENTRY = 10;
export const MAX_UNCONSUMED_UPLOADS_PER_ACTOR = 20;
export const MAX_UNCONSUMED_BYTES_PER_ACTOR = 1024 * 1024 * 1024;
export const MAX_CAPTION_CHARS = 20_000;
export const ATTACHMENT_CARD_CAPTION_MAX = 200;
export const UPLOAD_TICKET_TTL_SEC = 15 * 60;
export const PENDING_UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_ATTACHMENT_FILENAME_CHARS = 255;

export const OPAQUE_ATTACHMENT_NOT_FOUND =
  "Attachment not found in visible scope";
export const OPAQUE_UPLOAD_NOT_FOUND =
  "Attachment upload not found in visible scope";

const SAFE_MIME_RE =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/;
const SHA256_HEX_RE = /^[a-fA-F0-9]{64}$/;
const SAFE_UPLOAD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const FILENAME_CTRL_STRIP_RE =
  /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

const PASSIVE_IMAGE_MIMES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
]);
const VIDEO_MIMES = new Set<string>([
  "video/mp4",
  "video/webm",
  "video/quicktime",
]);
const AUDIO_MIMES = new Set<string>([
  "audio/mpeg",
  "audio/mp4",
  "audio/wav",
  "audio/ogg",
]);
const SAFE_DOWNLOAD_MIMES = new Set<string>([
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/zip",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/octet-stream",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
]);

const INDEXABLE_TEXT_EXTENSIONS = [".md", ".markdown", ".txt"] as const;
const INDEXABLE_TEXT_MIMES = new Set<string>([
  "text/markdown",
  "text/plain",
  "text/x-markdown",
  "application/octet-stream",
]);

/**
 * Returns true iff the attachment filename has a whitelisted plain-text/Markdown extension
 * (`.md`, `.markdown`, `.txt`) AND its declared MIME is a safe text MIME (or generic
 * `application/octet-stream` for `.md`/`.markdown`/`.txt`). Never matches HTML/SVG/PDF/media/Office.
 */
export function isIndexableAttachmentCandidate(
  filename: string,
  mime: string,
): boolean {
  if (typeof filename !== "string" || typeof mime !== "string") return false;
  const lowerName = filename.trim().toLowerCase();
  if (
    !INDEXABLE_TEXT_EXTENSIONS.some((ext) => lowerName.endsWith(ext))
  ) {
    return false;
  }
  const baseMime = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return INDEXABLE_TEXT_MIMES.has(baseMime);
}

function sliceUtf16SurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
  if (buf.length === 0) return buf;
  // Walk back at most 3 continuation bytes (0b10xxxxxx) to inspect the lead byte.
  let idx = buf.length - 1;
  let contCount = 0;
  while (idx >= 0 && contCount < 3 && (buf[idx]! & 0xc0) === 0x80) {
    idx -= 1;
    contCount += 1;
  }
  if (idx < 0) return buf;
  const lead = buf[idx]!;
  let expectedLen = 1;
  if ((lead & 0x80) === 0x00) expectedLen = 1;
  else if ((lead & 0xe0) === 0xc0) expectedLen = 2;
  else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
  else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
  else return buf; // invalid lead byte — let fatal TextDecoder reject it
  const actualLen = buf.length - idx;
  if (actualLen < expectedLen) {
    return buf.subarray(0, idx);
  }
  return buf;
}

/**
 * Reads up to `maxBytes` from a stream without buffering arbitrarily large attachments in memory.
 */
export async function readBoundedAttachmentBuffer(
  stream: NodeJS.ReadableStream,
  maxBytes = MAX_INDEXABLE_ATTACHMENT_READ_BYTES,
): Promise<{ buffer: Buffer; streamTruncated: boolean }> {
  const chunks: Buffer[] = [];
  let total = 0;
  let streamTruncated = false;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk);
    if (total + buf.length > maxBytes) {
      const remaining = maxBytes - total;
      if (remaining > 0) {
        chunks.push(buf.subarray(0, remaining));
        total += remaining;
      }
      streamTruncated = true;
      const destroyable = stream as { destroy?: () => void };
      if (typeof destroyable.destroy === "function") {
        destroyable.destroy();
      }
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  const combined = Buffer.concat(chunks, total);
  return {
    buffer: streamTruncated ? trimIncompleteTrailingUtf8(combined) : combined,
    streamTruncated,
  };
}

export type VerifiedAttachmentPrefixResult =
  | {
      ok: true;
      buffer: Buffer;
      streamTruncated: boolean;
      actualBytes: number;
      actualSha256: string;
    }
  | {
      ok: false;
      reason: "integrity_mismatch";
      actualBytes: number;
      actualSha256: string;
    };

/**
 * Streams an entire attachment to EOF while verifying exact byte count and SHA-256 digest,
 * retaining at most `maxPrefixBytes` in memory for bounded text extraction.
 */
export async function readVerifiedAttachmentPrefix(
  stream: NodeJS.ReadableStream,
  expected: { bytes: number; sha256: string },
  maxPrefixBytes = MAX_INDEXABLE_ATTACHMENT_BODY_BYTES,
): Promise<VerifiedAttachmentPrefixResult> {
  const expectedSha =
    typeof expected.sha256 === "string"
      ? expected.sha256.trim().toLowerCase()
      : "";
  const cap =
    Number.isFinite(maxPrefixBytes) && maxPrefixBytes >= 0
      ? Math.floor(maxPrefixBytes)
      : MAX_INDEXABLE_ATTACHMENT_BODY_BYTES;
  const hasher = crypto.createHash("sha256");
  const chunks: Buffer[] = [];
  let prefixBytes = 0;
  let actualBytes = 0;
  let streamTruncated = false;

  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : typeof chunk === "string"
        ? Buffer.from(chunk, "utf8")
        : Buffer.from(chunk);
    if (buf.length === 0) continue;
    hasher.update(buf);
    actualBytes += buf.length;
    if (prefixBytes < cap) {
      const remaining = cap - prefixBytes;
      if (buf.length <= remaining) {
        chunks.push(buf);
        prefixBytes += buf.length;
      } else {
        chunks.push(buf.subarray(0, remaining));
        prefixBytes += remaining;
        streamTruncated = true;
      }
    } else {
      streamTruncated = true;
    }
  }

  const actualSha256 = hasher.digest("hex");
  if (
    !Number.isSafeInteger(expected.bytes) ||
    expected.bytes < 0 ||
    actualBytes !== expected.bytes ||
    !SHA256_HEX_RE.test(expectedSha) ||
    actualSha256 !== expectedSha
  ) {
    return {
      ok: false,
      reason: "integrity_mismatch",
      actualBytes,
      actualSha256,
    };
  }

  const combined = Buffer.concat(chunks, prefixBytes);
  return {
    ok: true,
    buffer: streamTruncated ? trimIncompleteTrailingUtf8(combined) : combined,
    streamTruncated,
    actualBytes,
    actualSha256,
  };
}

export type ExtractedAttachmentBodyClassification =
  | { status: "extracted"; text: string; truncated: boolean }
  | { status: "empty_text" }
  | { status: "non_indexable" };

/**
 * Classifies and extracts bounded UTF-8 searchable body text from whitelisted
 * `.md`/`.markdown`/`.txt` attachments, distinguishing permanently empty/whitespace-only
 * text files (`empty_text`) from non-whitelisted, NUL-containing, or invalid UTF-8
 * files (`non_indexable`).
 */
export function classifyAndExtractAttachmentBodyText(params: {
  filename: string;
  mime: string;
  buffer: Buffer | Uint8Array;
  streamTruncated?: boolean;
}): ExtractedAttachmentBodyClassification {
  if (!isIndexableAttachmentCandidate(params.filename, params.mime)) {
    return { status: "non_indexable" };
  }
  const buf = Buffer.isBuffer(params.buffer)
    ? params.buffer
    : Buffer.from(params.buffer);
  if (buf.length === 0) {
    return { status: "empty_text" };
  }
  if (buf.includes(0)) {
    return { status: "non_indexable" };
  }
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return { status: "non_indexable" };
  }
  const trimmed = decoded.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    return { status: "empty_text" };
  }
  if (trimmed.length > MAX_INDEXABLE_ATTACHMENT_BODY_CHARS) {
    return {
      status: "extracted",
      text: sliceUtf16SurrogateSafe(
        trimmed,
        MAX_INDEXABLE_ATTACHMENT_BODY_CHARS,
      ),
      truncated: true,
    };
  }
  return {
    status: "extracted",
    text: trimmed,
    truncated: Boolean(params.streamTruncated),
  };
}

/**
 * Extracts bounded UTF-8 searchable body text from whitelisted `.md`/`.markdown`/`.txt` attachments.
 * Rejects non-whitelisted extensions/MIMEs (e.g. `.html`, `.svg`, `.pdf`, images, binary),
 * buffers containing NUL (`0x00`) bytes, and invalid UTF-8 sequences.
 */
export function extractIndexableAttachmentBodyText(params: {
  filename: string;
  mime: string;
  buffer: Buffer | Uint8Array;
  streamTruncated?: boolean;
}): { text: string; truncated: boolean } | null {
  const classified = classifyAndExtractAttachmentBodyText(params);
  if (classified.status !== "extracted") {
    return null;
  }
  return { text: classified.text, truncated: classified.truncated };
}

/**
 * Domain-separated redacted_blocklist key for attachment SHA-256 digests.
 * Non-hex prefix prevents non-attachment hash lookups (e.g. `/v1/import/verify`)
 * from ever acting as a cross-realm oracle for redacted attachments.
 */
export function attachmentBlocklistKey(sha256: string): string {
  return `att:${sha256.trim().toLowerCase()}`;
}

export interface NormalizedAttachmentMime {
  mime: string;
  channel: AttachmentChannel;
  active: boolean;
}

/**
 * Normalizes a caller-supplied MIME string against the server whitelist.
 * Never trusts content sniffing; strips parameters and normalizes any unlisted
 * or malformed MIME fail-closed to `application/octet-stream` (`file`, `active: false`).
 */
export function normalizeAttachmentMime(
  rawMime: string,
): NormalizedAttachmentMime {
  const base =
    typeof rawMime === "string"
      ? rawMime.split(";")[0]!.trim().toLowerCase()
      : "";
  if (!base || !SAFE_MIME_RE.test(base)) {
    return {
      mime: "application/octet-stream",
      channel: "file",
      active: false,
    };
  }
  if (PASSIVE_IMAGE_MIMES.has(base)) {
    return { mime: base, channel: "image", active: false };
  }
  if (base === "image/svg+xml") {
    return { mime: "image/svg+xml", channel: "image", active: true };
  }
  if (VIDEO_MIMES.has(base)) {
    return { mime: base, channel: "video", active: false };
  }
  if (AUDIO_MIMES.has(base)) {
    return { mime: base, channel: "audio", active: false };
  }
  if (base === "text/html") {
    return { mime: "text/html", channel: "html", active: true };
  }
  if (SAFE_DOWNLOAD_MIMES.has(base)) {
    return { mime: base, channel: "file", active: false };
  }
  return {
    mime: "application/octet-stream",
    channel: "file",
    active: false,
  };
}

/**
 * Resolves the server-authoritative preview mode from normalized MIME, channel,
 * and deployment preview capabilities (fail-closed to `download`).
 */
export function resolvePreviewMode(
  mime: string,
  channel: AttachmentChannel,
  sandboxAllowed: boolean,
  opts?: { bytes?: number; markdownPreviewAllowed?: boolean },
): AttachmentPreviewMode {
  const norm = mime.split(";")[0]!.trim().toLowerCase();
  if (norm === "text/html" || channel === "html") {
    return sandboxAllowed ? "html-sandbox" : "download";
  }
  if (norm === "image/svg+xml") {
    return sandboxAllowed ? "image" : "download";
  }
  if (norm === "text/markdown") {
    if (
      opts?.markdownPreviewAllowed === true &&
      typeof opts.bytes === "number" &&
      Number.isInteger(opts.bytes) &&
      opts.bytes >= 0 &&
      opts.bytes <= MAX_MARKDOWN_PREVIEW_BYTES
    ) {
      return "markdown";
    }
    return "download";
  }
  if (channel === "image") return "image";
  if (channel === "video") return "video";
  if (channel === "audio") return "audio";
  return "download";
}

/**
 * Channel-appropriate download ticket TTL in seconds:
 * - html / markdown / download: 60s
 * - image: 300s
 * - video / audio: 3600s (Range seeks re-request the same signed URL)
 */
export function downloadTicketTtlSec(
  channel: AttachmentChannel,
  previewMode: AttachmentPreviewMode,
): number {
  if (
    channel === "html" ||
    previewMode === "html-sandbox" ||
    previewMode === "markdown" ||
    previewMode === "download"
  ) {
    return 60;
  }
  if (channel === "image") {
    return 300;
  }
  if (channel === "video" || channel === "audio") {
    return 3600;
  }
  return 60;
}

export function resolveMaxAttachmentBytes(raw?: number): number {
  if (raw === undefined) {
    return DEFAULT_MAX_ATTACHMENT_BYTES;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > HARD_MAX_ATTACHMENT_BYTES
  ) {
    throw new MindError(
      "INVALID_INPUT",
      `maxAttachmentBytes must be an integer between 1 and ${HARD_MAX_ATTACHMENT_BYTES}`,
    );
  }
  return raw;
}

export function sanitizeAttachmentFilename(raw: string): string {
  if (typeof raw !== "string") {
    throw new MindError("INVALID_INPUT", "Attachment filename must be a string");
  }
  if (raw.includes("\0")) {
    throw new MindError(
      "INVALID_INPUT",
      "Attachment filename cannot contain NUL bytes",
    );
  }
  if (LONE_SURROGATE_RE.test(raw)) {
    throw new MindError(
      "INVALID_INPUT",
      "Attachment filename must be well-formed Unicode",
    );
  }
  const segments = raw
    .replace(/\\/g, "/")
    .split("/")
    .filter((seg) => seg.length > 0);
  const leaf = segments.length > 0 ? segments[segments.length - 1]! : "";
  const cleaned = leaf.replace(FILENAME_CTRL_STRIP_RE, "").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid attachment filename: "${raw}"`,
    );
  }
  if (cleaned.length > MAX_ATTACHMENT_FILENAME_CHARS) {
    throw new MindError(
      "INVALID_INPUT",
      `Attachment filename exceeds ${MAX_ATTACHMENT_FILENAME_CHARS} characters`,
    );
  }
  return cleaned;
}

export function validateSha256Hex(raw: string): string {
  if (typeof raw !== "string") {
    throw new MindError(
      "INVALID_INPUT",
      "sha256 must be a 64-character hexadecimal string",
    );
  }
  const trimmed = raw.trim();
  if (!SHA256_HEX_RE.test(trimmed)) {
    throw new MindError(
      "INVALID_INPUT",
      "sha256 must be a 64-character hexadecimal SHA-256 digest",
    );
  }
  return trimmed.toLowerCase();
}

export function validateAttachmentCaption(raw: string): string {
  if (typeof raw !== "string") {
    throw new MindError(
      "INVALID_INPUT",
      "Attachment caption is required and must be a string",
    );
  }
  if (raw.includes("\0")) {
    throw new MindError(
      "INVALID_INPUT",
      "Attachment caption cannot contain NUL bytes",
    );
  }
  if (LONE_SURROGATE_RE.test(raw)) {
    throw new MindError(
      "INVALID_INPUT",
      "Attachment caption must be well-formed Unicode",
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new MindError(
      "INVALID_INPUT",
      "Attachment caption is required and cannot be empty",
    );
  }
  if (trimmed.length > MAX_CAPTION_CHARS) {
    throw new MindError(
      "INVALID_INPUT",
      `Attachment caption exceeds maximum length of ${MAX_CAPTION_CHARS} characters`,
    );
  }
  return trimmed;
}

export function validateAttachmentInputs(
  raw: AttachmentInput[] | undefined,
): AttachmentInput[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new MindError(
      "INVALID_INPUT",
      "attachments must be an array of { uploadId, caption }",
    );
  }
  if (raw.length > MAX_ATTACHMENTS_PER_ENTRY) {
    throw new MindError(
      "INVALID_INPUT",
      `Too many attachments: received ${raw.length}, maximum is ${MAX_ATTACHMENTS_PER_ENTRY} per entry`,
    );
  }
  const seen = new Set<string>();
  const normalized: AttachmentInput[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MindError(
        "INVALID_INPUT",
        `attachments[${i}] must be an object with { uploadId, caption }`,
      );
    }
    const uploadId =
      typeof item.uploadId === "string" ? item.uploadId.trim() : "";
    if (!uploadId || !SAFE_UPLOAD_ID_RE.test(uploadId)) {
      throw new MindError(
        "INVALID_INPUT",
        `attachments[${i}].uploadId is invalid`,
      );
    }
    if (seen.has(uploadId)) {
      throw new MindError(
        "INVALID_INPUT",
        `Duplicate attachment uploadId "${uploadId}" in the same write request`,
      );
    }
    seen.add(uploadId);
    const caption = validateAttachmentCaption(item.caption);
    normalized.push({ uploadId, caption });
  }
  return normalized;
}

export function buildContentDisposition(
  filename: string,
  previewMode: AttachmentPreviewMode,
): string {
  const safeName = filename
    .replace(FILENAME_CTRL_STRIP_RE, "")
    .replace(/[/\\]/g, "_")
    .trim() || "attachment";
  const disposition =
    previewMode === "download" || previewMode === "markdown"
      ? "attachment"
      : "inline";
  const asciiFallback =
    safeName
      .replace(/[^\x20-\x7e]/g, "_")
      .replace(/["\\;]/g, "_")
      .trim() || "attachment";
  const encoded = encodeURIComponent(safeName).replace(
    /['()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function normalizeSafeFrameAncestor(raw?: string | null): string {
  const trimmed = raw?.trim();
  if (!trimmed) return "'self'";
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password
    ) {
      return "'self'";
    }
    return parsed.origin;
  } catch {
    return "'self'";
  }
}

/**
 * Builds the mandatory CSP header for `/_meru/content/*` responses.
 * Invariant:
 * - EVERY response emits `sandbox` (opaque null origin; never `allow-same-origin`).
 * - ONLY `html` + `html-sandbox` appends `allow-scripts`.
 * - ALWAYS sets `default-src 'none'`, `connect-src 'none'`, `form-action 'none'`,
 *   and `frame-ancestors <origin or 'self'>`.
 * - Caller must NEVER emit `X-Frame-Options: DENY`.
 */
export function buildContentCspHeader(
  channel: AttachmentChannel,
  previewMode: AttachmentPreviewMode,
  frameAncestorOrigin?: string | null,
): string {
  const frameAncestor = normalizeSafeFrameAncestor(frameAncestorOrigin);
  if (channel === "html" && previewMode === "html-sandbox") {
    return `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${frameAncestor}`;
  }
  if (channel === "image" && previewMode === "image") {
    return `sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${frameAncestor}`;
  }
  return `sandbox; default-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors ${frameAncestor}`;
}

function truncateCaptionSurrogateSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return "…";
  let end = maxChars - 1;
  // Avoid splitting a UTF-16 surrogate pair
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

export function toAttachmentCard(
  blob: EntryAttachmentRecord,
  sandboxAllowed: boolean,
  markdownPreviewAllowed = false,
): AttachmentCard {
  return {
    id: blob.id,
    filename: blob.filename,
    mime: blob.mime,
    bytes: blob.bytes,
    caption: truncateCaptionSurrogateSafe(
      blob.companionText,
      ATTACHMENT_CARD_CAPTION_MAX,
    ),
    previewMode: resolvePreviewMode(blob.mime, blob.channel, sandboxAllowed, {
      bytes: blob.bytes,
      markdownPreviewAllowed,
    }),
  };
}

const UNICODE61_DIACRITIC_STRIP_RE = /(?![\u3099\u309A])\p{Mn}/gu;
const UNICODE61_TOKEN_RE = /[\p{L}\p{N}\p{Co}]+/gu;
const UNICODE61_OCCURRENCE_EDGE_RE = /^[\p{L}\p{M}\p{N}\p{Co}]$/u;
const CJK_EDGE_CHAR_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const FTS_LITERAL_PHRASE_RE = /"((?:[^"]|"")+)"(\*)?/g;
const MATCHED_IN_PRIORITY: Record<MatchedAttachmentHint["matchedIn"], number> = {
  both: 4,
  filename: 3,
  caption: 2,
  body: 1,
};

function foldUnicode61Diacritics(text: string): string {
  return text
    .normalize("NFD")
    .replace(UNICODE61_DIACRITIC_STRIP_RE, "")
    .normalize("NFKC");
}

/**
 * Pure mirror of SQLite FTS5 `unicode61` (`remove_diacritics 1`) tokenization
 * after `normalizeForFts()` so lexical attachment attribution never disagrees
 * with FTS5 on Unicode boundaries or diacritics (e.g. `deploy` != `prédeploy`,
 * `cafe` == `café.md`).
 */
export function tokenizeLikeFts5Unicode61(text: string): string[] {
  const ftsNorm = normalizeForFts(text);
  if (!ftsNorm) return [];
  const folded = foldUnicode61Diacritics(ftsNorm).toLowerCase();
  return folded.match(UNICODE61_TOKEN_RE) ?? [];
}

function hasContiguousTokenPhrase(
  fieldTokens: readonly string[],
  phraseTokens: readonly string[],
  lastTokenIsPrefix = false,
): boolean {
  const pLen = phraseTokens.length;
  if (pLen === 0 || pLen > fieldTokens.length) return false;
  const maxStart = fieldTokens.length - pLen;
  const lastIdx = pLen - 1;
  for (let i = 0; i <= maxStart; i += 1) {
    let ok = true;
    for (let j = 0; j < lastIdx; j += 1) {
      if (fieldTokens[i + j] !== phraseTokens[j]) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    const fieldLast = fieldTokens[i + lastIdx]!;
    const phraseLast = phraseTokens[lastIdx]!;
    if (lastTokenIsPrefix ? fieldLast.startsWith(phraseLast) : fieldLast === phraseLast) {
      return true;
    }
  }
  return false;
}

interface ParsedDatePhrase {
  tokens: string[];
  prefix: boolean;
}

function parseDateLiteralFtsPhrases(ftsLiteralExpr: string): ParsedDatePhrase[] {
  const out: ParsedDatePhrase[] = [];
  FTS_LITERAL_PHRASE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FTS_LITERAL_PHRASE_RE.exec(ftsLiteralExpr)) !== null) {
    const rawPhrase = m[1]!.replace(/""/g, '"');
    const tokens = tokenizeLikeFts5Unicode61(rawPhrase);
    if (tokens.length > 0) {
      out.push({ tokens, prefix: Boolean(m[2]) });
    }
  }
  return out;
}

/**
 * Extracts exact raw occurrence slices from `fieldText` matching an identifier's
 * boundary-aware regex over diacritic-folded text, expanded outward over adjacent
 * non-CJK SQLite `unicode61` token characters (`[\p{L}\p{M}\p{N}\p{Co}]`) so fused
 * PUA/diacritic/letter prefixes (e.g. `\uE000agent-worker`, `nộte-id`) are verified
 * on the exact single occurrence without cross-occurrence or cross-concept borrowing.
 */
function extractIdentifierOccurrences(
  fieldText: string,
  getFoldMap: () => DiacriticFoldMap,
  matchRegex: RegExp,
): string[] {
  if (!fieldText) return [];
  const hasNonAscii = NON_ASCII_RE.test(fieldText);
  const foldMap = hasNonAscii ? getFoldMap() : null;
  const scanText = foldMap ? foldMap.folded : fieldText;
  const flags = matchRegex.flags.includes("g")
    ? matchRegex.flags
    : `${matchRegex.flags}g`;
  const re = new RegExp(matchRegex.source, flags);
  const out: string[] = [];
  const seen = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = re.exec(scanText)) !== null && out.length < 2048) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const mStart = m.index;
    const mEnd = mStart + m[0].length;
    // Allow overlapping occurrences (e.g. `note_-_note` in `\uE000note_-_note_-_note`)
    // and bound by UNIQUE candidate strings (`out.length < 256`) so repeated identical
    // rejected decoys never crowd out a later valid occurrence.
    re.lastIndex = mStart + 1;
    let origStart: number;
    let origEnd: number;
    if (foldMap) {
      if (
        mStart >= foldMap.startMap.length ||
        mEnd <= mStart ||
        mEnd - 1 >= foldMap.endMap.length
      ) {
        continue;
      }
      origStart = foldMap.startMap[mStart]!;
      origEnd = foldMap.endMap[mEnd - 1]!;
    } else {
      origStart = mStart;
      origEnd = mEnd;
    }

    while (origStart > 0) {
      const prevCode = fieldText.charCodeAt(origStart - 1);
      const stepBack =
        origStart >= 2 &&
        prevCode >= 0xdc00 &&
        prevCode <= 0xdfff &&
        fieldText.charCodeAt(origStart - 2) >= 0xd800 &&
        fieldText.charCodeAt(origStart - 2) <= 0xdbff
          ? 2
          : 1;
      const ch = fieldText.slice(origStart - stepBack, origStart);
      if (
        !UNICODE61_OCCURRENCE_EDGE_RE.test(ch) ||
        CJK_EDGE_CHAR_RE.test(ch)
      ) {
        break;
      }
      origStart -= stepBack;
    }

    while (origEnd < fieldText.length) {
      const cp = fieldText.codePointAt(origEnd)!;
      const step = cp > 0xffff ? 2 : 1;
      const ch = fieldText.slice(origEnd, origEnd + step);
      if (
        !UNICODE61_OCCURRENCE_EDGE_RE.test(ch) ||
        CJK_EDGE_CHAR_RE.test(ch)
      ) {
        break;
      }
      origEnd += step;
    }

    const rawOcc = fieldText.slice(origStart, origEnd);
    if (rawOcc && !seen.has(rawOcc)) {
      seen.add(rawOcc);
      out.push(rawOcc);
    }
  }
  return out;
}

type ScoringProbe =
  | {
      kind: "cjk";
      ftsExpr: string;
      foldedTerm: string;
      isSingleChar: boolean;
    }
  | {
      kind: "word";
      ftsExpr: string;
      phraseTokens: string[];
    }
  | {
      kind: "identifier";
      ftsExpr: string;
      matchRegex: RegExp;
      phraseTokens: string[];
    }
  | {
      kind: "date";
      ftsExpr: string;
      datePhrases: ParsedDatePhrase[];
    };

/**
 * Deterministically verifies which non-redacted direct attachments lexically match
 * a search query in filename, caption, or both. Uses the same NFKC + CJK bigram +
 * FTS5 `unicode61` tokenizer parity as `SeaEngine` via per-concept single-transaction
 * SQLite FTS5 batch probing (with single-occurrence identifier verification) so
 * attribution never fabricates hits, borrows across concepts/occurrences, or inflates
 * ranking via JS diacritic fallback.
 */
export function findLexicalMatchedAttachments(
  query: string,
  attachments: readonly EntryAttachmentRecord[],
  maxCount = MAX_MATCHED_ATTACHMENTS_PER_ITEM,
  options?: {
    matchFtsTexts?: (
      ftsExpression: string,
      normalizedTexts: readonly string[],
    ) => Set<number>;
    matchFtsTextsBatch?: (
      ftsExpressions: readonly string[],
      normalizedTexts: readonly string[],
    ) => Set<number>[];
  },
): MatchedAttachmentHint[] {
  if (typeof query !== "string" || !query.trim() || attachments.length === 0) {
    return [];
  }
  const limit = Number.isFinite(maxCount)
    ? Math.max(0, Math.floor(maxCount))
    : MAX_MATCHED_ATTACHMENTS_PER_ITEM;
  if (limit === 0) return [];

  const parsed = parseSearchQuery(query, { extractDates: true });
  const dateConcepts = parsed.dateConcepts ?? [];
  if (parsed.concepts.length === 0 && dateConcepts.length === 0) {
    return [];
  }

  const activeAttachments = attachments.filter(
    (att) => att.redactedAt === null,
  );
  if (activeAttachments.length === 0) {
    return [];
  }

  const probes: ScoringProbe[] = [];
  const seenNonIdExprs = new Set<string>();
  let hasIdentifierProbes = false;

  for (const concept of parsed.concepts) {
    if (concept.isCjk) {
      for (const term of concept.terms) {
        const ftsExpr = formatCjkFtsTerm(term).trim();
        if (!ftsExpr || seenNonIdExprs.has(ftsExpr)) continue;
        const foldedTerm = foldUnicode61Diacritics(
          term.normalize("NFKC"),
        ).toLowerCase();
        if (!foldedTerm) continue;
        seenNonIdExprs.add(ftsExpr);
        probes.push({
          kind: "cjk",
          ftsExpr,
          foldedTerm,
          isSingleChar: Array.from(foldedTerm).length === 1,
        });
      }
      continue;
    }

    const ftsExpr = concept.ftsGroupExpr?.trim();
    if (!ftsExpr) continue;
    if (concept.isIdentifier && concept.matchRegex) {
      hasIdentifierProbes = true;
      probes.push({
        kind: "identifier",
        ftsExpr,
        matchRegex: concept.matchRegex,
        phraseTokens: tokenizeLikeFts5Unicode61(concept.ftsPhrase),
      });
    } else if (!seenNonIdExprs.has(ftsExpr)) {
      seenNonIdExprs.add(ftsExpr);
      probes.push({
        kind: "word",
        ftsExpr,
        phraseTokens: tokenizeLikeFts5Unicode61(concept.ftsPhrase),
      });
    }
  }

  for (const dc of dateConcepts) {
    const ftsExpr = dc.ftsLiteralExpr?.trim();
    if (!ftsExpr || seenNonIdExprs.has(ftsExpr)) continue;
    seenNonIdExprs.add(ftsExpr);
    probes.push({
      kind: "date",
      ftsExpr,
      datePhrases: parseDateLiteralFtsPhrases(ftsExpr),
    });
  }

  if (probes.length === 0) {
    return [];
  }

  const fnFoldMapCache: Array<DiacriticFoldMap | undefined> = new Array(
    activeAttachments.length,
  );
  const capFoldMapCache: Array<DiacriticFoldMap | undefined> = new Array(
    activeAttachments.length,
  );
  const bodyFoldMapCache: Array<DiacriticFoldMap | undefined> = new Array(
    activeAttachments.length,
  );
  const getFnFoldMap = (i: number): DiacriticFoldMap => {
    let fm = fnFoldMapCache[i];
    if (!fm) {
      fm = buildDiacriticFoldMap(activeAttachments[i]!.filename);
      fnFoldMapCache[i] = fm;
    }
    return fm;
  };
  const getCapFoldMap = (i: number): DiacriticFoldMap => {
    let fm = capFoldMapCache[i];
    if (!fm) {
      fm = buildDiacriticFoldMap(activeAttachments[i]!.companionText);
      capFoldMapCache[i] = fm;
    }
    return fm;
  };
  const getBodyFoldMap = (i: number): DiacriticFoldMap => {
    let fm = bodyFoldMapCache[i];
    if (!fm) {
      fm = buildDiacriticFoldMap(activeAttachments[i]!.bodyText ?? "");
      bodyFoldMapCache[i] = fm;
    }
    return fm;
  };

  interface ScoredMatch {
    id: string;
    filename: string;
    matchedIn: MatchedAttachmentHint["matchedIn"];
    distinctMatchedTerms: number;
    totalFieldMatches: number;
    ordinal: number;
  }

  const scored: ScoredMatch[] = [];
  const batchMatcher =
    options?.matchFtsTextsBatch ??
    (options?.matchFtsTexts
      ? (exprs: readonly string[], texts: readonly string[]) =>
          exprs.map((expr) => options.matchFtsTexts!(expr, texts))
      : null);

  if (batchMatcher) {
    const normalizedTexts: string[] = new Array(activeAttachments.length * 3);
    for (let i = 0; i < activeAttachments.length; i += 1) {
      const att = activeAttachments[i]!;
      normalizedTexts[i * 3] = normalizeForFts(att.filename);
      normalizedTexts[i * 3 + 1] = normalizeForFts(att.companionText);
      normalizedTexts[i * 3 + 2] = att.bodyText
        ? normalizeForFts(att.bodyText)
        : "";
    }

    const idOccIndices = new Map<
      number,
      { fn: number[][]; cap: number[][]; body: number[][] }
    >();
    if (hasIdentifierProbes) {
      const occNormToIdx = new Map<string, number>();
      const internOccurrence = (rawOcc: string): number | null => {
        const norm = normalizeForFts(rawOcc);
        if (!norm) return null;
        let idx = occNormToIdx.get(norm);
        if (idx === undefined) {
          idx = normalizedTexts.length;
          normalizedTexts.push(norm);
          occNormToIdx.set(norm, idx);
        }
        return idx;
      };

      for (let pIdx = 0; pIdx < probes.length; pIdx += 1) {
        const probe = probes[pIdx]!;
        if (probe.kind !== "identifier") continue;
        const fnLists: number[][] = new Array(activeAttachments.length);
        const capLists: number[][] = new Array(activeAttachments.length);
        const bodyLists: number[][] = new Array(activeAttachments.length);
        for (let i = 0; i < activeAttachments.length; i += 1) {
          const att = activeAttachments[i]!;
          const fnOccs = extractIdentifierOccurrences(
            att.filename,
            () => getFnFoldMap(i),
            probe.matchRegex,
          );
          const fnIdxs: number[] = [];
          for (const occ of fnOccs) {
            const idx = internOccurrence(occ);
            if (idx !== null) fnIdxs.push(idx);
          }
          fnLists[i] = fnIdxs;

          const capOccs = extractIdentifierOccurrences(
            att.companionText,
            () => getCapFoldMap(i),
            probe.matchRegex,
          );
          const capIdxs: number[] = [];
          for (const occ of capOccs) {
            const idx = internOccurrence(occ);
            if (idx !== null) capIdxs.push(idx);
          }
          capLists[i] = capIdxs;

          const bodyText = att.bodyText ?? "";
          if (bodyText) {
            const bodyOccs = extractIdentifierOccurrences(
              bodyText,
              () => getBodyFoldMap(i),
              probe.matchRegex,
            );
            const bodyIdxs: number[] = [];
            for (const occ of bodyOccs) {
              const idx = internOccurrence(occ);
              if (idx !== null) bodyIdxs.push(idx);
            }
            bodyLists[i] = bodyIdxs;
          } else {
            bodyLists[i] = [];
          }
        }
        idOccIndices.set(pIdx, { fn: fnLists, cap: capLists, body: bodyLists });
      }
    }

    const probeHitSets = batchMatcher(
      probes.map((p) => p.ftsExpr),
      normalizedTexts,
    );

    for (let i = 0; i < activeAttachments.length; i += 1) {
      const att = activeAttachments[i]!;
      let fnMatches = 0;
      let capMatches = 0;
      let bodyMatches = 0;
      let distinctMatchedTerms = 0;

      for (let pIdx = 0; pIdx < probes.length; pIdx += 1) {
        const hits = probeHitSets[pIdx];
        if (!hits || hits.size === 0) continue;
        const probe = probes[pIdx]!;
        let hitFn = false;
        let hitCap = false;
        let hitBody = false;

        if (probe.kind === "identifier") {
          const entry = idOccIndices.get(pIdx);
          const fnIdxs = entry?.fn[i];
          if (fnIdxs) {
            for (let k = 0; k < fnIdxs.length; k += 1) {
              if (hits.has(fnIdxs[k]!)) {
                hitFn = true;
                break;
              }
            }
          }
          const capIdxs = entry?.cap[i];
          if (capIdxs) {
            for (let k = 0; k < capIdxs.length; k += 1) {
              if (hits.has(capIdxs[k]!)) {
                hitCap = true;
                break;
              }
            }
          }
          const bodyIdxs = entry?.body[i];
          if (bodyIdxs) {
            for (let k = 0; k < bodyIdxs.length; k += 1) {
              if (hits.has(bodyIdxs[k]!)) {
                hitBody = true;
                break;
              }
            }
          }
        } else {
          hitFn = hits.has(i * 3);
          hitCap = hits.has(i * 3 + 1);
          hitBody = hits.has(i * 3 + 2);
        }

        if (hitFn) fnMatches += 1;
        if (hitCap) capMatches += 1;
        if (hitBody) bodyMatches += 1;
        if (hitFn || hitCap || hitBody) distinctMatchedTerms += 1;
      }

      if (fnMatches === 0 && capMatches === 0 && bodyMatches === 0) continue;

      const matchedIn: MatchedAttachmentHint["matchedIn"] =
        fnMatches > 0 && capMatches > 0
          ? "both"
          : fnMatches > 0
            ? "filename"
            : capMatches > 0
              ? "caption"
              : "body";

      scored.push({
        id: att.id,
        filename: att.filename,
        matchedIn,
        distinctMatchedTerms,
        totalFieldMatches: fnMatches + capMatches + bodyMatches,
        ordinal: att.ordinal,
      });
    }
  } else {
    for (let i = 0; i < activeAttachments.length; i += 1) {
      const att = activeAttachments[i]!;
      const fnTokens = tokenizeLikeFts5Unicode61(att.filename);
      const fnTokenSet = new Set(fnTokens);
      const capTokens = tokenizeLikeFts5Unicode61(att.companionText);
      const capTokenSet = new Set(capTokens);
      const bodyText = att.bodyText ?? "";
      const bodyTokens = bodyText ? tokenizeLikeFts5Unicode61(bodyText) : [];
      const bodyTokenSet = new Set(bodyTokens);

      let fnMatches = 0;
      let capMatches = 0;
      let bodyMatches = 0;
      let distinctMatchedTerms = 0;

      for (const probe of probes) {
        let hitFn = false;
        let hitCap = false;
        let hitBody = false;

        if (probe.kind === "cjk") {
          hitFn = probe.isSingleChar
            ? fnTokens.some((tok) => tok.startsWith(probe.foldedTerm))
            : fnTokenSet.has(probe.foldedTerm);
          hitCap = probe.isSingleChar
            ? capTokens.some((tok) => tok.startsWith(probe.foldedTerm))
            : capTokenSet.has(probe.foldedTerm);
          hitBody =
            bodyTokens.length > 0 &&
            (probe.isSingleChar
              ? bodyTokens.some((tok) => tok.startsWith(probe.foldedTerm))
              : bodyTokenSet.has(probe.foldedTerm));
        } else if (probe.kind === "identifier") {
          const fnOccs = extractIdentifierOccurrences(
            att.filename,
            () => getFnFoldMap(i),
            probe.matchRegex,
          );
          hitFn = fnOccs.some((occ) =>
            hasContiguousTokenPhrase(
              tokenizeLikeFts5Unicode61(occ),
              probe.phraseTokens,
            ),
          );
          const capOccs = extractIdentifierOccurrences(
            att.companionText,
            () => getCapFoldMap(i),
            probe.matchRegex,
          );
          hitCap = capOccs.some((occ) =>
            hasContiguousTokenPhrase(
              tokenizeLikeFts5Unicode61(occ),
              probe.phraseTokens,
            ),
          );
          if (bodyText) {
            const bodyOccs = extractIdentifierOccurrences(
              bodyText,
              () => getBodyFoldMap(i),
              probe.matchRegex,
            );
            hitBody = bodyOccs.some((occ) =>
              hasContiguousTokenPhrase(
                tokenizeLikeFts5Unicode61(occ),
                probe.phraseTokens,
              ),
            );
          }
        } else if (probe.kind === "word") {
          hitFn = hasContiguousTokenPhrase(fnTokens, probe.phraseTokens);
          hitCap = hasContiguousTokenPhrase(capTokens, probe.phraseTokens);
          hitBody =
            bodyTokens.length > 0 &&
            hasContiguousTokenPhrase(bodyTokens, probe.phraseTokens);
        } else {
          hitFn = probe.datePhrases.some((p) =>
            hasContiguousTokenPhrase(fnTokens, p.tokens, p.prefix),
          );
          hitCap = probe.datePhrases.some((p) =>
            hasContiguousTokenPhrase(capTokens, p.tokens, p.prefix),
          );
          hitBody =
            bodyTokens.length > 0 &&
            probe.datePhrases.some((p) =>
              hasContiguousTokenPhrase(bodyTokens, p.tokens, p.prefix),
            );
        }

        if (hitFn) fnMatches += 1;
        if (hitCap) capMatches += 1;
        if (hitBody) bodyMatches += 1;
        if (hitFn || hitCap || hitBody) distinctMatchedTerms += 1;
      }

      if (fnMatches === 0 && capMatches === 0 && bodyMatches === 0) continue;

      const matchedIn: MatchedAttachmentHint["matchedIn"] =
        fnMatches > 0 && capMatches > 0
          ? "both"
          : fnMatches > 0
            ? "filename"
            : capMatches > 0
              ? "caption"
              : "body";

      scored.push({
        id: att.id,
        filename: att.filename,
        matchedIn,
        distinctMatchedTerms,
        totalFieldMatches: fnMatches + capMatches + bodyMatches,
        ordinal: att.ordinal,
      });
    }
  }

  if (scored.length === 0) return [];

  scored.sort(
    (a, b) =>
      MATCHED_IN_PRIORITY[b.matchedIn] - MATCHED_IN_PRIORITY[a.matchedIn] ||
      b.distinctMatchedTerms - a.distinctMatchedTerms ||
      b.totalFieldMatches - a.totalFieldMatches ||
      a.ordinal - b.ordinal ||
      a.id.localeCompare(b.id),
  );

  return scored.slice(0, limit).map(({ id, filename, matchedIn }) => ({
    id,
    filename,
    matchedIn,
  }));
}

/**
 * Single shared helper for formatting attachment searchable text across
 * write FTS indexing, `rebuild()` FTS indexing, `syncEmbeddings()`, and `recall()` JS coverage.
 */
export function entryAttachmentText(
  blobs: ReadonlyArray<
    Pick<
      EntryAttachmentRecord,
      "filename" | "companionText" | "bodyText" | "redactedAt"
    >
  >,
): string {
  if (blobs.length === 0) return "";
  const parts: string[] = [];
  for (const blob of blobs) {
    if (blob.redactedAt !== null) continue;
    const filename = blob.filename.trim();
    const caption = blob.companionText.trim();
    const bodyText = blob.bodyText?.trim() ?? "";
    let header = "";
    if (filename && caption) {
      header = `[attachment:${filename}] ${caption}`;
    } else if (caption) {
      header = caption;
    } else if (filename) {
      header = `[attachment:${filename}]`;
    }
    if (header && bodyText) {
      parts.push(`${header}\n${bodyText}`);
    } else if (bodyText) {
      parts.push(bodyText);
    } else if (header) {
      parts.push(header);
    }
  }
  return parts.join("\n");
}

export function appendAttachmentText(
  baseText: string,
  blobs: ReadonlyArray<
    Pick<
      EntryAttachmentRecord,
      "filename" | "companionText" | "bodyText" | "redactedAt"
    >
  >,
): string {
  const attText = entryAttachmentText(blobs);
  if (!attText) return baseText;
  return baseText ? `${baseText}\n${attText}` : attText;
}
