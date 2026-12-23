import {
  MindError,
  type MindErrorCode,
  type SurfaceErrorCode,
  type SurfaceErrorPayload,
} from "../types.js";

const ENGINE_TO_WIRE_CODE: Record<MindErrorCode, SurfaceErrorCode> = {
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
  UNAVAILABLE: "unavailable",
};

export function mapMindErrorCodeToWire(code: MindErrorCode): SurfaceErrorCode {
  return ENGINE_TO_WIRE_CODE[code] ?? "invalid_input";
}

export interface SurfaceErrorOptions {
  surface?: "cli" | "mcp";
  boundRealmPath?: string;
  orgPolicy?: "open" | "tree";
  /** True when formatting responses for a remote HTTP server (strips local-only `--as-human` hints). */
  remote?: boolean;
}

const STATIC_REMOTE_TRY_REWRITES = new Map<string, string>([
  [
    "Remove the redacted content before writing again (or pass --as-human on CLI to explicitly override)",
    "Remove the redacted content before writing again (use a human Bearer token)",
  ],
  [
    "Rules can only be superseded by rules and cannot be combined with non-rule predecessors; supersede rules separately with 'meru-mind rule add --as-human'",
    "Rules can only be superseded by rules and cannot be combined with non-rule predecessors; supersede rules separately with 'meru-mind rule add'",
  ],
]);

function sanitizeRemoteTryHint(hint: string): string {
  const exactRewrite = STATIC_REMOTE_TRY_REWRITES.get(hint);
  if (exactRewrite !== undefined) {
    return exactRewrite;
  }

  let out = "";
  let i = 0;
  const n = hint.length;
  while (i < n) {
    const ch = hint[i]!;
    if (ch === "$" && i + 1 < n && hint[i + 1] === "'") {
      let j = i + 2;
      while (j < n && hint[j] !== "'") {
        j += hint[j] === "\\" && j + 1 < n ? 2 : 1;
      }
      if (j < n && hint[j] === "'") j++;
      out += hint.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < n && hint[j] !== "'") j++;
      if (j < n && hint[j] === "'") j++;
      out += hint.slice(i, j);
      i = j;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < n && hint[j] !== '"') {
        j += hint[j] === "\\" && j + 1 < n ? 2 : 1;
      }
      if (j < n && hint[j] === '"') j++;
      out += hint.slice(i, j);
      i = j;
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      out += hint.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (hint.startsWith("--as-human", i)) {
      const prevOk = i === 0 || /\s/.test(hint[i - 1]!);
      const afterIdx = i + "--as-human".length;
      const nextOk = afterIdx === n || /\s/.test(hint[afterIdx]!);
      if (prevOk && nextOk) {
        if (out.endsWith(" ")) {
          out = out.slice(0, -1);
        } else if (afterIdx < n && hint[afterIdx] === " ") {
          i = afterIdx + 1;
          continue;
        }
        i = afterIdx;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out.trim();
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

function unquoteSimplePosixToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/'\\''/g, "'");
  }
  return trimmed;
}

const CLI_VALUE_FLAGS = new Set([
  "--in",
  "--kind",
  "--when",
  "--from-now-on",
  "--sensitivity",
  "--title",
  "--body",
  "--about",
  "--supersedes",
  "--retires",
  "--because",
  "--occurred-at",
  "--idempotency-key",
  "--only",
  "--actor",
  "--actor-kind",
  "--family",
  "--org",
  "--home",
]);

function tokenizeSimpleCliArgs(cmd: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    while (i < n && /\s/.test(cmd[i]!)) i++;
    if (i >= n) break;
    let token = "";
    while (i < n && !/\s/.test(cmd[i]!)) {
      const ch = cmd[i]!;
      if (ch === "$" && i + 1 < n && cmd[i + 1] === "'") {
        i += 2;
        const hexBytes: number[] = [];
        const flushHexBytes = () => {
          if (hexBytes.length > 0) {
            token += Buffer.from(hexBytes).toString("utf8");
            hexBytes.length = 0;
          }
        };
        while (i < n && cmd[i] !== "'") {
          if (cmd[i] === "\\" && i + 1 < n) {
            const esc = cmd[i + 1]!;
            if (
              esc === "x" &&
              i + 3 < n &&
              /^[0-9a-fA-F]{2}$/.test(cmd.slice(i + 2, i + 4))
            ) {
              hexBytes.push(parseInt(cmd.slice(i + 2, i + 4), 16));
              i += 4;
            } else {
              flushHexBytes();
              if (esc === "n") {
                token += "\n";
                i += 2;
              } else if (esc === "r") {
                token += "\r";
                i += 2;
              } else if (esc === "t") {
                token += "\t";
                i += 2;
              } else if (esc === "\\" || esc === "'") {
                token += esc;
                i += 2;
              } else if (
                esc === "u" &&
                i + 5 < n &&
                /^[0-9a-fA-F]{4}$/.test(cmd.slice(i + 2, i + 6))
              ) {
                token += String.fromCharCode(
                  parseInt(cmd.slice(i + 2, i + 6), 16),
                );
                i += 6;
              } else {
                token += esc;
                i += 2;
              }
            }
          } else {
            flushHexBytes();
            token += cmd[i]!;
            i++;
          }
        }
        flushHexBytes();
        if (i < n && cmd[i] === "'") i++;
      } else if (ch === "'") {
        i++;
        while (i < n && cmd[i] !== "'") {
          token += cmd[i]!;
          i++;
        }
        if (i < n && cmd[i] === "'") i++;
      } else if (ch === '"') {
        i++;
        while (i < n && cmd[i] !== '"') {
          if (cmd[i] === "\\" && i + 1 < n) {
            token += cmd[i + 1]!;
            i += 2;
          } else {
            token += cmd[i]!;
            i++;
          }
        }
        if (i < n && cmd[i] === '"') i++;
      } else if (ch === "\\" && i + 1 < n) {
        token += cmd[i + 1]!;
        i += 2;
      } else {
        token += ch;
        i++;
      }
    }
    tokens.push(token);
  }
  return tokens;
}

function extractAllCliFlagTokens(cmd: string, flag: string): string[] {
  const tokens = tokenizeSimpleCliArgs(cmd);
  const values: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === flag) {
      if (i + 1 < tokens.length) {
        values.push(tokens[i + 1]!);
        i++;
      }
    } else if (CLI_VALUE_FLAGS.has(tok)) {
      i++;
    }
  }
  return values;
}

function extractCliFlagToken(cmd: string, flag: string): string | null {
  return extractAllCliFlagTokens(cmd, flag)[0] ?? null;
}

function formatMcpStringArray(values: string[]): string {
  return `[${values.map((v) => JSON.stringify(v)).join(", ")}]`;
}

function buildMcpWriteCallFromCliHint(params: {
  explicitTry?: string;
  options?: SurfaceErrorOptions;
  /** `null` explicitly omits `in`; string uses exact value; `undefined` derives from explicitTry/options. */
  inOverride?: string | null;
  aboutOverride?: string[];
  defaultKindWhenEmpty?: string;
  /** When true, places `about` before `title`/`body` if `supersedes` is present (supersede retry order). */
  supersedeFieldOrder?: boolean;
}): string {
  const explicitTry = params.explicitTry ?? "";
  const { options } = params;
  const fields: string[] = [];

  if (params.inOverride !== null) {
    if (params.inOverride !== undefined) {
      fields.push(`in: ${JSON.stringify(params.inOverride)}`);
    } else {
      const explicitIn = explicitTry
        ? extractCliFlagToken(explicitTry, "--in")
        : null;
      if (explicitIn && explicitIn !== "<realm>") {
        fields.push(`in: ${JSON.stringify(explicitIn)}`);
      } else if (options?.orgPolicy === "tree") {
        fields.push(`in: ${JSON.stringify(safeMcpWriteRealmRef(options))}`);
      }
    }
  }

  const kindVal = explicitTry ? extractCliFlagToken(explicitTry, "--kind") : null;
  const whenVal = explicitTry
    ? (extractCliFlagToken(explicitTry, "--when") ??
      extractCliFlagToken(explicitTry, "--from-now-on"))
    : null;
  const sensVal = explicitTry
    ? extractCliFlagToken(explicitTry, "--sensitivity")
    : null;
  const supVals = explicitTry
    ? extractAllCliFlagTokens(explicitTry, "--supersedes")
    : [];
  const retireVals = explicitTry
    ? extractAllCliFlagTokens(explicitTry, "--retires")
    : [];
  const becauseVals = explicitTry
    ? extractAllCliFlagTokens(explicitTry, "--because")
    : [];
  const occurredAtVal = explicitTry
    ? extractCliFlagToken(explicitTry, "--occurred-at")
    : null;
  const idempotencyKeyVal = explicitTry
    ? extractCliFlagToken(explicitTry, "--idempotency-key")
    : null;
  const aboutVals =
    params.aboutOverride ??
    (explicitTry ? extractAllCliFlagTokens(explicitTry, "--about") : []);

  if (params.supersedeFieldOrder && supVals.length > 0) {
    fields.push(`kind: ${JSON.stringify(kindVal ?? "finding")}`);
  } else if (kindVal) {
    fields.push(`kind: ${JSON.stringify(kindVal)}`);
  } else if (
    supVals.length === 0 &&
    aboutVals.length === 0 &&
    params.defaultKindWhenEmpty
  ) {
    fields.push(`kind: ${JSON.stringify(params.defaultKindWhenEmpty)}`);
  }

  if (whenVal) {
    fields.push(`applies_when: ${JSON.stringify(whenVal)}`);
  }
  if (sensVal) {
    fields.push(`sensitivity: ${JSON.stringify(sensVal)}`);
  }
  if (supVals.length > 0) {
    fields.push(`supersedes: ${formatMcpStringArray(supVals)}`);
  }
  if (retireVals.length > 0) {
    fields.push(`retires: ${formatMcpStringArray(retireVals)}`);
  }
  if (becauseVals.length > 0) {
    fields.push(`because: ${formatMcpStringArray(becauseVals)}`);
  }
  if (occurredAtVal) {
    fields.push(
      occurredAtVal.toLowerCase() === "none"
        ? "occurred_at: null"
        : `occurred_at: ${JSON.stringify(occurredAtVal)}`,
    );
  }
  if (idempotencyKeyVal) {
    fields.push(`idempotency_key: ${JSON.stringify(idempotencyKeyVal)}`);
  }

  if (params.supersedeFieldOrder && supVals.length > 0) {
    if (aboutVals.length > 0) {
      fields.push(`about: ${formatMcpStringArray(aboutVals)}`);
    }
    fields.push('title: "<title>"', 'body: "<body>"');
  } else {
    fields.push('title: "<title>"', 'body: "<body>"');
    if (aboutVals.length > 0) {
      fields.push(`about: ${formatMcpStringArray(aboutVals)}`);
    }
  }

  return `mind_write({ ${fields.join(", ")} })`;
}

function adaptTryHintForMcp(
  code: MindErrorCode,
  explicitTry: string | undefined,
  candidates: string[],
  options?: SurfaceErrorOptions,
  details?: Record<string, unknown>,
): string | undefined {
  const realmRef = safeMcpRealmRef(options);

  if (code === "INVALID_INPUT" && details?.reason === "ABOUT_REQUIRED") {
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
    const aboutTarget = topRef ? [topRef] : ["<kind>:<name>"];
    const call = buildMcpWriteCallFromCliHint({
      explicitTry,
      options,
      aboutOverride: aboutTarget,
    });
    return `${call} (or about: ["none"])`;
  }

  if (code === "RULE_REQUIRES_HUMAN") {
    return "Rules are human-only and cannot be written over MCP; ask a human to run 'meru-mind rule add' on CLI";
  }

  if (code === "AMBIGUOUS_REF" && candidates.length > 0) {
    const first = candidates[0]!;
    if (explicitTry && explicitTry.includes("meru-mind write")) {
      const cliAboutVals = extractAllCliFlagTokens(explicitTry, "--about");
      const hasPlaceholderCandidate = cliAboutVals.includes("<candidate>");
      const aboutOverride = hasPlaceholderCandidate
        ? cliAboutVals
        : cliAboutVals.length <= 1
          ? [first]
          : cliAboutVals;
      const explicitIn = extractCliFlagToken(explicitTry, "--in");
      const inOverride =
        explicitIn && explicitIn !== "<realm>"
          ? explicitIn
          : hasPlaceholderCandidate
            ? null
            : undefined;
      return buildMcpWriteCallFromCliHint({
        explicitTry,
        options,
        inOverride,
        aboutOverride,
      });
    }
    return `mind_show({ ref: ${JSON.stringify(first)} })`;
  }

  if (code === "NOT_LISTABLE") {
    const m = explicitTry?.match(/^meru-mind show\s+(.+)$/);
    const target = m?.[1]?.trim();
    return target
      ? `mind_show({ ref: ${JSON.stringify(unquoteSimplePosixToken(target))} })`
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

  if (explicitTry.startsWith("Rules can only be superseded by rules;")) {
    const runPrefix = "Rules can only be superseded by rules; ask a human to run: ";
    if (explicitTry.startsWith(runPrefix)) {
      const humanCmd = sanitizeRemoteTryHint(
        explicitTry.slice(runPrefix.length).trim(),
      );
      return `Rules can only be superseded by rules and cannot be written over MCP; ask a human to run '${humanCmd}' on CLI`;
    }
    return "Rules can only be superseded by rules and cannot be combined with non-rule predecessors; rules are human-only and cannot be written over MCP";
  }

  if (explicitTry.startsWith("Rules can only supersede other rules;")) {
    return "Rules are human-only and can only supersede other rules; cannot be written over MCP";
  }

  if (explicitTry.startsWith("Thing records cannot be superseded via everyday write;")) {
    const refIds = extractAllCliFlagTokens(explicitTry, "--because");
    return refIds.length > 0
      ? `Thing records cannot be superseded via mind_write; omit supersedes (optionally pass because: ${formatMcpStringArray(refIds)})`
      : "Thing records cannot be superseded via mind_write; omit supersedes";
  }

  if (explicitTry.startsWith("meru-mind tree")) {
    return `mind_tree({ ref: ${JSON.stringify(realmRef)} })`;
  }
  if (explicitTry.startsWith("meru-mind ls")) {
    if (/(?:^|\s)--only\s+objects(?:\s|$)/.test(explicitTry)) {
      const mLs = explicitTry.match(
        /^meru-mind ls\s+('(?:[^']|'\\'')*'|\S+)/,
      );
      const rawTarget = mLs?.[1] ? unquoteSimplePosixToken(mLs[1]) : null;
      const lsRef =
        rawTarget && rawTarget !== "<realm>" && !rawTarget.startsWith("--")
          ? rawTarget
          : realmRef;
      return `mind_ls({ ref: ${JSON.stringify(lsRef)}, only: "objects" })`;
    }
    if (/(?:^|\s)--only\s+files(?:\s|$)/.test(explicitTry)) {
      return `mind_ls({ ref: ${JSON.stringify(realmRef)}, only: "files" })`;
    }
    if (extractCliFlagToken(explicitTry, "--about")) {
      return `mind_ls({ ref: ${JSON.stringify(realmRef)}, about: "service:api" })`;
    }
    return `mind_ls({ ref: ${JSON.stringify(realmRef)} })`;
  }
  if (explicitTry.startsWith("meru-mind show ")) {
    let ref = explicitTry.slice("meru-mind show ".length).trim();
    if (ref.endsWith(" --include-descendant-seabed")) {
      const bareRef = unquoteSimplePosixToken(
        ref.slice(0, -" --include-descendant-seabed".length).trim(),
      );
      return `mind_show({ ref: ${JSON.stringify(bareRef)}, include_descendant_seabed: true })`;
    }
    ref = unquoteSimplePosixToken(ref);
    if (options?.orgPolicy === "tree" && ref === "file:/readme.md" && realmRef !== "/") {
      ref = `file:${realmRef}/readme.md`;
    }
    return `mind_show({ ref: ${JSON.stringify(ref)} })`;
  }
  if (explicitTry.startsWith("meru-mind search")) {
    if (extractCliFlagToken(explicitTry, "--about")) {
      return `mind_search({ query: "keyword", in: ${JSON.stringify(realmRef)}, about: "service:api" })`;
    }
    return `mind_search({ query: "keyword", in: ${JSON.stringify(realmRef)} })`;
  }
  if (
    !explicitTry.startsWith("meru-mind write") &&
    explicitTry.includes(" | ") &&
    explicitTry.includes("meru-mind write")
  ) {
    const segments = explicitTry.split(" | ").map((seg) => {
      const idx = seg.indexOf("meru-mind write");
      if (idx === -1) return seg;
      const prefix = seg.slice(0, idx);
      const cliPart = seg.slice(idx);
      const supVals = extractAllCliFlagTokens(cliPart, "--supersedes");
      const mcpCall = buildMcpWriteCallFromCliHint({
        explicitTry: cliPart,
        options,
        defaultKindWhenEmpty: "finding",
        supersedeFieldOrder: supVals.length > 0,
      });
      return `${prefix}${mcpCall}`;
    });
    return segments.join(" | ");
  }

  if (explicitTry.startsWith("meru-mind write")) {
    const orAboutSuffix = " (or pass --about <kind>:<name>)";
    const hasOrAboutSuffix = explicitTry.endsWith(orAboutSuffix);
    const cliCore = hasOrAboutSuffix
      ? explicitTry.slice(0, -orAboutSuffix.length)
      : explicitTry;
    const supVals = extractAllCliFlagTokens(cliCore, "--supersedes");
    const aboutVals = extractAllCliFlagTokens(cliCore, "--about");
    const aboutOverride =
      code === "NOT_FOUND" && candidates.length > 0 && aboutVals.length <= 1
        ? [candidates[0]!]
        : undefined;
    const call = buildMcpWriteCallFromCliHint({
      explicitTry: cliCore,
      options,
      aboutOverride,
      defaultKindWhenEmpty: "finding",
      supersedeFieldOrder: code === "INVALID_INPUT" && supVals.length > 0,
    });
    return hasOrAboutSuffix
      ? `${call} (or pass about: ["<kind>:<name>"])`
      : call;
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
        : "Rules are human-only and cannot be written over MCP; ask a human to run 'meru-mind rule add' on CLI";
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
    } else if (err.details?.reason === "explicit_realm_required") {
      safeDetails.reason = "explicit_realm_required";
      if (
        typeof err.details.boundRealmPath === "string" &&
        err.details.boundRealmPath.trim().length > 0
      ) {
        safeDetails.boundRealmPath = err.details.boundRealmPath.trim();
      }
      if (Array.isArray(err.details.childRealms)) {
        const safeChildren = err.details.childRealms.filter(
          (c): c is string => typeof c === "string" && c.trim().length > 0,
        );
        if (safeChildren.length > 0) {
          safeDetails.childRealms = safeChildren;
        }
      }
      if (
        typeof err.details.totalChildRealms === "number" &&
        Number.isInteger(err.details.totalChildRealms) &&
        err.details.totalChildRealms >= 0
      ) {
        safeDetails.totalChildRealms = err.details.totalChildRealms;
      }
    } else if (err.details?.reason === "object_exists_in_other_realm") {
      safeDetails.reason = "object_exists_in_other_realm";
      if (typeof err.details.existingObjectId === "string") {
        safeDetails.existingObjectId = err.details.existingObjectId;
      }
      if (
        typeof err.details.existingRealmPath === "string" &&
        err.details.existingRealmPath.trim().length > 0
      ) {
        safeDetails.existingRealmPath = err.details.existingRealmPath.trim();
      }
    } else if (err.details?.reason === "human_decision_protected") {
      safeDetails.reason = "human_decision_protected";
      if (typeof err.details.targetId === "string" && err.details.targetId.trim()) {
        safeDetails.targetId = err.details.targetId.trim();
      }
    } else if (err.details?.reason === "already_superseded") {
      safeDetails.reason = "already_superseded";
      if (
        typeof err.details.currentHeadId === "string" &&
        err.details.currentHeadId.trim()
      ) {
        safeDetails.currentHeadId = err.details.currentHeadId.trim();
      }
    } else if (err.details?.reason === "already_retired") {
      safeDetails.reason = "already_retired";
      if (
        typeof err.details.retiredById === "string" &&
        err.details.retiredById.trim()
      ) {
        safeDetails.retiredById = err.details.retiredById.trim();
      }
    } else if (err.details?.reason === "empty_realm_ref") {
      safeDetails.reason = "empty_realm_ref";
    } else if (
      err.details?.reason === "applies_when_required" ||
      err.details?.reason === "invalid_applies_when" ||
      err.details?.reason === "receipt_anchor_required" ||
      err.details?.reason === "content_hash_mismatch" ||
      err.details?.reason === "supersede_edge_incompatible" ||
      err.details?.reason === "kind_mismatch" ||
      err.details?.reason === "review_stale" ||
      err.details?.reason === "proposal_already_settled" ||
      err.details?.reason === "expected_head_mismatch" ||
      err.details?.reason === "invisible_proposal_binding" ||
      err.details?.reason === "invisible_rule_binding" ||
      err.details?.reason === "invalid_binding_mode" ||
      err.details?.reason === "rule_subtype_mismatch" ||
      err.details?.reason === "rule_preview_required" ||
      err.details?.reason === "rule_admin_required" ||
      err.details?.reason === "cross_realm_verdict_note_forbidden" ||
      err.details?.reason === "cookie_session_restricted" ||
      err.details?.reason === "cookie_fetch_metadata_rejected"
    ) {
      safeDetails.reason = err.details.reason;
    } else if (
      err.code === "NOT_FOUND" &&
      surface !== "mcp" &&
      typeof err.details?.createObjectHint === "string" &&
      err.details.createObjectHint.trim().length > 0
    ) {
      safeDetails.createObjectHint = err.details.createObjectHint.trim();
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
  if (payload.details?.reason === "explicit_realm_required") {
    lines.push("reason: explicit_realm_required");
    if (
      typeof payload.details.boundRealmPath === "string" &&
      payload.details.boundRealmPath.trim().length > 0
    ) {
      lines.push(`boundRealm: ${payload.details.boundRealmPath.trim()}`);
    }
    if (Array.isArray(payload.details.childRealms)) {
      const childPaths = payload.details.childRealms.filter(
        (c): c is string => typeof c === "string" && c.trim().length > 0,
      );
      if (childPaths.length > 0) {
        const total =
          typeof payload.details.totalChildRealms === "number" &&
          Number.isInteger(payload.details.totalChildRealms) &&
          payload.details.totalChildRealms >= childPaths.length
            ? payload.details.totalChildRealms
            : childPaths.length;
        lines.push(`childRealms (${childPaths.length}/${total}): ${childPaths.join(", ")}`);
      }
    }
  } else if (payload.details?.reason === "empty_realm_ref") {
    lines.push("reason: empty_realm_ref");
  } else if (payload.details?.reason === "object_exists_in_other_realm") {
    lines.push("reason: object_exists_in_other_realm");
  } else if (
    payload.details?.reason === "human_decision_protected" ||
    payload.details?.reason === "already_superseded" ||
    payload.details?.reason === "already_retired" ||
    payload.details?.reason === "applies_when_required" ||
    payload.details?.reason === "invalid_applies_when" ||
    payload.details?.reason === "receipt_anchor_required" ||
    payload.details?.reason === "content_hash_mismatch" ||
    payload.details?.reason === "supersede_edge_incompatible" ||
    payload.details?.reason === "kind_mismatch" ||
    payload.details?.reason === "review_stale" ||
    payload.details?.reason === "proposal_already_settled" ||
    payload.details?.reason === "expected_head_mismatch" ||
    payload.details?.reason === "invisible_proposal_binding" ||
    payload.details?.reason === "invisible_rule_binding" ||
    payload.details?.reason === "invalid_binding_mode" ||
    payload.details?.reason === "rule_subtype_mismatch" ||
    payload.details?.reason === "rule_preview_required" ||
    payload.details?.reason === "rule_admin_required" ||
    payload.details?.reason === "cross_realm_verdict_note_forbidden" ||
    payload.details?.reason === "cookie_session_restricted" ||
    payload.details?.reason === "cookie_fetch_metadata_rejected"
  ) {
    lines.push(`reason: ${payload.details.reason}`);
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
  if (
    typeof payload.details?.createObjectHint === "string" &&
    payload.details.createObjectHint.trim().length > 0
  ) {
    lines.push(`create: ${payload.details.createObjectHint.trim()}`);
  }
  return lines.join("\n");
}
