import {
  MindError,
  type AttachmentCard,
  type AttachmentChannel,
  type AttachmentInput,
  type AttachmentPreviewMode,
  type EntryAttachmentRecord,
} from "../types.js";

export const DEFAULT_MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
export const HARD_MAX_ATTACHMENT_BYTES = 100 * 1024 * 1024;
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
 * and whether isolated HTML/SVG sandboxing is allowed for this deployment.
 */
export function resolvePreviewMode(
  mime: string,
  channel: AttachmentChannel,
  sandboxAllowed: boolean,
): AttachmentPreviewMode {
  const norm = mime.split(";")[0]!.trim().toLowerCase();
  if (norm === "text/html" || channel === "html") {
    return sandboxAllowed ? "html-sandbox" : "download";
  }
  if (norm === "image/svg+xml") {
    return sandboxAllowed ? "image" : "download";
  }
  if (channel === "image") return "image";
  if (channel === "video") return "video";
  if (channel === "audio") return "audio";
  return "download";
}

/**
 * Channel-appropriate download ticket TTL in seconds:
 * - html / download: 60s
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
  const disposition = previewMode === "download" ? "attachment" : "inline";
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
    previewMode: resolvePreviewMode(blob.mime, blob.channel, sandboxAllowed),
  };
}

/**
 * Single shared helper for formatting attachment searchable text across
 * write FTS indexing, `rebuild()` FTS indexing, `syncEmbeddings()`, and `recall()` JS coverage.
 */
export function entryAttachmentText(
  blobs: ReadonlyArray<
    Pick<EntryAttachmentRecord, "filename" | "companionText" | "redactedAt">
  >,
): string {
  if (blobs.length === 0) return "";
  const parts: string[] = [];
  for (const blob of blobs) {
    if (blob.redactedAt !== null) continue;
    const filename = blob.filename.trim();
    const caption = blob.companionText.trim();
    if (filename && caption) {
      parts.push(`[attachment:${filename}] ${caption}`);
    } else if (caption) {
      parts.push(caption);
    } else if (filename) {
      parts.push(`[attachment:${filename}]`);
    }
  }
  return parts.join("\n");
}

export function appendAttachmentText(
  baseText: string,
  blobs: ReadonlyArray<
    Pick<EntryAttachmentRecord, "filename" | "companionText" | "redactedAt">
  >,
): string {
  const attText = entryAttachmentText(blobs);
  if (!attText) return baseText;
  return baseText ? `${baseText}\n${attText}` : attText;
}
