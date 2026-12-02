import {
  MindError,
  type MindErrorCode,
  type SurfaceErrorPayload,
  type WireErrorCode,
} from "../types.js";

const ENGINE_TO_WIRE_CODE: Record<MindErrorCode, WireErrorCode> = {
  NOT_FOUND: "not_found",
  ACCESS_DENIED: "forbidden",
  RULE_REQUIRES_HUMAN: "forbidden",
  SLICE_VIOLATION: "forbidden",
  FORBIDDEN_HOME_PATH: "forbidden",
  CONFLICT: "conflict",
  VERDICT_INVARIANT: "conflict",
  IDEMPOTENCY_MISMATCH: "idempotency_mismatch",
  INVALID_INPUT: "invalid_input",
  DRIVE_ERROR: "invalid_input",
  UNKNOWN_COMMAND: "unknown_command",
  UNKNOWN_FLAG: "unknown_flag",
  INVALID_REF: "invalid_ref",
  AMBIGUOUS_REF: "ambiguous_ref",
  NOT_LISTABLE: "not_listable",
  NOT_BOUND: "not_bound",
};

export function mapMindErrorCodeToWire(code: MindErrorCode): WireErrorCode {
  return ENGINE_TO_WIRE_CODE[code] ?? "invalid_input";
}

export interface SurfaceErrorOptions {
  surface?: "cli" | "mcp";
  boundRealmPath?: string;
  orgPolicy?: "open" | "tree";
  /** True when formatting responses for a remote HTTP server (strips local-only `--as-human` hints). */
  remote?: boolean;
}

function sanitizeRemoteTryHint(hint: string): string {
  return hint
    .replace(/\s+--as-human\b/g, "")
    .replace(/--as-human\s+/g, "")
    .replace(/\(or pass --as-human on CLI to explicitly override\)/g, "(use a human Bearer token)")
    .trim();
}

function safeMcpRealmRef(options?: SurfaceErrorOptions): string {
  const bound = options?.boundRealmPath?.trim();
  if (bound) return bound;
  return options?.orgPolicy === "tree" ? "<bound-realm>" : "/";
}

function safeMcpWriteRealmRef(options?: SurfaceErrorOptions): string {
  const bound = options?.boundRealmPath?.trim();
  if (bound && bound !== "/") return bound;
  return options?.orgPolicy === "tree" ? "<bound-realm>" : "/ops";
}

function adaptTryHintForMcp(
  code: MindErrorCode,
  explicitTry: string | undefined,
  candidates: string[],
  options?: SurfaceErrorOptions,
  details?: Record<string, unknown>,
): string | undefined {
  const realmRef = safeMcpRealmRef(options);
  const writeRealmRef = safeMcpWriteRealmRef(options);

  if (code === "INVALID_INPUT" && details?.reason === "ABOUT_REQUIRED") {
    const inPart =
      options?.orgPolicy === "tree"
        ? `in: ${JSON.stringify(writeRealmRef)}, `
        : "";
    const rawSuggested = Array.isArray(details.suggestedObjects)
      ? details.suggestedObjects
      : [];
    const topRef =
      rawSuggested.length > 0 &&
      rawSuggested[0] &&
      typeof rawSuggested[0] === "object" &&
      typeof (rawSuggested[0] as Record<string, unknown>).ref === "string"
        ? String((rawSuggested[0] as Record<string, unknown>).ref)
        : null;
    if (topRef) {
      return `mind_write({ ${inPart}title: "<title>", body: "<body>", about: [${JSON.stringify(topRef)}] }) (or about: ["none"])`;
    }
    return `mind_write({ ${inPart}title: "<title>", body: "<body>", about: ["<kind>:<name>"] }) (or about: ["none"])`;
  }

  if (code === "RULE_REQUIRES_HUMAN") {
    return "Rules are human-only and cannot be written over MCP; ask a human to run 'meru-mind rule add --as-human' on CLI";
  }

  if (code === "AMBIGUOUS_REF" && candidates.length > 0) {
    const first = candidates[0]!;
    if (explicitTry && explicitTry.includes("meru-mind write")) {
      return options?.orgPolicy === "tree"
        ? `mind_write({ in: ${JSON.stringify(writeRealmRef)}, title: "<title>", body: "<body>", about: [${JSON.stringify(first)}] })`
        : `mind_write({ title: "<title>", body: "<body>", about: [${JSON.stringify(first)}] })`;
    }
    return `mind_show({ ref: ${JSON.stringify(first)} })`;
  }

  if (code === "NOT_LISTABLE") {
    const m = explicitTry?.match(/^meru-mind show\s+(.+)$/);
    const target = m?.[1]?.trim();
    return target
      ? `mind_show({ ref: ${JSON.stringify(target)} })`
      : `mind_show({ ref: "<ref>" })`;
  }

  if (code === "INVALID_REF") {
    return `mind_tree({ ref: ${JSON.stringify(realmRef)} })`;
  }

  if (
    code === "ACCESS_DENIED" &&
    explicitTry &&
    explicitTry.includes("Remove the redacted content")
  ) {
    return "Remove the redacted content before retrying mind_write (re-ingesting redacted content is blocked over MCP)";
  }

  if (!explicitTry) {
    return undefined;
  }

  if (explicitTry.startsWith("meru-mind tree")) {
    return `mind_tree({ ref: ${JSON.stringify(realmRef)} })`;
  }
  if (explicitTry.startsWith("meru-mind ls")) {
    if (explicitTry.includes("--only files")) {
      return `mind_ls({ ref: ${JSON.stringify(realmRef)}, only: "files" })`;
    }
    if (explicitTry.includes("--about")) {
      return `mind_ls({ ref: ${JSON.stringify(realmRef)}, about: "service:api" })`;
    }
    return `mind_ls({ ref: ${JSON.stringify(realmRef)} })`;
  }
  if (explicitTry.startsWith("meru-mind show ")) {
    let ref = explicitTry.slice("meru-mind show ".length).trim();
    if (ref.endsWith(" --include-descendant-seabed")) {
      const bareRef = ref.slice(0, -" --include-descendant-seabed".length).trim();
      return `mind_show({ ref: ${JSON.stringify(bareRef)}, include_descendant_seabed: true })`;
    }
    if (options?.orgPolicy === "tree" && ref === "file:/readme.md" && realmRef !== "/") {
      ref = `file:${realmRef}/readme.md`;
    }
    return `mind_show({ ref: ${JSON.stringify(ref)} })`;
  }
  if (explicitTry.startsWith("meru-mind search")) {
    if (explicitTry.includes("--about")) {
      return `mind_search({ query: "keyword", in: ${JSON.stringify(realmRef)}, about: "service:api" })`;
    }
    return `mind_search({ query: "keyword", in: ${JSON.stringify(realmRef)} })`;
  }
  if (explicitTry.startsWith("meru-mind write")) {
    const inPart =
      options?.orgPolicy === "tree"
        ? `in: ${JSON.stringify(writeRealmRef)}, `
        : "";
    if (explicitTry.includes("--about")) {
      return `mind_write({ ${inPart}title: "<title>", body: "<body>", about: ["service:api"] })`;
    }
    return `mind_write({ ${inPart}kind: "finding", title: "<title>", body: "<body>" })`;
  }

  return explicitTry;
}

function defaultTryHint(
  code: MindErrorCode,
  options?: SurfaceErrorOptions,
): string | undefined {
  const surface = options?.surface ?? "cli";
  const realmRef = safeMcpRealmRef(options);
  switch (code) {
    case "RULE_REQUIRES_HUMAN":
      return surface === "cli"
        ? options?.remote
          ? `meru-mind rule add --in ${realmRef} --title "<title>" --body "<body>"`
          : `meru-mind rule add --in ${realmRef} --title "<title>" --body "<body>" --as-human`
        : "Rules are human-only and cannot be written over MCP; ask a human to add the rule with a human token or CLI --as-human";
    case "NOT_BOUND":
      return "MERU_MIND_VIEWER_REALM_ID=/team/project meru-mind whoami";
    case "INVALID_REF":
      return surface === "cli"
        ? `meru-mind tree ${realmRef}`
        : `mind_tree({ ref: ${JSON.stringify(realmRef)} })`;
    default:
      return undefined;
  }
}

export function toSurfaceError(
  err: unknown,
  options?: SurfaceErrorOptions,
): SurfaceErrorPayload {
  const surface = options?.surface ?? "cli";
  if (err instanceof MindError) {
    const wireCode = mapMindErrorCodeToWire(err.code);
    const rawCandidates = err.details?.candidates;
    const candidates = Array.isArray(rawCandidates)
      ? rawCandidates
          .filter((c): c is string => typeof c === "string" && c.trim().length > 0)
      : [];
    const explicitTry =
      typeof err.details?.try === "string" && err.details.try.trim().length > 0
        ? err.details.try.trim()
        : undefined;
    let tryCommand: string | undefined;
    if (surface === "mcp") {
      tryCommand =
        adaptTryHintForMcp(
          err.code,
          explicitTry,
          candidates,
          options,
          err.details,
        ) ?? defaultTryHint(err.code, options);
    } else {
      tryCommand = explicitTry ?? defaultTryHint(err.code, options);
      if (tryCommand && options?.remote) {
        tryCommand = sanitizeRemoteTryHint(tryCommand);
      }
      if (
        tryCommand &&
        options?.orgPolicy === "tree" &&
        options.boundRealmPath &&
        tryCommand === "meru-mind tree /"
      ) {
        tryCommand = `meru-mind tree ${options.boundRealmPath}`;
      }
    }

    const safeDetails: Record<string, unknown> = {};
    if (err.details?.reason === "secret_detected") {
      safeDetails.reason = "secret_detected";
      if (
        typeof err.details.pattern === "string" &&
        err.details.pattern.trim().length > 0
      ) {
        safeDetails.pattern = err.details.pattern.trim();
      }
    } else if (err.details?.reason === "ABOUT_REQUIRED") {
      safeDetails.reason = "ABOUT_REQUIRED";
      if (Array.isArray(err.details.suggestedObjects)) {
        const safeSuggested = err.details.suggestedObjects
          .filter(
            (s): s is Record<string, unknown> =>
              Boolean(s) && typeof s === "object" && !Array.isArray(s),
          )
          .map((s) => ({
            ref: String(s.ref ?? ""),
            id: String(s.id ?? ""),
            kind: String(s.kind ?? ""),
            name: String(s.name ?? ""),
            matchedBy: String(s.matchedBy ?? ""),
          }))
          .filter((s) => s.ref.length > 0 && s.id.length > 0);
        if (safeSuggested.length > 0) {
          safeDetails.suggestedObjects = safeSuggested;
        }
      }
    }

    return {
      error: wireCode,
      message: err.message,
      ...(candidates.length > 0 ? { candidates } : {}),
      ...(tryCommand ? { try: tryCommand } : {}),
      ...(Object.keys(safeDetails).length > 0 ? { details: safeDetails } : {}),
    };
  }

  return {
    error: "invalid_input",
    message: err instanceof Error ? err.message : String(err),
  };
}

export function formatSurfaceErrorText(payload: SurfaceErrorPayload): string {
  const lines: string[] = [
    `error: ${payload.error}`,
    `message: ${payload.message}`,
  ];
  if (payload.candidates && payload.candidates.length > 0) {
    lines.push(`candidates: ${payload.candidates.join(", ")}`);
  }
  if (
    payload.details?.reason === "ABOUT_REQUIRED" &&
    Array.isArray(payload.details.suggestedObjects)
  ) {
    const refs = payload.details.suggestedObjects
      .filter(
        (s): s is { ref: string } =>
          Boolean(s) &&
          typeof s === "object" &&
          typeof (s as { ref?: unknown }).ref === "string",
      )
      .map((s) => s.ref);
    if (refs.length > 0) {
      lines.push(`suggested: ${refs.join(", ")}`);
    }
  }
  if (payload.try) {
    lines.push(`try: ${payload.try}`);
  }
  return lines.join("\n");
}
