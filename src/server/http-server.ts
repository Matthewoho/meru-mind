import crypto from "node:crypto";
import fs from "node:fs";
import http, {
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { LocalSignedAttachmentAdapter } from "../adapters/attachment-local.js";
import { FrozenDriveAdapter } from "../adapters/frozen-drive.js";
import { buildContentCspHeader } from "../engine/attachments.js";
import { createBackupBundle } from "../engine/backup-bundle.js";
import {
  collectDoctorGovernanceContext,
  runRealmDoctor,
} from "../engine/doctor.js";
import { validateGrepPatternInput } from "../engine/grep-regex.js";
import { sweepAttachments } from "../engine/ledger.js";
import { parseStrictSqlCompatibleIsoMs } from "../engine/proposals.js";
import { decodeOriginSessionHeaderValue } from "../engine/session-provenance.js";
import { resolveAccessScope } from "../policy.js";
import {
  assertCookieRulePreviewCommitGuard,
  parseOptionalRuleSubtype,
} from "../engine/rule-validation.js";
import { toSurfaceError } from "../format/errors.js";
import {
  createMindEngine,
  resolveDefaultHomeDir,
  type MindEngine,
} from "../index.js";
import type {
  AttachmentStoragePort,
  DrivePort,
  EmbedderPort,
} from "../ports.js";
import {
  formatChangesSinceError,
  parseNonNegativeSafeInt,
  parseStrictInt,
  validateStrictOccurredAt,
} from "../query/params.js";
import {
  isOrgRootHumanAdmin,
  LocalMindSurface,
  markAttachmentsSwept,
} from "../surface-local.js";
import type {
  MindSurface,
  SurfaceAddRuleInput,
  SurfaceApproveRuleInput,
  SurfaceCreateObjectInput,
  SurfaceCreateRealmInput,
  SurfaceUpdateRealmInput,
  SurfaceCreateTokenInput,
  SurfaceDeleteObjectInput,
  SurfaceLinkObjectInput,
  SurfaceMountRealmInput,
  SurfaceMoveInput,
  SurfaceMoveObjectInput,
  SurfaceRawAddInput,
  SurfaceRedactInput,
  SurfaceRejectRuleInput,
  SurfaceSetObjectScopeInput,
  SurfaceSetObjectStateInput,
  SurfaceSettleInput,
  SurfaceUnlinkObjectInput,
  SurfaceUpdateObjectAliasesInput,
  SurfaceUpdateTokenInput,
  SurfaceWriteInput,
} from "../surface.js";
import {
  MindError,
  type ActorRole,
  type AuthKind,
  type DistillationLayer,
  type GrepSort,
  type ImportBatchInput,
  type LsMode,
  type LsOnlyFilter,
  type OidcConfig,
  type OrgPolicy,
  type Principal,
  type PulseVisibility,
  type RuleBindingMode,
  type SearchSort,
  type Sensitivity,
  type SyncEmbeddingsResult,
  type TokenWriteScope,
  type VerifyImportInput,
} from "../types.js";
import { MERU_MIND_VERSION } from "../version.js";
import { createSurfaceMcpServer } from "./mcp-http.js";
import {
  ADVERSARIAL_FIXTURE_KEYS,
  DEMO_ORG_ID,
  seedDemoOrg,
  type DemoSeedSummary,
} from "./demo-seed.js";
import { withLivePulse } from "./live-pulse.js";
import {
  createInvite,
  loadOidcConfigFromEnv,
  OidcManager,
  toPublicInvite,
} from "./oidc.js";
import {
  getActorPulseVisibility,
  MindPulseStore,
  sanitizeClientHint,
  sanitizePulseHeaderNote,
  setActorPulseVisibility,
} from "./pulse.js";
import { queryActorActivity } from "./actor-activity.js";
import { ChangeWakeBus } from "./pump.js";
import {
  createAuthToken,
  resolvePrincipalFromToken,
  sanitizeDisplayName,
  TokenTouchThrottle,
  type CreateAuthTokenResult,
} from "./tokens.js";
import { UiSessionManager } from "./ui-auth.js";
import {
  assertWebDirAllowed,
  createUiRouteHandler,
  isLoopbackHost,
} from "./ui-router.js";
import {
  acquireServeWriterLock,
  type ServeWriterLockHandle,
} from "./writer-lock.js";
import {
  attachPumpWebSocketServer,
  extractUnnormalizedPath,
  isExactOriginAllowed,
  isOriginAllowed,
  pathEntersContentNamespace,
  type PumpWsHandle,
} from "./ws-pump.js";
import { WorkProviderRegistry } from "../work/registry.js";

export const SERVER_VERSION = MERU_MIND_VERSION;
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const SAFE_HOST_HEADER_RE = /^(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d{1,5})?$/i;
const FILE_BOUNCE_HTML_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'";

function normalizeHostname(raw: string): string {
  const low = raw.trim().toLowerCase().replace(/\.+$/, "");
  return low.startsWith("[") && low.endsWith("]") ? low.slice(1, -1) : low;
}

function parseSafeHttpBaseUrl(
  raw: string | null | undefined,
): {
  origin: string;
  baseUrl: string;
  host: string;
  hostname: string;
  port: string;
  defaultPort: string;
} | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      parsed.username ||
      parsed.password
    ) {
      return null;
    }
    const hostname = normalizeHostname(parsed.hostname);
    if (hostname === "0.0.0.0" || hostname === "::") {
      return null;
    }
    return {
      origin: parsed.origin,
      baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`,
      host: parsed.host.toLowerCase(),
      hostname,
      port: parsed.port,
      defaultPort: parsed.protocol === "https:" ? "443" : "80",
    };
  } catch {
    return null;
  }
}

function parseRequestHost(rawHost: string | undefined): {
  host: string;
  hostname: string;
  port: string;
} | null {
  const trimmed = typeof rawHost === "string" ? rawHost.trim() : "";
  if (!trimmed || !SAFE_HOST_HEADER_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    const explicitPortMatch = /:(\d{1,5})$/.exec(trimmed);
    const explicitPort = explicitPortMatch
      ? String(Number(explicitPortMatch[1]))
      : "";
    return {
      host: trimmed.toLowerCase(),
      hostname: normalizeHostname(parsed.hostname),
      port: explicitPort,
    };
  } catch {
    return null;
  }
}

function escapeBounceHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function isRequestSecure(req: IncomingMessage): boolean {
  if (Boolean((req.socket as { encrypted?: boolean })?.encrypted)) {
    return true;
  }
  const fwd = req.headers["x-forwarded-proto"];
  if (
    typeof fwd === "string" &&
    fwd.split(",")[0]?.trim().toLowerCase() === "https"
  ) {
    return true;
  }
  return false;
}

function parseOptionalRuleBindingMode(
  raw: unknown,
): RuleBindingMode | undefined {
  if (raw === undefined) return undefined;
  if (raw === "preserve" || raw === "realm" || raw === "explicit") {
    return raw;
  }
  throw new MindError(
    "INVALID_INPUT",
    'Field "bindingMode" must be "preserve", "realm", or "explicit"',
    { reason: "invalid_binding_mode" },
  );
}

function assertCookieRuleGovernanceHttpGuard(params: {
  req: IncomingMessage;
  principal: Principal;
  cookieRuleGovernanceAllowed: boolean;
  actionName: string;
  cliHint: string;
}): void {
  if (params.principal.authKind !== "cookie") return;
  if (!params.cookieRuleGovernanceAllowed) {
    throw new MindError(
      "ACCESS_DENIED",
      `"${params.actionName}" is not allowed from a browser Cookie session on this server. Run this operation with a CLI Bearer token instead.`,
      {
        reason: "cookie_session_restricted",
        try: params.cliHint,
      },
    );
  }
  const rawFetchSite = params.req.headers["sec-fetch-site"];
  if (
    typeof rawFetchSite !== "string" ||
    rawFetchSite.trim().toLowerCase() !== "same-origin"
  ) {
    throw new MindError(
      "ACCESS_DENIED",
      "Browser Studio rule governance requires Sec-Fetch-Site: same-origin.",
      {
        reason: "cookie_fetch_metadata_rejected",
        try: params.cliHint,
      },
    );
  }
}

function assertCookieCsrfAllowed(params: {
  req: IncomingMessage;
  method: string;
  principal: Principal;
  allowedOrigins?: string[];
  exactOrigin?: boolean;
}): void {
  if (params.principal.authKind !== "cookie") return;
  if (
    params.method === "GET" ||
    params.method === "HEAD" ||
    params.method === "OPTIONS"
  ) {
    return;
  }
  const rawCt = params.req.headers["content-type"] ?? "";
  const mediaType = rawCt.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    throw new MindError(
      "ACCESS_DENIED",
      "Cookie-authenticated write requests require Content-Type: application/json",
    );
  }
  const originOk = params.exactOrigin
    ? isExactOriginAllowed({
        originHeader: params.req.headers.origin,
        hostHeader: params.req.headers.host,
        isSecure: isRequestSecure(params.req),
        allowedOrigins: params.allowedOrigins,
      })
    : isOriginAllowed({
        originHeader: params.req.headers.origin,
        hostHeader: params.req.headers.host,
        allowedOrigins: params.allowedOrigins,
      });
  if (!originOk) {
    throw new MindError(
      "ACCESS_DENIED",
      "Cross-origin or missing-Origin Cookie write rejected",
    );
  }
}

export interface AccessLogEntry {
  timestamp: string;
  method: string;
  /** Strictly pathname ONLY — query strings are NEVER logged to prevent secret/query leakage */
  pathname: string;
  statusCode: number;
  durationMs: number;
  actorId: string | null;
  authKind?: AuthKind | null;
}

export interface MindServerOptions {
  homeDir?: string;
  host?: string;
  port?: number;
  orgId?: string;
  enableVector?: boolean;
  embedder?: EmbedderPort;
  /** Optional custom DrivePort (defaults to FrozenDriveAdapter in serve mode so legacy Drive is frozen) */
  drive?: DrivePort;
  /** Optional custom AttachmentStoragePort (defaults to LocalSignedAttachmentAdapter bound to this server) */
  attachmentStorage?: AttachmentStoragePort;
  /** Optional per-attachment byte ceiling (defaults to 100 MiB; configurable down only) */
  maxAttachmentBytes?: number;
  /** Optional external public base URL (defaults to MERU_MIND_PUBLIC_URL env) */
  publicBaseUrl?: string | null;
  /** Optional isolated content base URL (defaults to MERU_MIND_CONTENT_URL env; must differ in hostname from app origin) */
  contentBaseUrl?: string | null;
  /** Optional loopback-only custom UI directory (--web-dir). Refused on non-loopback hosts in v0.4. */
  webDir?: string;
  /** Optional explicit WebSocket Origin allowlist (defaults to same-host origin) */
  allowedOrigins?: string[];
  /**
   * Seed the isolated Northstar showcase demo org (`true`), or additionally overlay adversarial
   * custom-UI regression fixtures (`"adversarial"`): 12 rules + sentinel, stored-XSS probe,
   * redacted tombstone, and unknown `extKind`.
   */
  demo?: boolean | "adversarial";
  /** Optional custom WorkProviderRegistry (defaults to official Linear + GitHub static registry) */
  workRegistry?: WorkProviderRegistry;
  /**
   * Emit a stateless random UUID `Mcp-Session-Id` response header on `POST /mcp` JSON-RPC `initialize`
   * requests that omit `Mcp-Session-Id`, allowing multi-connection clients to separate MindPulse sessions
   * automatically without server-side session state or 404s. Defaults to true unless disabled here or via
   * `MERU_MIND_MCP_SESSION_HEADER=false`.
   */
  mcpSessionHeader?: boolean;
  /** Optional standard OIDC SSO configuration (defaults to MERU_OIDC_* env vars; pass false to disable) */
  oidc?: OidcConfig | false;
  /** Custom access logger (pass false to disable stderr logging in tests) */
  accessLog?: ((entry: AccessLogEntry) => void) | false;
  /** Optional custom request hook invoked for non-/v1, non-/mcp paths (used by v0.4 Web UI shell) */
  extraRouteHandler?: (params: {
    req: IncomingMessage;
    res: ServerResponse;
    url: URL;
    engine: MindEngine;
    orgId: string;
    wakeBus: ChangeWakeBus;
    authenticate: (
      req: IncomingMessage,
      options?: { allowCookie?: boolean },
    ) => Principal;
    createSurface: (principal: Principal, req: IncomingMessage) => MindSurface;
  }) => Promise<boolean>;
  /** Optional custom Cookie/session principal resolver (used by v0.4 HttpOnly Cookie auth) */
  cookieAuthenticator?: (req: IncomingMessage, orgId: string) => Principal | null;
}

export interface MindServerHandle {
  readonly url: string;
  readonly browserUrl: string;
  readonly host: string;
  readonly port: number;
  readonly sandboxAllowed: boolean;
  readonly markdownPreviewAllowed: boolean;
  readonly cookieRuleGovernanceAllowed: boolean;
  readonly homeDir: string;
  readonly orgId: string;
  readonly engine: MindEngine;
  readonly wakeBus: ChangeWakeBus;
  readonly pulseStore: MindPulseStore;
  readonly uiSessions: UiSessionManager;
  readonly oidcManager: OidcManager | null;
  readonly demoSeed?: DemoSeedSummary;
  readonly httpServer: http.Server;
  createToken(params: {
    actorId: string;
    actorKind: "human" | "agent";
    actorFamily?: string | null;
    actorRole?: ActorRole;
    boundRealmId?: string | null;
    writeScope?: TokenWriteScope;
    noPulse?: boolean;
    strictAbout?: boolean;
    requireAbout?: boolean;
    label?: string | null;
    createdBy?: string;
    ttlDays?: number | null;
    expiresAt?: string | null;
  }): CreateAuthTokenResult;
  mintUiLoginCode(principal: Principal): {
    code: string;
    loginUrl: string;
    expiresAt: string;
  };
  /** Returns the current count of tracked in-flight HTTP `/mcp` JSON-RPC requests (for lifecycle/cancellation diagnostics). */
  getInFlightMcpRequestCount(): number;
  close(): Promise<void>;
}

function httpStatusForError(err: unknown): number {
  if (err instanceof MindError) {
    switch (err.code) {
      case "ACCESS_DENIED":
      case "RULE_REQUIRES_HUMAN":
      case "SLICE_VIOLATION":
      case "FORBIDDEN_HOME_PATH":
        return 403;
      case "NOT_FOUND":
        return 404;
      case "CONFLICT":
      case "VERDICT_INVARIANT":
      case "IDEMPOTENCY_MISMATCH":
        return 409;
      default:
        return 400;
    }
  }
  return 500;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

async function readRawJsonValue(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new MindError(
        "INVALID_INPUT",
        `Request body exceeds ${MAX_JSON_BODY_BYTES} byte limit`,
      );
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new MindError("INVALID_INPUT", "Request body must be valid JSON");
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const parsed = await readRawJsonValue(req);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new MindError("INVALID_INPUT", "Request JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

async function readMcpJsonBody(
  req: IncomingMessage,
): Promise<Record<string, unknown> | unknown[]> {
  const parsed = await readRawJsonValue(req);
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (!parsed || typeof parsed !== "object") {
    throw new MindError(
      "INVALID_INPUT",
      "MCP JSON-RPC body must be a JSON object or batch array",
    );
  }
  return parsed as Record<string, unknown>;
}

function isValidJsonRpcId(value: unknown): value is string | number {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

/**
 * Type-tagged injective key for JSON-RPC 2.0 request IDs so numeric `19` (`"n:19"`)
 * and string `"19"` (`"s:19"`) never collide in cancellation registries.
 */
function encodeJsonRpcIdKey(id: string | number): string {
  return typeof id === "number" ? `n:${String(id)}` : `s:${id}`;
}

function parseOptionalInt(
  raw: string | null,
  name = "parameter",
  opts?: { min?: number; max?: number },
): number | undefined {
  if (raw === null) return undefined;
  return parseStrictInt(name, raw, { ...opts, trim: false });
}

function parseOptionalBool(raw: string | null): boolean | undefined {
  if (raw === null || raw.trim() === "") return undefined;
  const low = raw.trim().toLowerCase();
  if (low === "true" || low === "1") return true;
  if (low === "false" || low === "0") return false;
  throw new MindError("INVALID_INPUT", `Invalid boolean parameter: "${raw}"`);
}

function parseStrictTextBoolQuery(raw: string | null): boolean | undefined {
  if (raw === null) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new MindError(
    "INVALID_INPUT",
    `Invalid boolean parameter: "${raw}" (expected exact "true" or "false")`,
  );
}

function parseOptionalStrictTextBoolAlias(
  sp: URLSearchParams,
  camelKey: string,
  snakeKey: string,
): boolean | undefined {
  const rawValues = [...sp.getAll(camelKey), ...sp.getAll(snakeKey)];
  let resolved: boolean | undefined;
  for (const raw of rawValues) {
    const parsed = parseStrictTextBoolQuery(raw);
    if (resolved !== undefined && parsed !== resolved) {
      throw new MindError(
        "INVALID_INPUT",
        `Conflicting boolean query parameters for "${camelKey}" / "${snakeKey}"`,
      );
    }
    resolved = parsed;
  }
  return resolved;
}

function parseOptionalDepth(raw: string | null): number | "all" | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new MindError("INVALID_INPUT", `Invalid depth parameter: "${raw}"`);
  }
  if (trimmed.toLowerCase() === "all") return "all";
  return parseOptionalInt(raw, "depth", { min: 0 });
}

function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (!header || typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1]!.trim() : null;
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

function isWildcardHost(host: string): boolean {
  const lower = host.trim().toLowerCase();
  return lower === "0.0.0.0" || lower === "::" || lower === "[::]";
}

function openSqliteReadOnlySnapshot(dbPath: string): {
  db: DatabaseSync;
  close(): void;
} {
  const sidecars = ["-wal", "-shm", "-journal"];
  const hasSidecar = sidecars.some((s) => fs.existsSync(`${dbPath}${s}`));
  if (!hasSidecar) {
    try {
      const db = new DatabaseSync(
        `${pathToFileURL(dbPath).href}?mode=ro&immutable=1`,
        { readOnly: true },
      );
      return { db, close: () => db.close() };
    } catch {
      // Fall through to isolated scratch copy so SQLite never creates sidecars in homeDir.
    }
  }

  // Copy DB + any existing sidecars into a throwaway temp dir before opening so SQLite
  // can inspect uncheckpointed WAL frames (and create any temporary -shm) strictly in /tmp.
  const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), "meru-mind-ro-"));
  try {
    const scratchDb = path.join(scratchDir, "mind.sqlite");
    fs.copyFileSync(dbPath, scratchDb);
    for (const suffix of sidecars) {
      const src = `${dbPath}${suffix}`;
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, `${scratchDb}${suffix}`);
      }
    }
    const db = new DatabaseSync(scratchDb, { readOnly: true });
    return {
      db,
      close() {
        try {
          db.close();
        } finally {
          fs.rmSync(scratchDir, { recursive: true, force: true });
        }
      },
    };
  } catch (err) {
    fs.rmSync(scratchDir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Strict read-only pre-flight guard for `--demo` / `--demo --fixtures`.
 * Runs BEFORE `createMindEngine` opens `mind.sqlite` writable so a refused `--demo`
 * can never run schema migrations, create pre-migration backups, or mutate a single byte.
 */
function assertDemoStoreAllowedBeforeOpen(params: {
  homeDir: string;
  demo: true | "adversarial";
  requestedOrgId?: string;
}): void {
  const { homeDir, demo, requestedOrgId } = params;
  if (requestedOrgId && requestedOrgId !== DEMO_ORG_ID) {
    throw new MindError(
      "CONFLICT",
      `Refusing to run --demo against non-demo organization "${requestedOrgId}". Use an isolated temporary directory without --org for --demo.`,
      {
        reason: "demo_non_demo_org",
        requestedOrgId,
        try: 'MERU_MIND_HOME="$(mktemp -d)" meru-mind serve --demo',
      },
    );
  }

  const dbPath = path.join(path.resolve(homeDir), "mind.sqlite");
  if (!fs.existsSync(dbPath)) {
    return;
  }

  const snapshot = openSqliteReadOnlySnapshot(dbPath);
  const roDb = snapshot.db;
  try {
    const hasOrgsTable = Boolean(
      roDb
        .prepare(
          `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'orgs' LIMIT 1`,
        )
        .get(),
    );
    if (hasOrgsTable) {
      const orgRows = roDb
        .prepare(`SELECT id FROM orgs`)
        .all() as Array<{ id: string }>;
      const nonDemoOrgIds = orgRows
        .map((r) => String(r.id))
        .filter((id) => id !== DEMO_ORG_ID);
      if (nonDemoOrgIds.length > 0) {
        throw new MindError(
          "CONFLICT",
          `Refusing to run --demo against "${homeDir}": store already contains non-demo organization(s) (${nonDemoOrgIds.join(", ")}). Use an isolated temporary directory for --demo.`,
          {
            reason: "demo_non_demo_store",
            existingOrgIds: nonDemoOrgIds,
            try: 'MERU_MIND_HOME="$(mktemp -d)" meru-mind serve --demo',
          },
        );
      }
    }

    if (demo === true) {
      const hasIdempotencyTable = Boolean(
        roDb
          .prepare(
            `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'idempotency_keys' LIMIT 1`,
          )
          .get(),
      );
      if (hasIdempotencyTable && ADVERSARIAL_FIXTURE_KEYS.length > 0) {
        const keyPlaceholders = ADVERSARIAL_FIXTURE_KEYS.map(() => "?").join(
          ", ",
        );
        const foundFixtures = roDb
          .prepare(
            `SELECT key FROM idempotency_keys WHERE org_id = ? AND key IN (${keyPlaceholders})`,
          )
          .all(DEMO_ORG_ID, ...ADVERSARIAL_FIXTURE_KEYS) as Array<{
          key: string;
        }>;
        if (foundFixtures.length > 0) {
          throw new MindError(
            "CONFLICT",
            "Existing demo store already contains adversarial fixtures; pass --fixtures or use a fresh directory.",
            {
              reason: "demo_has_adversarial_fixtures",
              existingFixtureKeys: foundFixtures.map((r) => String(r.key)),
              try: 'meru-mind serve --demo --fixtures  # or MERU_MIND_HOME="$(mktemp -d)" meru-mind serve --demo',
            },
          );
        }
      }
    }
  } finally {
    snapshot.close();
  }
}

/**
 * Starts the single-writer Meru Mind HTTP + Streamable HTTP MCP server (`meru-mind serve`).
 * Enforces:
 * - Exclusive writer lock (`<homeDir>/mind.serve.lock`) blocking local direct SQLite bypasses
 * - Single organization per server instance
 * - Hashed token auth with server-authoritative Principal (`actor.kind` fixed at issuance)
 * - Pump Model + Long-Poll (`GET /v1/changes?since=...&wait=25`)
 * - Streamable HTTP MCP (`POST /mcp`) exposing strictly the 7 everyday tools
 * - Redacted access logs (pathname only; never logs query strings, tokens, cookies, or bodies)
 */
export async function startMindServer(
  options: MindServerOptions = {},
): Promise<MindServerHandle> {
  const homeDir = options.homeDir ?? resolveDefaultHomeDir();
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 3800;

  // Guardrail #6: validate loopback-only --web-dir BEFORE acquiring lock or opening DB
  const resolvedWebDir = assertWebDirAllowed(options.webDir, host);

  // Acquire exclusive single-writer lock BEFORE opening SQLite
  let lockHandle: ServeWriterLockHandle = acquireServeWriterLock({
    homeDir,
    url: `http://${formatHostForUrl(host)}:${requestedPort}`,
  });

  let engine: MindEngine | null = null;
  let unsubChangeLog: (() => void) | null = null;
  let detachWs: PumpWsHandle | null = null;
  let oidcManager: OidcManager | null = null;
  let stopVecWorker: (() => Promise<void>) | null = null;

  try {
    const isDemoMode = Boolean(options.demo);
    if (isDemoMode) {
      assertDemoStoreAllowedBeforeOpen({
        homeDir,
        demo: options.demo === "adversarial" ? "adversarial" : true,
        requestedOrgId: options.orgId,
      });
    }

    const rawPublicBaseUrl =
      options.publicBaseUrl !== undefined
        ? options.publicBaseUrl
        : process.env.MERU_MIND_PUBLIC_URL;
    const hasRawPublicBaseUrl = Boolean(rawPublicBaseUrl?.trim());
    const configuredPublicParsed = parseSafeHttpBaseUrl(rawPublicBaseUrl);
    const configuredPublicBaseUrl = configuredPublicParsed?.baseUrl ?? null;

    const rawContentBaseUrl =
      options.contentBaseUrl !== undefined
        ? options.contentBaseUrl
        : process.env.MERU_MIND_CONTENT_URL;
    const hasRawContentBaseUrl = Boolean(rawContentBaseUrl?.trim());
    const configuredContentParsed = parseSafeHttpBaseUrl(rawContentBaseUrl);
    const configuredContentBaseUrl = configuredContentParsed?.baseUrl ?? null;

    const serverUrlRef = {
      value: isWildcardHost(host)
        ? `http://localhost:${requestedPort}`
        : `http://${formatHostForUrl(host)}:${requestedPort}`,
    };
    const activeContentBaseUrlRef = {
      value:
        configuredContentBaseUrl ??
        configuredPublicBaseUrl ??
        (isLoopbackHost(host) ? serverUrlRef.value : ""),
    };

    const localAttachmentAdapter =
      options.attachmentStorage === undefined
        ? new LocalSignedAttachmentAdapter({
            rootDir: path.join(homeDir, "attachments"),
            baseUrl: () => activeContentBaseUrlRef.value,
          })
        : options.attachmentStorage instanceof LocalSignedAttachmentAdapter
          ? options.attachmentStorage
          : null;
    const attachmentStorage: AttachmentStoragePort =
      options.attachmentStorage ?? localAttachmentAdapter!;

    engine = await createMindEngine({
      homeDir,
      enableVector: options.enableVector ?? true,
      embedder: options.embedder,
      drive: options.drive ?? new FrozenDriveAdapter(),
      attachmentStorage,
      maxAttachmentBytes: options.maxAttachmentBytes,
      isServerOwner: true,
    });

    // Startup DB-driven attachment GC sweep (once on startup, zero background timers;
    // unbounded pending & redacted batches so restarts always clear all expired reservations
    // and deletable blobs without starvation)
    await sweepAttachments(engine.db, engine.attachmentStorage, Date.now(), {
      maxPendingBatches: Number.POSITIVE_INFINITY,
      maxRedactedBatches: Number.POSITIVE_INFINITY,
    });
    markAttachmentsSwept(engine.db);

    // Enforce single-org per server instance (with demo isolation guardrail before org selection)
    const orgs = engine.ledger.listOrgs();
    if (isDemoMode) {
      const nonDemoOrgs = orgs.filter((o) => o.id !== DEMO_ORG_ID);
      if (nonDemoOrgs.length > 0) {
        throw new MindError(
          "CONFLICT",
          `Refusing to run --demo against "${homeDir}": store already contains non-demo organization(s) (${nonDemoOrgs.map((o) => o.id).join(", ")}). Use an isolated temporary directory for --demo.`,
          {
            reason: "demo_non_demo_store",
            existingOrgIds: nonDemoOrgs.map((o) => o.id),
            try: 'MERU_MIND_HOME="$(mktemp -d)" meru-mind serve --demo',
          },
        );
      }
      if (options.orgId && options.orgId !== DEMO_ORG_ID) {
        throw new MindError(
          "CONFLICT",
          `Refusing to run --demo against non-demo organization "${options.orgId}". Use an isolated temporary directory without --org for --demo.`,
          {
            reason: "demo_non_demo_org",
            requestedOrgId: options.orgId,
            try: 'MERU_MIND_HOME="$(mktemp -d)" meru-mind serve --demo',
          },
        );
      }
    }

    let orgId: string;
    if (options.orgId) {
      const found = engine.db.getOrg(options.orgId);
      if (!found) {
        throw new MindError("NOT_FOUND", `Organization not found: ${options.orgId}`);
      }
      orgId = found.id;
    } else if (orgs.length === 0) {
      const created = engine.ledger.createOrg({
        ...(isDemoMode ? { id: DEMO_ORG_ID } : {}),
        name: isDemoMode ? "Northstar" : "Default",
        isPersonalRoot: true,
        policy: "open",
      });
      orgId = created.org.id;
    } else if (orgs.length === 1) {
      orgId = orgs[0]!.id;
    } else {
      throw new MindError(
        "NOT_BOUND",
        `Multiple organizations exist in "${homeDir}"; pass --org <orgId> (Meru Mind serve hosts one organization per instance).`,
      );
    }

    const demoSeed = isDemoMode
      ? await seedDemoOrg(engine, orgId, {
          fixtures: options.demo === "adversarial",
        })
      : undefined;

    const wakeBus = new ChangeWakeBus();
    const workRegistry =
      options.workRegistry ?? WorkProviderRegistry.createDefault();
    const pulseStore = new MindPulseStore({
      driveFrozen: engine.drive.frozen === true,
    });
    const pulseSnapshotPath = path.join(homeDir, "pulse-snapshot.json");
    pulseStore.loadSnapshot(pulseSnapshotPath, { db: engine.db });
    const touchThrottle = new TokenTouchThrottle();
    const inFlightImportTokens = new Set<string>();
    const uiSessions = new UiSessionManager();
    const resolvedOidcConfig =
      options.oidc === false ? null : (options.oidc ?? loadOidcConfigFromEnv());
    oidcManager = resolvedOidcConfig
      ? new OidcManager(resolvedOidcConfig)
      : null;
    // Split-origin sandbox preview requires BOTH an explicit publicBaseUrl (validated app origin)
    // and an explicit contentBaseUrl with a distinct hostname, so preview eligibility and
    // frame-ancestors CSP always derive from the exact same validated origin pair.
    const hasValidatedSplitOriginPair = Boolean(
      configuredPublicParsed &&
        configuredContentParsed &&
        configuredContentParsed.hostname !== configuredPublicParsed.hostname,
    );
    const sandboxAllowed =
      hasValidatedSplitOriginPair ||
      (isLoopbackHost(host) && !hasRawPublicBaseUrl && !hasRawContentBaseUrl);
    // Bounded same-origin Markdown preview is allowed ONLY when using the built-in default
    // local attachment adapter and content is served same-origin with Studio (never external
    // storage or split-origin content hosts). Direct navigation still downloads via attachment disposition.
    const markdownPreviewAllowed =
      options.attachmentStorage === undefined &&
      (!hasRawPublicBaseUrl || Boolean(configuredPublicParsed)) &&
      (!hasRawContentBaseUrl ||
        Boolean(
          configuredContentParsed &&
            configuredPublicParsed &&
            configuredContentParsed.origin === configuredPublicParsed.origin,
        ));
    // Official built-in Studio Cookie rule governance is ONLY enabled when serving the
    // trusted built-in Studio UI without custom --web-dir, extraRouteHandler, or custom
    // cookieAuthenticator overrides (v0.9.11 Decision 1A / 3A).
    const cookieRuleGovernanceAllowed =
      resolvedWebDir === null &&
      !options.extraRouteHandler &&
      !options.cookieAuthenticator;

    const extraContentOrigins = [
      ...(configuredContentParsed ? [configuredContentParsed.origin] : []),
      ...engine.attachmentStorage.directOrigins(),
    ];
    const builtInUiHandler = createUiRouteHandler({
      uiSessions,
      webDir: resolvedWebDir,
      allowedOrigins: options.allowedOrigins,
      oidcManager,
      getServerUrl: () => serverUrlRef.value,
      publicBaseUrl: configuredPublicBaseUrl,
      extraContentOrigins,
    });

    const VEC_WORKER_BACKOFF_MS = [5_000, 15_000, 60_000, 300_000] as const;
    const VEC_WORKER_IDLE_POLL_MS = 5_000;
    const VEC_WORKER_BATCH_SIZE = 8;
    const VEC_WORKER_MAX_ITEMS = 32;
    let vecWorkerStopped = false;
    let vecWorkerTimer: ReturnType<typeof setTimeout> | null = null;
    let vecWorkerDueAtMs: number | null = null;
    let vecDrainActive = false;
    let vecDrainPendingReschedule = false;
    let vecBackoffIdx = 0;
    let vecSyncChain: Promise<void> = Promise.resolve();

    const runVecSyncSerialized = (syncOpts?: {
      batchSize?: number;
      maxItems?: number;
      retryFailed?: boolean;
    }): Promise<SyncEmbeddingsResult> => {
      const next = vecSyncChain.then(async () => {
        if (vecWorkerStopped || !engine) {
          return {
            processed: 0,
            indexed: 0,
            skipped: 0,
            failed: 0,
            remaining: 0,
            retryableRemaining: 0,
            terminalFailed: 0,
            nextRetryAt: null,
          };
        }
        return engine.sea.syncEmbeddings(syncOpts);
      });
      vecSyncChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    };

    const computeVecRetryDelayMs = (
      nextRetryAt: string | null,
      fallbackMs: number,
    ): number => {
      if (nextRetryAt) {
        const parsedMs = Date.parse(nextRetryAt);
        if (Number.isFinite(parsedMs)) {
          const delta = parsedMs - Date.now();
          const maxDelay =
            VEC_WORKER_BACKOFF_MS[VEC_WORKER_BACKOFF_MS.length - 1]!;
          return Math.max(100, Math.min(maxDelay, delta));
        }
      }
      return fallbackMs;
    };

    const clearVecWorkerTimer = (): void => {
      if (vecWorkerTimer !== null) {
        clearTimeout(vecWorkerTimer);
        vecWorkerTimer = null;
        vecWorkerDueAtMs = null;
      }
    };

    const scheduleVecDrainFromResult = (
      syncRes: SyncEmbeddingsResult,
    ): void => {
      if (vecWorkerStopped) return;
      if (syncRes.failed > 0 && syncRes.indexed === 0) {
        if (
          syncRes.retryableRemaining === 0 &&
          !vecDrainPendingReschedule
        ) {
          clearVecWorkerTimer();
          return;
        }
        const backoff =
          VEC_WORKER_BACKOFF_MS[
            Math.min(vecBackoffIdx, VEC_WORKER_BACKOFF_MS.length - 1)
          ]!;
        vecBackoffIdx = Math.min(
          vecBackoffIdx + 1,
          VEC_WORKER_BACKOFF_MS.length - 1,
        );
        scheduleVecDrain(
          computeVecRetryDelayMs(syncRes.nextRetryAt, backoff),
        );
        return;
      }
      if (syncRes.indexed > 0) {
        vecBackoffIdx = 0;
        if (
          vecDrainPendingReschedule ||
          (syncRes.retryableRemaining > 0 &&
            syncRes.processed >= VEC_WORKER_MAX_ITEMS)
        ) {
          scheduleVecDrain(100);
        } else if (syncRes.retryableRemaining > 0) {
          scheduleVecDrain(
            computeVecRetryDelayMs(syncRes.nextRetryAt, 100),
          );
        } else {
          clearVecWorkerTimer();
        }
        return;
      }
      if (vecDrainPendingReschedule) {
        scheduleVecDrain(50);
        return;
      }
      if (syncRes.retryableRemaining > 0) {
        scheduleVecDrain(
          computeVecRetryDelayMs(
            syncRes.nextRetryAt,
            VEC_WORKER_IDLE_POLL_MS,
          ),
        );
      } else {
        clearVecWorkerTimer();
      }
    };

    const scheduleVecDrain = (delayMs: number): void => {
      if (
        vecWorkerStopped ||
        !engine ||
        !engine.db.vecEnabled ||
        !engine.embedder.configured
      ) {
        return;
      }
      if (vecDrainActive) {
        vecDrainPendingReschedule = true;
        return;
      }
      const dueAt = Date.now() + delayMs;
      if (vecWorkerTimer !== null) {
        if (
          delayMs === 0 ||
          (vecWorkerDueAtMs !== null && dueAt < vecWorkerDueAtMs)
        ) {
          clearTimeout(vecWorkerTimer);
          vecWorkerTimer = null;
          vecWorkerDueAtMs = null;
        } else {
          return;
        }
      }
      const runTick = () => {
        vecWorkerTimer = null;
        vecWorkerDueAtMs = null;
        if (vecWorkerStopped || !engine) return;
        vecDrainActive = true;
        vecDrainPendingReschedule = false;
        void runVecSyncSerialized({
          batchSize: VEC_WORKER_BATCH_SIZE,
          maxItems: VEC_WORKER_MAX_ITEMS,
        })
          .then((syncRes) => {
            vecDrainActive = false;
            scheduleVecDrainFromResult(syncRes);
          })
          .catch(() => {
            vecDrainActive = false;
            if (vecWorkerStopped) return;
            const backoff =
              VEC_WORKER_BACKOFF_MS[
                Math.min(vecBackoffIdx, VEC_WORKER_BACKOFF_MS.length - 1)
              ]!;
            vecBackoffIdx = Math.min(
              vecBackoffIdx + 1,
              VEC_WORKER_BACKOFF_MS.length - 1,
            );
            scheduleVecDrain(backoff);
          });
      };
      vecWorkerDueAtMs = dueAt;
      vecWorkerTimer = setTimeout(runTick, delayMs);
      vecWorkerTimer.unref?.();
    };

    stopVecWorker = async () => {
      vecWorkerStopped = true;
      if (vecWorkerTimer !== null) {
        clearTimeout(vecWorkerTimer);
        vecWorkerTimer = null;
        vecWorkerDueAtMs = null;
      }
      await vecSyncChain;
    };

    unsubChangeLog = engine.db.onChangeCommitted((events) => {
      wakeBus.notifyEvents(events);
      scheduleVecDrain(0);
    });

    const resolveCookiePrincipal = (req: IncomingMessage): Principal | null => {
      if (options.cookieAuthenticator) {
        const custom = options.cookieAuthenticator(req, orgId);
        if (custom) return custom;
      }
      return uiSessions.authenticateRequest(req, engine!.db, orgId);
    };

    const authenticate = (
      req: IncomingMessage,
      authOpts?: { allowCookie?: boolean; skipTouchLastUsed?: boolean },
    ): Principal => {
      const bearer = extractBearerToken(req);
      if (bearer) {
        return resolvePrincipalFromToken({
          db: engine!.db,
          plaintextToken: bearer,
          expectedOrgId: orgId,
          authKind: "bearer",
          skipTouchLastUsed: authOpts?.skipTouchLastUsed,
          touchThrottle,
        });
      }
      if (authOpts?.allowCookie !== false) {
        const cookiePrincipal = resolveCookiePrincipal(req);
        if (cookiePrincipal) {
          return cookiePrincipal;
        }
      }
      throw new MindError(
        "ACCESS_DENIED",
        "Missing or invalid authentication credentials",
        {
          try: "Pass Authorization: Bearer <MERU_MIND_TOKEN> or run 'meru-mind login'",
        },
      );
    };

    const touchTokenIfNeeded = (principal: Principal): void => {
      if (principal.authKind !== "bearer" || !principal.tokenId) return;
      const nowMs = Date.now();
      if (touchThrottle.shouldTouch(principal.tokenId, nowMs)) {
        engine!.db.touchTokenLastUsed(
          principal.tokenId,
          new Date(nowMs).toISOString(),
        );
      }
    };

    const enableMcpSessionHeader =
      options.mcpSessionHeader ??
      !["false", "0", "off", "no"].includes(
        (process.env.MERU_MIND_MCP_SESSION_HEADER ?? "").trim().toLowerCase(),
      );
    const workspaceHintHmacSecret = crypto.randomBytes(32);

    // Per-server in-flight HTTP `/mcp` JSON-RPC request registry keyed by authenticated
    // principal/token/session identity + type-tagged JSON-RPC ID (`n:<num>` vs `s:<str>`)
    // so a subsequent authenticated, transport-validated `POST /mcp` carrying
    // `notifications/cancelled` aborts ONLY the exact matching in-flight request while
    // strictly isolating principals, MCP sessions, and numeric vs string IDs.
    const inFlightMcpRequests = new Map<string, Set<AbortController>>();
    const buildMcpCancelScopeKey = (
      principal: Principal,
      incomingMcpSession: string,
    ): string =>
      `${principal.orgId}\0${principal.tokenId ?? ""}\0${principal.actor.id}\0${incomingMcpSession}`;
    const registerInFlightMcpRequest = (
      scopeKey: string,
      requestId: string | number,
      ac: AbortController,
    ): (() => void) => {
      const fullKey = `${scopeKey}\0${encodeJsonRpcIdKey(requestId)}`;
      let set = inFlightMcpRequests.get(fullKey);
      if (!set) {
        set = new Set<AbortController>();
        inFlightMcpRequests.set(fullKey, set);
      }
      set.add(ac);
      let unregistered = false;
      return () => {
        if (unregistered) return;
        unregistered = true;
        const current = inFlightMcpRequests.get(fullKey);
        if (!current) return;
        current.delete(ac);
        if (current.size === 0) {
          inFlightMcpRequests.delete(fullKey);
        }
      };
    };
    const cancelInFlightMcpRequest = (
      scopeKey: string,
      requestId: string | number,
      reason?: string,
    ): number => {
      const fullKey = `${scopeKey}\0${encodeJsonRpcIdKey(requestId)}`;
      const set = inFlightMcpRequests.get(fullKey);
      if (!set || set.size === 0) return 0;
      let count = 0;
      for (const ac of Array.from(set)) {
        if (!ac.signal.aborted) {
          ac.abort(reason ?? "cancelled");
          count += 1;
        }
      }
      return count;
    };
    const getInFlightMcpRequestCount = (): number => {
      let total = 0;
      for (const set of inFlightMcpRequests.values()) {
        total += set.size;
      }
      return total;
    };

    const extractPulseMeta = (
      req: IncomingMessage,
      principal: Principal,
      workspaceHint: string | null,
      fallbackSessionId?: string | null,
    ): {
      sessionTag: string;
      parentSessionTag: string | null;
      clientHint: string | null;
      pulseNote: string | null;
      pulseRevalidate: boolean;
    } => {
      const rawClient = req.headers["x-meru-client"];
      const clientHint = sanitizeClientHint(
        typeof rawClient === "string" ? rawClient : null,
      );
      const rawParent = req.headers["x-meru-parent-session-id"];
      const parentSessionTag =
        typeof rawParent === "string" &&
        rawParent.trim() &&
        !rawParent.trim().startsWith("~")
          ? rawParent.trim()
          : null;
      const rawPulseNote = req.headers["x-meru-pulse-note"];
      const pulseNote =
        principal.authKind !== "cookie" && typeof rawPulseNote === "string"
          ? sanitizePulseHeaderNote(rawPulseNote)
          : null;
      const rawRevalidate = req.headers["x-meru-pulse-revalidate"];
      const pulseRevalidate =
        principal.authKind === "cookie" &&
        typeof rawRevalidate === "string" &&
        (rawRevalidate.trim() === "1" ||
          rawRevalidate.trim().toLowerCase() === "true");
      const rawSession =
        req.headers["x-meru-session-id"] ??
        req.headers["mcp-session-id"] ??
        fallbackSessionId;
      const headerSession =
        typeof rawSession === "string" &&
        rawSession.trim() &&
        !rawSession.trim().startsWith("~")
          ? rawSession.trim()
          : null;
      if (headerSession) {
        return {
          sessionTag: headerSession,
          parentSessionTag,
          clientHint,
          pulseNote,
          pulseRevalidate,
        };
      }
      if (workspaceHint) {
        // N3: Keyed per-process HMAC internal bucket (`~derived:*`) so distinct workspaces
        // receive distinct opaque `ps_*` sessionIds while `sessionTag` is NEVER exposed externally.
        const safeClient = clientHint ?? "client";
        const hmac = crypto
          .createHmac("sha256", workspaceHintHmacSecret)
          .update(workspaceHint, "utf8")
          .digest("hex")
          .slice(0, 16);
        return {
          sessionTag: `~derived:${safeClient}:${hmac}`.slice(0, 64),
          parentSessionTag,
          clientHint,
          pulseNote,
          pulseRevalidate,
        };
      }
      if (clientHint) {
        return {
          sessionTag: clientHint.slice(0, 64),
          parentSessionTag,
          clientHint,
          pulseNote,
          pulseRevalidate,
        };
      }
      return {
        sessionTag: "default",
        parentSessionTag,
        clientHint,
        pulseNote,
        pulseRevalidate,
      };
    };

    const extractPrivateOriginSessionId = (
      req: IncomingMessage,
    ): string | null => {
      let rawHeaderCount = 0;
      if (Array.isArray(req.rawHeaders)) {
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          if (req.rawHeaders[i]?.toLowerCase() === "x-meru-origin-session-id") {
            rawHeaderCount += 1;
            if (rawHeaderCount > 1) {
              throw new MindError(
                "INVALID_INPUT",
                "Invalid X-Meru-Origin-Session-Id header: duplicate headers are not allowed",
              );
            }
          }
        }
      }
      const rawHeader = req.headers["x-meru-origin-session-id"];
      if (rawHeader === undefined) {
        if (rawHeaderCount > 0) {
          throw new MindError(
            "INVALID_INPUT",
            "Invalid X-Meru-Origin-Session-Id header",
          );
        }
        return null;
      }
      if (Array.isArray(rawHeader)) {
        throw new MindError(
          "INVALID_INPUT",
          "Invalid X-Meru-Origin-Session-Id header: multiple header values are not allowed",
        );
      }
      if (typeof rawHeader !== "string") {
        throw new MindError(
          "INVALID_INPUT",
          "Invalid X-Meru-Origin-Session-Id header",
        );
      }
      const decoded = decodeOriginSessionHeaderValue(rawHeader);
      if (!decoded) {
        throw new MindError(
          "INVALID_INPUT",
          "Invalid X-Meru-Origin-Session-Id header",
        );
      }
      return decoded;
    };

    const createSurface = (
      principal: Principal,
      req: IncomingMessage,
      surfaceOpts?: { fallbackSessionId?: string | null },
    ): MindSurface => {
      const rawHint = req.headers["x-meru-workspace-hint"];
      const workspaceHint =
        typeof rawHint === "string" && rawHint.trim() ? rawHint.trim() : null;
      const localSurface = new LocalMindSurface({
        engine: engine!,
        principal,
        wakeBus,
        workRegistry,
        defaultWorkspaceHint: workspaceHint,
        storeDescriptor: {
          path: serverUrlRef.value,
          localOnly: false,
        },
        ownsEngine: false,
        sandboxAllowed,
        markdownPreviewAllowed,
        cookieRuleGovernanceAllowed,
      });
      const {
        sessionTag,
        parentSessionTag,
        clientHint,
        pulseNote,
        pulseRevalidate,
      } = extractPulseMeta(
        req,
        principal,
        workspaceHint,
        surfaceOpts?.fallbackSessionId,
      );
      return withLivePulse(localSurface, {
        db: engine!.db,
        pulseStore,
        principal,
        sessionTag,
        parentSessionTag,
        clientHint,
        pulseNote,
        pulseRevalidate,
      });
    };

    const logAccess = (entry: AccessLogEntry): void => {
      if (options.accessLog === false) return;
      if (typeof options.accessLog === "function") {
        options.accessLog(entry);
        return;
      }
      // Strictly log pathname ONLY — NEVER query string, headers, or body
      process.stderr.write(
        `${entry.timestamp} [meru-mind serve] ${entry.method} ${entry.pathname} ${entry.statusCode} ${entry.durationMs}ms actor=${entry.actorId ?? "-"} auth=${entry.authKind ?? "-"}\n`,
      );
    };

    const hasDistinctContentHost = (() => {
      if (!configuredContentParsed) return false;
      const appParsed =
        configuredPublicParsed ?? parseSafeHttpBaseUrl(serverUrlRef.value);
      if (!appParsed) return false;
      return configuredContentParsed.hostname !== appParsed.hostname;
    })();

    // Single authoritative host classifier aligned with `sandboxAllowed` hostname comparison:
    // Any request arriving for the configured content hostname (even on an unexpected port!)
    // is classified as a content-hostname request and can NEVER fall through to app routes.
    // Per RFC 9112 §3.2.2, an absolute-form request-target authority takes precedence over Host.
    type HostClassification = "content_exact" | "content_wrong_port" | "app";
    const classifyRawHost = (
      rawHostInput: string | undefined,
    ): HostClassification => {
      if (!hasDistinctContentHost || !configuredContentParsed) return "app";
      const parsedHost = parseRequestHost(rawHostInput);
      if (!parsedHost) {
        const rawHost =
          typeof rawHostInput === "string"
            ? rawHostInput.trim().toLowerCase()
            : "";
        if (rawHost) {
          const rawBareHost = rawHost.startsWith("[")
            ? rawHost.slice(
                1,
                rawHost.indexOf("]") > 0 ? rawHost.indexOf("]") : rawHost.length,
              )
            : (rawHost.split(":")[0] ?? "");
          if (normalizeHostname(rawBareHost) === configuredContentParsed.hostname) {
            return "content_wrong_port";
          }
        }
        return "app";
      }
      if (parsedHost.hostname !== configuredContentParsed.hostname) {
        return "app";
      }
      const portMatches = configuredContentParsed.port
        ? parsedHost.port === configuredContentParsed.port
        : parsedHost.port === "" ||
          parsedHost.port === configuredContentParsed.defaultPort;
      return portMatches ? "content_exact" : "content_wrong_port";
    };

    const resolveEffectiveRequestHost = (
      req: IncomingMessage,
      authorityHost: string | null,
    ): string | undefined =>
      authorityHost !== null
        ? authorityHost
        : typeof req.headers.host === "string"
          ? req.headers.host
          : undefined;

    const classifyHost = (req: IncomingMessage): HostClassification => {
      const { authorityHost } = extractUnnormalizedPath(req.url ?? "/");
      return classifyRawHost(resolveEffectiveRequestHost(req, authorityHost));
    };

    const isContentHostnameRequest = (req: IncomingMessage): boolean => {
      const cls = classifyHost(req);
      return cls === "content_exact" || cls === "content_wrong_port";
    };

    const resolveLoopbackAliasOrigin = (req: IncomingMessage): string | null => {
      if (!isLoopbackHost(host)) return null;
      const serverParsed = parseSafeHttpBaseUrl(serverUrlRef.value);
      if (!serverParsed) return null;
      const parsedHost = parseRequestHost(req.headers.host);
      if (!parsedHost) return null;
      if (!isLoopbackHost(parsedHost.hostname)) return null;
      const candPort = parsedHost.port || "80";
      const serverPort = serverParsed.port || serverParsed.defaultPort;
      if (candPort !== serverPort) return null;
      try {
        return new URL(`http://${parsedHost.host}`).origin;
      } catch {
        return null;
      }
    };

    const rewriteLocalContentUrl = (
      rawUrl: string,
      req: IncomingMessage,
    ): string => {
      if (engine!.attachmentStorage.kind !== "local") {
        return rawUrl;
      }
      const idx = rawUrl.indexOf("/_meru/content/");
      if (idx < 0) return rawUrl;
      const suffix = rawUrl.slice(idx);
      if (configuredContentBaseUrl) {
        return `${configuredContentBaseUrl.replace(/\/+$/, "")}${suffix}`;
      }
      if (configuredPublicBaseUrl) {
        return `${configuredPublicBaseUrl.replace(/\/+$/, "")}${suffix}`;
      }
      if (isLoopbackHost(host)) {
        const loopbackAlias = resolveLoopbackAliasOrigin(req);
        const base = (loopbackAlias ?? serverUrlRef.value).replace(/\/+$/, "");
        return `${base}${suffix}`;
      }
      // Non-loopback deployment without configured contentBaseUrl or publicBaseUrl:
      // NEVER trust req.headers.host; emit a safe relative content URL.
      return suffix;
    };

    const resolveContentFrameAncestorOrigin = (
      req: IncomingMessage,
    ): string | null => {
      if (hasValidatedSplitOriginPair && configuredPublicParsed) {
        return configuredPublicParsed.origin;
      }
      if (configuredPublicParsed) {
        return configuredPublicParsed.origin;
      }
      if (isLoopbackHost(host) && !hasRawPublicBaseUrl && !hasRawContentBaseUrl) {
        return resolveLoopbackAliasOrigin(req) ?? serverUrlRef.value;
      }
      return null;
    };

    const sendUniformContentError = (
      res: ServerResponse,
      status: number,
      code: string,
      message: string,
      appOrigin: string | null,
      extraHeaders?: Record<string, string>,
    ): void => {
      if (res.writableEnded) return;
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Security-Policy": buildContentCspHeader(
          "file",
          "download",
          appOrigin,
        ),
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Cache-Control": "private, no-store",
        ...(extraHeaders ?? {}),
      });
      res.end(JSON.stringify({ error: code, message }));
    };

    const sendUniformFileNotFound = (res: ServerResponse): void => {
      if (res.writableEnded) return;
      res.writeHead(404, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
      });
      res.end("Not found");
    };

    interface ContentBoundaryClassification {
      hostClass: HostClassification;
      isContentHost: boolean;
      isRawContentPath: boolean;
      isNormalizedContentPath: boolean;
      isContentBoundary: boolean;
      rawUrl: string;
      parsedUrl: URL | null;
      pathname: string;
      urlParseFailed: boolean;
    }

    // Single shared content-boundary classifier for HTTP dispatch, checkExpectation, and WS upgrades:
    // - Strips query/fragment and extracts the unnormalized path (including absolute-form
    //   request targets `http://host/_meru/content/../v1/...`) BEFORE inspecting raw path.
    // - Applies RFC 9112 §3.2.2 absolute-form authority precedence over Host for BOTH host
    //   and port checks, walks raw path segments to catch any intermediate entry into
    //   `/_meru/content` (even if later `..` pops back out), AND checks normalized pathname.
    const classifyContentBoundary = (
      req: IncomingMessage,
    ): ContentBoundaryClassification => {
      const rawUrl = req.url ?? "/";
      const { unnormalizedPath, authorityHost } =
        extractUnnormalizedPath(rawUrl);
      const effectiveHost = resolveEffectiveRequestHost(req, authorityHost);
      const hostClass = classifyRawHost(effectiveHost);
      const isContentHost =
        hostClass === "content_exact" || hostClass === "content_wrong_port";
      let parsedUrl: URL | null = null;
      let urlParseFailed = false;
      try {
        parsedUrl = new URL(rawUrl, "http://localhost");
      } catch {
        urlParseFailed = true;
      }
      const pathname = parsedUrl ? parsedUrl.pathname : "";
      const isRawContentPath =
        pathEntersContentNamespace(unnormalizedPath) ||
        /^(?:\/+\.)*\/+_meru\/content(?:\/|$)/.test(unnormalizedPath) ||
        (urlParseFailed &&
          /(?:^|\/)_meru\/content(?:\/|$)/.test(unnormalizedPath));
      const isNormalizedContentPath =
        !urlParseFailed && /^\/_meru\/content(?:\/|$)/.test(pathname);
      const isContentBoundary =
        isContentHost || isRawContentPath || isNormalizedContentPath;
      return {
        hostClass,
        isContentHost,
        isRawContentPath,
        isNormalizedContentPath,
        isContentBoundary,
        rawUrl,
        parsedUrl,
        pathname,
        urlParseFailed,
      };
    };

    const buildUpgradeContentHeaders = (
      req: IncomingMessage,
    ): Record<string, string> => ({
      "Content-Security-Policy": buildContentCspHeader(
        "file",
        "download",
        resolveContentFrameAncestorOrigin(req),
      ),
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "private, no-store",
    });

    const httpServer = http.createServer(async (req, res) => {
      const t0 = performance.now();
      const method = (req.method ?? "GET").toUpperCase();
      const boundary = classifyContentBoundary(req);
      const { hostClass, isContentHost, isRawContentPath, isNormalizedContentPath } =
        boundary;
      if (boundary.urlParseFailed || !boundary.parsedUrl) {
        if (boundary.isContentBoundary) {
          sendUniformContentError(
            res,
            400,
            "invalid_input",
            "Malformed request URL",
            resolveContentFrameAncestorOrigin(req),
          );
          return;
        }
        sendJson(res, 400, {
          error: "invalid_input",
          message: "Malformed request URL",
        });
        return;
      }

      const parsedUrl = boundary.parsedUrl;
      const pathname = boundary.pathname;
      const effectiveContentBoundary = boundary.isContentBoundary;
      const isRuleGovernanceRoute =
        method === "POST" &&
        (pathname === "/v1/rules" ||
          pathname === "/v1/rules/approve" ||
          pathname === "/v1/rules/reject");
      let actorId: string | null = null;
      let authKind: AuthKind | null = null;

      res.on("finish", () => {
        logAccess({
          timestamp: new Date().toISOString(),
          method,
          pathname,
          statusCode: res.statusCode,
          durationMs: Math.round(performance.now() - t0),
          actorId,
          authKind,
        });
      });

      try {
        // Dispatch-level content path traversal boundary: reject raw or normalized `/_meru/content`
        // targets outside canonical `/_meru/content/*` (e.g. `/_meru/content/../v1/whoami` or
        // `/foo/../_meru/content`) with mandatory sandbox headers before ANY app route can run.
        if (
          (isRawContentPath || isNormalizedContentPath) &&
          !pathname.startsWith("/_meru/content/")
        ) {
          const appOrigin = resolveContentFrameAncestorOrigin(req);
          if (pathname === "/_meru/content") {
            sendUniformContentError(
              res,
              404,
              "not_found",
              "Attachment content endpoint not found",
              appOrigin,
            );
          } else {
            sendUniformContentError(
              res,
              400,
              "invalid_input",
              "Malformed content path",
              appOrigin,
            );
          }
          return;
        }

        // Bidirectional split-origin Host routing boundary when contentBaseUrl is configured:
        // Content hostname NEVER falls through to app routes (even on an unexpected port);
        // ONLY exact configured content authority + canonical `/_meru/content/*` is accepted.
        if (isContentHost) {
          if (
            hostClass !== "content_exact" ||
            !pathname.startsWith("/_meru/content/")
          ) {
            const appOrigin = resolveContentFrameAncestorOrigin(req);
            sendUniformContentError(
              res,
              404,
              "not_found",
              "Not found",
              appOrigin,
            );
            return;
          }
        }

        // Unauthenticated liveness probe (zero org/corpus leakage)
        if (method === "GET" && pathname === "/v1/health") {
          sendJson(res, 200, { ok: true, version: SERVER_VERSION });
          return;
        }

        // Signed attachment streaming content endpoint (/_meru/content/:id?t=...)
        // CRITICAL: Handled BEFORE any JSON body reader so up to 100 MiB streams directly with zero RAM buffering.
        // Every response under /_meru/content/* — including unexpected errors — carries sandbox CSP + nosniff + Referrer-Policy: no-referrer, and NEVER X-Frame-Options: DENY.
        if (pathname.startsWith("/_meru/content/")) {
          const appOrigin = resolveContentFrameAncestorOrigin(req);
          try {
            // When split-origin content host is configured, refuse `/_meru/content/*` on any non-exact authority.
            if (hasDistinctContentHost && hostClass !== "content_exact") {
              sendUniformContentError(
                res,
                404,
                "not_found",
                "Attachment content endpoint not found",
                appOrigin,
              );
              return;
            }
            const contentMatch = /^\/_meru\/content\/([^/]+)$/.exec(pathname);
            if (!contentMatch || !localAttachmentAdapter) {
              sendUniformContentError(
                res,
                404,
                "not_found",
                "Attachment content endpoint not found",
                appOrigin,
              );
              return;
            }
            let itemId: string;
            try {
              itemId = decodeURIComponent(contentMatch[1]!);
            } catch {
              sendUniformContentError(
                res,
                400,
                "invalid_input",
                "Malformed attachment content identifier",
                appOrigin,
              );
              return;
            }
            const ticket = parsedUrl.searchParams.get("t") ?? "";
            if (method === "PUT") {
              await localAttachmentAdapter.handleContentPut(
                req,
                res,
                itemId,
                ticket,
                appOrigin,
                {
                  canAcceptUpload: (uploadId) => {
                    const row = engine!.db.getPendingUpload(uploadId);
                    if (!row) return false;
                    if (row.consumedAt !== null) return false;
                    if (row.expiresAt <= new Date().toISOString()) return false;
                    return (
                      !localAttachmentAdapter.hasObjectKey(row.tmpKey) &&
                      !localAttachmentAdapter.hasObjectKey(row.storageKey)
                    );
                  },
                },
              );
              return;
            }
            if (method === "GET" || method === "HEAD") {
              await localAttachmentAdapter.handleContentGet(
                req,
                res,
                itemId,
                ticket,
                appOrigin,
                {
                  isAttachmentRevoked: (attId) => {
                    const b = engine!.db.getEntryBlobById(attId);
                    return !b || b.redactedAt !== null;
                  },
                },
              );
              return;
            }
            sendUniformContentError(
              res,
              405,
              "invalid_input",
              "Method not allowed on content endpoint",
              appOrigin,
              { Allow: "GET, HEAD, PUT" },
            );
          } catch {
            if (!res.headersSent) {
              sendUniformContentError(
                res,
                500,
                "internal",
                "Attachment content error",
                appOrigin,
              );
            } else if (!res.writableEnded) {
              res.destroy();
            }
          }
          return;
        }

        // Permanent Cookie-authenticated attachment link (GET /_meru/file/:id)
        // Uses 4-step OIDC-style SameSite=Strict cross-site bounce with uniform 404 (zero existence oracle).
        if (pathname.startsWith("/_meru/file/")) {
          if (method !== "GET") {
            res.writeHead(405, {
              "Content-Type": "text/plain; charset=utf-8",
              Allow: "GET",
              "Cache-Control": "no-store",
              "Referrer-Policy": "no-referrer",
              "X-Content-Type-Options": "nosniff",
            });
            res.end("Method not allowed");
            return;
          }
          const fileMatch = /^\/_meru\/file\/([^/]+)$/.exec(pathname);
          if (!fileMatch) {
            sendUniformFileNotFound(res);
            return;
          }
          let attId: string;
          try {
            attId = decodeURIComponent(fileMatch[1]!);
          } catch {
            sendUniformFileNotFound(res);
            return;
          }
          const rawDive = parsedUrl.searchParams.get("include_descendant_seabed");
          const parsedDiveForRedirect = (() => {
            try {
              return parseOptionalBool(rawDive);
            } catch {
              return undefined;
            }
          })();
          const diveQuerySuffix =
            parsedDiveForRedirect === true
              ? "include_descendant_seabed=true"
              : parsedDiveForRedirect === false
                ? "include_descendant_seabed=false"
                : "";
          const cookiePrincipal = resolveCookiePrincipal(req);
          if (cookiePrincipal) {
            actorId = cookiePrincipal.actor.id;
            authKind = cookiePrincipal.authKind;
            const surface = createSurface(cookiePrincipal, req);
            try {
              const includeDescendantSeabed = parseOptionalBool(rawDive);
              const ticket = await surface.getAttachmentDownloadTicket(attId, {
                includeDescendantSeabed,
              });
              const locationUrl = rewriteLocalContentUrl(ticket.url, req);
              res.writeHead(302, {
                Location: locationUrl,
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
              });
              res.end();
              return;
            } catch {
              // Uniform 404 for unauthorized, missing, redacted, or invalid IDs (zero existence leak)
              sendUniformFileNotFound(res);
              return;
            } finally {
              await surface.close();
            }
          }

          if (parsedUrl.searchParams.get("b") !== "1") {
            // Identical same-origin bounce HTML regardless of whether `attId` exists
            const bounceUrl = `/_meru/file/${encodeURIComponent(attId)}?b=1${diveQuerySuffix ? `&${diveQuerySuffix}` : ""}`;
            const escapedUrl = escapeBounceHtmlAttr(bounceUrl);
            const bounceHtml = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escapedUrl}"><title>Loading — Meru Mind</title></head><body><p><a href="${escapedUrl}">Continue</a></p></body></html>`;
            res.writeHead(200, {
              "Content-Type": "text/html; charset=utf-8",
              "Content-Security-Policy": FILE_BOUNCE_HTML_CSP,
              "X-Content-Type-Options": "nosniff",
              "X-Frame-Options": "DENY",
              "Referrer-Policy": "no-referrer",
              "Cache-Control": "no-store",
            });
            res.end(bounceHtml);
            return;
          }

          if (oidcManager) {
            const returnTo = `/_meru/file/${encodeURIComponent(attId)}${diveQuerySuffix ? `?${diveQuerySuffix}` : ""}`;
            res.writeHead(302, {
              Location: `/_meru/oidc/login?return_to=${encodeURIComponent(returnTo)}`,
              "Cache-Control": "no-store",
              "Referrer-Policy": "no-referrer",
              "X-Content-Type-Options": "nosniff",
            });
            res.end();
            return;
          }

          sendUniformFileNotFound(res);
          return;
        }

        // Streamable HTTP MCP endpoint (/mcp) — Bearer token auth only, strictly 7 tools, POST only
        if (pathname === "/mcp") {
          if (method !== "POST") {
            sendJson(
              res,
              405,
              {
                error: "invalid_input",
                message: "Streamable HTTP MCP endpoint accepts POST only",
              },
              { Allow: "POST" },
            );
            return;
          }
          const principal = authenticate(req, {
            allowCookie: false,
            skipTouchLastUsed: true,
          });
          actorId = principal.actor.id;
          authKind = principal.authKind;
          const parsedBody = await readMcpJsonBody(req);
          const rpcMessages: Record<string, unknown>[] = Array.isArray(parsedBody)
            ? parsedBody.filter(
                (item): item is Record<string, unknown> =>
                  Boolean(item) && typeof item === "object" && !Array.isArray(item),
              )
            : [parsedBody];
          let originSessionId: string | null;
          try {
            originSessionId = extractPrivateOriginSessionId(req);
          } catch (err) {
            const firstRequestWithId = rpcMessages.find((m) =>
              Object.prototype.hasOwnProperty.call(m, "id"),
            );
            const isNotificationOnly =
              rpcMessages.length > 0 &&
              !firstRequestWithId &&
              rpcMessages.every((m) => typeof m.method === "string");
            if (isNotificationOnly) {
              if (!res.writableEnded) {
                res.writeHead(400, {
                  "Cache-Control": "no-store",
                  "X-Content-Type-Options": "nosniff",
                });
                res.end();
              }
              return;
            }
            const rawId = firstRequestWithId ? firstRequestWithId.id : null;
            const rpcId = isValidJsonRpcId(rawId) ? rawId : null;
            sendJson(res, 400, {
              jsonrpc: "2.0",
              id: rpcId,
              error: {
                code: -32600,
                message:
                  err instanceof MindError
                    ? err.message
                    : "Invalid X-Meru-Origin-Session-Id header",
              },
            });
            return;
          }
          touchTokenIfNeeded(principal);
          const incomingMcpSession =
            typeof req.headers["mcp-session-id"] === "string"
              ? req.headers["mcp-session-id"].trim()
              : "";
          const isInitializeCall = rpcMessages.some(
            (m) => m.jsonrpc === "2.0" && m.method === "initialize",
          );
          let issuedMcpSessionId: string | null = null;
          if (enableMcpSessionHeader && isInitializeCall && !incomingMcpSession) {
            issuedMcpSessionId = crypto.randomUUID();
            res.setHeader("Mcp-Session-Id", issuedMcpSessionId);
          }

          const cancelScopeKey = buildMcpCancelScopeKey(
            principal,
            incomingMcpSession,
          );
          const requestControllersById = new Map<string, AbortController>();
          const unregisterTrackedRequests: Array<() => void> = [];
          let disconnectListenersAttached = false;

          const onMcpDisconnect = () => {
            if (!res.writableEnded) {
              for (const ac of requestControllersById.values()) {
                if (!ac.signal.aborted) ac.abort("client_disconnected");
              }
            }
          };

          const surface = createSurface(principal, req, {
            fallbackSessionId: issuedMcpSessionId,
          });
          const mcpServer = createSurfaceMcpServer(surface, {
            originSessionId,
            getRequestSignal: (requestId) =>
              isValidJsonRpcId(requestId)
                ? requestControllersById.get(encodeJsonRpcIdKey(requestId))
                    ?.signal
                : undefined,
          });
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });
          // Register this pre-connect `onmessage` hook so request tracking and
          // `notifications/cancelled` dispatch run strictly AFTER StreamableHTTPServerTransport
          // validates headers, session/protocol version, and JSON-RPC 2.0 schemas (never before).
          transport.onmessage = (message) => {
            const msg = message as unknown as Record<string, unknown>;
            if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
              return;
            }
            if (
              Object.prototype.hasOwnProperty.call(msg, "id") &&
              isValidJsonRpcId(msg.id)
            ) {
              const idKey = encodeJsonRpcIdKey(msg.id);
              if (!requestControllersById.has(idKey)) {
                const ac = new AbortController();
                requestControllersById.set(idKey, ac);
                unregisterTrackedRequests.push(
                  registerInFlightMcpRequest(cancelScopeKey, msg.id, ac),
                );
                if (!disconnectListenersAttached) {
                  disconnectListenersAttached = true;
                  res.on("close", onMcpDisconnect);
                  req.on("aborted", onMcpDisconnect);
                }
              }
              return;
            }
            if (
              msg.method === "notifications/cancelled" &&
              !Object.prototype.hasOwnProperty.call(msg, "id") &&
              msg.params &&
              typeof msg.params === "object" &&
              !Array.isArray(msg.params)
            ) {
              const cancelParams = msg.params as Record<string, unknown>;
              if (isValidJsonRpcId(cancelParams.requestId)) {
                const reason =
                  typeof cancelParams.reason === "string"
                    ? cancelParams.reason
                    : undefined;
                cancelInFlightMcpRequest(
                  cancelScopeKey,
                  cancelParams.requestId,
                  reason,
                );
              }
            }
          };
          try {
            await mcpServer.connect(transport);
            await transport.handleRequest(req, res, parsedBody);
          } finally {
            if (disconnectListenersAttached) {
              res.off("close", onMcpDisconnect);
              req.off("aborted", onMcpDisconnect);
            }
            for (const unregister of unregisterTrackedRequests) {
              unregister();
            }
            await transport.close();
            await mcpServer.close();
            await surface.close();
          }
          return;
        }

        // REST API under /v1/*
        if (pathname.startsWith("/v1/")) {
          const isSilentReadRoute =
            pathname === "/v1/pulse" ||
            (method === "GET" && pathname === "/v1/actors/activity");
          const isProvenanceWriteRoute =
            method === "POST" &&
            (pathname === "/v1/write" ||
              pathname === "/v1/raw" ||
              pathname === "/v1/rules" ||
              pathname === "/v1/rules/approve" ||
              pathname === "/v1/rules/reject");
          const principal = authenticate(req, {
            allowCookie: true,
            skipTouchLastUsed: isSilentReadRoute || isProvenanceWriteRoute,
          });
          actorId = principal.actor.id;
          authKind = principal.authKind;
          // P0 #3: Enforce JSON Content-Type and same-Origin CSRF boundary on Cookie writes
          // (exact scheme + host + port Origin matching on rule governance routes)
          assertCookieCsrfAllowed({
            req,
            method,
            principal,
            allowedOrigins: options.allowedOrigins,
            exactOrigin: isRuleGovernanceRoute,
          });
          let validatedOriginSessionId: string | null = null;
          if (isProvenanceWriteRoute) {
            validatedOriginSessionId = extractPrivateOriginSessionId(req);
            touchTokenIfNeeded(principal);
          }
          const surface = createSurface(principal, req);
          try {
            const sp = parsedUrl.searchParams;

            if (method === "GET" && pathname === "/v1/whoami") {
              const out = await surface.whoami();
              sendJson(res, 200, out, {
                "X-Meru-Latest-Seq": String(out.latestSeq),
              });
              return;
            }

            // ---- v0.6.1 / v0.8.17 Editable Profile (displayName & pulseVisibility; Human Bearer OR Cookie with CSRF check) ----
            if (method === "POST" && pathname === "/v1/me/profile") {
              if (principal.actor.kind !== "human") {
                throw new MindError(
                  "ACCESS_DENIED",
                  "Only human principals can update their profile.",
                );
              }
              const body = await readJsonBody(req);
              if (!body || typeof body !== "object" || Array.isArray(body)) {
                throw new MindError(
                  "INVALID_INPUT",
                  "Request body must be a JSON object with displayName and/or pulseVisibility",
                );
              }
              const rec = body as Record<string, unknown>;
              const hasDisplayName = "displayName" in rec;
              const hasPulseVisibility = "pulseVisibility" in rec;
              if (!hasDisplayName && !hasPulseVisibility) {
                throw new MindError(
                  "INVALID_INPUT",
                  "At least one of displayName or pulseVisibility must be provided",
                );
              }
              if (
                hasDisplayName &&
                rec.displayName !== null &&
                typeof rec.displayName !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  "displayName must be a string or null",
                );
              }
              if (
                hasPulseVisibility &&
                rec.pulseVisibility !== "scoped" &&
                rec.pulseVisibility !== "private"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'pulseVisibility must be "scoped" or "private"',
                );
              }
              let displayName: string | null;
              let role: ActorRole;
              if (hasDisplayName) {
                const sanitized = sanitizeDisplayName(rec.displayName);
                const updated = engine!.db.setActorDisplayName(
                  orgId,
                  principal.actor.id,
                  sanitized,
                );
                displayName = updated.displayName;
                role = updated.role;
              } else {
                const existingActor = engine!.db.getActor(orgId, principal.actor.id);
                displayName =
                  existingActor?.displayName ?? principal.actor.displayName ?? null;
                role = existingActor?.role ?? principal.actor.role ?? "member";
              }
              const pulseVisibility: PulseVisibility = hasPulseVisibility
                ? setActorPulseVisibility(
                    engine!.db,
                    orgId,
                    principal.actor.id,
                    rec.pulseVisibility as PulseVisibility,
                  )
                : getActorPulseVisibility(engine!.db, orgId, principal.actor.id);
              if (hasPulseVisibility) {
                detachWs?.broadcastPulseRefresh(orgId);
              }
              sendJson(res, 200, {
                actorId: principal.actor.id,
                displayName,
                role,
                pulseVisibility,
              });
              return;
            }

            if (method === "GET" && pathname === "/v1/tree") {
              const out = await surface.tree({
                ref: sp.get("ref") ?? undefined,
                depth: parseOptionalDepth(sp.get("depth")),
                includeObjects: parseOptionalBool(sp.get("objects")),
                limit: parseOptionalInt(sp.get("limit"), "limit", { min: 1 }),
              });
              sendJson(res, 200, out);
              return;
            }

            if (method === "GET" && pathname === "/v1/ls") {
              const onlyRaw = sp.get("only");
              const modeRaw = sp.get("mode");
              const lsKindParams = sp
                .getAll("kind")
                .map((v) => v.trim())
                .filter(Boolean);
              const out = await surface.ls({
                ref: sp.get("ref") ?? undefined,
                only: (onlyRaw ?? undefined) as LsOnlyFilter | undefined,
                mode: (modeRaw ?? undefined) as LsMode | undefined,
                includeImported: parseOptionalStrictTextBoolAlias(
                  sp,
                  "includeImported",
                  "include_imported",
                ),
                declaredNone: parseOptionalStrictTextBoolAlias(
                  sp,
                  "declaredNone",
                  "declared_none",
                ),
                kind:
                  lsKindParams.length > 0 ? lsKindParams.join(",") : undefined,
                about: sp.get("about") ?? undefined,
                since: sp.get("since") ?? undefined,
                until: sp.get("until") ?? undefined,
                history: parseOptionalBool(sp.get("history")),
                includeDescendantSeabed: parseOptionalBool(
                  sp.get("include_descendant_seabed"),
                ),
                limit: parseOptionalInt(sp.get("limit"), "limit", { min: 1 }),
                cursor: sp.get("cursor") ?? undefined,
              });
              sendJson(res, 200, out);
              return;
            }

            if (method === "GET" && pathname === "/v1/show") {
              const ref = sp.get("ref");
              if (!ref) {
                throw new MindError("INVALID_INPUT", 'Query parameter "ref" is required');
              }
              const withRefs = sp.getAll("with");
              const out = await surface.show({
                ref,
                with: withRefs.length > 0 ? withRefs : undefined,
                around: sp.get("around") ?? undefined,
                cursor: sp.get("cursor") ?? undefined,
                chars: parseOptionalInt(sp.get("chars"), "chars", { min: 1 }),
                full: parseOptionalBool(sp.get("full")),
                history: parseOptionalBool(sp.get("history")),
                context: parseOptionalInt(sp.get("context"), "context", {
                  min: 0,
                }),
                includeDescendantSeabed: parseOptionalBool(
                  sp.get("include_descendant_seabed"),
                ),
                includeStaleNarrative: parseOptionalBool(
                  sp.get("include_stale_narrative"),
                ),
              });
              sendJson(res, 200, out);
              return;
            }

            if (method === "GET" && pathname === "/v1/search") {
              const query = sp.get("query");
              if (!query) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Query parameter "query" is required',
                );
              }
              const sortVals = sp.getAll("sort");
              if (sortVals.length > 1) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Duplicate query parameter "sort"',
                  { try: "Use a single sort parameter: relevance or recent" },
                );
              }
              let sort: SearchSort | undefined;
              if (sortVals.length === 1) {
                const rawSort = sortVals[0]!;
                if (rawSort !== "relevance" && rawSort !== "recent") {
                  throw new MindError(
                    "INVALID_INPUT",
                    `Invalid sort parameter "${rawSort}". Allowed values: relevance, recent`,
                    { try: "Use sort=relevance or sort=recent" },
                  );
                }
                sort = rawSort;
              }
              const searchKindParams = sp
                .getAll("kind")
                .map((v) => v.trim())
                .filter(Boolean);
              const searchAc = new AbortController();
              const onSearchAbort = () => {
                if (!res.writableEnded) searchAc.abort();
              };
              res.on("close", onSearchAbort);
              req.on("aborted", onSearchAbort);
              try {
                const out = await surface.search({
                  query,
                  in: sp.get("in") ?? undefined,
                  about: sp.get("about") ?? undefined,
                  kind:
                    searchKindParams.length > 0
                      ? searchKindParams.join(",")
                      : undefined,
                  since: sp.get("since") ?? undefined,
                  until: sp.get("until") ?? undefined,
                  sort,
                  history: parseOptionalBool(sp.get("history")),
                  includeDescendantSeabed: parseOptionalBool(
                    sp.get("include_descendant_seabed"),
                  ),
                  limit: parseOptionalInt(sp.get("limit"), "limit", { min: 1 }),
                  cursor: sp.get("cursor") ?? undefined,
                  signal: searchAc.signal,
                });
                sendJson(res, 200, out);
              } finally {
                res.off("close", onSearchAbort);
                req.off("aborted", onSearchAbort);
              }
              return;
            }

            if (method === "GET" && pathname === "/v1/grep") {
              const literal = parseOptionalBool(sp.get("literal"));
              const pattern = validateGrepPatternInput(sp.get("pattern"), {
                literal,
              });
              const sortVals = sp.getAll("sort");
              if (sortVals.length > 1) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Duplicate query parameter "sort"',
                  { try: "Use a single sort parameter: relevance or recent" },
                );
              }
              let sort: GrepSort | undefined;
              if (sortVals.length === 1) {
                const rawSort = sortVals[0]!;
                if (rawSort !== "relevance" && rawSort !== "recent") {
                  throw new MindError(
                    "INVALID_INPUT",
                    `Invalid sort parameter "${rawSort}". Allowed values: relevance, recent`,
                    { try: "Use sort=relevance or sort=recent" },
                  );
                }
                sort = rawSort;
              }
              const grepKindParams = sp
                .getAll("kind")
                .map((v) => v.trim())
                .filter(Boolean);
              const rawCaseSensitive = parseOptionalBool(
                sp.get("case_sensitive"),
              );
              const ac = new AbortController();
              const onAbort = () => {
                if (!res.writableEnded) ac.abort();
              };
              res.on("close", onAbort);
              req.on("aborted", onAbort);
              try {
                const out = await surface.grep({
                  pattern,
                  in: sp.get("in") ?? undefined,
                  about: sp.get("about") ?? undefined,
                  kind:
                    grepKindParams.length > 0
                      ? grepKindParams.join(",")
                      : undefined,
                  since: sp.get("since") ?? undefined,
                  until: sp.get("until") ?? undefined,
                  sort,
                  history: parseOptionalBool(sp.get("history")),
                  includeDescendantSeabed: parseOptionalBool(
                    sp.get("include_descendant_seabed"),
                  ),
                  caseSensitive: rawCaseSensitive,
                  caseSensitiveExplicit: rawCaseSensitive !== undefined,
                  literal,
                  context: parseOptionalInt(sp.get("context"), "context", {
                    min: 0,
                    max: 2,
                  }),
                  limit: parseOptionalInt(sp.get("limit"), "limit", {
                    min: 1,
                    max: 200,
                  }),
                  cursor: sp.get("cursor") ?? undefined,
                  signal: ac.signal,
                });
                sendJson(res, 200, out);
              } finally {
                res.off("close", onAbort);
                req.off("aborted", onAbort);
              }
              return;
            }

            if (method === "GET" && pathname === "/v1/changes") {
              const sinceVals = sp.getAll("since");
              if (sinceVals.length > 1) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Duplicate query parameter "since"',
                );
              }
              let sinceSeq = 0;
              if (sinceVals.length === 1) {
                const rawSince = sinceVals[0]!;
                try {
                  sinceSeq = parseStrictInt("since", rawSince, {
                    min: 0,
                    trim: false,
                  });
                } catch {
                  throw formatChangesSinceError(rawSince, {
                    inRef: sp.get("in") ?? undefined,
                    aboutRef: sp.get("about") ?? undefined,
                    surface: "http",
                  });
                }
              }
              const genVals = sp.getAll("generation");
              if (genVals.length > 1) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Duplicate query parameter "generation"',
                );
              }
              const generation =
                genVals.length === 1
                  ? parseStrictInt("generation", genVals[0]!, {
                      min: 0,
                      trim: false,
                    })
                  : undefined;
              const limitVals = sp.getAll("limit");
              if (limitVals.length > 1) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Duplicate query parameter "limit"',
                );
              }
              const limit =
                limitVals.length === 1
                  ? parseStrictInt("limit", limitVals[0]!, {
                      min: 1,
                      trim: false,
                    })
                  : 50;
              const waitVals = sp.getAll("wait");
              if (waitVals.length > 1) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Duplicate query parameter "wait"',
                );
              }
              const waitSeconds =
                waitVals.length === 1
                  ? parseStrictInt("wait", waitVals[0]!, {
                      min: 0,
                      trim: false,
                    })
                  : 0;
              const ac = new AbortController();
              req.on("close", () => ac.abort());
              const out = await surface.changes({
                sinceSeq,
                generation,
                in: sp.get("in") ?? undefined,
                about: sp.get("about") ?? undefined,
                limit,
                includeDescendantSeabed: parseOptionalBool(
                  sp.get("include_descendant_seabed"),
                ),
                waitSeconds,
                signal: ac.signal,
              });
              sendJson(res, 200, out, {
                "X-Meru-Latest-Seq": String(out.latestSeq),
              });
              return;
            }

            const chainMatch = /^\/v1\/entry\/([^/]+)\/chain$/.exec(pathname);
            if (method === "GET" && chainMatch) {
              const entryId = decodeURIComponent(chainMatch[1]!);
              const out = await surface.getEntryChain(entryId);
              sendJson(res, 200, out);
              return;
            }

            // ---- v0.9.0 Two-phase signed attachment upload (Bearer-only) & download ticket (Cookie or Bearer) ----
            if (method === "POST" && pathname === "/v1/uploads") {
              if (principal.authKind === "cookie") {
                throw new MindError(
                  "ACCESS_DENIED",
                  "Browser Cookie sessions cannot upload attachments; use a Bearer token via CLI.",
                  {
                    try: 'meru-mind write --title "<title>" --body "<body>" --attach <path> --attach-caption "<caption>"',
                  },
                );
              }
              const raw = await readJsonBody(req);
              if (typeof raw.filename !== "string" || !raw.filename.trim()) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "filename" must be a non-empty string',
                );
              }
              if (typeof raw.mime !== "string" || !raw.mime.trim()) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "mime" must be a non-empty string',
                );
              }
              if (
                typeof raw.bytes !== "number" ||
                !Number.isSafeInteger(raw.bytes) ||
                raw.bytes < 0
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "bytes" must be a non-negative integer',
                );
              }
              if (typeof raw.sha256 !== "string" || !raw.sha256.trim()) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "sha256" must be a 64-character hex string',
                );
              }
              const out = await surface.createUploadTicket({
                filename: raw.filename,
                mime: raw.mime,
                bytes: raw.bytes,
                sha256: raw.sha256,
              });
              sendJson(res, 200, {
                ...out,
                uploadUrl: rewriteLocalContentUrl(out.uploadUrl, req),
              });
              return;
            }

            const attTicketMatch = /^\/v1\/attachments\/([^/]+)\/ticket$/.exec(
              pathname,
            );
            if (method === "GET" && attTicketMatch) {
              let attId: string;
              try {
                attId = decodeURIComponent(attTicketMatch[1]!);
              } catch {
                throw new MindError(
                  "INVALID_INPUT",
                  "Malformed attachment identifier",
                );
              }
              const out = await surface.getAttachmentDownloadTicket(attId, {
                includeDescendantSeabed: parseOptionalBool(
                  sp.get("include_descendant_seabed"),
                ),
                download: parseOptionalBool(sp.get("download")),
              });
              sendJson(res, 200, {
                ...out,
                url: rewriteLocalContentUrl(out.url, req),
              });
              return;
            }

            if (method === "POST" && pathname === "/v1/write") {
              const raw = await readJsonBody(req);
              if (
                Object.prototype.hasOwnProperty.call(raw, "refs") &&
                raw.refs !== undefined
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "refs" is not supported on POST /v1/write; use "because" (string[]) to link causal/evidence references.',
                  { try: 'Pass "because": ["rec_..."] instead of "refs"' },
                );
              }
              if (
                raw.about !== undefined &&
                (!Array.isArray(raw.about) ||
                  !raw.about.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "about" must be an array of strings',
                );
              }
              if (
                raw.supersedes !== undefined &&
                (!Array.isArray(raw.supersedes) ||
                  !raw.supersedes.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "supersedes" must be an array of strings',
                );
              }
              if (
                raw.retires !== undefined &&
                (!Array.isArray(raw.retires) ||
                  !raw.retires.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "retires" must be an array of strings',
                );
              }
              if (
                raw.appliesWhen !== undefined &&
                raw.appliesWhen !== null &&
                typeof raw.appliesWhen !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "appliesWhen" must be a string or null',
                );
              }
              if (
                raw.because !== undefined &&
                (!Array.isArray(raw.because) ||
                  !raw.because.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "because" must be an array of strings',
                );
              }
              if (
                raw.strictAbout !== undefined &&
                typeof raw.strictAbout !== "boolean"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "strictAbout" must be a boolean',
                );
              }
              if (raw.attachments !== undefined && !Array.isArray(raw.attachments)) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "attachments" must be an array of { uploadId, caption }',
                );
              }
              const validatedOccurredAt = validateStrictOccurredAt(
                raw.occurredAt,
              );
              let bodyLastReadSeq: number | undefined;
              if (raw.lastReadSeq !== undefined) {
                if (typeof raw.lastReadSeq !== "number") {
                  throw new MindError(
                    "INVALID_INPUT",
                    'Field "lastReadSeq" must be a non-negative integer',
                  );
                }
                bodyLastReadSeq = parseNonNegativeSafeInt(
                  "lastReadSeq",
                  raw.lastReadSeq,
                );
              }
              const body = raw as unknown as SurfaceWriteInput;
              const { originSessionId: _ignoredBodyOrigin, ...safeBody } = body;
              const lastSeqHeader = req.headers["x-meru-last-read-seq"];
              let parsedHeaderSeq: number | undefined;
              if (lastSeqHeader !== undefined) {
                if (Array.isArray(lastSeqHeader)) {
                  throw new MindError(
                    "INVALID_INPUT",
                    "Invalid X-Meru-Last-Read-Seq header: multiple values are not allowed",
                  );
                }
                parsedHeaderSeq = parseStrictInt(
                  "X-Meru-Last-Read-Seq",
                  lastSeqHeader,
                  { min: 0, trim: false },
                );
              }
              const out = await surface.write({
                ...safeBody,
                occurredAt: validatedOccurredAt,
                originSessionId: validatedOriginSessionId,
                lastReadSeq: bodyLastReadSeq ?? parsedHeaderSeq,
              });
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/raw") {
              const raw = await readJsonBody(req);
              if (
                raw.about !== undefined &&
                (!Array.isArray(raw.about) ||
                  !raw.about.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "about" must be an array of strings',
                );
              }
              if (
                raw.strictAbout !== undefined &&
                typeof raw.strictAbout !== "boolean"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "strictAbout" must be a boolean',
                );
              }
              if (raw.attachments !== undefined && !Array.isArray(raw.attachments)) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "attachments" must be an array of { uploadId, caption }',
                );
              }
              const validatedOccurredAt = validateStrictOccurredAt(
                raw.occurredAt,
              );
              const body = raw as unknown as SurfaceRawAddInput;
              const { originSessionId: _ignoredBodyOrigin, ...safeBody } = body;
              const out = await surface.rawAdd({
                ...safeBody,
                occurredAt: validatedOccurredAt,
                originSessionId: validatedOriginSessionId,
              });
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/settle") {
              const raw = await readJsonBody(req);
              if (typeof raw.layer !== "string" || !raw.layer.trim()) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "layer" must be a non-empty string',
                );
              }
              if (raw.in !== undefined && typeof raw.in !== "string") {
                throw new MindError("INVALID_INPUT", 'Field "in" must be a string');
              }
              if (raw.about !== undefined && typeof raw.about !== "string") {
                throw new MindError("INVALID_INPUT", 'Field "about" must be a string');
              }
              if (
                raw.periodKey !== undefined &&
                typeof raw.periodKey !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "periodKey" must be a string',
                );
              }
              if (
                raw.narrativeMd !== undefined &&
                typeof raw.narrativeMd !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "narrativeMd" must be a string',
                );
              }
              if (
                raw.sourceIds !== undefined &&
                (!Array.isArray(raw.sourceIds) ||
                  !raw.sourceIds.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "sourceIds" must be an array of strings',
                );
              }
              const body: SurfaceSettleInput = {
                layer: raw.layer.trim() as DistillationLayer,
                in: raw.in as string | undefined,
                about: raw.about as string | undefined,
                periodKey: raw.periodKey as string | undefined,
                narrativeMd: raw.narrativeMd as string | undefined,
                sourceIds: raw.sourceIds as string[] | undefined,
              };
              const out = await surface.settle(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/move") {
              const body = (await readJsonBody(req)) as unknown as SurfaceMoveInput;
              const out = await surface.move(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/rules") {
              // Enforce Cookie governance eligibility & Fetch Metadata BEFORE reading body
              assertCookieRuleGovernanceHttpGuard({
                req,
                principal,
                cookieRuleGovernanceAllowed,
                actionName: "rule add",
                cliHint:
                  'meru-mind rule add --in <realm> --title "<title>" --body "<body>"',
              });
              const raw = await readJsonBody(req);
              assertCookieRulePreviewCommitGuard({
                authKind: principal.authKind,
                mode: raw.mode,
                reviewSha: raw.reviewSha,
                cliHint:
                  'meru-mind rule add --in <realm> --title "<title>" --body "<body>"',
              });
              if (
                "mode" in raw &&
                raw.mode !== undefined &&
                raw.mode !== "preview" &&
                raw.mode !== "commit"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "mode" must be "preview" or "commit"',
                );
              }
              const bindingMode =
                "bindingMode" in raw
                  ? parseOptionalRuleBindingMode(raw.bindingMode)
                  : undefined;
              if (
                raw.about !== undefined &&
                (!Array.isArray(raw.about) ||
                  !raw.about.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "about" must be an array of strings',
                );
              }
              if (
                raw.supersedes !== undefined &&
                (!Array.isArray(raw.supersedes) ||
                  !raw.supersedes.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "supersedes" must be an array of strings',
                );
              }
              if (
                raw.because !== undefined &&
                (!Array.isArray(raw.because) ||
                  !raw.because.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "because" must be an array of strings',
                );
              }
              if (
                typeof raw.in !== "string" ||
                !raw.in.trim() ||
                typeof raw.title !== "string" ||
                !raw.title.trim() ||
                typeof raw.body !== "string" ||
                !raw.body.trim()
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Fields "in", "title", and "body" must be non-empty strings',
                );
              }
              const subtype =
                "subtype" in raw
                  ? parseOptionalRuleSubtype(raw.subtype)
                  : undefined;
              if (
                "reclassify" in raw &&
                raw.reclassify !== undefined &&
                typeof raw.reclassify !== "boolean"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "reclassify" must be a boolean',
                );
              }
              if (
                "sensitivity" in raw &&
                raw.sensitivity !== undefined &&
                typeof raw.sensitivity !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "sensitivity" must be a string',
                );
              }
              if (
                "reviewSha" in raw &&
                raw.reviewSha !== undefined &&
                typeof raw.reviewSha !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "reviewSha" must be a string',
                );
              }
              let expectedHead: string | null | undefined;
              if ("expectedHead" in raw && raw.expectedHead !== undefined) {
                if (raw.expectedHead === null) {
                  expectedHead = null;
                } else if (
                  typeof raw.expectedHead === "string" &&
                  raw.expectedHead.trim().length > 0
                ) {
                  expectedHead = raw.expectedHead.trim();
                } else {
                  throw new MindError(
                    "INVALID_INPUT",
                    'Field "expectedHead" must be null or a non-empty string when provided',
                  );
                }
              }
              if (
                "occurredAt" in raw &&
                raw.occurredAt !== undefined &&
                raw.occurredAt !== null &&
                typeof raw.occurredAt !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "occurredAt" must be a valid ISO-8601 timestamp string or null',
                );
              }
              if (
                "idempotencyKey" in raw &&
                raw.idempotencyKey !== undefined &&
                typeof raw.idempotencyKey !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "idempotencyKey" must be a string',
                );
              }
              const body: SurfaceAddRuleInput = {
                ...(raw.mode === "preview" || raw.mode === "commit"
                  ? { mode: raw.mode }
                  : {}),
                in: raw.in,
                title: raw.title,
                body: raw.body,
                ...(subtype !== undefined ? { subtype } : {}),
                ...(bindingMode !== undefined ? { bindingMode } : {}),
                ...(typeof raw.reclassify === "boolean"
                  ? { reclassify: raw.reclassify }
                  : {}),
                about: raw.about as string[] | undefined,
                supersedes: raw.supersedes as string[] | undefined,
                because: raw.because as string[] | undefined,
                occurredAt:
                  raw.occurredAt === null || typeof raw.occurredAt === "string"
                    ? raw.occurredAt
                    : undefined,
                sensitivity:
                  typeof raw.sensitivity === "string"
                    ? (raw.sensitivity as Sensitivity)
                    : undefined,
                ...(typeof raw.reviewSha === "string"
                  ? { reviewSha: raw.reviewSha }
                  : {}),
                ...(expectedHead !== undefined ? { expectedHead } : {}),
                ...(typeof raw.idempotencyKey === "string"
                  ? { idempotencyKey: raw.idempotencyKey }
                  : {}),
                originSessionId: validatedOriginSessionId,
              };
              const out = await surface.addRule(body);
              sendJson(res, 200, out, { "Cache-Control": "private, no-store" });
              return;
            }

            if (method === "POST" && pathname === "/v1/rules/approve") {
              // Enforce Cookie governance eligibility & Fetch Metadata BEFORE touching body or proposal (zero existence oracle)
              assertCookieRuleGovernanceHttpGuard({
                req,
                principal,
                cookieRuleGovernanceAllowed,
                actionName: "rule approve",
                cliHint: "meru-mind rule approve <proposal_id> --preview",
              });
              const raw = await readJsonBody(req);
              assertCookieRulePreviewCommitGuard({
                authKind: principal.authKind,
                mode: raw.mode,
                reviewSha: raw.reviewSha,
                cliHint: "meru-mind rule approve <proposal_id> --preview",
              });
              if (raw.mode !== "preview" && raw.mode !== "commit") {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "mode" must be "preview" or "commit"',
                );
              }
              if (typeof raw.proposalId !== "string" || !raw.proposalId.trim()) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "proposalId" must be a non-empty string',
                );
              }
              if (
                "in" in raw &&
                raw.in !== undefined &&
                (typeof raw.in !== "string" || !raw.in.trim())
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "in" must be a non-empty string when provided',
                );
              }
              const subtype =
                "subtype" in raw
                  ? parseOptionalRuleSubtype(raw.subtype)
                  : undefined;
              const bindingMode =
                "bindingMode" in raw
                  ? parseOptionalRuleBindingMode(raw.bindingMode)
                  : undefined;
              if (
                "about" in raw &&
                raw.about !== undefined &&
                (!Array.isArray(raw.about) ||
                  !raw.about.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "about" must be an array of strings',
                );
              }
              if (
                "title" in raw &&
                raw.title !== undefined &&
                typeof raw.title !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "title" must be a string',
                );
              }
              if (
                "body" in raw &&
                raw.body !== undefined &&
                typeof raw.body !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "body" must be a string',
                );
              }
              if (
                "sensitivity" in raw &&
                raw.sensitivity !== undefined &&
                typeof raw.sensitivity !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "sensitivity" must be a string',
                );
              }
              if (
                "supersedes" in raw &&
                raw.supersedes !== undefined &&
                (!Array.isArray(raw.supersedes) ||
                  !raw.supersedes.every((item) => typeof item === "string"))
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "supersedes" must be an array of strings',
                );
              }
              if (
                "reclassify" in raw &&
                raw.reclassify !== undefined &&
                typeof raw.reclassify !== "boolean"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "reclassify" must be a boolean',
                );
              }
              if (
                "reviewSha" in raw &&
                raw.reviewSha !== undefined &&
                typeof raw.reviewSha !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "reviewSha" must be a string',
                );
              }
              let expectedHead: string | null | undefined;
              if ("expectedHead" in raw && raw.expectedHead !== undefined) {
                if (raw.expectedHead === null) {
                  expectedHead = null;
                } else if (
                  typeof raw.expectedHead === "string" &&
                  raw.expectedHead.trim().length > 0
                ) {
                  expectedHead = raw.expectedHead.trim();
                } else {
                  throw new MindError(
                    "INVALID_INPUT",
                    'Field "expectedHead" must be null or a non-empty string when provided',
                  );
                }
              }
              if (
                "verdictBody" in raw &&
                raw.verdictBody !== undefined &&
                typeof raw.verdictBody !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "verdictBody" must be a string',
                );
              }
              if (
                "idempotencyKey" in raw &&
                raw.idempotencyKey !== undefined &&
                typeof raw.idempotencyKey !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "idempotencyKey" must be a string',
                );
              }
              const body: SurfaceApproveRuleInput = {
                mode: raw.mode,
                proposalId: raw.proposalId.trim(),
                ...(typeof raw.in === "string" ? { in: raw.in.trim() } : {}),
                ...(subtype !== undefined ? { subtype } : {}),
                ...(bindingMode !== undefined ? { bindingMode } : {}),
                ...(Array.isArray(raw.about)
                  ? { about: raw.about as string[] }
                  : {}),
                ...(typeof raw.title === "string" ? { title: raw.title } : {}),
                ...(typeof raw.body === "string" ? { body: raw.body } : {}),
                ...(typeof raw.sensitivity === "string"
                  ? { sensitivity: raw.sensitivity as Sensitivity }
                  : {}),
                ...(Array.isArray(raw.supersedes)
                  ? { supersedes: raw.supersedes as string[] }
                  : {}),
                ...(typeof raw.reclassify === "boolean"
                  ? { reclassify: raw.reclassify }
                  : {}),
                ...(typeof raw.reviewSha === "string"
                  ? { reviewSha: raw.reviewSha }
                  : {}),
                ...(expectedHead !== undefined ? { expectedHead } : {}),
                ...(typeof raw.verdictBody === "string"
                  ? { verdictBody: raw.verdictBody }
                  : {}),
                ...(typeof raw.idempotencyKey === "string"
                  ? { idempotencyKey: raw.idempotencyKey }
                  : {}),
                originSessionId: validatedOriginSessionId,
              };
              const out = await surface.approveRule(body);
              sendJson(res, 200, out, { "Cache-Control": "private, no-store" });
              return;
            }

            if (method === "POST" && pathname === "/v1/rules/reject") {
              // Enforce Cookie governance eligibility & Fetch Metadata BEFORE touching body or proposal (zero existence oracle)
              assertCookieRuleGovernanceHttpGuard({
                req,
                principal,
                cookieRuleGovernanceAllowed,
                actionName: "rule reject",
                cliHint:
                  'meru-mind rule reject <proposal_id> --reason "<reason>"',
              });
              const raw = await readJsonBody(req);
              assertCookieRulePreviewCommitGuard({
                authKind: principal.authKind,
                mode: raw.mode,
                reviewSha: raw.reviewSha,
                cliHint:
                  'meru-mind rule reject <proposal_id> --reason "<reason>"',
              });
              if (
                "mode" in raw &&
                raw.mode !== undefined &&
                raw.mode !== "preview" &&
                raw.mode !== "commit"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "mode" must be "preview" or "commit"',
                );
              }
              if (typeof raw.proposalId !== "string" || !raw.proposalId.trim()) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "proposalId" must be a non-empty string',
                );
              }
              if (typeof raw.reason !== "string" || !raw.reason.trim()) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "reason" must be a non-empty string',
                );
              }
              if (
                "reviewSha" in raw &&
                raw.reviewSha !== undefined &&
                typeof raw.reviewSha !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "reviewSha" must be a string',
                );
              }
              if (
                "idempotencyKey" in raw &&
                raw.idempotencyKey !== undefined &&
                typeof raw.idempotencyKey !== "string"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "idempotencyKey" must be a string',
                );
              }
              const body: SurfaceRejectRuleInput = {
                ...(raw.mode === "preview" || raw.mode === "commit"
                  ? { mode: raw.mode }
                  : {}),
                proposalId: raw.proposalId.trim(),
                reason: raw.reason,
                ...(typeof raw.reviewSha === "string"
                  ? { reviewSha: raw.reviewSha }
                  : {}),
                ...(typeof raw.idempotencyKey === "string"
                  ? { idempotencyKey: raw.idempotencyKey }
                  : {}),
                originSessionId: validatedOriginSessionId,
              };
              const out = await surface.rejectRule(body);
              sendJson(res, 200, out, { "Cache-Control": "private, no-store" });
              return;
            }

            if (method === "POST" && pathname === "/v1/redact") {
              const body = (await readJsonBody(req)) as unknown as SurfaceRedactInput;
              const out = await surface.redact(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/realms") {
              const body = (await readJsonBody(req)) as unknown as SurfaceCreateRealmInput;
              const out = await surface.createRealm(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/realms/set") {
              const body = (await readJsonBody(req)) as unknown as SurfaceUpdateRealmInput;
              const out = await surface.updateRealm(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/realms/mount") {
              const body = (await readJsonBody(req)) as unknown as SurfaceMountRealmInput;
              const out = await surface.mountRealm(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/realms/unmount") {
              const body = (await readJsonBody(req)) as {
                viewerRef: string;
                targetRef: string;
              };
              const unmounted = await surface.unmountRealm(body);
              sendJson(res, 200, { unmounted });
              return;
            }

            if (method === "POST" && pathname === "/v1/realms/archive") {
              const body = (await readJsonBody(req)) as { ref: string };
              const out = await surface.archiveRealm(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/realms/unarchive") {
              const body = (await readJsonBody(req)) as { ref: string };
              const out = await surface.unarchiveRealm(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/org/policy") {
              const body = (await readJsonBody(req)) as { policy: OrgPolicy };
              const out = await surface.setOrgPolicy(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "GET" && pathname === "/v1/tokens") {
              const out = await surface.listTokens({
                includeRevoked: parseOptionalBool(sp.get("include_revoked")),
              });
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/tokens") {
              const body = (await readJsonBody(req)) as unknown as SurfaceCreateTokenInput;
              const out = await surface.createToken(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/tokens/update") {
              const raw = await readJsonBody(req);
              const allowedKeys = new Set([
                "tokenId",
                "strictAbout",
                "requireAbout",
                "noPulse",
              ]);
              for (const k of Object.keys(raw)) {
                if (!allowedKeys.has(k)) {
                  throw new MindError(
                    "INVALID_INPUT",
                    `Field "${k}" cannot be updated on an authentication token (only strictAbout, requireAbout, noPulse are mutable)`,
                  );
                }
              }
              if (typeof raw.tokenId !== "string" || !raw.tokenId.trim()) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "tokenId" must be a non-empty string',
                );
              }
              if (
                raw.strictAbout !== undefined &&
                typeof raw.strictAbout !== "boolean"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "strictAbout" must be a boolean',
                );
              }
              if (
                raw.requireAbout !== undefined &&
                typeof raw.requireAbout !== "boolean"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "requireAbout" must be a boolean',
                );
              }
              if (
                raw.noPulse !== undefined &&
                typeof raw.noPulse !== "boolean"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "noPulse" must be a boolean',
                );
              }
              const validated: SurfaceUpdateTokenInput = {
                tokenId: raw.tokenId.trim(),
                ...(raw.strictAbout !== undefined
                  ? { strictAbout: raw.strictAbout }
                  : {}),
                ...(raw.requireAbout !== undefined
                  ? { requireAbout: raw.requireAbout }
                  : {}),
                ...(raw.noPulse !== undefined ? { noPulse: raw.noPulse } : {}),
              };
              const out = await surface.updateToken(validated);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/tokens/revoke") {
              const body = (await readJsonBody(req)) as { tokenId: string };
              const revoked = await surface.revokeToken(body);
              sendJson(res, 200, { revoked });
              return;
            }

            // ---- v0.6.5 Remote Object Lifecycle (/v1/objects/*) with strict runtime validation ----
            const reqBodyStr = (
              body: Record<string, unknown>,
              field: string,
            ): string => {
              const v = body[field];
              if (typeof v !== "string" || !v.trim()) {
                throw new MindError(
                  "INVALID_INPUT",
                  `Field "${field}" must be a non-empty string`,
                );
              }
              return v;
            };
            const optBodyStr = (
              body: Record<string, unknown>,
              field: string,
            ): string | undefined => {
              const v = body[field];
              if (v === undefined) return undefined;
              if (typeof v !== "string") {
                throw new MindError(
                  "INVALID_INPUT",
                  `Field "${field}" must be a string`,
                );
              }
              return v;
            };
            const optBodyNullableStr = (
              body: Record<string, unknown>,
              field: string,
            ): string | null | undefined => {
              const v = body[field];
              if (v === undefined || v === null) return v;
              if (typeof v !== "string") {
                throw new MindError(
                  "INVALID_INPUT",
                  `Field "${field}" must be a string or null`,
                );
              }
              return v;
            };
            const optBodyBool = (
              body: Record<string, unknown>,
              field: string,
            ): boolean | undefined => {
              const v = body[field];
              if (v === undefined) return undefined;
              if (typeof v !== "boolean") {
                throw new MindError(
                  "INVALID_INPUT",
                  `Field "${field}" must be a boolean`,
                );
              }
              return v;
            };
            const optBodyStrArray = (
              body: Record<string, unknown>,
              field: string,
            ): string[] | undefined => {
              const v = body[field];
              if (v === undefined) return undefined;
              if (
                !Array.isArray(v) ||
                !v.every((item) => typeof item === "string")
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  `Field "${field}" must be an array of strings`,
                );
              }
              return v;
            };
            const optBodyNonNegInt = (
              body: Record<string, unknown>,
              field: string,
            ): number | undefined => {
              const v = body[field];
              if (v === undefined) return undefined;
              if (
                typeof v !== "number" ||
                !Number.isInteger(v) ||
                v < 0
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  `Field "${field}" must be a non-negative integer`,
                );
              }
              return v;
            };

            if (method === "POST" && pathname === "/v1/objects") {
              const raw = await readJsonBody(req);
              const validated: SurfaceCreateObjectInput = {
                in: optBodyStr(raw, "in"),
                kind: reqBodyStr(raw, "kind"),
                name: reqBodyStr(raw, "name"),
                parentRef: optBodyNullableStr(raw, "parentRef"),
                aliases: optBodyStrArray(raw, "aliases"),
                ifNotExists: optBodyBool(raw, "ifNotExists"),
              };
              const out = await surface.createObject(validated);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/objects/move") {
              const raw = await readJsonBody(req);
              const ref = reqBodyStr(raw, "ref");
              if (!("parentRef" in raw)) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "parentRef" is required (string or null)',
                );
              }
              const parentRef = optBodyNullableStr(raw, "parentRef") ?? null;
              const validated: SurfaceMoveObjectInput = { ref, parentRef };
              const out = await surface.moveObject(validated);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/objects/delete") {
              const raw = await readJsonBody(req);
              const validated: SurfaceDeleteObjectInput = {
                ref: reqBodyStr(raw, "ref"),
              };
              const removed = await surface.deleteObject(validated);
              sendJson(res, 200, { removed });
              return;
            }

            if (method === "POST" && pathname === "/v1/objects/link") {
              const raw = await readJsonBody(req);
              const validated: SurfaceLinkObjectInput = {
                entryId: reqBodyStr(raw, "entryId"),
                objectRef: reqBodyStr(raw, "objectRef"),
              };
              const out = await surface.linkObject(validated);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/objects/unlink") {
              const raw = await readJsonBody(req);
              const validated: SurfaceUnlinkObjectInput = {
                entryId: reqBodyStr(raw, "entryId"),
                objectRef: reqBodyStr(raw, "objectRef"),
              };
              const removed = await surface.unlinkObject(validated);
              sendJson(res, 200, { removed });
              return;
            }

            if (method === "POST" && pathname === "/v1/objects/state") {
              const raw = await readJsonBody(req);
              const stateRaw = reqBodyStr(raw, "state");
              if (stateRaw !== "active" && stateRaw !== "inactive") {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "state" must be "active" or "inactive"',
                );
              }
              const validated: SurfaceSetObjectStateInput = {
                ref: reqBodyStr(raw, "ref"),
                state: stateRaw,
                label: optBodyStr(raw, "label"),
                since: optBodyStr(raw, "since"),
                because: optBodyStr(raw, "because"),
              };
              const out = await surface.setObjectState(validated);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/objects/scope") {
              const raw = await readJsonBody(req);
              const ref = reqBodyStr(raw, "ref");
              if (!("scope" in raw)) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "scope" is required (string or null)',
                );
              }
              const scopeRaw = raw.scope;
              if (scopeRaw !== null && typeof scopeRaw !== "string") {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "scope" must be a string or null',
                );
              }
              const validated: SurfaceSetObjectScopeInput = {
                ref,
                scope: scopeRaw,
              };
              const out = await surface.setObjectScope(validated);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/objects/aliases") {
              const raw = await readJsonBody(req);
              const validated: SurfaceUpdateObjectAliasesInput = {
                ref: reqBodyStr(raw, "ref"),
                add: optBodyStrArray(raw, "add"),
                remove: optBodyStrArray(raw, "remove"),
              };
              const out = await surface.updateObjectAliases(validated);
              sendJson(res, 200, out);
              return;
            }

            // ---- v0.6.5 Unified Online Batch Import & Verification (/v1/import/*) ----
            if (method === "POST" && pathname === "/v1/import/batch") {
              const lockKey =
                principal.tokenId ??
                `${principal.authKind}:${principal.orgId}:${principal.actor.id}`;
              if (inFlightImportTokens.has(lockKey)) {
                throw new MindError(
                  "CONFLICT",
                  "Another import batch is already in flight for this token. Wait for it to finish and retry.",
                  { reason: "import_in_flight" },
                );
              }
              inFlightImportTokens.add(lockKey);
              try {
                const raw = await readJsonBody(req);
                if (!Array.isArray(raw.items)) {
                  throw new MindError(
                    "INVALID_INPUT",
                    'Field "items" must be an array',
                  );
                }
                const validated: ImportBatchInput = {
                  items: raw.items as ImportBatchInput["items"],
                  defaultRealmRef: optBodyStr(raw, "defaultRealmRef"),
                  skipSecret: optBodyBool(raw, "skipSecret"),
                  dryRun: optBodyBool(raw, "dryRun"),
                  relocate: optBodyBool(raw, "relocate"),
                };
                const out = await surface.importBatch(validated);
                sendJson(res, 200, out);
              } finally {
                inFlightImportTokens.delete(lockKey);
              }
              return;
            }

            if (method === "POST" && pathname === "/v1/import/verify") {
              const raw = await readJsonBody(req);
              if (!Array.isArray(raw.items)) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "items" must be an array',
                );
              }
              const items: VerifyImportInput["items"] = [];
              for (let idx = 0; idx < raw.items.length; idx += 1) {
                const entry = raw.items[idx];
                if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
                  throw new MindError(
                    "INVALID_INPUT",
                    `items[${idx}] must be an object`,
                  );
                }
                const rec = entry as Record<string, unknown>;
                const sourceRef = reqBodyStr(rec, "sourceRef");
                const targetRaw = reqBodyStr(rec, "target");
                if (targetRaw !== "record" && targetRaw !== "seabed") {
                  throw new MindError(
                    "INVALID_INPUT",
                    `items[${idx}].target must be "record" or "seabed"`,
                  );
                }
                const expectedRealmRef = reqBodyStr(rec, "expectedRealmRef");
                const contentSha256 =
                  typeof rec.contentSha256 === "string"
                    ? rec.contentSha256
                    : (() => {
                        throw new MindError(
                          "INVALID_INPUT",
                          `items[${idx}].contentSha256 must be a string`,
                        );
                      })();
                const byteLength =
                  typeof rec.byteLength === "number" &&
                  Number.isFinite(rec.byteLength) &&
                  rec.byteLength >= 0
                    ? rec.byteLength
                    : (() => {
                        throw new MindError(
                          "INVALID_INPUT",
                          `items[${idx}].byteLength must be a non-negative number`,
                        );
                      })();
                const expectedStatusRaw =
                  rec.expectedStatus === undefined
                    ? "active"
                    : rec.expectedStatus;
                if (
                  expectedStatusRaw !== "active" &&
                  expectedStatusRaw !== "superseded"
                ) {
                  throw new MindError(
                    "INVALID_INPUT",
                    `items[${idx}].expectedStatus must be "active" or "superseded"`,
                  );
                }
                const expectedOccurredAt =
                  optBodyNullableStr(rec, "expectedOccurredAt") ?? null;
                items.push({
                  sourceRef,
                  target: targetRaw,
                  expectedRealmRef,
                  contentSha256,
                  rawContentSha256: optBodyStr(rec, "rawContentSha256"),
                  byteLength,
                  expectedTitle: optBodyStr(rec, "expectedTitle"),
                  expectedStatus: expectedStatusRaw,
                  expectedOccurredAt,
                  secretSkipped: optBodyBool(rec, "secretSkipped"),
                });
              }

              let allExpectedEntries: VerifyImportInput["allExpectedEntries"];
              if (raw.allExpectedEntries !== undefined) {
                if (!Array.isArray(raw.allExpectedEntries)) {
                  throw new MindError(
                    "INVALID_INPUT",
                    'Field "allExpectedEntries" must be an array',
                  );
                }
                allExpectedEntries = raw.allExpectedEntries.map((e, i) => {
                  if (!e || typeof e !== "object" || Array.isArray(e)) {
                    throw new MindError(
                      "INVALID_INPUT",
                      `allExpectedEntries[${i}] must be an object`,
                    );
                  }
                  const o = e as Record<string, unknown>;
                  const t = reqBodyStr(o, "target");
                  if (t !== "record" && t !== "seabed") {
                    throw new MindError(
                      "INVALID_INPUT",
                      `allExpectedEntries[${i}].target must be "record" or "seabed"`,
                    );
                  }
                  return {
                    realmRef: reqBodyStr(o, "realmRef"),
                    target: t,
                    sourceRef: reqBodyStr(o, "sourceRef"),
                  };
                });
              }

              const rawTarget = optBodyStr(raw, "target");
              if (
                rawTarget !== undefined &&
                rawTarget !== "record" &&
                rawTarget !== "seabed"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "target" must be "record" or "seabed"',
                );
              }

              const validated: VerifyImportInput = {
                items,
                target: rawTarget,
                checkUnexpectedInRealmRefs: optBodyStrArray(
                  raw,
                  "checkUnexpectedInRealmRefs",
                ),
                allExpectedSourceRefs: optBodyStrArray(
                  raw,
                  "allExpectedSourceRefs",
                ),
                allExpectedEntries,
                allowSkips: optBodyNonNegInt(raw, "allowSkips"),
                totalSourceFiles: optBodyNonNegInt(raw, "totalSourceFiles"),
                excludedCount: optBodyNonNegInt(raw, "excludedCount"),
                unaccountedPaths: optBodyStrArray(raw, "unaccountedPaths"),
              };
              const out = await surface.verifyImport(validated);
              sendJson(res, 200, out);
              return;
            }

            // ---- v0.6.0/v0.6.1 Invitations, Identities & Actor Lifecycle (Root-Realm Human Admin Bearer ONLY) ----
            const assertHumanBearerAdmin = (cliHint: string) => {
              if (principal.authKind === "cookie") {
                throw new MindError(
                  "ACCESS_DENIED",
                  "Browser Cookie sessions cannot perform organization admin actions; use an admin Bearer token via CLI.",
                  { try: cliHint },
                );
              }
              if (principal.actor.kind !== "human") {
                throw new MindError(
                  "ACCESS_DENIED",
                  "Only human admin principals can perform organization admin actions.",
                );
              }
              // R2-P1-2: Fail closed if root realm "/" is missing
              const rootRealm = engine!.db.getRealmByPath(orgId, "/");
              if (!rootRealm || principal.boundRealmId !== rootRealm.id) {
                throw new MindError(
                  "ACCESS_DENIED",
                  "Realm-scoped humans cannot perform organization admin actions; an organization root-realm human admin token is required.",
                  { try: cliHint },
                );
              }
              const actorRec = engine!.db.getActor(orgId, principal.actor.id);
              if (!actorRec || actorRec.role !== "admin") {
                throw new MindError(
                  "ACCESS_DENIED",
                  `Organization admin role is required (actor "${principal.actor.id}" has role "${actorRec?.role ?? "member"}").`,
                  { try: cliHint },
                );
              }
            };

            if (method === "GET" && pathname === "/v1/invites") {
              assertHumanBearerAdmin("meru-mind invite list");
              const invites = engine!.db.listInvites(orgId).map(toPublicInvite);
              sendJson(res, 200, { invites });
              return;
            }

            if (method === "POST" && pathname === "/v1/invites") {
              assertHumanBearerAdmin(
                "meru-mind invite create --actor-id <id> --kind human",
              );
              const body = (await readJsonBody(req)) as {
                actorId?: string;
                actorKind?: "human" | "agent";
                role?: string;
                actorRole?: string;
                boundRealmRef?: string | null;
                ttlHours?: number;
              };
              const rawRole = body.role ?? body.actorRole;
              if (
                rawRole !== undefined &&
                rawRole !== "admin" &&
                rawRole !== "member"
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  `Invite role must be "admin" or "member"`,
                );
              }
              const publicBase = oidcManager
                ? oidcManager.resolvePublicBaseUrl(
                    req,
                    configuredPublicBaseUrl ?? serverUrlRef.value,
                  )
                : (configuredPublicBaseUrl ?? serverUrlRef.value);
              const created = createInvite({
                db: engine!.db,
                orgId,
                actorId: String(body.actorId ?? ""),
                actorKind: (body.actorKind ?? "human") as "human" | "agent",
                actorRole: (rawRole ?? "member") as ActorRole,
                boundRealmRef: body.boundRealmRef ?? null,
                createdBy: principal.actor.id,
                ttlHours: body.ttlHours,
                publicBaseUrl: publicBase,
              });
              sendJson(res, 200, created);
              return;
            }

            if (method === "POST" && pathname === "/v1/invites/revoke") {
              assertHumanBearerAdmin("meru-mind invite revoke <inviteId>");
              const body = (await readJsonBody(req)) as { inviteId?: string };
              const inviteId = String(body.inviteId ?? "").trim();
              if (!inviteId) {
                throw new MindError("INVALID_INPUT", "inviteId is required");
              }
              const revoked = engine!.db.revokeInvite(
                orgId,
                inviteId,
                new Date().toISOString(),
              );
              sendJson(res, 200, { inviteId, revoked });
              return;
            }

            if (method === "GET" && pathname === "/v1/identities") {
              assertHumanBearerAdmin("meru-mind actor list");
              sendJson(res, 200, {
                actors: engine!.db.listActors(orgId),
                identities: engine!.db.listIdentities(orgId),
                disabledActors: engine!.db.listDisabledActors(orgId),
              });
              return;
            }

            if (method === "POST" && pathname === "/v1/actors/role") {
              assertHumanBearerAdmin(
                "meru-mind actor set-role <actorId> --role admin|member",
              );
              const body = (await readJsonBody(req)) as {
                actorId?: string;
                role?: string;
              };
              const targetActorId = String(body.actorId ?? "").trim();
              if (!targetActorId) {
                throw new MindError("INVALID_INPUT", "actorId is required");
              }
              const targetRole = body.role;
              if (targetRole !== "admin" && targetRole !== "member") {
                throw new MindError(
                  "INVALID_INPUT",
                  'role must be "admin" or "member"',
                );
              }
              if (
                targetRole === "member" &&
                targetActorId.toLowerCase() === principal.actor.id.toLowerCase()
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  "Cannot demote your own active admin account.",
                );
              }
              const updated = engine!.db.transaction(() => {
                if (targetRole === "member") {
                  const existing = engine!.db.getActor(orgId, targetActorId);
                  if (
                    existing?.role === "admin" &&
                    !engine!.db.isActorDisabled(orgId, targetActorId) &&
                    engine!.db.countActiveAdmins(orgId) <= 1
                  ) {
                    throw new MindError(
                      "CONFLICT",
                      "Cannot demote the last active organization administrator.",
                    );
                  }
                }
                return engine!.db.setActorRole(orgId, targetActorId, targetRole);
              });
              sendJson(res, 200, {
                actorId: updated.actorId,
                role: updated.role,
                displayName: updated.displayName,
                updatedAt: updated.updatedAt,
              });
              return;
            }

            if (method === "POST" && pathname === "/v1/actors/disable") {
              assertHumanBearerAdmin("meru-mind actor disable <actorId>");
              const body = (await readJsonBody(req)) as {
                actorId?: string;
                reason?: string | null;
              };
              const targetActorId = String(body.actorId ?? "").trim();
              if (!targetActorId) {
                throw new MindError("INVALID_INPUT", "actorId is required");
              }
              if (
                targetActorId.toLowerCase() === principal.actor.id.toLowerCase()
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  "Cannot disable your own active admin actor account.",
                );
              }
              const disabledAt = new Date().toISOString();
              const dbRes = engine!.db.transaction(() => {
                const existing = engine!.db.getActor(orgId, targetActorId);
                if (
                  existing?.role === "admin" &&
                  !engine!.db.isActorDisabled(orgId, targetActorId) &&
                  engine!.db.countActiveAdmins(orgId) <= 1
                ) {
                  throw new MindError(
                    "CONFLICT",
                    "Cannot disable the last active organization administrator.",
                  );
                }
                return engine!.db.disableActor({
                  orgId,
                  actorId: targetActorId,
                  reason:
                    typeof body.reason === "string" && body.reason.trim()
                      ? body.reason.trim()
                      : null,
                  disabledBy: principal.actor.id,
                  disabledAt,
                });
              });
              const revokedSessions = uiSessions.revokeSessionsForActor(
                orgId,
                targetActorId,
              );
              const revokedDeviceTx =
                oidcManager?.revokeDeviceTxForActor(orgId, targetActorId) ?? 0;
              const removedPulses = pulseStore.removeAllForActor(
                orgId,
                targetActorId,
              );
              const closedWebSockets =
                detachWs?.closeForActor(orgId, targetActorId) ?? 0;
              sendJson(res, 200, {
                actorId: targetActorId,
                disabled: true,
                disabledAt,
                revokedTokens: dbRes.revokedTokens,
                revokedAgentTokens: dbRes.revokedAgentTokens,
                revokedInvites: dbRes.revokedInvites,
                disabledIdentities: dbRes.disabledIdentities,
                revokedSessions,
                revokedDeviceTx,
                removedPulses,
                closedWebSockets,
              });
              return;
            }

            if (method === "GET" && pathname === "/v1/actors/activity") {
              const out = queryActorActivity({
                db: engine!.db,
                pulseStore,
                principal,
                actor: sp.get("actor"),
                limit: sp.get("limit"),
                kind: sp.get("kind"),
                cursor: sp.get("cursor"),
              });
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/actors/enable") {
              assertHumanBearerAdmin("meru-mind actor enable <actorId>");
              const body = (await readJsonBody(req)) as { actorId?: string };
              const targetActorId = String(body.actorId ?? "").trim();
              if (!targetActorId) {
                throw new MindError("INVALID_INPUT", "actorId is required");
              }
              const enabled = engine!.db.enableActor(orgId, targetActorId);
              sendJson(res, 200, { actorId: targetActorId, enabled });
              return;
            }

            if (method === "POST" && pathname === "/v1/ui/login-code") {
              const minted = uiSessions.mintLoginCode(principal);
              const authPath = `/_meru/auth?code=${encodeURIComponent(minted.code)}`;
              const reqHost = req.headers.host?.trim();
              const fwdProto =
                typeof req.headers["x-forwarded-proto"] === "string"
                  ? req.headers["x-forwarded-proto"].split(",")[0]?.trim().toLowerCase()
                  : "";
              const proto =
                fwdProto === "https" || fwdProto === "http" ? fwdProto : "http";
              const publicBase =
                reqHost &&
                !reqHost.startsWith("0.0.0.0") &&
                !reqHost.startsWith("[::]") &&
                reqHost !== "::"
                  ? `${proto}://${reqHost}`
                  : (configuredPublicBaseUrl ?? serverUrlRef.value);
              sendJson(res, 200, {
                ...minted,
                path: authPath,
                loginUrl: `${publicBase}${authPath}`,
              });
              return;
            }

            if (method === "GET" && pathname === "/v1/admin/doctor") {
              const treeRes = await surface.tree({
                depth: "all",
                includeObjects: true,
              });
              const realms = engine!.db.listRealms();
              const mounts = engine!.db.listMounts();
              const org = engine!.db.getOrg(orgId);
              const doctorScope = resolveAccessScope({
                realms,
                mounts,
                viewerRealmId: principal.boundRealmId,
                orgPolicy: org?.policy ?? "open",
                includeDescendantSeabed: false,
              });
              const governanceCtx = collectDoctorGovernanceContext({
                db: engine!.db,
                realms,
                mounts,
                actor: principal.actor,
                viewerRealmId: principal.boundRealmId,
                orgId,
                tree: treeRes,
                scope: doctorScope,
              });
              const includeStorageStats = isOrgRootHumanAdmin(
                engine!.db,
                principal,
              );
              const report = runRealmDoctor(
                treeRes,
                includeStorageStats
                  ? engine!.db.getStorageBloatStats()
                  : undefined,
                governanceCtx,
                {
                  db: engine!.db,
                  realms,
                  mounts,
                  actor: principal.actor,
                  viewerRealmId: principal.boundRealmId,
                  scope: doctorScope,
                  visibleRealmIds: doctorScope.readableLedgerIds,
                  visibleSeabedRealmIds: doctorScope.readableSeabedIds,
                  embedderConfigured: engine!.embedder.configured,
                  embedderModel: engine!.embedder.modelId,
                  ...(engine!.embedder.configured &&
                  engine!.embedder.dimensions > 0
                    ? { embedderDimensions: engine!.embedder.dimensions }
                    : {}),
                  includeBackupFreshness: includeStorageStats,
                },
              );
              sendJson(res, 200, report);
              return;
            }

            if (method === "POST" && pathname === "/v1/admin/backup") {
              assertHumanBearerAdmin(
                "MERU_MIND_URL=<url> MERU_MIND_TOKEN=<token> meru-mind admin backup",
              );
              const body = (await readJsonBody(req)) as {
                name?: string;
                format?: string;
              };
              const rawFormat = body.format === undefined ? "sqlite" : body.format;
              if (rawFormat !== "sqlite" && rawFormat !== "bundle-v1") {
                throw new MindError(
                  "INVALID_INPUT",
                  'Backup format must be "sqlite" or "bundle-v1"',
                );
              }
              const backupDir = path.join(path.resolve(homeDir), "backups");
              const isLocalAttachments =
                engine!.attachmentStorage.kind === "local";
              const attachmentsDir = isLocalAttachments
                ? engine!.attachmentStorage instanceof
                  LocalSignedAttachmentAdapter
                  ? engine!.attachmentStorage.getBlobsDir()
                  : path.join(path.resolve(homeDir), "attachments", "blobs")
                : undefined;

              if (rawFormat === "bundle-v1") {
                if (!isLocalAttachments || !attachmentsDir) {
                  throw new MindError(
                    "INVALID_INPUT",
                    "bundle-v1 backups require local attachment storage",
                  );
                }
                const rawName =
                  typeof body.name === "string" && body.name.trim()
                    ? body.name.trim()
                    : `mind-${new Date().toISOString().replace(/[:.]/g, "-")}.mmb`;
                if (
                  rawName === "." ||
                  rawName === ".." ||
                  rawName.includes("/") ||
                  rawName.includes("\\") ||
                  rawName.includes("..") ||
                  !/^[A-Za-z0-9._-]+$/.test(rawName)
                ) {
                  throw new MindError(
                    "INVALID_INPUT",
                    "Backup bundle name must match [A-Za-z0-9._-]+ without path separators",
                  );
                }
                const bundleName = rawName.endsWith(".mmb")
                  ? rawName
                  : `${rawName}.mmb`;
                const destDir = path.join(backupDir, bundleName);
                const bundle = createBackupBundle({
                  db: engine!.db,
                  homeDir,
                  destDir,
                  attachmentsDir,
                  appVersion: SERVER_VERSION,
                });
                sendJson(res, 200, {
                  backedUp: true,
                  format: "bundle-v1",
                  bundleName,
                  relativePath: `backups/${bundleName}`,
                  createdAt: bundle.createdAt,
                  schemaVersion: bundle.schemaVersion,
                  appVersion: bundle.appVersion,
                  database: bundle.database,
                  activeAttachmentCount: bundle.activeAttachmentCount,
                  legacyBlobCount: bundle.legacyBlobCount,
                  driveFileCount: bundle.driveFileCount,
                  coverage: bundle.coverage,
                });
                return;
              }

              const rawName =
                typeof body.name === "string" && body.name.trim()
                  ? body.name.trim()
                  : `mind-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`;
              if (
                rawName === "." ||
                rawName === ".." ||
                rawName.includes("/") ||
                rawName.includes("\\") ||
                rawName.includes("..") ||
                !/^[A-Za-z0-9._-]+$/.test(rawName)
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  "Backup filename must match [A-Za-z0-9._-]+ without path separators",
                );
              }
              const filename = rawName.endsWith(".sqlite")
                ? rawName
                : `${rawName}.sqlite`;
              const outPath = path.join(backupDir, filename);
              engine!.db.vacuumInto(outPath);
              const createdAt = new Date().toISOString();
              engine!.db.setMeta("last_backup_at", createdAt);
              engine!.db.setMeta("last_backup_format", "sqlite");
              const stat = fs.statSync(outPath);
              const sha256 = crypto
                .createHash("sha256")
                .update(fs.readFileSync(outPath))
                .digest("hex");
              const activeAttachmentCount = engine!.db.countActiveEntryBlobs();
              const attachmentsNote =
                activeAttachmentCount > 0
                  ? isLocalAttachments
                    ? `SQLite snapshot (VACUUM INTO) covers text memory and attachment metadata only; SQLite runs in WAL mode (mind.sqlite, mind.sqlite-wal, mind.sqlite-shm), so NEVER copy mind.sqlite alone, and copying ${attachmentsDir} online can race with concurrent writes or redactions. For a consistent attachment backup, either take an atomic filesystem/volume snapshot covering ${path.resolve(homeDir)} (including mind.sqlite, mind.sqlite-wal, mind.sqlite-shm, and ${attachmentsDir}) OR stop/quiesce meru-mind serve (pausing attachment mutations), run meru-mind admin backup (VACUUM INTO), and copy ${attachmentsDir} while stopped/quiesced. On restore, verify every active entry_blobs.storage_key, bytes, and sha256 (SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL) exists in ${attachmentsDir} with matching byte length and SHA-256.`
                    : "SQLite snapshot (VACUUM INTO) covers text memory and attachment metadata only; SQLite runs in WAL mode (mind.sqlite, mind.sqlite-wal, mind.sqlite-shm), so NEVER copy mind.sqlite alone, and copying external attachment storage online can race with concurrent writes or redactions. Stop/quiesce attachment mutations, run meru-mind admin backup (VACUUM INTO), and snapshot your external attachment store coherently; on restore, verify every active entry_blobs.storage_key, bytes, and sha256 (SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL) exists with matching byte length and SHA-256."
                  : undefined;
              sendJson(res, 200, {
                backedUp: true,
                filename,
                relativePath: `backups/${filename}`,
                sizeBytes: stat.size,
                sha256,
                createdAt,
                activeAttachmentCount,
                ...(attachmentsDir ? { attachmentsDir } : {}),
                ...(attachmentsNote ? { attachmentsNote } : {}),
              });
              return;
            }

            if (method === "POST" && pathname === "/v1/admin/backup/verify-complete") {
              assertHumanBearerAdmin(
                "MERU_MIND_URL=<url> MERU_MIND_TOKEN=<token> meru-mind admin backup --bundle",
              );
              const body = (await readJsonBody(req)) as {
                verifiedAt?: unknown;
                bundleId?: unknown;
                bundleSha256?: unknown;
              };
              const rawVerifiedAt =
                typeof body.verifiedAt === "string"
                  ? body.verifiedAt.trim()
                  : "";
              const strictIsoTimestampRe =
                /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
              if (
                !rawVerifiedAt ||
                !strictIsoTimestampRe.test(rawVerifiedAt) ||
                parseStrictSqlCompatibleIsoMs(rawVerifiedAt) === null
              ) {
                throw new MindError(
                  "INVALID_INPUT",
                  'Field "verifiedAt" must be a valid strict ISO-8601 timestamp (e.g. 2026-12-22T17:12:10.000Z)',
                );
              }
              let bundleId: string | undefined;
              if (body.bundleId !== undefined) {
                if (
                  typeof body.bundleId !== "string" ||
                  !body.bundleId.trim() ||
                  body.bundleId.trim().length > 256 ||
                  /[\r\n\0]/.test(body.bundleId)
                ) {
                  throw new MindError(
                    "INVALID_INPUT",
                    'Field "bundleId" must be a non-empty single-line string (<= 256 chars)',
                  );
                }
                bundleId = body.bundleId.trim();
              }
              let bundleSha256: string | undefined;
              if (body.bundleSha256 !== undefined) {
                if (
                  typeof body.bundleSha256 !== "string" ||
                  !/^[0-9a-f]{64}$/i.test(body.bundleSha256.trim())
                ) {
                  throw new MindError(
                    "INVALID_INPUT",
                    'Field "bundleSha256" must be a 64-character lowercase/hex SHA-256 digest',
                  );
                }
                bundleSha256 = body.bundleSha256.trim().toLowerCase();
              }
              const recRes = engine!.db.recordRestoreVerification({
                verifiedAt: rawVerifiedAt,
                bundleId: bundleId ?? null,
                bundleSha256: bundleSha256 ?? null,
              });
              sendJson(res, 200, {
                ok: true,
                recorded: recRes.updated,
                ignoredStale: !recRes.updated,
                lastRestoreVerifiedAt: recRes.current.verifiedAt,
                bundleId: recRes.current.bundleId,
                bundleSha256: recRes.current.bundleSha256,
              });
              return;
            }

            if (method === "POST" && pathname === "/v1/admin/sync-embeddings") {
              assertHumanBearerAdmin(
                "MERU_MIND_URL=<url> MERU_MIND_TOKEN=<token> meru-mind admin sync-embeddings",
              );
              const body = (await readJsonBody(req)) as {
                batchSize?: unknown;
                maxItems?: unknown;
                retryFailed?: unknown;
              };
              let batchSize: number | undefined;
              let maxItems: number | undefined;
              let retryFailed: boolean | undefined;
              if (body.batchSize !== undefined) {
                if (
                  typeof body.batchSize !== "number" ||
                  !Number.isInteger(body.batchSize) ||
                  body.batchSize < 1 ||
                  body.batchSize > 512
                ) {
                  throw new MindError(
                    "INVALID_INPUT",
                    "batchSize must be an integer between 1 and 512",
                  );
                }
                batchSize = body.batchSize;
              }
              if (body.maxItems !== undefined) {
                if (
                  typeof body.maxItems !== "number" ||
                  !Number.isInteger(body.maxItems) ||
                  body.maxItems < 1
                ) {
                  throw new MindError(
                    "INVALID_INPUT",
                    "maxItems must be a positive integer",
                  );
                }
                maxItems = body.maxItems;
              }
              if (body.retryFailed !== undefined) {
                if (typeof body.retryFailed !== "boolean") {
                  throw new MindError(
                    "INVALID_INPUT",
                    "retryFailed must be a boolean",
                  );
                }
                retryFailed = body.retryFailed;
              }
              const syncRes = await runVecSyncSerialized({
                ...(batchSize !== undefined ? { batchSize } : {}),
                ...(maxItems !== undefined ? { maxItems } : {}),
                ...(retryFailed !== undefined ? { retryFailed } : {}),
              });
              scheduleVecDrainFromResult(syncRes);
              sendJson(res, 200, syncRes);
              return;
            }

            if (method === "GET" && pathname === "/v1/pulse") {
              const rawMatches = [
                ...sp.getAll("match"),
                ...sp.getAll("key"),
                ...sp.getAll("focus"),
              ]
                .flatMap((v) => v.split(","))
                .map((v) => v.trim())
                .filter(Boolean);
              const realmRef = sp.get("realm") ?? undefined;
              const rawMode = sp.get("mode");
              const modeFilter =
                rawMode === "observing" || rawMode === "working"
                  ? rawMode
                  : undefined;
              const headerSession =
                typeof req.headers["x-meru-session-id"] === "string" &&
                req.headers["x-meru-session-id"].trim() &&
                !req.headers["x-meru-session-id"].trim().startsWith("~")
                  ? req.headers["x-meru-session-id"].trim()
                  : undefined;
              const excludeSelf = sp.get("excludeSelf") === "true" || sp.get("excludeSelf") === "1";
              const out = pulseStore.listVisibleWithNow({
                db: engine!.db,
                principal,
                matchKeys: rawMatches.length > 0 ? rawMatches : undefined,
                realmRef,
                modeFilter,
                excludeSessionTag: excludeSelf ? headerSession : undefined,
              });
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/pulse") {
              if (principal.noPulse === true) {
                throw new MindError(
                  "ACCESS_DENIED",
                  "Tokens minted with --no-pulse cannot declare MindPulse presence.",
                );
              }
              const body = (await readJsonBody(req)) as {
                sessionId?: string;
                parentSessionId?: string | null;
                realmRef?: string;
                cursorRef?: string | null;
                cursorSeq?: unknown;
                focus?: string[];
                keys?: string[];
                note?: string | null;
                clientHint?: string | null;
                mode?: string;
                source?: string;
                event?: string;
              };
              const headerSession =
                typeof req.headers["x-meru-session-id"] === "string" &&
                req.headers["x-meru-session-id"].trim()
                  ? req.headers["x-meru-session-id"].trim()
                  : undefined;
              const headerParent =
                typeof req.headers["x-meru-parent-session-id"] === "string" &&
                req.headers["x-meru-parent-session-id"].trim()
                  ? req.headers["x-meru-parent-session-id"].trim()
                  : undefined;
              const headerClient =
                typeof req.headers["x-meru-client"] === "string"
                  ? req.headers["x-meru-client"]
                  : undefined;
              const headerPulseNote =
                principal.authKind !== "cookie" &&
                typeof req.headers["x-meru-pulse-note"] === "string"
                  ? sanitizePulseHeaderNote(req.headers["x-meru-pulse-note"])
                  : null;

              if (body.event === "session_end") {
                const out = pulseStore.removeForPrincipal({
                  principal,
                  sessionId:
                    typeof body.sessionId === "string"
                      ? body.sessionId
                      : headerSession,
                });
                sendJson(res, 200, out);
                return;
              }

              const pulse = pulseStore.declare({
                db: engine!.db,
                principal,
                sessionId:
                  body.sessionId !== undefined
                    ? typeof body.sessionId === "string"
                      ? body.sessionId
                      : principal.authKind === "cookie"
                        ? headerSession
                        : (body.sessionId as string)
                    : headerSession,
                parentSessionId:
                  body.parentSessionId !== undefined
                    ? body.parentSessionId
                    : headerParent,
                realmRef: body.realmRef,
                cursorRef:
                  body.cursorRef !== undefined
                    ? typeof body.cursorRef === "string"
                      ? body.cursorRef
                      : null
                    : undefined,
                cursorSeq: body.cursorSeq,
                focus: body.focus,
                keys: body.keys,
                note:
                  body.note !== undefined
                    ? body.note
                    : (headerPulseNote ?? undefined),
                clientHint:
                  body.clientHint !== undefined
                    ? typeof body.clientHint === "string"
                      ? body.clientHint
                      : null
                    : headerClient,
                mode: body.mode,
                source: body.source,
                event: body.event,
              });
              sendJson(res, 200, pulse);
              return;
            }

            if (method === "DELETE" && pathname === "/v1/pulse") {
              const body = (await readJsonBody(req)) as { sessionId?: string };
              const headerSession =
                typeof req.headers["x-meru-session-id"] === "string" &&
                req.headers["x-meru-session-id"].trim()
                  ? req.headers["x-meru-session-id"].trim()
                  : undefined;
              const querySession = sp.get("sessionId") ?? undefined;
              const out = pulseStore.removeForPrincipal({
                principal,
                sessionId:
                  typeof body.sessionId === "string"
                    ? body.sessionId
                    : (querySession ?? headerSession),
              });
              sendJson(res, 200, out);
              return;
            }

            if (method === "GET" && pathname === "/v1/work/bindings") {
              const out = await surface.listWorkBindings();
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/work/bindings") {
              const body = (await readJsonBody(req)) as {
                realmRef: string;
                provider: string;
                config: Record<string, unknown>;
              };
              const out = await surface.bindWork(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "POST" && pathname === "/v1/work/unbind") {
              const body = (await readJsonBody(req)) as { realmRef: string };
              const unbound = await surface.unbindWork(body);
              sendJson(res, 200, { unbound });
              return;
            }

            if (method === "POST" && pathname === "/v1/work/resolve") {
              const body = (await readJsonBody(req)) as {
                realmRef?: string;
                items: string[];
              };
              const out = await surface.resolveWork(body);
              sendJson(res, 200, out);
              return;
            }

            if (method === "GET" && pathname === "/v1/work/ready") {
              const out = await surface.listReadyWork({
                realmRef: sp.get("ref") ?? undefined,
                limit: parseOptionalInt(sp.get("limit"), "limit", { min: 1 }),
                cursor: sp.get("cursor") ?? undefined,
              });
              sendJson(res, 200, out);
              return;
            }

            sendJson(res, 404, {
              error: "not_found",
              message: `Unknown API route: ${method} ${pathname}`,
              details: { reason: "route_not_found" },
            });
            return;
          } finally {
            await surface.close();
          }
        }

        // Optional custom route hook first, then built-in v0.4 1.5-layer UI router (/_meru/* & / & --web-dir)
        if (options.extraRouteHandler) {
          const handled = await options.extraRouteHandler({
            req,
            res,
            url: parsedUrl,
            engine: engine!,
            orgId,
            wakeBus,
            authenticate,
            createSurface,
          });
          if (handled) return;
        }

        const uiHandled = await builtInUiHandler({
          req,
          res,
          url: parsedUrl,
          engine: engine!,
          orgId,
          authenticate,
        });
        if (uiHandled) return;

        sendJson(res, 404, {
          error: "not_found",
          message: `Route not found: ${method} ${pathname}`,
          details: { reason: "route_not_found" },
        });
      } catch (err) {
        if (effectiveContentBoundary) {
          sendUniformContentError(
            res,
            500,
            "internal",
            "Attachment content error",
            resolveContentFrameAncestorOrigin(req),
          );
          return;
        }
        const status = httpStatusForError(err);
        const payload = toSurfaceError(err, { surface: "cli", remote: true });
        const errHeaders = isRuleGovernanceRoute
          ? { "Cache-Control": "private, no-store" }
          : undefined;
        if (status === 403 && !actorId) {
          sendJson(res, 401, payload, errHeaders);
        } else {
          sendJson(res, status, payload, errHeaders);
        }
      }
    });

    // Reject unsupported HTTP `Expect` headers with mandatory content-boundary CSP when applicable
    // instead of letting Node's default 417 handler bypass security headers.
    httpServer.on("checkExpectation", (req, res) => {
      const boundary = classifyContentBoundary(req);
      if (boundary.isContentBoundary) {
        sendUniformContentError(
          res,
          417,
          "invalid_input",
          "Expectation failed",
          resolveContentFrameAncestorOrigin(req),
          { Connection: "close" },
        );
        return;
      }
      sendJson(
        res,
        417,
        {
          error: "invalid_input",
          message: "Expectation failed",
        },
        { Connection: "close" },
      );
    });

    detachWs = attachPumpWebSocketServer({
      httpServer,
      db: engine.db,
      wakeBus,
      orgId,
      allowedOrigins: options.allowedOrigins,
      authenticateCookie: resolveCookiePrincipal,
      isBlockedHost: (req) => isContentHostnameRequest(req),
      classifyContentBoundary,
      buildContentRejectHeaders: buildUpgradeContentHeaders,
    });

    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(requestedPort, host, () => {
        httpServer.removeListener("error", reject);
        resolve();
      });
    });

    const addr = httpServer.address() as AddressInfo;
    const boundPort = addr.port;
    const url = `http://${formatHostForUrl(host)}:${boundPort}`;
    const loopbackUrl = isWildcardHost(host)
      ? `http://localhost:${boundPort}`
      : url;
    serverUrlRef.value = loopbackUrl;
    activeContentBaseUrlRef.value =
      configuredContentBaseUrl ??
      configuredPublicBaseUrl ??
      (isLoopbackHost(host) ? loopbackUrl : "");
    const browserUrl = configuredPublicBaseUrl ?? loopbackUrl;

    // Update lock file in-place with actual bound port and orgId (zero lock-release window)
    lockHandle.updateInfo({ url, orgId });

    // Kick off bounded background vec_pending drain if vector indexing is configured
    if (
      engine.db.vecEnabled &&
      engine.embedder.configured &&
      engine.db.countPendingVectors() > 0
    ) {
      scheduleVecDrain(25);
    }

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      for (const set of inFlightMcpRequests.values()) {
        for (const ac of set) {
          if (!ac.signal.aborted) ac.abort("server_closed");
        }
      }
      inFlightMcpRequests.clear();
      if (detachWs) {
        detachWs();
        detachWs = null;
      }
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
      if (unsubChangeLog) {
        unsubChangeLog();
        unsubChangeLog = null;
      }
      if (stopVecWorker) {
        await stopVecWorker();
        stopVecWorker = null;
      }
      oidcManager?.close();
      try {
        pulseStore.saveSnapshot(pulseSnapshotPath);
      } catch {
        // Disposable shutdown telemetry snapshot — never block server close
      }
      if (engine) {
        await engine.close();
        engine = null;
      }
      lockHandle.release();
    };

    return {
      url,
      browserUrl,
      host,
      port: boundPort,
      sandboxAllowed,
      markdownPreviewAllowed,
      cookieRuleGovernanceAllowed,
      homeDir,
      orgId,
      engine,
      wakeBus,
      pulseStore,
      uiSessions,
      oidcManager,
      ...(demoSeed ? { demoSeed } : {}),
      httpServer,
      createToken(params) {
        return createAuthToken({
          db: engine!.db,
          orgId,
          actorId: params.actorId,
          actorKind: params.actorKind,
          actorFamily: params.actorFamily,
          actorRole: params.actorRole,
          boundRealmId: params.boundRealmId,
          writeScope: params.writeScope,
          noPulse: params.noPulse,
          strictAbout: params.strictAbout,
          requireAbout: params.requireAbout,
          label: params.label,
          createdBy: params.createdBy ?? "serve-bootstrap",
          ttlDays: params.ttlDays,
          expiresAt: params.expiresAt,
        });
      },
      mintUiLoginCode(principal) {
        const minted = uiSessions.mintLoginCode(principal);
        return {
          ...minted,
          loginUrl: `${browserUrl}/_meru/auth?code=${encodeURIComponent(minted.code)}`,
        };
      },
      getInFlightMcpRequestCount,
      close,
    };
  } catch (err) {
    if (detachWs) detachWs();
    if (unsubChangeLog) unsubChangeLog();
    if (stopVecWorker) {
      await stopVecWorker().catch(() => {});
    }
    oidcManager?.close();
    if (engine) {
      await engine.close().catch(() => {});
    }
    lockHandle.release();
    throw err;
  }
}
