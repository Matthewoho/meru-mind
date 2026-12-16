import crypto from "node:crypto";
import type { DbPort } from "../ports.js";

/** Dedicated private provenance HTTP header (strictly separate from public MindPulse `X-Meru-Session-Id`). */
export const ORIGIN_SESSION_HEADER = "X-Meru-Origin-Session-Id";
/** Dedicated private provenance environment variable (strictly separate from public MindPulse `MERU_MIND_SESSION_ID`). */
export const ORIGIN_SESSION_ENV = "MERU_MIND_ORIGIN_SESSION_ID";

/** Per-organization HMAC key prefix inside SQLite `meta` (never exported in slices). */
export const ORIGIN_SESSION_HMAC_META_PREFIX = "origin_session_hmac_key:v1:";
const ORIGIN_SESSION_HMAC_DOMAIN = "meru-mind:origin-session:v1\0";
const ORIGIN_SESSION_ROW_MAC_DOMAIN = "meru-mind:origin-session-row:v1\0";

/** Public opaque comparable pseudonym format (`sh_` + 32 lowercase hex chars = 128-bit RFC 2104 truncation). */
export const OPAQUE_ORIGIN_SESSION_HASH_RE = /^sh_[0-9a-f]{32}$/;

/** Persisted v0.9.8+ DB prefix distinguishing stored pseudonyms from any pre-v0.9.8 raw value. */
export const STORED_ORIGIN_SESSION_HASH_PREFIX = "v1:";
/** Canonical persisted v0.9.8+ DB format (`v1:sh_<32hex>:<16hex>` with per-row HMAC tag). */
export const STORED_ORIGIN_SESSION_HASH_RE =
  /^v1:(sh_[0-9a-f]{32}):([0-9a-f]{16})$/;

/** Prefix used to transport non-unframed UTF-8 provenance safely inside ASCII HTTP headers. */
const ORIGIN_SESSION_UTF8B64_PREFIX = "utf8b64:";
const UNFRAMED_WIRE_ASCII_RE = /^[\x20-\x7e]+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_UTF8B64_HEADER_PAYLOAD_LEN = 1400;

/** Maximum raw input UTF-16 length accepted for private origin session provenance. */
export const MAX_RAW_ORIGIN_SESSION_LEN = 256;

const RESERVED_FALLBACK_ORIGIN_SESSIONS = new Set([
  "default",
  "unknown",
  "anonymous",
  "none",
  "null",
  "undefined",
  "browser",
  "cli",
  "mcp",
  "http",
  "stdio",
  "claude",
  "codex",
  "gemini",
  "cursor",
  "antigravity",
  "windsurf",
  "claude-code",
  "opencode",
  "codex-cli",
  "gemini-cli",
  "antigravity-ide",
  "cursor-agent",
  "windsurf-agent",
  "vscode",
  "terminal",
  "shell",
  "local",
  "remote",
  "agent",
  "human",
  "system",
]);

function hasControlOrLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= str.length) return true;
      const next = str.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a raw caller-supplied private session identifier with zero coercion.
 * Rejects Pulse fallback tags (`default`, `~derived:...`, bare client hints), C0/DEL/C1 control
 * chars, lone surrogates, leading/trailing whitespace (including BOM U+FEFF), blank strings, and
 * oversized raw strings (> 256 UTF-16 code units). Returns the exact unmodified input when valid.
 */
export function validateRawOriginSessionInput(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  if (raw.length === 0 || raw.length > MAX_RAW_ORIGIN_SESSION_LEN) return null;
  if (hasControlOrLoneSurrogate(raw)) return null;
  if (raw !== raw.trim()) return null;
  const lower = raw.toLowerCase();
  if (lower.startsWith("~derived:") || lower.startsWith("derived:")) {
    return null;
  }
  if (RESERVED_FALLBACK_ORIGIN_SESSIONS.has(lower)) return null;
  return raw;
}

/**
 * Encodes a validated private origin session identifier for safe, comma-proof ASCII HTTP header
 * transport. Plain printable ASCII values without commas or a literal `utf8b64:` prefix pass
 * through verbatim; non-ASCII UTF-8 values, comma-containing IDs, and literal `utf8b64:` ASCII
 * strings are losslessly wrapped as `utf8b64:<base64url(utf8)>` so wire framing is a strictly
 * disjoint canonical bijection that never confuses proxy comma-coalesced duplicate headers.
 */
export function encodeOriginSessionHeaderValue(raw: unknown): string | null {
  const validated = validateRawOriginSessionInput(raw);
  if (!validated) return null;
  if (
    UNFRAMED_WIRE_ASCII_RE.test(validated) &&
    !validated.startsWith(ORIGIN_SESSION_UTF8B64_PREFIX) &&
    !validated.includes(",")
  ) {
    return validated;
  }
  return `${ORIGIN_SESSION_UTF8B64_PREFIX}${Buffer.from(validated, "utf8").toString("base64url")}`;
}

/**
 * Decodes an incoming `X-Meru-Origin-Session-Id` HTTP header value with strict canonicality.
 * Supports unframed printable ASCII values (without commas or `utf8b64:` prefix) as well as
 * canonical `utf8b64:<base64url>` payloads for non-ASCII UTF-8, comma-containing IDs, or literal
 * `utf8b64:` values, rejecting unframed commas (proxy-coalesced duplicate headers), non-canonical
 * encodings, leading/trailing whitespace or BOM, invalid UTF-8, and control/surrogate characters.
 */
export function decodeOriginSessionHeaderValue(
  rawHeader: unknown,
): string | null {
  if (typeof rawHeader !== "string") return null;
  if (
    rawHeader.length === 0 ||
    hasControlOrLoneSurrogate(rawHeader) ||
    rawHeader !== rawHeader.trim()
  ) {
    return null;
  }
  if (rawHeader.startsWith(ORIGIN_SESSION_UTF8B64_PREFIX)) {
    const b64 = rawHeader.slice(ORIGIN_SESSION_UTF8B64_PREFIX.length);
    if (
      b64.length === 0 ||
      b64.length > MAX_UTF8B64_HEADER_PAYLOAD_LEN ||
      !BASE64URL_RE.test(b64)
    ) {
      return null;
    }
    const buf = Buffer.from(b64, "base64url");
    if (buf.toString("base64url") !== b64) return null;
    let decoded: string;
    try {
      decoded = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(buf);
    } catch {
      return null;
    }
    const validated = validateRawOriginSessionInput(decoded);
    if (!validated) return null;
    if (encodeOriginSessionHeaderValue(validated) !== rawHeader) {
      return null;
    }
    return validated;
  }
  if (rawHeader.includes(",")) return null;
  const validated = validateRawOriginSessionInput(rawHeader);
  if (!validated) return null;
  if (encodeOriginSessionHeaderValue(validated) !== rawHeader) {
    return null;
  }
  return validated;
}

/** True iff `value` is a canonical public opaque pseudonym (`sh_<32hex>`). */
export function isOpaqueOriginSessionHash(
  value: string | null | undefined,
): value is string {
  return typeof value === "string" && OPAQUE_ORIGIN_SESSION_HASH_RE.test(value);
}

/** True iff `value` matches the syntactic v0.9.8+ persisted DB pseudonym format (`v1:sh_<32hex>:<16hex>`). */
export function isStoredOriginSessionHash(
  value: string | null | undefined,
): value is string {
  return typeof value === "string" && STORED_ORIGIN_SESSION_HASH_RE.test(value);
}

/** Namespaced `meta` table key for an organization's private HMAC secret. */
export function originSessionHmacMetaKey(orgId: string): string {
  return `${ORIGIN_SESSION_HMAC_META_PREFIX}${orgId}`;
}

/** True iff a `meta` key holds private origin-session HMAC key material (never exportable). */
export function isOriginSessionMetaKey(key: string): boolean {
  return key.startsWith(ORIGIN_SESSION_HMAC_META_PREFIX);
}

/**
 * Computes the deterministic 128-bit organization-scoped opaque pseudonym (`sh_<32hex>`)
 * from a validated raw session identifier and 32-byte hex HMAC key.
 */
export function computeOriginSessionHash(
  hmacKeyHex: string,
  rawSessionId: string,
): string {
  const digest = crypto
    .createHmac("sha256", Buffer.from(hmacKeyHex, "hex"))
    .update(`${ORIGIN_SESSION_HMAC_DOMAIN}${rawSessionId}`, "utf8")
    .digest("hex");
  return `sh_${digest.slice(0, 32)}`;
}

/**
 * Computes the 64-bit (16-hex) per-row MAC binding a persisted public pseudonym (`sh_<32hex>`)
 * to its specific `entryId` under the organization's HMAC key, preventing any legacy pre-v0.9.8
 * raw value from masquerading as a v0.9.8+ persisted pseudonym.
 */
export function computeOriginSessionRowMac(
  hmacKeyHex: string,
  entryId: string,
  publicHash: string,
): string {
  return crypto
    .createHmac("sha256", Buffer.from(hmacKeyHex, "hex"))
    .update(`${ORIGIN_SESSION_ROW_MAC_DOMAIN}${entryId}\0${publicHash}`, "utf8")
    .digest("hex")
    .slice(0, 16);
}

/**
 * Cryptographically verifies that `stored` is a genuine v0.9.8+ per-row authenticated
 * pseudonym (`v1:sh_<32hex>:<16hex>`) minted for `entryId` under `hmacKeyHex`.
 */
export function isVerifiedStoredOriginSessionHash(
  stored: string | null | undefined,
  entryId: string | null | undefined,
  hmacKeyHex: string | null | undefined,
): boolean {
  if (typeof stored !== "string") return false;
  const match = STORED_ORIGIN_SESSION_HASH_RE.exec(stored);
  if (!match) return false;
  if (typeof entryId !== "string" || entryId.length === 0) return false;
  if (typeof hmacKeyHex !== "string" || !/^[0-9a-f]{64}$/.test(hmacKeyHex)) {
    return false;
  }
  const expected = computeOriginSessionRowMac(hmacKeyHex, entryId, match[1]!);
  return crypto.timingSafeEqual(
    Buffer.from(match[2]!, "hex"),
    Buffer.from(expected, "hex"),
  );
}

/**
 * Reads an organization's existing HMAC key without mutating storage (safe for reads & rejected writes).
 */
export function getOriginSessionHmacKey(
  db: DbPort,
  orgId: string,
): string | null {
  const raw = db.getMeta(originSessionHmacMetaKey(orgId));
  if (!raw || !/^[0-9a-f]{64}$/.test(raw)) return null;
  return raw;
}

/**
 * Reads or lazily creates an organization's 32-byte random HMAC key inside an active write transaction.
 * MUST ONLY be called on a committed insert path after all authorization, validation, and replay checks pass.
 */
export function getOrCreateOriginSessionHmacKey(
  db: DbPort,
  orgId: string,
): string {
  const existing = getOriginSessionHmacKey(db, orgId);
  if (existing) return existing;
  const fresh = crypto.randomBytes(32).toString("hex");
  db.setMeta(originSessionHmacMetaKey(orgId), fresh);
  return fresh;
}

/**
 * Persists private session provenance as a per-row authenticated versioned pseudonym
 * (`v1:sh_<32hex>:<16hex>`). Returns `null` when no valid private session identifier was supplied.
 * MUST ONLY be called inside the successful insert path of a write transaction.
 */
export function resolveStoredOriginSession(
  db: DbPort,
  orgId: string,
  rawSessionId: unknown,
  entryId: string,
): string | null {
  const validated = validateRawOriginSessionInput(rawSessionId);
  if (!validated) return null;
  const keyHex = getOrCreateOriginSessionHmacKey(db, orgId);
  const publicHash = computeOriginSessionHash(keyHex, validated);
  const rowMac = computeOriginSessionRowMac(keyHex, entryId, publicHash);
  return `${STORED_ORIGIN_SESSION_HASH_PREFIX}${publicHash}:${rowMac}`;
}

/**
 * Projects a stored `origin_session_id` column value onto a safe public pseudonym (`sh_<32hex>`).
 * - Fails closed (`undefined`) whenever `hmacKeyHex` is missing or invalid (an org without an
 *   HMAC key in `meta` cannot have minted a v0.9.8 pseudonym, so ANY stored value is a legacy
 *   raw string and MUST NEVER be echoed raw).
 * - Persisted v0.9.8+ `v1:sh_<32hex>:<16hex>` values whose per-row MAC verifies against
 *   `(entryId, hmacKeyHex)` return their authenticated `sh_<32hex>` pseudonym.
 * - Any other stored value (including pre-v0.9.8 raw strings shaped like `v1:sh_<32hex>` or
 *   forged `v1:sh_<32hex>:<16hex>`) is HMAC-hashed on the fly under `hmacKeyHex` and NEVER echoed raw.
 */
export function projectOriginSessionHash(
  stored: string | null | undefined,
  hmacKeyHex?: string | null,
  entryId?: string | null,
): string | undefined {
  if (!stored) return undefined;
  if (!hmacKeyHex || !/^[0-9a-f]{64}$/.test(hmacKeyHex)) {
    return undefined;
  }
  if (
    entryId &&
    isVerifiedStoredOriginSessionHash(stored, entryId, hmacKeyHex)
  ) {
    return STORED_ORIGIN_SESSION_HASH_RE.exec(stored)![1];
  }
  return computeOriginSessionHash(hmacKeyHex, stored);
}

/**
 * Central public projection helper: ALWAYS sets `originSessionId: null` and exposes
 * optional `originSessionHash` only when a safe pseudonym exists.
 */
export function sanitizePublicOriginSession<
  T extends {
    id?: string;
    originSessionId: string | null;
    originSessionHash?: string;
    redactedAt?: string | null;
  },
>(entry: T, hmacKeyHex?: string | null): T {
  const isRedacted =
    entry.redactedAt !== null && entry.redactedAt !== undefined;
  const hash = isRedacted
    ? undefined
    : entry.originSessionId === null &&
        entry.originSessionHash &&
        isOpaqueOriginSessionHash(entry.originSessionHash)
      ? entry.originSessionHash
      : projectOriginSessionHash(entry.originSessionId, hmacKeyHex, entry.id);
  const out: T = { ...entry, originSessionId: null };
  if (hash) {
    out.originSessionHash = hash;
  } else {
    delete out.originSessionHash;
  }
  return out;
}
