import {
  encodeOriginSessionHeaderValue,
  ORIGIN_SESSION_HEADER,
  validateRawOriginSessionInput,
} from "./engine/session-provenance.js";
import { parseStrictAboutEnv } from "./engine/surface-write.js";
import {
  resolveHarnessSessionContext,
  resolvePrivateOriginSessionId,
} from "./harness-session.js";
import { parseNonNegativeSafeInt, parseStrictInt } from "./query/params.js";
import type { WorkBindingRecord } from "./work/provider.js";
import type { SafeListReadyResult, SafeResolveResult } from "./work/registry.js";
import type {
  MindSurface,
  SurfaceAddRuleCommitInput,
  SurfaceAddRuleInput,
  SurfaceAddRulePreviewInput,
  SurfaceAddRuleResult,
  SurfaceApproveRuleInput,
  SurfaceChangesParams,
  SurfaceCreateObjectInput,
  SurfaceCreateRealmInput,
  SurfaceCreateUploadTicketInput,
  SurfaceUpdateRealmInput,
  SurfaceCreateTokenInput,
  SurfaceCreateTokenResult,
  SurfaceDeleteObjectInput,
  SurfaceGrepParams,
  SurfaceLinkObjectInput,
  SurfaceLsParams,
  SurfaceMountRealmInput,
  SurfaceMoveInput,
  SurfaceMoveObjectInput,
  SurfaceRawAddInput,
  SurfaceRedactInput,
  SurfaceRejectRuleCommitInput,
  SurfaceRejectRuleInput,
  SurfaceRejectRulePreviewInput,
  SurfaceRejectRuleResult,
  SurfaceSearchParams,
  SurfaceSetObjectScopeInput,
  SurfaceSetObjectStateInput,
  SurfaceSettleInput,
  SurfaceShowParams,
  SurfaceTreeParams,
  SurfaceUnlinkObjectInput,
  SurfaceUpdateObjectAliasesInput,
  SurfaceUpdateTokenInput,
  SurfaceWriteInput,
  SurfaceWriteResult,
} from "./surface.js";
import {
  MindError,
  type AddRuleResult,
  type ApproveRuleResult,
  type AttachmentDownloadTicket,
  type AuthTokenPublic,
  type ChangesResult,
  type CreateObjectResult,
  type Distillation,
  type GrepResult,
  type ImportBatchInput,
  type ImportBatchResult,
  type LedgerRecord,
  type LinkObjectResult,
  type LsResult,
  type MindErrorCode,
  type MindObject,
  type MoveEntriesResult,
  type ObjectAliasUpdateResult,
  type ObjectScopeSetResult,
  type ObjectStateSetResult,
  type Organization,
  type Principal,
  type Realm,
  type RealmArchiveResult,
  type RealmMount,
  type RealmUnarchiveResult,
  type RedactResult,
  type RejectRulePreviewResult,
  type RejectRuleResult,
  type RuleAddPreviewResult,
  type SeabedEntry,
  type SearchResult,
  type ShowResult,
  type ShowSupersedeChainResult,
  type SurfaceErrorPayload,
  type TreeResult,
  type UploadTicketResult,
  type VerifyImportInput,
  type VerifyImportResult,
  type WhoamiResult,
} from "./types.js";

const WIRE_TO_ENGINE_CODE: Record<string, MindErrorCode> = {
  not_found: "NOT_FOUND",
  forbidden: "ACCESS_DENIED",
  conflict: "CONFLICT",
  idempotency_mismatch: "IDEMPOTENCY_MISMATCH",
  invalid_input: "INVALID_INPUT",
  unknown_command: "UNKNOWN_COMMAND",
  unknown_flag: "UNKNOWN_FLAG",
  invalid_ref: "INVALID_REF",
  ambiguous_ref: "AMBIGUOUS_REF",
  not_listable: "NOT_LISTABLE",
  not_bound: "NOT_BOUND",
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isErrorLikePayload(value: unknown): boolean {
  return (
    isPlainObject(value) &&
    typeof value.error === "string" &&
    typeof value.message === "string"
  );
}

const BARE_HTTP_404_ERRORS = new WeakSet<MindError>();

function isUnsupportedGrepEndpointNotFound(err: MindError): boolean {
  if (err.code !== "NOT_FOUND") return false;
  if (BARE_HTTP_404_ERRORS.has(err)) return true;
  if (err.details?.reason === "route_not_found") return true;
  const msg = err.message.trim();
  return (
    msg.startsWith("Unknown API route:") || msg.startsWith("Route not found:")
  );
}

function throwInvalidPayload(
  baseUrl: string,
  endpoint: string,
  detail?: string,
): never {
  throw new MindError(
    "UNAVAILABLE",
    `Unexpected response from Meru Mind server at ${baseUrl}: ${endpoint} did not return a valid Meru Mind payload${detail ? ` (${detail})` : ""}`,
    {
      try: "Verify MERU_MIND_URL points to a Meru Mind API endpoint",
    },
  );
}

export function assertValidWhoamiPayload(
  info: unknown,
  baseUrl: string,
): asserts info is WhoamiResult {
  if (
    !isPlainObject(info) ||
    !isPlainObject(info.org) ||
    typeof info.org.id !== "string" ||
    !isPlainObject(info.bound) ||
    typeof info.bound.realmId !== "string" ||
    !isPlainObject(info.actor) ||
    typeof info.actor.id !== "string" ||
    typeof info.actor.kind !== "string" ||
    !isPlainObject(info.write) ||
    typeof info.write.scope !== "string"
  ) {
    throwInvalidPayload(baseUrl, "/v1/whoami");
  }
}

function encodePulseNoteHeader(raw?: string | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let bounded = trimmed;
  if (bounded.length > 1024) {
    bounded = bounded.slice(0, 1024);
    const lastCode = bounded.charCodeAt(bounded.length - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      bounded = bounded.slice(0, -1);
    }
  }
  try {
    return encodeURIComponent(bounded);
  } catch {
    // Strip unpaired UTF-16 surrogates and retry once
    const safe = bounded.replace(/[\ud800-\udfff]/g, "");
    return safe ? encodeURIComponent(safe) : null;
  }
}

export interface RemoteMindSurfaceOptions {
  baseUrl: string;
  token: string;
  /** Optional untrusted workspace hint (.meru-mind-realm) sent via header and intersected with token scope */
  workspaceHint?: string | null;
  /** Optional client session tag for MindPulse (`X-Meru-Session-Id`); defaults to `MERU_MIND_SESSION_ID` env */
  sessionId?: string | null;
  /** Optional same-principal parent session tag for MindPulse collaborator tree (`X-Meru-Parent-Session-Id`); defaults to `MERU_MIND_PARENT_SESSION_ID` env */
  parentSessionId?: string | null;
  /** Optional self-reported client hint for MindPulse (`X-Meru-Client`); defaults to `MERU_MIND_CLIENT` env */
  clientHint?: string | null;
  /** Optional session intent note for MindPulse (`X-Meru-Pulse-Note`, percent-encoded UTF-8); defaults to `MERU_MIND_PULSE_NOTE` env */
  pulseNote?: string | null;
  /** Optional private origin session ID sent via `X-Meru-Origin-Session-Id` on write requests (strictly separate from MindPulse `sessionId`); defaults to `resolvePrivateOriginSessionId()` */
  originSessionId?: string | null;
  /** Optional default strict `--about` mode for `write()`; defaults to `MERU_MIND_STRICT_ABOUT` env when omitted */
  strictAbout?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Remote HTTP implementation of `MindSurface` talking to `meru-mind serve` (`/v1/*`).
 * Passes the exact same contract test suite as `LocalMindSurface`.
 */
export class RemoteMindSurface implements MindSurface {
  readonly mode = "remote" as const;
  private _principal: Principal;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly workspaceHint: string | null;
  private readonly sessionId: string | null;
  private readonly parentSessionId: string | null;
  private readonly clientHint: string | null;
  private readonly encodedPulseNote: string | null;
  private readonly originSessionId: string | null;
  private readonly defaultStrictAbout: boolean | undefined;
  private readonly fetchImpl: typeof fetch;
  private lastReadSeq = 0;

  private constructor(
    options: RemoteMindSurfaceOptions,
    initialPrincipal: Principal,
  ) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.workspaceHint = options.workspaceHint ?? null;
    const harnessCtx = resolveHarnessSessionContext();
    this.sessionId =
      options.sessionId !== undefined
        ? options.sessionId
        : harnessCtx.sessionTag;
    const resolvedParent =
      options.parentSessionId !== undefined
        ? options.parentSessionId
        : harnessCtx.parentSessionTag;
    this.parentSessionId =
      resolvedParent && this.sessionId && resolvedParent === this.sessionId
        ? null
        : resolvedParent;
    this.clientHint =
      options.clientHint !== undefined
        ? options.clientHint
        : harnessCtx.clientHint;
    const rawPulseNote =
      options.pulseNote !== undefined
        ? options.pulseNote
        : (process.env.MERU_MIND_PULSE_NOTE ?? null);
    this.encodedPulseNote = encodePulseNoteHeader(rawPulseNote);
    this.originSessionId =
      options.originSessionId !== undefined
        ? validateRawOriginSessionInput(options.originSessionId)
        : resolvePrivateOriginSessionId();
    this.defaultStrictAbout = options.strictAbout;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this._principal = initialPrincipal;
  }

  get principal(): Principal {
    return this._principal;
  }

  /**
   * Connects to a running `meru-mind serve` instance, verifies the Bearer token via `/v1/whoami`,
   * and returns an authenticated `RemoteMindSurface`.
   */
  static async connect(
    options: RemoteMindSurfaceOptions,
  ): Promise<RemoteMindSurface> {
    const placeholder: Principal = {
      tokenId: null,
      orgId: "",
      actor: { id: "unknown", kind: "agent" },
      boundRealmId: "",
      boundSource: "remote",
      authKind: "bearer",
    };
    const surface = new RemoteMindSurface(options, placeholder);
    const info = await surface.whoami();
    assertValidWhoamiPayload(info, surface.baseUrl);
    surface._principal = {
      tokenId: null,
      orgId: info.org.id,
      actor: info.actor,
      boundRealmId: info.bound.realmId,
      boundSource:
        typeof info.bound.source === "string" ? info.bound.source : "remote",
      authKind: "bearer",
      writeScope: info.write.scope ?? "self",
      ...(info.noPulse ? { noPulse: true } : {}),
      ...(info.strictAbout ? { strictAbout: true } : {}),
      ...(info.requireAbout ? { requireAbout: true } : {}),
    };
    return surface;
  }

  private async request<T>(
    method: "GET" | "POST",
    endpoint: string,
    options?: {
      query?: Record<
        string,
        string | number | boolean | string[] | undefined
      >;
      body?: unknown;
      signal?: AbortSignal;
      extraHeaders?: Record<string, string>;
      validate?: (parsed: unknown) => boolean;
    },
  ): Promise<T> {
    const url = new URL(`${this.baseUrl}${endpoint}`);
    if (options?.query) {
      for (const [k, v] of Object.entries(options.query)) {
        if (v === undefined || v === null) continue;
        if (Array.isArray(v)) {
          for (const item of v) {
            url.searchParams.append(k, String(item));
          }
        } else {
          url.searchParams.set(k, String(v));
        }
      }
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/json",
      ...(options?.body !== undefined
        ? { "Content-Type": "application/json" }
        : {}),
      ...(this.workspaceHint
        ? { "X-Meru-Workspace-Hint": this.workspaceHint }
        : {}),
      ...(this.sessionId
        ? { "X-Meru-Session-Id": this.sessionId }
        : {}),
      ...(this.parentSessionId
        ? { "X-Meru-Parent-Session-Id": this.parentSessionId }
        : {}),
      ...(this.clientHint
        ? { "X-Meru-Client": this.clientHint }
        : {}),
      ...(this.encodedPulseNote
        ? { "X-Meru-Pulse-Note": this.encodedPulseNote }
        : {}),
      ...(this.lastReadSeq > 0
        ? { "X-Meru-Last-Read-Seq": String(this.lastReadSeq) }
        : {}),
      ...(options?.extraHeaders ?? {}),
    };

    const isCallerAbort = (): boolean => Boolean(options?.signal?.aborted);

    let res: Response;
    try {
      res = await this.fetchImpl(url.toString(), {
        method,
        headers,
        body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: options?.signal,
      });
    } catch (err) {
      if (isCallerAbort()) {
        throw err;
      }
      throw new MindError(
        "UNAVAILABLE",
        `Failed to connect to Meru Mind server at ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
        {
          try: "Check that the Meru Mind server is running and MERU_MIND_URL is reachable",
        },
      );
    }

    let text: string;
    try {
      text = await res.text();
    } catch (err) {
      if (isCallerAbort()) {
        throw err;
      }
      throw new MindError(
        "UNAVAILABLE",
        `Failed to read response from Meru Mind server at ${this.baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
        {
          try: "Check that the Meru Mind server is running and MERU_MIND_URL is reachable",
        },
      );
    }

    let parsed: unknown = null;
    let parsedIsJson = false;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text);
        parsedIsJson = true;
      } catch {
        parsed = { message: text };
      }
    }

    const latestHeader = res.headers.get("x-meru-latest-seq");
    if (latestHeader !== null) {
      try {
        const seqNum = parseStrictInt("x-meru-latest-seq", latestHeader, {
          min: 0,
          trim: false,
        });
        if (seqNum > this.lastReadSeq) {
          this.lastReadSeq = seqNum;
        }
      } catch {
        // Ignore malformed/padded x-meru-latest-seq headers instead of corrupting cursor
      }
    }

    if (!res.ok) {
      const errObj = (
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? parsed
          : {}
      ) as Partial<SurfaceErrorPayload>;
      if (res.status >= 500) {
        const rawMsg =
          parsedIsJson &&
          typeof errObj.message === "string" &&
          errObj.message.trim().length > 0
            ? errObj.message.trim()
            : null;
        throw new MindError(
          "UNAVAILABLE",
          rawMsg
            ? `Meru Mind server error (HTTP ${res.status}): ${rawMsg}`
            : `Meru Mind server error (HTTP ${res.status}) from ${endpoint}`,
          {
            try: "Check the Meru Mind server logs and try again",
          },
        );
      }
      const structuredError = parsedIsJson && isErrorLikePayload(parsed);
      const engineCode =
        (errObj.error ? WIRE_TO_ENGINE_CODE[errObj.error] : undefined) ??
        (res.status === 401 || res.status === 403
          ? "ACCESS_DENIED"
          : res.status === 404
            ? "NOT_FOUND"
            : res.status === 409
              ? "CONFLICT"
              : "INVALID_INPUT");
      const mindErr = new MindError(
        engineCode,
        typeof errObj.message === "string" && errObj.message.length > 0
          ? errObj.message
          : `HTTP ${res.status} from ${endpoint}`,
        {
          ...(errObj.details &&
          typeof errObj.details === "object" &&
          !Array.isArray(errObj.details)
            ? errObj.details
            : {}),
          ...(errObj.candidates ? { candidates: errObj.candidates } : {}),
          ...(errObj.try ? { try: errObj.try } : {}),
        },
      );
      if (res.status === 404 && !structuredError) {
        BARE_HTTP_404_ERRORS.add(mindErr);
      }
      throw mindErr;
    }

    if (!parsedIsJson || parsed === null || typeof parsed !== "object") {
      throw new MindError(
        "UNAVAILABLE",
        `Unexpected non-JSON response (HTTP ${res.status}) from Meru Mind server at ${this.baseUrl}`,
        {
          try: "Verify MERU_MIND_URL points to a Meru Mind API endpoint",
        },
      );
    }

    if (isErrorLikePayload(parsed)) {
      throwInvalidPayload(this.baseUrl, endpoint, "error payload on 2xx response");
    }

    if (options?.validate && !options.validate(parsed)) {
      throwInvalidPayload(this.baseUrl, endpoint);
    }

    return parsed as T;
  }

  private advanceLastReadSeqFromNumber(value: unknown): void {
    if (typeof value !== "number") return;
    try {
      const seqNum = parseNonNegativeSafeInt("latestSeq", value);
      if (seqNum > this.lastReadSeq) {
        this.lastReadSeq = seqNum;
      }
    } catch {
      // Ignore invalid non-integer/negative/unsafe latestSeq values
    }
  }

  async whoami(): Promise<WhoamiResult> {
    const res = await this.request<unknown>("GET", "/v1/whoami");
    assertValidWhoamiPayload(res, this.baseUrl);
    this.advanceLastReadSeqFromNumber(res.latestSeq);
    return res;
  }

  async tree(params?: SurfaceTreeParams): Promise<TreeResult> {
    return this.request<TreeResult>("GET", "/v1/tree", {
      query: {
        ref: params?.ref,
        depth: params?.depth,
        objects: params?.includeObjects,
        limit: params?.limit,
      },
      validate: (v) => isPlainObject(v) && Array.isArray(v.realmTree),
    });
  }

  async ls(params?: SurfaceLsParams): Promise<LsResult> {
    return this.request<LsResult>("GET", "/v1/ls", {
      query: {
        ref: params?.ref,
        only: params?.only,
        mode: params?.mode,
        includeImported: params?.includeImported,
        declaredNone: params?.declaredNone,
        kind: params?.kind,
        about: params?.about,
        since: params?.since,
        until: params?.until,
        history: params?.history,
        include_descendant_seabed: params?.includeDescendantSeabed,
        limit: params?.limit,
        cursor: params?.cursor,
      },
      validate: (v) => isPlainObject(v) && Array.isArray(v.items),
    });
  }

  async show(params: SurfaceShowParams): Promise<ShowResult> {
    return this.request<ShowResult>("GET", "/v1/show", {
      query: {
        ref: params.ref,
        with: params.with,
        around: params.around,
        cursor: params.cursor,
        chars: params.chars,
        full: params.full,
        history: params.history,
        context: params.context,
        include_descendant_seabed: params.includeDescendantSeabed,
        include_stale_narrative: params.includeStaleNarrative,
      },
      validate: (v) => isPlainObject(v) && typeof v.refType === "string",
    });
  }

  async search(params: SurfaceSearchParams): Promise<SearchResult> {
    if (
      params.sort !== undefined &&
      params.sort !== "relevance" &&
      params.sort !== "recent"
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid --sort value "${String(params.sort)}". Allowed values: relevance, recent`,
        { try: 'meru-mind search "<query>" --sort recent' },
      );
    }
    const res = await this.request<SearchResult>("GET", "/v1/search", {
      query: {
        query: params.query,
        in: params.in,
        about: params.about,
        kind: params.kind,
        since: params.since,
        until: params.until,
        sort: params.sort,
        history: params.history,
        include_descendant_seabed: params.includeDescendantSeabed,
        limit: params.limit,
        cursor: params.cursor,
      },
      signal: params.signal,
      validate: (v) => isPlainObject(v) && Array.isArray(v.items),
    });
    if (params.sort === "recent" && res.sort !== "recent") {
      throw new MindError(
        "INVALID_INPUT",
        'Remote server does not support search "--sort recent" (returned relevance results). Upgrade the remote meru-mind server to v0.9.10+ or omit --sort recent.',
        {
          try: "Upgrade the remote meru-mind server to v0.9.10+ or omit --sort recent",
        },
      );
    }
    return res;
  }

  async grep(params: SurfaceGrepParams): Promise<GrepResult> {
    if (params.literal !== undefined && typeof params.literal !== "boolean") {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid literal value "${String(params.literal)}" (expected boolean)`,
        {
          try: 'Pass literal: true (-F / --literal) or omit literal for regex grep',
        },
      );
    }
    if (
      params.caseSensitive !== undefined &&
      typeof params.caseSensitive !== "boolean"
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid caseSensitive value "${String(params.caseSensitive)}" (expected boolean)`,
        {
          try: 'Pass caseSensitive: true (-s / --case-sensitive) or omit it for case-insensitive grep',
        },
      );
    }
    if (
      params.sort !== undefined &&
      params.sort !== "relevance" &&
      params.sort !== "recent"
    ) {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid --sort value "${String(params.sort)}". Allowed values: relevance, recent`,
        { try: 'meru-mind grep "<A|B>" --sort recent' },
      );
    }
    const isLiteral = params.literal === true;
    let res: GrepResult;
    try {
      res = await this.request<GrepResult>("GET", "/v1/grep", {
        query: {
          pattern: params.pattern,
          in: params.in,
          about: params.about,
          kind: params.kind,
          since: params.since,
          until: params.until,
          sort: params.sort,
          history: params.history,
          include_descendant_seabed: params.includeDescendantSeabed,
          case_sensitive: params.caseSensitive,
          literal: params.literal,
          context: params.context,
          limit: params.limit,
          cursor: params.cursor,
        },
        signal: params.signal,
        validate: (v) =>
          isPlainObject(v) && v.mode === "grep" && Array.isArray(v.items),
      });
    } catch (err) {
      if (err instanceof MindError && isUnsupportedGrepEndpointNotFound(err)) {
        throw new MindError(
          "INVALID_INPUT",
          'Remote server does not support grep (GET /v1/grep returned 404). Upgrade the remote meru-mind server or use "meru-mind search".',
          { try: 'meru-mind search "<words>"' },
        );
      }
      throw err;
    }

    // Fail closed on non-boolean literal metadata (e.g. `{ dialect: "re2-v1", literal: "false" }`)
    if (res.literal !== undefined && typeof res.literal !== "boolean") {
      throw new MindError(
        "UNAVAILABLE",
        `Remote server returned invalid non-boolean grep literal metadata (dialect="${String(res.dialect)}", literal=${JSON.stringify(res.literal)}).`,
        {
          reason: "unsupported_grep_dialect",
          try: "Check the remote meru-mind server version and try again",
        },
      );
    }

    // Fail closed on self-contradictory remote response metadata
    if (
      (res.dialect === "fixed-v1" && res.literal === false) ||
      (res.dialect === "re2-v1" && res.literal === true)
    ) {
      throw new MindError(
        "UNAVAILABLE",
        `Remote server returned contradictory grep metadata (dialect="${String(res.dialect)}", literal=${String(res.literal)}).`,
        {
          reason: "unsupported_grep_dialect",
          try: "Check the remote meru-mind server version and try again",
        },
      );
    }

    if (!isLiteral) {
      if (res.dialect !== "re2-v1" || res.literal === true) {
        throw new MindError(
          "UNAVAILABLE",
          `Remote server does not support regex grep (expected dialect "re2-v1", got ${res.dialect ? `"${String(res.dialect)}"` : "none"}, literal=${String(res.literal)}). Upgrade the remote meru-mind server to v0.10.4+ or pass -F / --literal for fixed-string matching.`,
          {
            reason: "unsupported_grep_dialect",
            try: "Pass -F / --literal for fixed-string grep, or upgrade the remote meru-mind server to v0.10.4+",
          },
        );
      }
      return res;
    }

    // Strict literal === true request
    if (res.dialect === undefined) {
      if (res.literal !== true) {
        throw new MindError(
          "UNAVAILABLE",
          `Remote server omitted grep dialect and did not confirm fixed-string execution (literal=${String(res.literal)}).`,
          {
            reason: "unsupported_grep_dialect",
            try: "Upgrade the remote meru-mind server to v0.10.4+ and try again",
          },
        );
      }
      return { ...res, dialect: "fixed-v1" };
    }
    if (res.dialect !== "fixed-v1" || res.literal !== true) {
      throw new MindError(
        "UNAVAILABLE",
        `Remote server returned unexpected grep metadata for fixed-string grep (dialect="${String(res.dialect)}", literal=${String(res.literal)}; expected dialect "fixed-v1" and literal=true).`,
        {
          reason: "unsupported_grep_dialect",
          try: "Check the remote meru-mind server version and try again",
        },
      );
    }
    return res;
  }

  async changes(params?: SurfaceChangesParams): Promise<ChangesResult> {
    const res = await this.request<ChangesResult>("GET", "/v1/changes", {
      query: {
        since: params?.sinceSeq,
        generation: params?.generation,
        in: params?.in,
        about: params?.about,
        limit: params?.limit,
        include_descendant_seabed: params?.includeDescendantSeabed,
        wait: params?.waitSeconds,
      },
      signal: params?.signal,
      validate: (v) =>
        isPlainObject(v) &&
        Array.isArray(v.entries) &&
        typeof v.latestSeq === "number",
    });
    this.advanceLastReadSeqFromNumber(res.latestSeq);
    return res;
  }

  private resolveOriginSessionHeaders(
    override?: string | null,
  ): Record<string, string> | undefined {
    const effective =
      override !== undefined ? override : this.originSessionId;
    const encoded = encodeOriginSessionHeaderValue(effective);
    return encoded ? { [ORIGIN_SESSION_HEADER]: encoded } : undefined;
  }

  async write(params: SurfaceWriteInput): Promise<SurfaceWriteResult> {
    const lastReadSeq =
      params.lastReadSeq !== undefined
        ? parseNonNegativeSafeInt("lastReadSeq", params.lastReadSeq)
        : this.lastReadSeq;
    const effectiveStrictAbout =
      params.strictAbout !== undefined
        ? params.strictAbout
        : this.defaultStrictAbout !== undefined
          ? this.defaultStrictAbout
          : parseStrictAboutEnv();
    const {
      strictAbout: _omitStrict,
      originSessionId,
      ...rest
    } = params;
    return this.request<SurfaceWriteResult>("POST", "/v1/write", {
      body: {
        ...rest,
        ...(effectiveStrictAbout ? { strictAbout: true } : {}),
        ...(lastReadSeq > 0 ? { lastReadSeq } : {}),
      },
      extraHeaders: this.resolveOriginSessionHeaders(originSessionId),
      validate: (v) =>
        isPlainObject(v) &&
        isPlainObject(v.record) &&
        typeof v.record.id === "string",
    });
  }

  async rawAdd(params: SurfaceRawAddInput): Promise<SeabedEntry> {
    const effectiveStrictAbout =
      params.strictAbout !== undefined
        ? params.strictAbout
        : this.defaultStrictAbout !== undefined
          ? this.defaultStrictAbout
          : parseStrictAboutEnv();
    const {
      strictAbout: _omitStrict,
      originSessionId,
      ...rest
    } = params;
    return this.request<SeabedEntry>("POST", "/v1/raw", {
      body: {
        ...rest,
        ...(effectiveStrictAbout ? { strictAbout: true } : {}),
      },
      extraHeaders: this.resolveOriginSessionHeaders(originSessionId),
      validate: (v) => isPlainObject(v) && typeof v.id === "string",
    });
  }

  async settle(params: SurfaceSettleInput): Promise<Distillation> {
    return this.request<Distillation>("POST", "/v1/settle", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.id === "string" &&
        typeof v.layer === "string",
    });
  }

  async move(params: SurfaceMoveInput): Promise<MoveEntriesResult> {
    return this.request<MoveEntriesResult>("POST", "/v1/move", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        Array.isArray(v.moved) &&
        typeof v.targetRealmId === "string",
    });
  }

  async getEntryChain(entryId: string): Promise<ShowSupersedeChainResult> {
    return this.request<ShowSupersedeChainResult>(
      "GET",
      `/v1/entry/${encodeURIComponent(entryId)}/chain`,
      {
        validate: (v) => isPlainObject(v) && Array.isArray(v.nodes),
      },
    );
  }

  addRule(params: SurfaceAddRulePreviewInput): Promise<RuleAddPreviewResult>;
  addRule(params: SurfaceAddRuleCommitInput): Promise<AddRuleResult>;
  addRule(params: SurfaceAddRuleInput): Promise<SurfaceAddRuleResult>;
  async addRule(params: SurfaceAddRuleInput): Promise<SurfaceAddRuleResult> {
    const { originSessionId, ...rest } = params;
    const isPreview = params.mode === "preview";
    return this.request<SurfaceAddRuleResult>("POST", "/v1/rules", {
      body: rest,
      extraHeaders: this.resolveOriginSessionHeaders(originSessionId),
      validate: (v) =>
        isPlainObject(v) &&
        (isPreview
          ? v.preview === true && typeof v.reviewSha === "string"
          : typeof v.id === "string"),
    });
  }

  async approveRule(params: SurfaceApproveRuleInput): Promise<ApproveRuleResult> {
    const { originSessionId, ...rest } = params;
    return this.request<ApproveRuleResult>("POST", "/v1/rules/approve", {
      body: rest,
      extraHeaders: this.resolveOriginSessionHeaders(originSessionId),
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.preview === "boolean" &&
        typeof v.proposalId === "string",
    });
  }

  rejectRule(
    params: SurfaceRejectRulePreviewInput,
  ): Promise<RejectRulePreviewResult>;
  rejectRule(params: SurfaceRejectRuleCommitInput): Promise<RejectRuleResult>;
  rejectRule(params: SurfaceRejectRuleInput): Promise<SurfaceRejectRuleResult>;
  async rejectRule(
    params: SurfaceRejectRuleInput,
  ): Promise<SurfaceRejectRuleResult> {
    const { originSessionId, ...rest } = params;
    const isPreview = params.mode === "preview";
    return this.request<SurfaceRejectRuleResult>("POST", "/v1/rules/reject", {
      body: rest,
      extraHeaders: this.resolveOriginSessionHeaders(originSessionId),
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.proposalId === "string" &&
        (isPreview
          ? v.preview === true && typeof v.reviewSha === "string"
          : typeof v.closureId === "string"),
    });
  }

  async redact(params: SurfaceRedactInput): Promise<RedactResult> {
    return this.request<RedactResult>("POST", "/v1/redact", {
      body: params,
      validate: (v) => isPlainObject(v) && typeof v.entryId === "string",
    });
  }

  async createRealm(params: SurfaceCreateRealmInput): Promise<Realm> {
    return this.request<Realm>("POST", "/v1/realms", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.id === "string" &&
        typeof v.path === "string",
    });
  }

  async updateRealm(params: SurfaceUpdateRealmInput): Promise<Realm> {
    return this.request<Realm>("POST", "/v1/realms/set", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.id === "string" &&
        typeof v.path === "string",
    });
  }

  async mountRealm(params: SurfaceMountRealmInput): Promise<RealmMount> {
    return this.request<RealmMount>("POST", "/v1/realms/mount", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.id === "string" &&
        typeof v.viewerRealmId === "string",
    });
  }

  async unmountRealm(params: {
    viewerRef: string;
    targetRef: string;
  }): Promise<boolean> {
    const res = await this.request<{ unmounted: boolean }>(
      "POST",
      "/v1/realms/unmount",
      {
        body: params,
        validate: (v) => isPlainObject(v) && typeof v.unmounted === "boolean",
      },
    );
    return res.unmounted;
  }

  async archiveRealm(params: { ref: string }): Promise<RealmArchiveResult> {
    return this.request<RealmArchiveResult>("POST", "/v1/realms/archive", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        isPlainObject(v.realm) &&
        typeof v.realm.id === "string",
    });
  }

  async unarchiveRealm(params: { ref: string }): Promise<RealmUnarchiveResult> {
    return this.request<RealmUnarchiveResult>("POST", "/v1/realms/unarchive", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        isPlainObject(v.realm) &&
        typeof v.realm.id === "string",
    });
  }

  async setOrgPolicy(params: { policy: "open" | "tree" }): Promise<Organization> {
    return this.request<Organization>("POST", "/v1/org/policy", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.id === "string" &&
        typeof v.policy === "string",
    });
  }

  async createToken(
    params: SurfaceCreateTokenInput,
  ): Promise<SurfaceCreateTokenResult> {
    return this.request<SurfaceCreateTokenResult>("POST", "/v1/tokens", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.token === "string" &&
        isPlainObject(v.record) &&
        typeof v.record.id === "string",
    });
  }

  async listTokens(params?: {
    includeRevoked?: boolean;
  }): Promise<AuthTokenPublic[]> {
    return this.request<AuthTokenPublic[]>("GET", "/v1/tokens", {
      query: { include_revoked: params?.includeRevoked },
      validate: (v) => Array.isArray(v),
    });
  }

  async updateToken(params: SurfaceUpdateTokenInput): Promise<AuthTokenPublic> {
    return this.request<AuthTokenPublic>("POST", "/v1/tokens/update", {
      body: params,
      validate: (v) => isPlainObject(v) && typeof v.id === "string",
    });
  }

  async revokeToken(params: { tokenId: string }): Promise<boolean> {
    const res = await this.request<{ revoked: boolean }>(
      "POST",
      "/v1/tokens/revoke",
      {
        body: params,
        validate: (v) => isPlainObject(v) && typeof v.revoked === "boolean",
      },
    );
    return res.revoked;
  }

  async createObject(
    params: SurfaceCreateObjectInput,
  ): Promise<CreateObjectResult> {
    return this.request<CreateObjectResult>("POST", "/v1/objects", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        isPlainObject(v.object) &&
        typeof v.object.id === "string" &&
        typeof v.created === "boolean",
    });
  }

  async moveObject(params: SurfaceMoveObjectInput): Promise<MindObject> {
    return this.request<MindObject>("POST", "/v1/objects/move", {
      body: params,
      validate: (v) => isPlainObject(v) && typeof v.id === "string",
    });
  }

  async deleteObject(params: SurfaceDeleteObjectInput): Promise<boolean> {
    const res = await this.request<{ removed: boolean }>(
      "POST",
      "/v1/objects/delete",
      {
        body: params,
        validate: (v) => isPlainObject(v) && typeof v.removed === "boolean",
      },
    );
    return res.removed;
  }

  async linkObject(params: SurfaceLinkObjectInput): Promise<LinkObjectResult> {
    return this.request<LinkObjectResult>("POST", "/v1/objects/link", {
      body: params,
      validate: (v) => isPlainObject(v) && typeof v.entryId === "string",
    });
  }

  async unlinkObject(params: SurfaceUnlinkObjectInput): Promise<boolean> {
    const res = await this.request<{ removed: boolean }>(
      "POST",
      "/v1/objects/unlink",
      {
        body: params,
        validate: (v) => isPlainObject(v) && typeof v.removed === "boolean",
      },
    );
    return res.removed;
  }

  async setObjectState(
    params: SurfaceSetObjectStateInput,
  ): Promise<ObjectStateSetResult> {
    return this.request<ObjectStateSetResult>("POST", "/v1/objects/state", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        isPlainObject(v.object) &&
        typeof v.object.id === "string",
    });
  }

  async setObjectScope(
    params: SurfaceSetObjectScopeInput,
  ): Promise<ObjectScopeSetResult> {
    return this.request<ObjectScopeSetResult>("POST", "/v1/objects/scope", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        isPlainObject(v.object) &&
        typeof v.object.id === "string",
    });
  }

  async updateObjectAliases(
    params: SurfaceUpdateObjectAliasesInput,
  ): Promise<ObjectAliasUpdateResult> {
    return this.request<ObjectAliasUpdateResult>(
      "POST",
      "/v1/objects/aliases",
      {
        body: params,
        validate: (v) =>
          isPlainObject(v) &&
          isPlainObject(v.object) &&
          typeof v.object.id === "string" &&
          Array.isArray(v.aliases),
      },
    );
  }

  async importBatch(params: ImportBatchInput): Promise<ImportBatchResult> {
    return this.request<ImportBatchResult>("POST", "/v1/import/batch", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        Array.isArray(v.items) &&
        typeof v.totalItems === "number",
    });
  }

  async verifyImport(params: VerifyImportInput): Promise<VerifyImportResult> {
    return this.request<VerifyImportResult>("POST", "/v1/import/verify", {
      body: params,
      validate: (v) => isPlainObject(v) && typeof v.passed === "boolean",
    });
  }

  async bindWork(params: {
    realmRef: string;
    provider: string;
    config: Record<string, unknown>;
  }): Promise<WorkBindingRecord> {
    return this.request<WorkBindingRecord>("POST", "/v1/work/bindings", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.provider === "string" &&
        typeof v.realmId === "string",
    });
  }

  async unbindWork(params: { realmRef: string }): Promise<boolean> {
    const res = await this.request<{ unbound: boolean }>(
      "POST",
      "/v1/work/unbind",
      {
        body: params,
        validate: (v) => isPlainObject(v) && typeof v.unbound === "boolean",
      },
    );
    return res.unbound;
  }

  async listWorkBindings(): Promise<WorkBindingRecord[]> {
    return this.request<WorkBindingRecord[]>("GET", "/v1/work/bindings", {
      validate: (v) => Array.isArray(v),
    });
  }

  async resolveWork(params: {
    realmRef?: string;
    items: string[];
  }): Promise<SafeResolveResult> {
    return this.request<SafeResolveResult>("POST", "/v1/work/resolve", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.unavailable === "boolean" &&
        typeof v.provider === "string",
    });
  }

  async listReadyWork(params?: {
    realmRef?: string;
    limit?: number;
    cursor?: string;
  }): Promise<SafeListReadyResult> {
    return this.request<SafeListReadyResult>("GET", "/v1/work/ready", {
      query: {
        ref: params?.realmRef,
        limit: params?.limit,
        cursor: params?.cursor,
      },
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.unavailable === "boolean" &&
        typeof v.provider === "string",
    });
  }

  async createUploadTicket(
    params: SurfaceCreateUploadTicketInput,
  ): Promise<UploadTicketResult> {
    const out = await this.request<UploadTicketResult>("POST", "/v1/uploads", {
      body: params,
      validate: (v) =>
        isPlainObject(v) &&
        typeof v.uploadUrl === "string" &&
        v.uploadUrl.trim().length > 0,
    });
    let uploadUrl: string;
    try {
      uploadUrl = new URL(out.uploadUrl, `${this.baseUrl}/`).toString();
    } catch {
      throwInvalidPayload(this.baseUrl, "/v1/uploads", "invalid uploadUrl");
    }
    return {
      ...out,
      uploadUrl,
    };
  }

  async getAttachmentDownloadTicket(
    attachmentId: string,
    options?: { includeDescendantSeabed?: boolean; download?: boolean },
  ): Promise<AttachmentDownloadTicket> {
    const endpoint = `/v1/attachments/${encodeURIComponent(attachmentId)}/ticket`;
    const out = await this.request<AttachmentDownloadTicket>(
      "GET",
      endpoint,
      {
        query: {
          include_descendant_seabed: options?.includeDescendantSeabed,
          download: options?.download ? "true" : undefined,
        },
        validate: (v) =>
          isPlainObject(v) &&
          typeof v.url === "string" &&
          v.url.trim().length > 0,
      },
    );
    let url: string;
    try {
      url = new URL(out.url, `${this.baseUrl}/`).toString();
    } catch {
      throwInvalidPayload(this.baseUrl, endpoint, "invalid url");
    }
    return {
      ...out,
      url,
    };
  }

  async close(): Promise<void> {
    // Stateless HTTP client; no persistent socket to close
  }
}
