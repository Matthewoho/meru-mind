import type { EmbedOptions, EmbedderPort } from "../ports.js";
import { MindError } from "../types.js";

export const DEFAULT_EMBED_QUERY_TIMEOUT_MS = 500;
export const DEFAULT_EMBED_BATCH_TIMEOUT_MS = 30_000;
export const DEFAULT_EMBED_BATCH_DEADLINE_MS = 45_000;
export const DEFAULT_EMBED_CIRCUIT_BREAKER_MS = 30_000;
export const MAX_ERROR_BODY_BYTES = 262_144;

export type EmbeddingErrorKind = "input_error" | "transient";

export interface ClassifyHttpErrorOptions {
  truncated?: boolean;
  contentType?: string;
}

/**
 * Typed transient/non-input embedding failure (network error, timeout, 408/429/5xx,
 * auth 401/403, provider/config HTTP 400/422 such as model_not_found or unsupported parameter,
 * malformed/wrong-dimension HTTP 200 response shape, circuit breaker open, redirect blocked,
 * or shared batch deadline exceeded).
 * Callers such as `SeaEngine.syncEmbeddings()` inspect `.transient === true` so transient/config
 * failures trigger backoff/retry instead of recursive poison-pill binary splits or burning terminal attempts.
 */
export class EmbeddingTransientError extends Error {
  readonly transient = true as const;
  readonly kind = "transient" as const;
  readonly status?: number;

  constructor(
    message: string,
    options?: { status?: number; cause?: unknown },
  ) {
    super(
      message,
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "EmbeddingTransientError";
    this.status = options?.status;
  }
}

export function isEmbeddingTransientError(
  err: unknown,
): err is EmbeddingTransientError {
  return (
    err instanceof EmbeddingTransientError ||
    Boolean(
      err &&
        typeof err === "object" &&
        (err as { transient?: unknown }).transient === true,
    )
  );
}

interface ParsedProviderErrorEntry {
  code: string;
  type: string;
  params: string[];
  locs: string[][];
  message: string;
}

const INPUT_LOCATION_SEGMENT_RE =
  /^(?:input|inputs|prompt|prompts|text|texts)$/i;

const NON_BODY_LOC_CONTAINER_RE = /^(?:query|path|header)$/i;

const LOC_CONTAINER_SEGMENT_RE = /^(?:body|query|path|header)$/i;

const NON_INPUT_CODE_OR_TYPE_RE =
  /extra_forbidden|model.*not.?found|invalid.*model|unknown.*model|unsupported.*(?:model|parameter)|unknown.*parameter|invalid_api_key|insufficient_quota|rate_limit|billing|unauthorized|forbidden/i;

const NON_INPUT_MESSAGE_RE =
  /\bparameter\b.*not supported|unsupported[\s_-]+param(?:eter)?|unknown[\s_-]+param(?:eter)?|unrecognized request argument|extra_forbidden|additional properties|dimensions?.*(?:exceeds?|limit|maximum|unsupported|invalid)|model.*not[\s_-]*found|invalid.*model|unknown.*model|unsupported.*model|does not exist|api.?key|unauthorized|permission|quota|billing|rate.?limit/i;

const POSITIVE_SELF_EXPLANATORY_INPUT_CODE_RE =
  /^(?:context_length_exceeded|input_too_long)$/i;

const POSITIVE_LOCATION_SCOPED_INPUT_TYPE_RE =
  /^(?:string_above_max_length|string_too_long|value_error\.any_str\.max_length)$/i;

const POSITIVE_INPUT_MESSAGE_RE =
  /maximum context length|context.?length.?exceeded|input.*too (?:long|large)|exceeds?.*(?:maximum|max)?\s*(?:context|input|token)\s*(?:length|limit|size)|token limit exceeded|invalid\s+utf-?8|unpaired surrogate|empty input|input.*must.*non-?empty|prompt.*too long/i;

function firstNonEmptyString(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return "";
}

function normalizeErrorLoc(raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  for (const seg of raw) {
    if (typeof seg === "string") {
      const trimmed = seg.trim();
      if (trimmed) out.push(trimmed);
    } else if (typeof seg === "number" && Number.isFinite(seg)) {
      out.push(String(seg));
    }
  }
  return out;
}

function deriveParamFromLoc(loc: readonly string[]): string {
  for (let i = loc.length - 1; i >= 0; i -= 1) {
    const seg = loc[i]!;
    if (!/^\d+$/.test(seg) && !LOC_CONTAINER_SEGMENT_RE.test(seg)) {
      return seg;
    }
  }
  return "";
}

function extractObjectErrorEntry(
  rec: Record<string, unknown>,
  fallbackMessage?: string,
): ParsedProviderErrorEntry | null {
  const locs: string[][] = [];
  const locA = normalizeErrorLoc(rec.loc);
  if (locA.length > 0) locs.push(locA);
  const locB = normalizeErrorLoc(rec.path);
  if (locB.length > 0) locs.push(locB);

  const params: string[] = [];
  for (const rawParam of [rec.param, rec.field]) {
    if (typeof rawParam === "string") {
      const trimmed = rawParam.trim();
      if (trimmed) params.push(trimmed);
    }
  }
  if (params.length === 0) {
    for (const loc of locs) {
      const derived = deriveParamFromLoc(loc);
      if (derived) params.push(derived);
    }
  }

  const code = firstNonEmptyString(rec.code);
  const type = firstNonEmptyString(rec.type);
  const message = firstNonEmptyString(
    rec.msg,
    rec.message,
    typeof rec.detail === "string" ? rec.detail : undefined,
    fallbackMessage,
  );
  if (code || type || params.length > 0 || locs.length > 0 || message) {
    return { code, type, params, locs, message };
  }
  return null;
}

function parseErrorArrayItems(
  items: unknown[],
  out: ParsedProviderErrorEntry[],
): void {
  for (const item of items) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) {
        out.push({
          code: "",
          type: "",
          params: [],
          locs: [],
          message: trimmed,
        });
      }
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const entry = extractObjectErrorEntry(item as Record<string, unknown>);
      if (entry) {
        out.push(entry);
      }
    }
  }
}

function parseProviderErrorBody(
  rawBody: string,
  isStructuredJson: boolean,
): { ok: true; entries: ParsedProviderErrorEntry[] } | { ok: false } {
  const trimmed = rawBody.trim();
  if (!trimmed) {
    // An empty body declared as JSON is an incomplete/malformed structured response.
    return isStructuredJson ? { ok: false } : { ok: true, entries: [] };
  }
  if (!isStructuredJson) {
    return {
      ok: true,
      entries: [{ code: "", type: "", params: [], locs: [], message: trimmed }],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Incomplete or malformed structured JSON must NEVER fall back to raw-text regex.
    return { ok: false };
  }
  if (typeof parsed === "string") {
    const msg = parsed.trim();
    return {
      ok: true,
      entries: msg
        ? [{ code: "", type: "", params: [], locs: [], message: msg }]
        : [],
    };
  }
  if (Array.isArray(parsed)) {
    const entries: ParsedProviderErrorEntry[] = [];
    parseErrorArrayItems(parsed, entries);
    return { ok: true, entries };
  }
  if (parsed && typeof parsed === "object") {
    const top = parsed as Record<string, unknown>;
    const nestedError =
      top.error && typeof top.error === "object" && !Array.isArray(top.error)
        ? (top.error as Record<string, unknown>)
        : null;

    const entries: ParsedProviderErrorEntry[] = [];

    // Preserve BOTH outer and nested error objects separately so neither can shadow
    // conflicting loc/path/param/field/code/type evidence on the other.
    const nestedEntry = nestedError
      ? extractObjectErrorEntry(nestedError)
      : null;
    if (nestedEntry) {
      entries.push(nestedEntry);
    }
    const outerEntry = extractObjectErrorEntry(
      top,
      typeof top.error === "string" ? top.error : undefined,
    );
    if (outerEntry) {
      entries.push(outerEntry);
    }

    // Parse ALL items in structured error arrays (FastAPI/Pydantic detail[], errors[], etc.)
    if (Array.isArray(top.detail)) {
      parseErrorArrayItems(top.detail, entries);
    }
    if (Array.isArray(top.errors)) {
      parseErrorArrayItems(top.errors, entries);
    }
    if (Array.isArray(top.error)) {
      parseErrorArrayItems(top.error, entries);
    }
    if (nestedError && Array.isArray(nestedError.detail)) {
      parseErrorArrayItems(nestedError.detail, entries);
    }
    if (nestedError && Array.isArray(nestedError.errors)) {
      parseErrorArrayItems(nestedError.errors, entries);
    }

    return { ok: true, entries };
  }
  return { ok: true, entries: [] };
}

function getMeaningfulLocSegments(loc: readonly string[]): string[] {
  return loc.filter((seg) => !/^\d+$/.test(seg) && !/^body$/i.test(seg));
}

function hasConflictingNonInputLocation(
  entry: ParsedProviderErrorEntry,
): boolean {
  for (const loc of entry.locs) {
    if (loc.some((seg) => NON_BODY_LOC_CONTAINER_RE.test(seg))) {
      return true;
    }
    const meaningfulLocSegments = getMeaningfulLocSegments(loc);
    if (
      meaningfulLocSegments.length > 0 &&
      !meaningfulLocSegments.every((seg) => INPUT_LOCATION_SEGMENT_RE.test(seg))
    ) {
      return true;
    }
  }
  for (const param of entry.params) {
    if (param && !INPUT_LOCATION_SEGMENT_RE.test(param)) {
      return true;
    }
  }
  return false;
}

function hasExplicitInputLocation(entry: ParsedProviderErrorEntry): boolean {
  if (hasConflictingNonInputLocation(entry)) {
    return false;
  }
  for (const loc of entry.locs) {
    const meaningfulLocSegments = getMeaningfulLocSegments(loc);
    if (
      meaningfulLocSegments.length > 0 &&
      meaningfulLocSegments.every((seg) => INPUT_LOCATION_SEGMENT_RE.test(seg))
    ) {
      return true;
    }
  }
  for (const param of entry.params) {
    if (param && INPUT_LOCATION_SEGMENT_RE.test(param)) {
      return true;
    }
  }
  return false;
}

export async function readResponseBodyBounded(
  res: Response,
  maxBytes = MAX_ERROR_BODY_BYTES,
): Promise<{ text: string; truncated: boolean }> {
  const body = res.body;
  if (!body || typeof body.getReader !== "function") {
    if (typeof res.arrayBuffer === "function") {
      const ab = await res.arrayBuffer();
      const buf = new Uint8Array(ab);
      if (buf.byteLength > maxBytes) {
        return { text: "", truncated: true };
      }
      try {
        return {
          text: new TextDecoder("utf-8", { fatal: true }).decode(buf),
          truncated: false,
        };
      } catch {
        return { text: "", truncated: true };
      }
    }
    const raw = await res.text();
    const buf = Buffer.from(raw, "utf8");
    if (buf.byteLength > maxBytes) {
      return {
        text: "",
        truncated: true,
      };
    }
    return { text: raw, truncated: false };
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - totalBytes;
      if (value.byteLength > remaining) {
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore release lock error when reader already closed/canceled
    }
  }
  if (truncated) {
    return { text: "", truncated: true };
  }
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return {
      text: decoder.decode(Buffer.concat(chunks)),
      truncated: false,
    };
  } catch {
    return { text: "", truncated: true };
  }
}

export function classifyHttpError(
  status: number,
  rawBody: string,
  options?: ClassifyHttpErrorOptions,
): EmbeddingErrorKind {
  if (status !== 400 && status !== 413 && status !== 422) {
    return "transient";
  }
  if (options?.truncated === true) {
    return "transient";
  }

  const trimmed = rawBody.trim();
  const isStructuredJson =
    Boolean(options?.contentType?.toLowerCase().includes("json")) ||
    trimmed.startsWith("{") ||
    trimmed.startsWith("[") ||
    trimmed.startsWith('"');

  const parsed = parseProviderErrorBody(rawBody, isStructuredJson);
  if (!parsed.ok) {
    return "transient";
  }
  const entries = parsed.entries;

  // 1. First pass (non-input precedence across ALL entries):
  //    If ANY entry has a non-input param/loc (any non-body loc or any non-input field),
  //    non-input code/type, or non-input message, IMMEDIATELY return "transient" even if
  //    another entry in the same array mentioned "input".
  //    Note: generic `type: "invalid_request_error"` is intentionally NOT matched here because
  //    OpenAI emits `type: "invalid_request_error"` on genuine context-length errors too.
  for (const entry of entries) {
    if (
      hasConflictingNonInputLocation(entry) ||
      (entry.code && NON_INPUT_CODE_OR_TYPE_RE.test(entry.code)) ||
      (entry.type && NON_INPUT_CODE_OR_TYPE_RE.test(entry.type)) ||
      (entry.message && NON_INPUT_MESSAGE_RE.test(entry.message))
    ) {
      return "transient";
    }
  }

  // 2. Second pass (positive per-input rejection ONLY):
  if (status === 413) {
    return "input_error";
  }
  for (const entry of entries) {
    const hasSelfExplanatoryInputCode =
      (entry.code && POSITIVE_SELF_EXPLANATORY_INPUT_CODE_RE.test(entry.code)) ||
      (entry.type && POSITIVE_SELF_EXPLANATORY_INPUT_CODE_RE.test(entry.type));
    if (hasSelfExplanatoryInputCode) {
      return "input_error";
    }
    const hasLocationScopedInputType =
      (entry.code && POSITIVE_LOCATION_SCOPED_INPUT_TYPE_RE.test(entry.code)) ||
      (entry.type && POSITIVE_LOCATION_SCOPED_INPUT_TYPE_RE.test(entry.type));
    if (hasLocationScopedInputType) {
      if (hasExplicitInputLocation(entry)) {
        return "input_error";
      }
      // Generic string-length type without explicit input location must NOT bypass via message regex.
      continue;
    }
    if (entry.message && POSITIVE_INPUT_MESSAGE_RE.test(entry.message)) {
      return "input_error";
    }
  }

  // 3. Default for ambiguous 400/422 is transient.
  return "transient";
}

export function isLoopbackEmbedUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function normalizeAndValidateEmbedding(
  raw: unknown,
  expectedDimensions: number,
): Float32Array | null {
  if (
    !Number.isInteger(expectedDimensions) ||
    expectedDimensions <= 0 ||
    !Array.isArray(raw) ||
    raw.length !== expectedDimensions
  ) {
    return null;
  }

  let maxAbs = 0;
  for (let i = 0; i < expectedDimensions; i += 1) {
    const v = raw[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return null;
    }
    const absV = Math.abs(v);
    if (absV > maxAbs) {
      maxAbs = absV;
    }
  }
  if (!Number.isFinite(maxAbs) || maxAbs <= 0) {
    return null;
  }

  // Scale-safe double-precision L2 norm: divide by maxAbs before squaring so
  // extreme magnitudes (e.g. 1e40 or 1e-50, even 1e308 / 1e-308) neither overflow
  // nor underflow before narrowing to Float32Array.
  let scaledSumSq = 0;
  for (let i = 0; i < expectedDimensions; i += 1) {
    const scaled = (raw[i] as number) / maxAbs;
    scaledSumSq += scaled * scaled;
  }
  if (!Number.isFinite(scaledSumSq) || scaledSumSq <= 0) {
    return null;
  }
  const scaledNorm = Math.sqrt(scaledSumSq);
  if (!Number.isFinite(scaledNorm) || scaledNorm <= 0) {
    return null;
  }

  const out = new Float32Array(expectedDimensions);
  let postNormSq = 0;
  for (let i = 0; i < expectedDimensions; i += 1) {
    const unitDouble = (raw[i] as number) / maxAbs / scaledNorm;
    if (!Number.isFinite(unitDouble)) {
      return null;
    }
    out[i] = unitDouble;
    const narrowed = out[i]!;
    if (!Number.isFinite(narrowed)) {
      return null;
    }
    postNormSq += narrowed * narrowed;
  }
  if (!Number.isFinite(postNormSq) || postNormSq <= 0) {
    return null;
  }
  const postNorm = Math.sqrt(postNormSq);
  if (!Number.isFinite(postNorm) || postNorm < 0.99 || postNorm > 1.01) {
    return null;
  }
  return out;
}

function isUnreachableNetworkError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code =
    (err as { code?: unknown; cause?: { code?: unknown } }).code ??
    (err as { cause?: { code?: unknown } }).cause?.code;
  return (
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH"
  );
}

export class NoopEmbedder implements EmbedderPort {
  readonly dimensions: number;
  readonly configured = false;
  readonly modelId = undefined;

  constructor(dimensions = 1536) {
    this.dimensions = dimensions;
  }

  isAvailable(): boolean {
    return false;
  }

  async embed(_text: string, _opts?: EmbedOptions): Promise<Float32Array | null> {
    return null;
  }

  async embedBatch(
    texts: string[],
    _opts?: EmbedOptions,
  ): Promise<Array<Float32Array | null>> {
    return texts.map(() => null);
  }
}

export interface OpenAICompatibleEmbedderOptions {
  baseUrl: string;
  apiKey?: string;
  model: string;
  dimensions: number;
  queryPrefix?: string;
  sendDimensions?: boolean;
  queryTimeoutMs?: number;
  batchTimeoutMs?: number;
  /** Backward-compatible fallback timeout (applied to batch when batchTimeoutMs is unset). */
  timeoutMs?: number;
  circuitBreakerMs?: number;
  nowMs?: () => number;
}

/**
 * Standard OpenAI-compatible HTTP embedding adapter (/v1/embeddings).
 * Supports both authenticated remote endpoints and keyless loopback servers (e.g. llama-server).
 * Fails open to null on network/timeout errors so writes never block and reads fall back to FTS5.
 */
export class OpenAICompatibleEmbedder implements EmbedderPort {
  readonly dimensions: number;
  readonly configured = true;
  readonly modelId: string;
  readonly queryPrefix?: string;
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly sendDimensions: boolean;
  private readonly queryTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly batchTimeoutMs: number;
  private readonly circuitBreakerMs: number;
  private readonly nowMs: () => number;
  private circuitOpenUntilMs = 0;

  constructor(options: OpenAICompatibleEmbedderOptions) {
    this.dimensions = options.dimensions;
    this.apiKey = options.apiKey?.trim() ?? "";
    const trimmedBase = options.baseUrl?.trim() ?? "";
    if (!this.apiKey && !isLoopbackEmbedUrl(trimmedBase)) {
      throw new MindError(
        "INVALID_INPUT",
        "Keyless OpenAICompatibleEmbedder requires a loopback baseUrl (127.0.0.1, localhost, or [::1])",
      );
    }
    const base = trimmedBase.replace(/\/+$/, "");
    this.endpoint = base.endsWith("/embeddings") ? base : `${base}/embeddings`;
    this.modelId = options.model;
    this.queryPrefix = options.queryPrefix || undefined;
    this.sendDimensions = options.sendDimensions ?? Boolean(this.apiKey);
    this.queryTimeoutMs =
      options.queryTimeoutMs ?? DEFAULT_EMBED_QUERY_TIMEOUT_MS;
    this.requestTimeoutMs =
      options.timeoutMs ??
      options.batchTimeoutMs ??
      DEFAULT_EMBED_BATCH_TIMEOUT_MS;
    this.batchTimeoutMs =
      options.batchTimeoutMs ??
      (options.timeoutMs !== undefined
        ? Math.max(options.timeoutMs * 2, DEFAULT_EMBED_BATCH_DEADLINE_MS)
        : DEFAULT_EMBED_BATCH_DEADLINE_MS);
    this.circuitBreakerMs =
      options.circuitBreakerMs ?? DEFAULT_EMBED_CIRCUIT_BREAKER_MS;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  isAvailable(): boolean {
    return this.nowMs() >= this.circuitOpenUntilMs;
  }

  private formatInput(text: string, purpose: "query" | "document"): string {
    if (purpose === "query" && this.queryPrefix) {
      return `${this.queryPrefix}${text}`;
    }
    return text;
  }

  private async postEmbeddings(
    inputs: string[],
    timeoutMs: number,
  ): Promise<
    | { ok: true; vectors: Array<Float32Array | null> }
    | {
        ok: false;
        kind: EmbeddingErrorKind;
        unreachable: boolean;
        status?: number;
        reason: string;
        cause?: unknown;
      }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (this.apiKey) {
        headers.authorization = `Bearer ${this.apiKey}`;
      }
      const payload: Record<string, unknown> = {
        model: this.modelId,
        input: inputs.length === 1 ? inputs[0]! : inputs,
      };
      if (this.sendDimensions) {
        payload.dimensions = this.dimensions;
      }
      const res = await fetch(this.endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
        ...(!this.apiKey ? { redirect: "error" as const } : {}),
      });
      if (!res.ok) {
        let bodySnippet = "";
        let bodyTruncated = false;
        try {
          const readRes = await readResponseBodyBounded(
            res,
            MAX_ERROR_BODY_BYTES,
          );
          bodySnippet = readRes.text;
          bodyTruncated = readRes.truncated;
        } catch {
          bodyTruncated = true;
        }
        const kind = classifyHttpError(res.status, bodySnippet, {
          truncated: bodyTruncated,
          contentType: res.headers?.get?.("content-type") ?? undefined,
        });
        return {
          ok: false,
          kind,
          unreachable: false,
          status: res.status,
          reason: `Embedding provider returned HTTP ${res.status}`,
        };
      }
      const data = (await res.json()) as {
        data?: Array<{ index?: number; embedding?: unknown }>;
      };
      if (!data || typeof data !== "object" || !Array.isArray(data.data)) {
        return {
          ok: false,
          kind: "transient",
          unreachable: false,
          status: res.status,
          reason: "Embedding provider returned malformed JSON payload",
        };
      }
      const responseItems = data.data;
      if (responseItems.length !== inputs.length) {
        return {
          ok: false,
          kind: "transient",
          unreachable: false,
          status: res.status,
          reason: `Embedding provider returned ${responseItems.length} item(s) for ${inputs.length} input(s)`,
        };
      }
      const out: Array<Float32Array | null> = inputs.map(() => null);
      const seen = new Array<boolean>(inputs.length).fill(false);
      for (let i = 0; i < responseItems.length; i += 1) {
        const entry = responseItems[i];
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          return {
            ok: false,
            kind: "transient",
            unreachable: false,
            status: res.status,
            reason: "Embedding provider returned malformed data item",
          };
        }
        let pos: number;
        if (entry.index === undefined) {
          pos = i;
        } else if (
          typeof entry.index === "number" &&
          Number.isInteger(entry.index) &&
          entry.index >= 0 &&
          entry.index < inputs.length
        ) {
          pos = entry.index;
        } else {
          return {
            ok: false,
            kind: "transient",
            unreachable: false,
            status: res.status,
            reason: `Embedding provider returned invalid item index: ${String(entry.index)}`,
          };
        }
        if (seen[pos]) {
          return {
            ok: false,
            kind: "transient",
            unreachable: false,
            status: res.status,
            reason: `Embedding provider returned duplicate item index: ${pos}`,
          };
        }
        if (!Array.isArray(entry.embedding)) {
          return {
            ok: false,
            kind: "transient",
            unreachable: false,
            status: res.status,
            reason: "Embedding provider returned non-array embedding vector",
          };
        }
        if (entry.embedding.length !== this.dimensions) {
          return {
            ok: false,
            kind: "transient",
            unreachable: false,
            status: res.status,
            reason: `Embedding dimension mismatch: expected ${this.dimensions}, got ${entry.embedding.length}`,
          };
        }
        const normalized = normalizeAndValidateEmbedding(
          entry.embedding,
          this.dimensions,
        );
        if (!normalized) {
          return {
            ok: false,
            kind: "transient",
            unreachable: false,
            status: res.status,
            reason: "Embedding provider returned invalid or degenerate embedding vector",
          };
        }
        seen[pos] = true;
        out[pos] = normalized;
      }
      return { ok: true, vectors: out };
    } catch (err) {
      const isAbort =
        controller.signal.aborted ||
        (err instanceof Error && err.name === "AbortError");
      return {
        ok: false,
        kind: "transient",
        unreachable: isUnreachableNetworkError(err),
        reason: isAbort
          ? `Embedding request timed out after ${timeoutMs}ms`
          : `Embedding request failed: ${err instanceof Error ? err.message : String(err)}`,
        cause: err,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async embed(text: string, opts?: EmbedOptions): Promise<Float32Array | null> {
    const trimmed = text?.trim() ?? "";
    if (!trimmed) return null;
    const purpose = opts?.purpose ?? "query";
    if (purpose === "query" && !this.isAvailable()) {
      return null;
    }
    const timeoutMs =
      opts?.timeoutMs ??
      (purpose === "query" ? this.queryTimeoutMs : this.requestTimeoutMs);
    const input = this.formatInput(trimmed, purpose);
    const outcome = await this.postEmbeddings([input], timeoutMs);
    if (!outcome.ok) {
      if (purpose === "query" && outcome.kind === "transient") {
        this.circuitOpenUntilMs = this.nowMs() + this.circuitBreakerMs;
      }
      return null;
    }
    const vec = outcome.vectors[0] ?? null;
    if (vec) {
      this.circuitOpenUntilMs = 0;
    } else if (purpose === "query") {
      this.circuitOpenUntilMs = this.nowMs() + this.circuitBreakerMs;
    }
    return vec;
  }

  async embedBatch(
    texts: string[],
    opts?: EmbedOptions,
  ): Promise<Array<Float32Array | null>> {
    const results: Array<Float32Array | null> = texts.map(() => null);
    const purpose = opts?.purpose ?? "document";
    const nonEmpty: Array<{ idx: number; text: string }> = [];
    for (let i = 0; i < texts.length; i += 1) {
      const trimmed = texts[i]?.trim() ?? "";
      if (trimmed) {
        nonEmpty.push({ idx: i, text: this.formatInput(trimmed, purpose) });
      }
    }
    if (nonEmpty.length === 0) {
      return results;
    }
    if (!this.isAvailable()) {
      throw new EmbeddingTransientError("Embedding circuit breaker is open");
    }

    const perReqTimeoutMs =
      opts?.timeoutMs ??
      (purpose === "query" ? this.queryTimeoutMs : this.requestTimeoutMs);
    const effectiveBatchDeadlineMs =
      opts?.timeoutMs !== undefined
        ? Math.min(this.batchTimeoutMs, Math.max(opts.timeoutMs * 2, opts.timeoutMs))
        : purpose === "query"
          ? Math.min(this.queryTimeoutMs, this.batchTimeoutMs)
          : this.batchTimeoutMs;
    const deadlineMs = this.nowMs() + effectiveBatchDeadlineMs;

    const processSlice = async (
      slice: Array<{ idx: number; text: string }>,
    ): Promise<void> => {
      const remainingMs = deadlineMs - this.nowMs();
      if (remainingMs <= 0) {
        throw new EmbeddingTransientError(
          `Embedding batch deadline exceeded (${effectiveBatchDeadlineMs}ms)`,
        );
      }
      const reqTimeoutMs = Math.max(1, Math.min(perReqTimeoutMs, remainingMs));
      const outcome = await this.postEmbeddings(
        slice.map((s) => s.text),
        reqTimeoutMs,
      );
      if (outcome.ok) {
        let anyValid = false;
        for (let i = 0; i < slice.length; i += 1) {
          const vec = outcome.vectors[i] ?? null;
          if (vec) {
            results[slice[i]!.idx] = vec;
            anyValid = true;
          }
        }
        if (anyValid) {
          this.circuitOpenUntilMs = 0;
        }
        return;
      }
      if (outcome.kind !== "input_error") {
        throw new EmbeddingTransientError(outcome.reason, {
          status: outcome.status,
          cause: outcome.cause,
        });
      }
      // Only isolate via binary split on positively identified input-specific errors
      // (HTTP 413 or HTTP 400/422 whose body explicitly identifies a per-input/token/context problem).
      if (slice.length <= 1) {
        return;
      }
      const mid = Math.floor(slice.length / 2);
      await processSlice(slice.slice(0, mid));
      await processSlice(slice.slice(mid));
    };

    await processSlice(nonEmpty);
    return results;
  }
}

function parseOptionalSendDimensions(
  raw: string | undefined,
  fallback: boolean,
): boolean {
  const norm = raw?.trim().toLowerCase();
  if (!norm) return fallback;
  if (norm === "1" || norm === "true" || norm === "yes") return true;
  if (norm === "0" || norm === "false" || norm === "no") return false;
  return fallback;
}

function parseOptionalPositiveInt(
  raw: string | undefined,
  fallback: number,
  min = 1,
  max = 300_000,
): number {
  if (!raw?.trim()) return fallback;
  const n = Number.parseInt(raw.trim(), 10);
  if (!Number.isInteger(n) || n < min || n > max) return fallback;
  return n;
}

/**
 * Builds an embedder from standard environment variables:
 * - MERU_MIND_EMBED_URL (default: https://api.openai.com/v1 when API key set; keyless allowed ONLY for loopback URLs)
 * - MERU_MIND_EMBED_API_KEY
 * - MERU_MIND_EMBED_MODEL (default: text-embedding-3-small when API key set, else default)
 * - MERU_MIND_EMBED_DIM (default: 1536)
 * - MERU_MIND_EMBED_QUERY_PREFIX (prepended strictly on purpose="query")
 * - MERU_MIND_EMBED_SEND_DIMENSIONS (default: false for keyless loopback, true when API key set)
 * - MERU_MIND_EMBED_QUERY_TIMEOUT_MS (default: 500)
 */
export function createEmbedderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): EmbedderPort {
  const rawDimStr = env.MERU_MIND_EMBED_DIM ?? env.MERU_MIND_EMBED_DIMENSIONS;
  const rawDim = rawDimStr ? Number.parseInt(rawDimStr, 10) : 1536;
  const dimensions = Number.isInteger(rawDim) && rawDim > 0 ? rawDim : 1536;
  const apiKey = env.MERU_MIND_EMBED_API_KEY?.trim() ?? "";
  const rawUrl = env.MERU_MIND_EMBED_URL?.trim() ?? "";

  if (!apiKey) {
    if (!rawUrl || !isLoopbackEmbedUrl(rawUrl)) {
      return new NoopEmbedder(dimensions);
    }
  }

  const baseUrl = rawUrl || "https://api.openai.com/v1";
  const model =
    env.MERU_MIND_EMBED_MODEL?.trim() ||
    (apiKey ? "text-embedding-3-small" : "default");
  const queryPrefix = env.MERU_MIND_EMBED_QUERY_PREFIX || undefined;
  const sendDimensions = parseOptionalSendDimensions(
    env.MERU_MIND_EMBED_SEND_DIMENSIONS,
    Boolean(apiKey),
  );
  const queryTimeoutMs = parseOptionalPositiveInt(
    env.MERU_MIND_EMBED_QUERY_TIMEOUT_MS,
    DEFAULT_EMBED_QUERY_TIMEOUT_MS,
    50,
    60_000,
  );

  return new OpenAICompatibleEmbedder({
    baseUrl,
    ...(apiKey ? { apiKey } : {}),
    model,
    dimensions,
    ...(queryPrefix ? { queryPrefix } : {}),
    sendDimensions,
    queryTimeoutMs,
    timeoutMs: DEFAULT_EMBED_BATCH_TIMEOUT_MS,
    batchTimeoutMs: DEFAULT_EMBED_BATCH_DEADLINE_MS,
  });
}
