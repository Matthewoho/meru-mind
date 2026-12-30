#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { DatabaseSync } from "node:sqlite";
import { validateGrepPatternInput } from "./engine/grep-regex.js";
import {
  assertStrictAboutResolved,
  assertValidIdempotencyKeyChars,
  assertWriteAccess,
  assertWritePermission,
  buildWriteEcho,
  buildWriteRecordPayload,
  collectDoctorGovernanceContext,
  createAuthToken,
  createBackupBundle,
  createInvite,
  createMindEngine,
  CURRENT_SCHEMA_VERSION,
  discoverProcessDefaultAbout,
  discoverWorkspaceRealmMarker,
  ejectDefaultUiShell,
  exportRecordsAsMarkdown,
  finalizeRedactedAttachments,
  formatChangesMarkdown,
  formatCreateObjectHint,
  formatDoctorMarkdown,
  formatExportMdMarkdown,
  formatGenericMarkdown,
  formatImportDryRunMarkdown,
  formatImportJsonlMarkdown,
  formatImportMdMarkdown,
  formatImportVerifyMarkdown,
  formatLsMarkdown,
  formatRuleApproveMarkdown,
  formatRuleRejectMarkdown,
  formatSearchMarkdown,
  formatShellSafeArg,
  formatShowMarkdown,
  formatSurfaceErrorText,
  formatTokenListMarkdown,
  formatTreeMarkdown,
  formatUpgradeMarkdown,
  formatWhoamiMarkdown,
  isOrgRootHumanAdmin,
  isPrincipalTokenActive,
  isRealmEffectivelyArchived,
  LocalMindSurface,
  LocalSignedAttachmentAdapter,
  lookupSavedCredential,
  MERU_MIND_VERSION,
  migrateV18StoreOffline,
  MindError,
  OPAQUE_OBJECT_NOT_FOUND,
  OPAQUE_REALM_NOT_FOUND,
  validateObjectCreateBaseInputs,
  parseRefSyntax,
  parseStrictAboutEnv,
  resolveAboutRefsForWrite,
  resolveAccessScope,
  resolveDefaultHomeDir,
  resolveEffectiveWriteAbout,
  resolveFileRef,
  resolveRealmByPath,
  resolveUnifiedObjectRead,
  resolveVisibleRealm,
  resolveWriteTargetRealm,
  restoreBackupBundle,
  RULE_SUBTYPE_METHODOLOGY,
  runRealmDoctor,
  runUpgrade,
  saveProfileCredential,
  SqliteDb,
  startMindServer,
  toPublicInvite,
  toPublicToken,
  toSurfaceError,
  tryAcquireStoreWriterLease,
  UNFILED_RECORD_KINDS_SET,
  updateAuthToken,
  verifyBackupBundle,
  writeEverydayConclusion,
  type AccessScope,
  type Actor,
  type ActorKind,
  type ActorRole,
  type ExplicitInRealm,
  type GrepSort,
  type LocalActorRetryFlags,
  type DistillationLayer,
  type ImportMappingConfig,
  type ImportTargetLayer,
  type LsMode,
  type LsOnlyFilter,
  type MindEngine,
  type MountScope,
  type ObjectState,
  type Organization,
  type OrgPolicy,
  type Realm,
  type RecordKind,
  type ReclassifyManifestItem,
  type RuleBindingMode,
  type SeabedKind,
  type SearchSort,
  type Sensitivity,
  type TokenWriteScope,
} from "./index.js";
import { recordRestoreVerificationOnRawDb } from "./adapters/sqlite-db.js";
import {
  formatGrepMarkdown,
  formatObjectCreateMarkdown,
  formatWriteResultMarkdown,
} from "./format/markdown.js";
import {
  assertAllowedEverydayFlags,
  assertAllowedFlags,
  isEverydayVerb,
} from "./cli-flags.js";
import {
  prepareAttachmentOutputPath,
  prepareCliAttachments,
  streamReadableToOutputFile,
  uploadCliAttachmentsLocal,
} from "./cli-attachments.js";
import { runRemoteCliCommand } from "./cli-remote.js";
import { parseOccurredAtFlag } from "./engine/surface-write.js";
import { createVisibilityHelpers } from "./engine/visibility.js";
import { resolvePrivateOriginSessionId } from "./harness-session.js";
import {
  formatChangesSinceError,
  parseStrictInt,
  validateIfRulesChangedDigests,
} from "./query/params.js";
import type { RedactInput } from "./types.js";

// Handle broken stdout pipes cleanly (e.g. `meru-mind tree | head -n 5`)
process.stdout.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EPIPE") {
    process.exit(0);
  }
  throw err;
});

interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean>;
  multiFlags: Record<string, string[]>;
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "help",
  "version",
  "personal",
  "as-human",
  "init-token",
  "include-confidential",
  "demo",
  "fixtures",
  "history",
  "full",
  "force",
  "include-descendant-seabed",
  "no-include-descendant-seabed",
  "no-restore-drive",
  "sync-embeddings",
  "include-secret",
  "objects",
  "no-objects",
  "all",
  "dry-run",
  "check",
  "if-not-exists",
  "relocate",
  "unfiled",
  "mentions",
  "include-imported",
  "declared-none",
  "strict-about",
  "no-strict-about",
  "require-about",
  "no-require-about",
  "no-pulse",
  "pulse",
  "methodology",
  "reclassify",
  "preview",
  "yes",
  "bundle",
  "unarchive",
  "retry-failed",
  "case-sensitive",
  "literal",
  // Legacy boolean flags parsed without swallowing the next token so UNKNOWN_FLAG reports cleanly
  "include-superseded",
  "include-history",
  "focus-boost",
  "dedupe",
]);

const REMOVED_COMMAND_HINTS: Record<string, string> = {
  recall: 'meru-mind search "<query>"',
  cat: "meru-mind show <ref>",
  brief: "meru-mind show <realm>",
  replay: "meru-mind show <entryId> --context 5",
  record: 'meru-mind write --in <realm> --title "<title>" --body "<body>"',
  capture: 'meru-mind raw add --in <realm> --kind message --text "<text>"',
  drive:
    'meru-mind show file:/<realm>/<path>  (or meru-mind file write file:/<realm>/<path> --content "...")',
  mount: "meru-mind realm mount --viewer <realm> --target <realm> --as-human",
  unmount:
    "meru-mind realm unmount --viewer <realm> --target <realm> --as-human",
  thing: "meru-mind show thing:<ref>  (or meru-mind ls thing:<ref>)",
  tag: "meru-mind ls <type>:<name>  (or meru-mind write --about <type>:<name>)",
  "import-md": "meru-mind import md <file-or-dir>",
  "import-jsonl":
    "meru-mind import jsonl <file.jsonl> --map <mapping.json>",
  "import-verify": "meru-mind import verify --source <file|dir>",
  init: "meru-mind admin init",
  "sync-embeddings": "meru-mind admin sync-embeddings",
  rebuild: "meru-mind admin rebuild",
  "export-slice": "meru-mind admin export-slice --out <dir>",
  // Intuitive guesses
  status: "meru-mind whoami",
  inspect: "meru-mind show <ref>",
  log: "meru-mind changes",
  add: 'meru-mind write --in <realm> --title "<title>" --body "<body>"',
  find: 'meru-mind search "<query>"',
  query: 'meru-mind search "<query>"',
  list: "meru-mind ls",
  get: "meru-mind show <ref>",
  read: "meru-mind show <ref>",
  view: "meru-mind show <ref>",
};

function parseArgs(
  argv: string[],
  options?: { tolerant?: boolean },
): ParsedArgs {
  const tolerant = options?.tolerant === true;
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = Object.create(null);
  const multiFlags: Record<string, string[]> = Object.create(null);
  let sawIncludeDescendantSeabed = false;
  let sawNoIncludeDescendantSeabed = false;

  const recordFlag = (key: string, value: string | boolean) => {
    flags[key] = value;
    if (typeof value === "string") {
      const arr = Object.prototype.hasOwnProperty.call(multiFlags, key)
        ? multiFlags[key]!
        : [];
      arr.push(value);
      multiFlags[key] = arr;
    }
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token === "-L") {
      if (i + 1 < argv.length) {
        recordFlag("depth", argv[i + 1]!);
        i += 1;
      } else if (!tolerant) {
        throw new MindError("INVALID_INPUT", "Flag -L requires a value", {
          try: "meru-mind tree / -L 2",
        });
      }
    } else if (token.startsWith("-L=")) {
      recordFlag("depth", token.slice(3));
    } else if (token === "-C") {
      if (i + 1 < argv.length) {
        recordFlag("context", argv[i + 1]!);
        i += 1;
      } else if (!tolerant) {
        throw new MindError("INVALID_INPUT", "Flag -C requires a value", {
          try: 'meru-mind grep "<A|B>" -C 1',
        });
      }
    } else if (token.startsWith("-C=")) {
      recordFlag("context", token.slice(3));
    } else if (/^-C\d+$/.test(token)) {
      recordFlag("context", token.slice(2));
    } else if (token === "-F") {
      recordFlag("literal", true);
    } else if (token === "-s") {
      recordFlag("case-sensitive", true);
    } else if (token === "-h") {
      recordFlag("help", true);
    } else if (token === "-v") {
      recordFlag("version", true);
    } else if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        const key = token.slice(2, eq);
        if (key === "include-descendant-seabed") {
          if (sawNoIncludeDescendantSeabed && !tolerant) {
            throw new MindError(
              "INVALID_INPUT",
              "Cannot combine --include-descendant-seabed and --no-include-descendant-seabed",
            );
          }
          sawIncludeDescendantSeabed = true;
        }
        recordFlag(key, token.slice(eq + 1));
      } else {
        const key = token.slice(2);
        const isBundleValueContext =
          key === "bundle" &&
          positionals[0] === "admin" &&
          (positionals[1] === "restore" || positionals[1] === "restore-verify");
        if (BOOLEAN_FLAGS.has(key) && !isBundleValueContext) {
          if (key === "no-include-descendant-seabed") {
            if (sawIncludeDescendantSeabed && !tolerant) {
              throw new MindError(
                "INVALID_INPUT",
                "Cannot combine --include-descendant-seabed and --no-include-descendant-seabed",
              );
            }
            sawNoIncludeDescendantSeabed = true;
            recordFlag("include-descendant-seabed", false);
            continue;
          }
          if (key === "include-descendant-seabed") {
            if (sawNoIncludeDescendantSeabed && !tolerant) {
              throw new MindError(
                "INVALID_INPUT",
                "Cannot combine --include-descendant-seabed and --no-include-descendant-seabed",
              );
            }
            sawIncludeDescendantSeabed = true;
          }
          recordFlag(key, true);
          continue;
        }
        if (i + 1 < argv.length) {
          recordFlag(key, argv[i + 1]!);
          i += 1;
        } else if (!tolerant) {
          throw new MindError(
            "INVALID_INPUT",
            `Flag --${key} requires a value`,
            { try: "meru-mind --help" },
          );
        }
      }
    } else if (token.startsWith("-") && token.length > 1) {
      if (!tolerant) {
        throw new MindError("UNKNOWN_FLAG", `Unknown short flag "${token}"`, {
          try: "meru-mind --help",
        });
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags, multiFlags };
}

function flagStr(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const val = flags[key];
  return typeof val === "string" ? val : undefined;
}

function requireFlag(
  flags: Record<string, string | boolean>,
  key: string,
  cmdLabel: string,
): string {
  const val = flagStr(flags, key);
  if (!val) {
    throw new MindError(
      "INVALID_INPUT",
      `Missing required flag --${key} for "${cmdLabel}"`,
      { try: `meru-mind ${cmdLabel} --help` },
    );
  }
  return val;
}

function flagBool(
  flags: Record<string, string | boolean>,
  key: string,
): boolean {
  if (!BOOLEAN_FLAGS.has(key)) {
    throw new Error(
      `Internal CLI error: boolean flag "--${key}" is not registered in BOOLEAN_FLAGS`,
    );
  }
  return flags[key] === true || flags[key] === "true";
}

function flagOptBool(
  flags: Record<string, string | boolean>,
  key: string,
): boolean | undefined {
  if (!BOOLEAN_FLAGS.has(key)) {
    throw new Error(
      `Internal CLI error: boolean flag "--${key}" is not registered in BOOLEAN_FLAGS`,
    );
  }
  const val = flags[key];
  if (val === undefined) return undefined;
  if (val === true || val === "true") return true;
  if (val === false || val === "false") return false;
  throw new MindError("INVALID_INPUT", `Flag --${key} expects true or false`);
}

function flagMulti(
  multiFlags: Record<string, string[]>,
  key: string,
): string[] {
  return (multiFlags[key] ?? []).map((s) => s.trim()).filter(Boolean);
}

function parseIntFlag(
  flags: Record<string, string | boolean>,
  key: string,
  options?: { min?: number; max?: number },
): number | undefined {
  const raw = flags[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new MindError(
      "INVALID_INPUT",
      `Flag --${key} must be an integer, got ${String(raw)}`,
    );
  }
  return parseStrictInt(`Flag --${key}`, raw, options);
}

function parseDepthFlag(
  flags: Record<string, string | boolean>,
): number | "all" | undefined {
  const raw = flags["depth"];
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new MindError(
      "INVALID_INPUT",
      'Flag --depth / -L must be a non-negative integer or "all"',
    );
  }
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "all") return "all";
  try {
    return parseStrictInt("Flag --depth / -L", raw, { min: 0 });
  } catch {
    throw new MindError(
      "INVALID_INPUT",
      `Flag --depth / -L must be a non-negative integer or "all", got "${raw}"`,
    );
  }
}

function parseIfRulesChangedFlag(
  flags: Record<string, string | boolean>,
  multiFlags: Record<string, string[]>,
): string[] {
  const hasFlag = "if-rules-changed" in flags;
  const rawMulti = multiFlags["if-rules-changed"];
  if (!hasFlag && (!rawMulti || rawMulti.length === 0)) {
    return [];
  }
  if (hasFlag && typeof flags["if-rules-changed"] === "boolean") {
    throw new MindError(
      "INVALID_INPUT",
      "Flag --if-rules-changed requires a digest value (g1:<12-hex> or g1:<64-hex>)",
      {
        try: "Copy the g1:<12-hex> digest from a guidance footer or the g1:<64-hex> guidanceDigest from write output",
      },
    );
  }
  const raws =
    rawMulti && rawMulti.length > 0
      ? rawMulti.slice()
      : typeof flags["if-rules-changed"] === "string"
        ? [flags["if-rules-changed"]]
        : [];
  if (raws.length === 0) {
    throw new MindError(
      "INVALID_INPUT",
      "Flag --if-rules-changed requires a digest value (g1:<12-hex> or g1:<64-hex>)",
      {
        try: "Copy the g1:<12-hex> digest from a guidance footer or the g1:<64-hex> guidanceDigest from write output",
      },
    );
  }
  return validateIfRulesChangedDigests(raws);
}

function parseChangesSinceFlag(
  flags: Record<string, string | boolean>,
  multiFlags: Record<string, string[]>,
  opts: { inRef?: string; aboutRef?: string },
): number {
  const rawList = multiFlags["since"];
  if (rawList && rawList.length > 1) {
    throw new MindError(
      "INVALID_INPUT",
      `Flag --since cannot be repeated on "changes" (got ${rawList.length} values)`,
      { try: "meru-mind changes --since 0" },
    );
  }
  if ("since" in flags && typeof flags["since"] === "boolean") {
    throw formatChangesSinceError("", {
      inRef: opts.inRef,
      aboutRef: opts.aboutRef,
      surface: "cli",
    });
  }
  const raw =
    rawList && rawList.length === 1 ? rawList[0] : flagStr(flags, "since");
  if (raw === undefined) return 0;
  try {
    return parseStrictInt("since", raw, { min: 0 });
  } catch {
    throw formatChangesSinceError(raw, {
      inRef: opts.inRef,
      aboutRef: opts.aboutRef,
      surface: "cli",
    });
  }
}

function parseSearchSortFlag(
  flags: Record<string, string | boolean>,
  multiFlags: Record<string, string[]>,
): SearchSort | undefined {
  const rawList = multiFlags["sort"];
  if (rawList && rawList.length > 1) {
    throw new MindError(
      "INVALID_INPUT",
      `Flag --sort cannot be repeated on "search" (got ${rawList.length} values)`,
      { try: 'meru-mind search "<query>" --sort recent' },
    );
  }
  if ("sort" in flags && typeof flags["sort"] === "boolean") {
    throw new MindError(
      "INVALID_INPUT",
      'Flag --sort requires a value ("relevance" or "recent")',
      { try: 'meru-mind search "<query>" --sort recent' },
    );
  }
  const raw =
    rawList && rawList.length === 1 ? rawList[0] : flagStr(flags, "sort");
  if (raw === undefined) return undefined;
  if (raw === "relevance" || raw === "recent") return raw;
  throw new MindError(
    "INVALID_INPUT",
    `Invalid --sort value "${raw}". Allowed values: relevance, recent`,
    { try: 'meru-mind search "<query>" --sort recent' },
  );
}

function parseGrepSortFlag(
  flags: Record<string, string | boolean>,
  multiFlags: Record<string, string[]>,
): GrepSort | undefined {
  const rawList = multiFlags["sort"];
  if (rawList && rawList.length > 1) {
    throw new MindError(
      "INVALID_INPUT",
      `Flag --sort cannot be repeated on "grep" (got ${rawList.length} values)`,
      { try: 'meru-mind grep "<A|B>" --sort recent' },
    );
  }
  if ("sort" in flags && typeof flags["sort"] === "boolean") {
    throw new MindError(
      "INVALID_INPUT",
      'Flag --sort requires a value ("relevance" or "recent")',
      { try: 'meru-mind grep "<A|B>" --sort recent' },
    );
  }
  const raw =
    rawList && rawList.length === 1 ? rawList[0] : flagStr(flags, "sort");
  if (raw === undefined) return undefined;
  if (raw === "relevance" || raw === "recent") return raw;
  throw new MindError(
    "INVALID_INPUT",
    `Invalid --sort value "${raw}". Allowed values: relevance, recent`,
    { try: 'meru-mind grep "<A|B>" --sort recent' },
  );
}

function parseCsvFlag(
  flags: Record<string, string | boolean>,
  key: string,
): string[] {
  const raw = flagStr(flags, key);
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function loadMappingFile(mapPath: string): ImportMappingConfig {
  if (!fs.existsSync(mapPath)) {
    throw new MindError("NOT_FOUND", `Mapping JSON file not found: ${mapPath}`);
  }
  try {
    return JSON.parse(fs.readFileSync(mapPath, "utf8")) as ImportMappingConfig;
  } catch (err) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid mapping JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ---- Two-Level --help (Top-level <= 30 lines; Per-command detailed help) ----

const TOP_LEVEL_HELP = `meru-mind — Scoped memory & ledger CLI (7 everyday verbs + typed refs)

START HERE:
  meru-mind whoami                     Show org, actor, bound realm, counts & next step
  meru-mind tree /                     Browse visible realms & objects (-L 1 default)
  meru-mind ls <ref>                   List a realm or entries about an object
  meru-mind show <ref>                 Inspect a realm, object, entry, or attachment
  meru-mind search "<words>"           Ranked full-text (+ optional local vector) search

REFS (any ref printed in output can be pasted back as input):
  /path | @mounted/<alias>             Realm (e.g. /, /ops/cicd, @mounted/shared)
  <kind>:<name> | /<realm>/<k>:<n>     Object (e.g. service:api, /ops/service:api)
  rec_... | sea_...                    Entry ID
  att_...                              Immutable entry attachment

READ [read]:
  whoami | tree [ref] | ls [ref] | show <ref> | search <query> | grep <regex> | changes

RECORD [write]:
  write [--in <realm>] --title T --body B [--kind finding|receipt|decision|proposal|claim|verdict]
        [--when <cond>] [--about <obj>]... [--supersedes|--retires <id>]... [--because <ref>]... [--attach <path> --attach-caption <text>]...
        [--occurred-at <iso|none>] [--sensitivity public|internal|confidential|secret]

MANAGE [write / human] (experimental: file, raw, settle):
  realm | entry | object | file | rule | raw | redact | settle | import | serve | ui | token | work | org | admin | upgrade

OUTPUT:
  Markdown capped with next-page --cursor; pass --json for JSON; errors include try:.

HELP:  meru-mind <command> --help
`;

const COMMAND_HELP: Record<string, string> = {
  whoami: `Risk: read
When to use: Check bound org, actor, realm visibility, visible corpus counts, latestSeq, and next step.
Usage: meru-mind whoami [--json] [--org <orgId>]
Flags:
  --json     Output JSON
  --org      Explicit organization ID
Examples:
  meru-mind whoami
  MERU_MIND_VIEWER_REALM_ID=/eng/api meru-mind whoami --json
`,
  tree: `Risk: read
When to use: Discover visible realms, mounted realms (@mounted/<alias>), objects, and counts.
Usage: meru-mind tree [ref] [-L|--depth <n|all>] [--objects|--no-objects] [--all] [--limit <n>]
Flags:
  -L, --depth <n|all>    Expansion depth (default: 1; 0 = target only; all = unlimited)
  --objects/--no-objects Include object hierarchy (default: true)
  --all                  Include archived realms (default: hidden with count footer)
  --limit <n>            Max Markdown output lines (default: 60)
Examples:
  meru-mind tree /
  meru-mind tree /ops -L 2 --no-objects
`,
  ls: `Risk: read
When to use: List sub-realms, objects, entries, and files in a realm, or all entries about an object.
Usage: meru-mind ls [ref] [--only realms|objects|entries|files] [--unfiled [--include-imported | --declared-none] | --mentions] [--kind <k1,k2>] [--about <obj>] [--since <iso>] [--until <iso>] [--history] [--include-descendant-seabed] [--limit <n>] [--cursor <c>] [--if-rules-changed <digest>]...
Flags:
  --only <type>          Filter output to realms, objects, entries, or files (legacy Drive files)
  --unfiled              List active non-rule/thing records in a realm with no visible object link or matching tag (excludes imported & --about none by default)
  --include-imported     With --unfiled, include imported records (source_ref IS NOT NULL)
  --declared-none        With --unfiled, list records explicitly declared no-object (--about none / --to none)
  --mentions             List recent (90d) unfiled visible records mentioning an object's aliases
  --kind <k1,k2>         Comma-separated record/raw kinds
  --about <objRef>       Filter realm entries by unified object ref (<kind>:<name>)
  --since / --until      ISO timestamps filtering occurred_at (excludes undated; date-only YYYY-MM-DD is UTC midnight; forbidden with --mentions)
  --history              Include superseded entries
  --limit <n>            Page size (default: 20, max: 200)
  --cursor <c>           Pagination cursor from previous page
  --if-rules-changed <d> Repeatable digest (g1:<12|64-hex>, max 8); folds unchanged [rule] lines in CLI Markdown (methodologies always shown)
Examples:
  meru-mind ls /ops --only entries
  meru-mind ls /ops --unfiled
  meru-mind ls service:payment-api --mentions
  meru-mind ls /ops/service:api --history
`,
  show: `Risk: read
When to use: Inspect any ref verbatim: /realm (brief), kind:name (object brief; inherited wall rules as 1-line summaries, object/--with rules with full body), rec_/sea_ (entry), att_ (metadata and caption; --out saves bytes), or legacy file:/realm/path. Exact sea_/att_ IDs open authorized descendant seabed by default (--no-include-descendant-seabed opts out); show <realm> and show <object> exclude descendant seabed by default.
Usage: meru-mind show <ref> [--with <objRef>]... [--around "<words>"] [--cursor <cursor>] [--chars <N>] [--full] [--history] [--context <N>] [--out <path> [--force]] [--include-descendant-seabed|--no-include-descendant-seabed] [--if-rules-changed <digest>]...
Flags:
  --with <objRef>        Repeatable object ref to merge rules with (max 10; object refs only)
  --chars <N>            Character window size (default: 3500, max: 200000)
  --around "<words>"     Center window around matching query words
  --cursor <cursor>      Pagination cursor from previous window footer
  --full                 Show full content without window truncation
  --history              Include supersede DAG history (on record entries)
  --context <N>          Include ±N timeline replay window (integer >= 0)
  --out <path>           Download att_<id> bytes to a local file (refuses overwrite unless --force)
  --force                Allow --out to overwrite an existing file
  --include-descendant-seabed / --no-include-descendant-seabed
                         Exact sea_/att_ IDs open authorized descendant seabed by default (pass --no-include-descendant-seabed or =false to exclude); realm/object/rec_ exclude descendant seabed by default
  --if-rules-changed <d> Repeatable digest (g1:<12|64-hex>, max 8); folds unchanged primary [rule] lines in CLI Markdown on entry reads (hit-object rules & methodologies always shown; show <realm|object> ignores it)
Examples:
  meru-mind show /ops/cicd
  meru-mind show service:payment-api --with service:auth
  meru-mind show rec_0123456789abcdef --chars 1200 --history --context 5
  meru-mind show att_0123456789abcdef --out ./artifact.png
  meru-mind show file:/ops/cicd/sop.md
`,
  search: `Risk: read
When to use: Ranked full-text (CJK-bigram FTS5) + optional local vector hybrid search (lexical-only unless an embedding endpoint such as local llama-server is configured). Includes attachment filenames/captions plus indexed .md/.txt bodies, conclusions, receipts, and non-archived authorized descendant seabed. Bridges visible object aliases (aliasHints) and reports factual matchedTerms (docCount) + absentTerms. The footer digest reflects primary-scope binding rules (stable across hit lists for --if-rules-changed <digest>).
Usage: meru-mind search <query> [--in <realm>] [--about <obj>] [--kind <k1,k2>] [--since <iso>] [--until <iso>] [--sort relevance|recent] [--history] [--include-descendant-seabed|--no-include-descendant-seabed] [--limit <n>] [--cursor <c>] [--if-rules-changed <digest>]...
Flags:
  --in <realm>           Narrow search to visible realm subtree (tree: scope(in) ∩ scope(bound))
  --about <objRef>       Restrict to entries linked/tagged to unified object ref
  --kind <k1,k2>         Filter by record/raw kinds (e.g. decision,finding,receipt,proposal)
  --since / --until      Filter by declared occurred_at ISO range (excludes undated; date-only YYYY-MM-DD is UTC midnight 00:00:00Z)
  --sort <mode>          relevance (default, FTS5 + optional local vector hybrid) | recent (newest verified lexical matches by occurred_at/created_at)
  --history              Include superseded & retired entries
  --limit <n>            Page size (default: 10, max: 200; ranks 1–5 include snippets, ranks 6+ show compact 1-line metadata)
  --cursor <c>           Pagination cursor
  --if-rules-changed <d> Repeatable digest (g1:<12|64-hex>, max 8); folds unchanged primary [rule] lines in CLI Markdown (hit-object rules & methodologies always shown)
Examples:
  meru-mind search "deployment rollback"
  meru-mind search "latency" --in /ops --about service:api --sort recent --limit 5
`,
  grep: `Risk: read
When to use: Linear-time restricted RE2 regex grep (default) or fixed-string grep (-F/--literal) across visible active records, seabed, and indexed .md/.txt attachment text (case-insensitive by default; pass --history for superseded/retired). Does not expand aliases automatically, but prints a non-expanding visible object alias tip (aliasHints) when a provable literal matches an object alias.
Usage: meru-mind grep <pattern> [--in <realm>] [--about <obj>] [--kind <k1,k2>] [--since <iso>] [--until <iso>] [--sort relevance|recent] [--history] [--include-descendant-seabed|--no-include-descendant-seabed] [--literal|-F] [--case-sensitive|-s] [--context|-C <0..2>] [--limit <n>] [--cursor <c>] [--if-rules-changed <digest>]... [--json]
Pattern syntax:
  foo.*(bar|baz)         Default restricted RE2 regex (linear-time; invalid/too-broad regex returns INVALID_INPUT; \\| matches a literal pipe)
  (?i) / (?-i)           Optional leading inline case flag only (conflicts with explicit -s/--case-sensitive)
  \\b and \\B use ASCII word boundaries. For Chinese text, search without \\b.
  -F, --literal          Treat entire pattern as a single fixed string (disables regex & | alternation)
Flags:
  -F, --literal          Match pattern as fixed text (no regex)
  -s, --case-sensitive   Case-sensitive matching (default: case-insensitive)
  -C, --context <0..2>   Context lines before/after each matching line (0..2, default: 0)
  --in <realm>           Narrow grep to visible realm subtree
  --about <objRef>       Restrict to entries linked/tagged to unified object ref
  --kind <k1,k2>         Filter by record/raw kinds (e.g. decision,finding,receipt,proposal)
  --since / --until      Filter by declared occurred_at ISO range
  --sort <mode>          relevance (default) | recent (newest occurred_at/created_at)
  --history              Include superseded & retired entries
  --include-descendant-seabed  Include/exclude authorized descendant seabed (pass --no-include-descendant-seabed or =false to exclude)
  --limit <n>            Page size (default: 20, max: 200)
  --cursor <c>           Pagination cursor (g2:...)
  --if-rules-changed <d> Repeatable digest (g1:<12|64-hex>, max 8); folds unchanged primary [rule] lines in CLI Markdown (hit-object rules & methodologies always shown)
  --json                 Output JSON
Examples:
  meru-mind grep "foo.*(bar|baz)" --in /ops -C 1
  meru-mind grep "a|b" -F -s --sort recent --limit 10
`,
  changes: `Risk: read
When to use: Poll incremental visible change log entries after a monotonic change-log integer sequence number. For ISO timestamp filtering over occurred_at, use 'ls --since <iso>' or 'search "<query>" --since <iso>'.
Usage: meru-mind changes [--since <seq>] [--generation <n>] [--in <realm>] [--about <objRef>] [--limit <n>] [--wait <sec>] [--include-descendant-seabed]
Flags:
  --since <seq>          Monotonic change-log integer seq > value (default: 0; NOT an ISO timestamp — use ls --since <iso> or search "<query>" --since <iso> for occurred_at)
  --generation <n>       Expected change-log generation (returns resetRequired if mismatched)
  --in <realm>           SQL-pushed realm subtree filter
  --about <objRef>       SQL-pushed unified object filter (catches link/unlink & card_object)
  --limit <n>            Max entries per page (default: 50, max: 500)
  --wait <sec>           Optional long-poll wait in seconds (0..25; remote server mode only)
Examples:
  meru-mind changes --since 0
  meru-mind changes --since 42 --generation 1 --in /ops --about service:api --limit 20
`,
  write: `Risk: write
When to use: Record a conclusion (finding, receipt, decision, proposal, claim, verdict). Rules require 'meru-mind rule add --as-human'.
Kind consequences:
  decision  — requires --when "<condition>"; enters Brief Active Decisions; steers later work
  finding   — default; reusable fact/observation; enters Brief Recent Findings
  receipt   — requires --because or --about; execution/release/check receipt; omitted from Brief Decisions/Findings
  proposal  — undecided plan; awaits decision/finding closure or human 'rule approve'
Usage: meru-mind write [--in <realm>] --title <T> --body <B> [--kind <k>] [--when <condition>] [--about <obj>]... [--strict-about] [--supersedes <id>]... [--retires <id>]... [--because <ref>]... [--attach <path> --attach-caption <text>]... [--occurred-at <iso|none>] [--sensitivity <level>] [--idempotency-key <key>] [--if-rules-changed <digest>]...
Routing (when --in is omitted): bound realm / .meru-mind-realm -> unanimous --about owner -> /inbox (open mode).
Flags:
  --in <realm>           Optional target writable realm (/path or realm_...); auto-routed if omitted
  --title <text>         Short conclusion title [required]
  --body <text>          Conclusion details [required]
  --kind <kind>          finding (default; fact/observation) | receipt (anchored run/check) | decision (standing choice; requires --when) | proposal | claim | verdict (rule forbidden)
  --when <text>          Required for --kind decision (alias: --from-now-on): when future work should follow this choice (1–160 chars, single line)
  --about <objRef|none>  Repeatable unified object ref (<kind>:<name>, /<realm>/<k>:<n>, obj_...); 'none' opts out of MERU_MIND_DEFAULT_ABOUT / .meru-mind-about
  --strict-about         Reject unresolved or ambiguous --about refs before routing (zero side effects; also enabled via MERU_MIND_STRICT_ABOUT=1)
  --supersedes <entryId> Repeatable active record ID(s) to supersede atomically when a new answer replaces the old
  --retires <entryId>    Repeatable active record ID(s) to retire atomically without replacement (e.g. ended choice or wrong-kind cleanup)
  --because <ref>        Repeatable evidence/entry reference IDs (required on --kind receipt unless --about is set)
  --attach <path>        Repeatable local file to attach (must pair 1:1 with --attach-caption; max 10). Binds to the new entry at write time.
  --attach-caption <txt> Required searchable caption for the paired --attach file (1–20,000 chars)
  --occurred-at <iso|none> Declared ISO timestamp or 'none' for undated (default: now)
  --sensitivity <level>  public|internal|confidential|secret (default: internal; secret rejects --attach)
  --idempotency-key <k>  Explicit idempotency key (default: auto-idempotent per 1-minute UTC bucket;
                         retries straddling a :59/:00 minute boundary create a second entry unless
                         explicit --occurred-at or --idempotency-key is supplied)
  --if-rules-changed <d> Repeatable digest (g1:<12|64-hex>, max 8); folds unchanged [rule] lines in CLI Markdown (methodologies always shown)
Examples:
  meru-mind write --in /ops --kind decision --when "Configuring SQLite storage for single-writer services" --about service:api --title "Adopt SQLite WAL" --body 'Alex approved "WAL only with a single writer" (review #42).'
  meru-mind write --in /ops --kind finding --about service:api --because rec_PLAN --title "WAL enabled and verified" --body "PRAGMA journal_mode returned wal; single writer confirmed." --attach ./check.txt --attach-caption "WAL verification output"
  meru-mind write --in /ops --kind receipt --about service:api --because rec_PLAN --title "WAL check passed" --body "All 42 checks passed on canary."
  meru-mind write --in /ops --kind finding --about service:api --retires rec_OLD --title "Retire legacy polling mode" --body "Legacy worker removed; decision rec_OLD no longer applies."
  # Replace rec_PLAN / rec_OLD above with real rec_... IDs; omit --in to auto-route.
`,
  realm: `Risk: high-risk-write (all realm mutations require --as-human in both open and tree orgs)
When to use: Create, scope, archive/unarchive, list, or mount realms (slug is immutable; name & scope are mutable).
Usage:
  meru-mind realm create [--org <orgId>] --parent <realm> --slug <slug> --name <name> --scope <scope> --as-human
  meru-mind realm set <realmRef> [--name <name>] [--scope <scope>] --as-human
  meru-mind realm archive <realmRef> --as-human
  meru-mind realm unarchive <realmRef> --as-human
  meru-mind realm list [--all] [--limit <n>]
  meru-mind realm mount --viewer <realm> --target <realm> [--scope all|ledger|drive] --as-human
  meru-mind realm unmount --viewer <realm> --target <realm> --as-human
Examples:
  meru-mind realm create --parent / --slug ops --name "Operations" --scope "Include: releases, alerts. Exclude: product specs." --as-human
  meru-mind realm set /ops --scope "Include: prod deploys, rollbacks. Exclude: CI flakes." --as-human
  meru-mind realm archive /old-project --as-human
`,
  entry: `Risk: high-risk-write (requires --as-human)
When to use: Move misplaced ledger/raw entries (e.g. triaging /inbox or evacuating an archived realm) in-place without breaking history.
Usage:
  meru-mind entry move <entryId>... --to <realmRef> [--from <realmRef>] [--ids-file <path|->] [--dry-run] [--org <orgId>] --as-human
Examples:
  meru-mind entry move rec_0123456789abcdef --to /ops --as-human
  meru-mind entry move --ids-file ids.txt --from / --to /ops --dry-run --as-human
`,
  object: `Risk: write (object delete & object set --scope are human-only)
When to use: Create, reparent, delete, link, unlink, set lifecycle state or scope, or manage aliases on structured objects (kind "file" is reserved).
Usage:
  meru-mind object create --in <realm> --kind <kind> --name <name> [--parent <objRef>] [--alias <name>]... [--if-not-exists]  (--in optional only on leaf realms)
  meru-mind object move <objRef> --parent <parentObjRef|none>
  meru-mind object delete <objRef> [--as-human]
  meru-mind object link <entryId> (<objRef> | --to <objRef|none>)
  meru-mind object unlink <entryId> (<objRef> | --from <objRef>)
  meru-mind object set <objRef> --state inactive --label <slug> [--since YYYY-MM-DD] [--because <rec_id>]
  meru-mind object set <objRef> --state active
  meru-mind object set <objRef> --scope "<single-line scope, or empty string to clear>" --as-human
  meru-mind object alias <objRef> [--add <text>]... [--remove <text>]...
  List objects: meru-mind ls <realm> --only objects
Examples:
  meru-mind object create --in /ops --kind service --name payment-api --alias "Payment API" --if-not-exists
  meru-mind object set service:payment-api --scope "Billing & payment webhook gateway" --as-human
  meru-mind object set service:payment-api --state inactive --label deprecated --since 2026-10-26 --because rec_0123456789abcdef
  meru-mind object alias service:payment-api --add "Payment API"
`,
  file: `Risk: write [experimental]
When to use: Write a versioned file to a MindRealm shared drive (experimental; use 'meru-mind show file:...' to read).
Usage:
  meru-mind file write <file:/realm/relPath> (--content <text> | --file <localPath>) [--expected-version <n>] [--message <msg>]
Examples:
  meru-mind file write file:/ops/sop.md --content "# SOP" --message "Initial draft"
  meru-mind file write file:/ops/sop.md --file ./sop.md --expected-version 1
`,
  rule: `Risk: high-risk-write (human-only; --as-human required in local mode)
When to use: Add a binding rule or methodology, or approve/reject a proposal into a rule atomically.
Usage:
  meru-mind rule add --in <realm> --title <T> --body <B> [--methodology] [--reclassify] [--binding-mode <preserve|realm|explicit>] [--about <obj>]... [--supersedes <id>]... [--because <ref>]... [--occurred-at <iso|none>] [--sensitivity <level>] --as-human
  meru-mind rule approve <proposal_id> [--methodology] [--in <realm>] [--binding-mode <preserve|realm|explicit>] [--about <obj>]... [--supersedes <rule_id>]... [--title <T>] [--body <B>] [--verdict-body|--note <text>] [--sensitivity <level>] [--reclassify] [--sha <hex>] [--expect-head <none|rec_id>] [--preview] [--yes] --as-human
  meru-mind rule reject <proposal_id> --reason <text> --as-human
Examples:
  meru-mind rule add --in / --title "Require CI" --body "All merges must pass CI." --as-human
  meru-mind rule add --in / --methodology --title "When debugging -> four-step method" --body "## 何时用\n...\n## 步骤\n...\n## 完成定义\n...\n## 受控入口\n..." --as-human
  meru-mind rule approve rec_P --preview --as-human
  meru-mind rule approve rec_P --sha <12+hex> --as-human
  meru-mind rule reject rec_P --reason "Duplicate of existing rule" --as-human
`,
  raw: `Risk: write [experimental]
When to use: Append immutable raw seabed entries (messages, artifacts, evidence, signals) from scripts/collectors (experimental).
Usage:
  meru-mind raw add --in <realm> --kind <message|artifact|evidence|signal> --text <T> [--topic <id>] [--attach <path> --attach-caption <text>]... [--file <localPath> (legacy)] [--source-ref <ref>] [--about <obj>]... [--strict-about] [--occurred-at <iso|none>] [--sensitivity <level>] [--idempotency-key <key>]
Examples:
  meru-mind raw add --in /ops --kind message --text "Deploy started"
  meru-mind raw add --in /ops --kind evidence --text "Benchmark log" --about service:api
  meru-mind raw add --in /ops --kind artifact --text "Release screenshot" --attach ./shot.png --attach-caption "Canary dashboard screenshot"
`,
  redact: `Risk: high-risk-write (human-only; --as-human required; irreversible byte purge)
When to use: Permanently withdraw a record or seabed entry, purge indexes/blobs, and block exact re-ingestion.
Usage:
  meru-mind redact <entryId> [--reason <text>] --as-human
Examples:
  meru-mind redact rec_0123456789abcdef --reason "secret leaked" --as-human
`,
  settle: `Risk: write [experimental]
When to use: Create a deterministic distillation slice, realm card, or object narrative card (card_object).
Usage:
  meru-mind settle --layer card_object --about <objRef> [--narrative <text>]
  meru-mind settle --in <realm> --layer <layer> --period <key> [--narrative <text>] [--sources <a,b>]
Examples:
  meru-mind settle --layer card_object --about service:api --narrative "Summary of API decisions"
  meru-mind settle --in /ops --layer card_realm --period 2026-11-22
`,
  import: `Risk: write
When to use: Import Markdown or JSONL corpora (local or remote HTTP) and independently verify DB content hashes against sources.
Usage:
  meru-mind import md <file-or-dir> [--in <realm>] [--target record|seabed] [--map <mapping.json>] [--base-dir <dir>] [--source-ref <ref>] [--kind <kind>] [--sensitivity <level>] [--about <obj>]... [--exclude <glob>]... [--relocate] [--include-secret] [--sync-embeddings] [--dry-run] [--as-human]
  meru-mind import jsonl <file.jsonl> --map <mapping.json> [--in <realm>] [--target record|seabed] [--relocate] [--sync-embeddings] [--dry-run] [--as-human]
  meru-mind import verify --source <file|dir> [--in <realm>] [--target record|seabed] [--map <mapping.json>] [--base-dir <dir>] [--exclude <glob>]... [--check-realm <realm>]... [--allow-skips <n>]
Examples:
  meru-mind import md ./notes --in /ops
  meru-mind import md ./notes --in /ops --target seabed --dry-run
  meru-mind import verify --source ./notes --in /ops --check-realm /ops
`,
  org: `Risk: high-risk-write (set-policy requires --as-human)
When to use: List organizations, create a new organization, or switch policy between open and tree.
Usage:
  meru-mind org list
  meru-mind org create --name <name> [--personal] [--policy open|tree]
  meru-mind org set-policy --org <orgId> --policy open|tree --as-human
Examples:
  meru-mind org list
  meru-mind org set-policy --org org_123 --policy tree --as-human
`,
  admin: `Risk: high-risk-write
When to use: Initialize a store, take atomic backups (SQLite or 4-surface bundle-v1), restore/verify bundles, sync pending embeddings, rebuild derived indexes/drive, or export a read-only slice.
Usage:
  meru-mind admin init [--org <name>] [--personal] [--policy open|tree]
  meru-mind admin doctor
  meru-mind admin backup --out <file.sqlite|dir.mmb> [--bundle]
  meru-mind admin restore --bundle <dir.mmb> --into <empty-dir>
  meru-mind admin restore-verify --bundle <dir.mmb>
  meru-mind admin migrate --home <v18-dir> --into <new-v19-dir>
  meru-mind admin sync-embeddings [--batch-size <n>] [--max-items <n>] [--retry-failed]
  meru-mind admin rebuild [--no-restore-drive]
  meru-mind admin export-slice [--in <realm>] --out <dir>
  meru-mind admin export-md <out-dir> [--in <realm>] [--include-confidential] [--dry-run]
  meru-mind admin archive-seabed [--unarchive] [--source-ref-prefix <p>] [--source-ref-pattern <p>] [--id <sea_id>]... [--kind <k>] [--in <realm>] [--created-before <iso>] [--occurred-before <iso>] [--reason <r>] [--dry-run] --as-human
  meru-mind admin reclassify --manifest <file.jsonl> [--undo-out <file.jsonl>] [--dry-run] --as-human
Examples:
  meru-mind admin init --org "Acme" --policy open
  meru-mind admin backup --out ./backups/mind-snapshot.mmb --bundle
  meru-mind admin restore-verify --bundle ./backups/mind-snapshot.mmb
`,
  serve: `Risk: write (starts single-writer HTTP + WebSocket + Streamable HTTP MCP + Web Governance UI server)
When to use: Serve one organization over HTTP (/v1/*), Pump WS (/v1/ws), Streamable HTTP MCP (/mcp), and the composable Web UI (/).
Usage:
  meru-mind serve [--host 127.0.0.1] [--port 3800] [--org <orgId>] [--init-token] [--demo [--fixtures]] [--web-dir <dir>] [--origin <origin>]
Flags:
  --host <addr>      Bind address (default: MERU_MIND_HOST or 127.0.0.1)
  --port <port>      Listen port (default: MERU_MIND_PORT or 3800)
  --init-token       If no active tokens exist, mint and print one bootstrap human admin token once
  --demo             Seed isolated Northstar showcase demo (uses temp dir if --home / MERU_MIND_HOME unset)
  --fixtures         With --demo, also overlay adversarial UI fixtures (12 rules + sentinel, XSS probe, redacted tombstone, unknown extKind)
  --web-dir <dir>    Serve custom UI bundle on loopback hosts only (/_meru/* and /v1/* stay reserved)
  --origin <origin>  Explicit WebSocket Origin allowlist (repeatable)
Examples:
  meru-mind serve --demo
  meru-mind serve --demo --fixtures --host 127.0.0.1 --port 3800 --web-dir ./my-ui
`,
  ui: `Risk: read / write (CLI helper for browser login codes and ejecting the official shell)
When to use: Mint a 60-second single-use browser login URL or eject the built-in official shell for custom UI authoring.
Usage:
  meru-mind ui login --url <serverUrl> --token <humanToken>
  meru-mind ui eject <targetDir>
Examples:
  MERU_MIND_URL=http://127.0.0.1:3800 MERU_MIND_TOKEN=mm_live_... meru-mind ui login
  meru-mind ui eject ./my-custom-ui
`,
  token: `Risk: high-risk-write (human-only)
When to use: Issue, list, update policy flags, or revoke hashed authentication tokens for meru-mind serve.
Usage:
  meru-mind token create --actor-id <id> --kind human|agent [--role member|admin] [--in <realm>] [--write-scope self|subtree] [--no-pulse] [--strict-about] [--require-about] [--family <model>] [--label <text>] [--as-human]
  meru-mind token list [--all] [--as-human]
  meru-mind token update <tokenId> [--strict-about | --no-strict-about] [--require-about | --no-require-about] [--no-pulse | --pulse] [--as-human]
  meru-mind token revoke <tokenId> [--as-human]
Flags:
  --no-pulse       Suppress all MindPulse observation and reject POST /v1/pulse (for probes/monitors)
  --strict-about   Reject unresolved or ambiguous --about references on write (floor; client cannot disable)
  --require-about  Require an explicit --about declaration (or --about none) on everyday record writes
Examples:
  meru-mind token create --actor-id claude-ci --kind agent --in /ops --write-scope subtree --strict-about --as-human
  meru-mind token update tok_0123456789abcdef --strict-about --require-about --as-human
  meru-mind token list --as-human
`,
  login: `Risk: write (authenticates CLI/SSH machine via self-issued OIDC device-code flow; saves 0600 credentials)
When to use: Sign in to an OIDC-enabled meru-mind serve instance without copying tokens manually (works over SSH/headless).
Usage:
  meru-mind login --url <serverUrl> [--kind human|agent] [--label <name>] [--timeout <seconds>]
Examples:
  meru-mind login --url https://mind.example.com
  meru-mind login --url https://mind.example.com --kind agent --label claude-code
`,
  invite: `Risk: high-risk-write (human-admin-only)
When to use: Create, list, or revoke single-use OIDC onboarding invite codes bound to an actorId.
Usage:
  meru-mind invite create --actor-id <id> [--kind human|agent] [--role member|admin] [--in <realm>] [--ttl-hours <n>] [--as-human]
  meru-mind invite list [--as-human]
  meru-mind invite revoke <inviteId> [--as-human]
Examples:
  meru-mind invite create --actor-id alice --kind human --as-human
  MERU_MIND_URL=https://mind.example.com MERU_MIND_TOKEN=<admin-token> meru-mind invite create --actor-id alice --role member
`,
  actor: `Risk: high-risk-write (human-admin-only)
When to use: List actors & OIDC identities, change actor roles (admin|member), or immediately disable/enable an actor.
Usage:
  meru-mind actor list [--as-human]
  meru-mind actor set-role <actorId> --role admin|member [--as-human]
  meru-mind actor disable <actorId> [--reason <text>] [--as-human]
  meru-mind actor enable <actorId> [--as-human]
Examples:
  meru-mind actor set-role alice --role admin --as-human
  meru-mind actor disable alice --reason "offboarded" --as-human
`,
  work: `Risk: read (list/ready/resolve) / high-risk-write (bind/unbind, human-only)
When to use: Bind a realm to an external WorkProvider SSOT (linear or github) using env-var token refs only, or query live ready/resolved items without duplicating task tables in mind-core.
Usage:
  meru-mind work bind --in <realm> --provider linear|github [--config '<json>'] [--team <key>] [--project <slug>] [--repo <owner/name>] [--token-env <VAR>] [--as-human]
  meru-mind work unbind --in <realm> [--as-human]
  meru-mind work list
  meru-mind work ready [--in <realm>] [--limit <n>] [--cursor <c>]
  meru-mind work resolve <itemRef...> [--in <realm>]
Examples:
  meru-mind work bind --in /ops --provider linear --team OPS --token-env LINEAR_API_KEY --as-human
  meru-mind work bind --in /eng --provider github --repo acme/api --token-env GITHUB_TOKEN --as-human
  meru-mind work ready --in /ops
  meru-mind work resolve OPS-42 --in /ops
`,
  upgrade: `Risk: read (--check) / local-git-update (git checkout only; refuses self-upgrade inside containers)
When to use: Check for new Meru Mind releases (CLI and optional remote server /v1/health) and safely upgrade local git installs (containers print host docker compose pull steps).
Usage:
  meru-mind upgrade [--check] [--url <serverUrl>] [--json]
  meru-mind update [--check] [--url <serverUrl>] [--json]
Flags:
  --check            Check latest release and print recommended upgrade commands without modifying anything
  --url <serverUrl>  Also query <serverUrl>/v1/health to compare remote server version side-by-side
  --json             Output structured JSON result
Examples:
  meru-mind upgrade --check
  meru-mind upgrade --check --url https://mind.example.com --json
  meru-mind upgrade
`,
  update: `Alias for "meru-mind upgrade".
Usage:
  meru-mind update [--check] [--url <serverUrl>] [--json]
See: meru-mind upgrade --help
`,
};

function printHelp(cmd?: string): void {
  if (cmd && cmd in COMMAND_HELP) {
    process.stdout.write(COMMAND_HELP[cmd]!);
    return;
  }
  process.stdout.write(TOP_LEVEL_HELP);
}

// ---- Session & Identity Resolution ----

function resolveAdminOrgId(
  engine: MindEngine,
  orgIdFlag?: string,
): string {
  const explicit = orgIdFlag?.trim() || process.env.MERU_MIND_ORG_ID?.trim();
  if (explicit) return explicit;
  const orgs = engine.ledger.listOrgs();
  if (orgs.length === 1) return orgs[0]!.id;
  if (orgs.length === 0) {
    throw new MindError(
      "NOT_BOUND",
      "No organization found in this store. Run 'meru-mind admin init' first.",
      { try: 'meru-mind admin init --org "MyTeam" --policy open' },
    );
  }
  throw new MindError(
    "NOT_BOUND",
    "Organization ID (--org or MERU_MIND_ORG_ID) is required when multiple organizations exist",
    { try: "meru-mind org list" },
  );
}

function resolveAdminRealmId(
  engine: MindEngine,
  rawRef: string,
  orgIdFlag?: string,
): string {
  const trimmed = rawRef.trim();
  if (!trimmed.startsWith("/")) {
    return trimmed;
  }
  const orgId = resolveAdminOrgId(engine, orgIdFlag);
  const orgRealms = engine.db.listRealms(orgId);
  const found = resolveRealmByPath(orgRealms, trimmed);
  if (!found) {
    throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
  }
  return found.id;
}

interface SessionContext {
  org: Organization;
  boundViewerRealmId: string;
  boundSource: string;
  boundScope: AccessScope;
  realms: Realm[];
}

function resolveSessionContext(params: {
  engine: MindEngine;
  flags: Record<string, string | boolean>;
  includeDescendantSeabed?: boolean;
}): SessionContext {
  const { engine, flags, includeDescendantSeabed = false } = params;
  const envOrgId =
    flagStr(flags, "org")?.trim() || process.env.MERU_MIND_ORG_ID?.trim();
  const envViewerRaw = process.env.MERU_MIND_VIEWER_REALM_ID?.trim();

  let org: Organization | null = null;
  if (envOrgId) {
    org = engine.db.getOrg(envOrgId);
    if (!org) {
      throw new MindError("NOT_FOUND", `Organization not found: ${envOrgId}`);
    }
  } else if (envViewerRaw && !envViewerRaw.startsWith("/")) {
    const vr = engine.db.getRealm(envViewerRaw);
    if (!vr) {
      throw new MindError("NOT_FOUND", OPAQUE_REALM_NOT_FOUND);
    }
    org = engine.db.getOrg(vr.orgId);
    if (!org) {
      throw new MindError("NOT_FOUND", `Organization not found: ${vr.orgId}`);
    }
  } else {
    const orgs = engine.ledger.listOrgs();
    if (orgs.length === 1) {
      org = orgs[0]!;
    } else if (orgs.length === 0) {
      throw new MindError(
        "NOT_FOUND",
        'No organization found in runtime home. Run "meru-mind admin init" first.',
        { try: "meru-mind admin init" },
      );
    } else {
      throw new MindError(
        "NOT_BOUND",
        "MERU_MIND_ORG_ID (or --org) is required when multiple organizations exist",
        { try: "meru-mind org list" },
      );
    }
  }

  const realms = engine.db.listRealms();
  const orgRealms = realms.filter((r) => r.orgId === org!.id);
  const mounts = engine.db.listMounts();

  let boundViewerRealm: Realm | null = null;
  let boundSource = "open-default:/";
  if (envViewerRaw) {
    boundViewerRealm = envViewerRaw.startsWith("/")
      ? resolveRealmByPath(orgRealms, envViewerRaw)
      : (orgRealms.find((r) => r.id === envViewerRaw) ?? null);
    if (!boundViewerRealm) {
      throw new MindError(
        "NOT_FOUND",
        `Bound MERU_MIND_VIEWER_REALM_ID "${envViewerRaw}" not found in org "${org.id}"`,
      );
    }
    boundSource = "MERU_MIND_VIEWER_REALM_ID";
  } else if (org.policy === "tree") {
    throw new MindError(
      "NOT_BOUND",
      `MERU_MIND_VIEWER_REALM_ID is required for 'tree' policy organization "${org.id}". Bind your assigned realm before running commands.`,
      {
        try: "MERU_MIND_VIEWER_REALM_ID=/team/project meru-mind whoami",
      },
    );
  } else {
    boundViewerRealm =
      orgRealms.find((r) => r.path === "/") ?? orgRealms[0] ?? null;
    if (!boundViewerRealm) {
      throw new MindError(
        "NOT_FOUND",
        `No realm found in organization "${org.id}"`,
      );
    }
  }

  const boundScope = resolveAccessScope({
    realms,
    mounts,
    viewerRealmId: boundViewerRealm.id,
    orgPolicy: org.policy,
    includeDescendantSeabed,
  });

  return {
    org,
    boundViewerRealmId: boundViewerRealm.id,
    boundSource,
    boundScope,
    realms,
  };
}

function buildActor(flags: Record<string, string | boolean>): Actor {
  const id = flagStr(flags, "actor") ?? "user";
  const asHuman = flagBool(flags, "as-human");
  const rawKind = flagStr(flags, "actor-kind");
  let kind: ActorKind;

  if (asHuman) {
    if (rawKind && rawKind !== "human") {
      throw new MindError(
        "INVALID_INPUT",
        `Cannot combine --as-human with --actor-kind ${rawKind}`,
      );
    }
    kind = "human";
  } else {
    if (rawKind === "human") {
      throw new MindError(
        "INVALID_INPUT",
        "Human-privileged CLI operations require explicit --as-human",
        { try: "Pass --as-human instead of --actor-kind human" },
      );
    }
    kind = (rawKind ?? "agent") as ActorKind;
  }

  if (kind !== "human" && kind !== "agent" && kind !== "system") {
    throw new MindError("INVALID_INPUT", `Invalid --actor-kind: ${kind}`);
  }
  const family = flagStr(flags, "family");
  return { id, kind, ...(family ? { family } : {}) };
}

function extractLocalActorRetryFlags(
  flags: Record<string, string | boolean>,
): LocalActorRetryFlags | undefined {
  const rawActorFlag = flagStr(flags, "actor");
  const rawActorKindFlag = flagStr(flags, "actor-kind");
  const rawFamilyFlag = flagStr(flags, "family");
  const rawOrgFlag = flagStr(flags, "org")?.trim();
  const rawHomeFlag = flagStr(flags, "home");
  if (
    !flagBool(flags, "as-human") &&
    !rawActorFlag &&
    !rawActorKindFlag &&
    !rawFamilyFlag &&
    !rawOrgFlag &&
    !(rawHomeFlag !== undefined && rawHomeFlag.length > 0)
  ) {
    return undefined;
  }
  return {
    ...(flagBool(flags, "as-human") ? { asHuman: true } : {}),
    ...(rawActorFlag ? { actorId: rawActorFlag } : {}),
    ...(!flagBool(flags, "as-human") &&
    (rawActorKindFlag === "agent" || rawActorKindFlag === "system")
      ? { actorKind: rawActorKindFlag as "agent" | "system" }
      : {}),
    ...(rawFamilyFlag ? { actorFamily: rawFamilyFlag } : {}),
    ...(rawOrgFlag ? { orgId: rawOrgFlag } : {}),
    ...(rawHomeFlag !== undefined && rawHomeFlag.length > 0
      ? { home: rawHomeFlag }
      : {}),
  };
}

function resolveSingleObjectIdForManage(params: {
  engine: MindEngine;
  ctx: SessionContext;
  actor: Actor;
  rawRef: string;
}): string {
  const parsed = parseRefSyntax(params.rawRef);
  if (parsed.kind !== "object") {
    throw new MindError(
      "INVALID_REF",
      `Expected object reference (<kind>:<name>, /<realm>/<kind>:<name>, or obj_...), got "${params.rawRef}"`,
      { try: "meru-mind ls --only objects" },
    );
  }
  const vis = createVisibilityHelpers({
    db: params.engine.db,
    realms: params.ctx.realms,
    mounts: params.engine.db.listMounts(),
    actor: params.actor,
    viewerRealmId: params.ctx.boundViewerRealmId,
    scope: params.ctx.boundScope,
  });
  const resolved = resolveUnifiedObjectRead({
    db: params.engine.db,
    realms: params.ctx.realms,
    orgId: params.ctx.org.id,
    parsed,
    scope: params.ctx.boundScope,
    vis,
    verb: "show",
  });
  if (!resolved.object) {
    throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND, {
      try: formatCreateObjectHint(resolved.objectKind, resolved.objectName),
    });
  }
  return resolved.object.id;
}

// ---- Main CLI Entrypoint ----

async function main(): Promise<void> {
  const { positionals, flags, multiFlags } = parseArgs(process.argv.slice(2));
  const [cmd, sub, third, fourth] = positionals;

  if (flagBool(flags, "version") && !cmd) {
    if (flagBool(flags, "json")) {
      process.stdout.write(`${JSON.stringify({ version: MERU_MIND_VERSION })}\n`);
    } else {
      process.stdout.write(`${MERU_MIND_VERSION}\n`);
    }
    return;
  }

  if (!cmd || cmd === "help") {
    printHelp(sub);
    return;
  }
  if (flagBool(flags, "help")) {
    printHelp(cmd);
    return;
  }

  // Reject removed legacy commands & intuitive guesses with exact replacement in `try:`
  if (Object.prototype.hasOwnProperty.call(REMOVED_COMMAND_HINTS, cmd)) {
    throw new MindError(
      "UNKNOWN_COMMAND",
      `Command "${cmd}" is not part of the CLI surface`,
      { try: REMOVED_COMMAND_HINTS[cmd]! },
    );
  }

  const KNOWN_COMMANDS = new Set([
    "whoami",
    "tree",
    "ls",
    "show",
    "search",
    "grep",
    "changes",
    "write",
    "realm",
    "entry",
    "object",
    "file",
    "rule",
    "raw",
    "redact",
    "settle",
    "import",
    "serve",
    "ui",
    "login",
    "token",
    "invite",
    "actor",
    "work",
    "org",
    "admin",
    "upgrade",
    "update",
  ]);
  if (!KNOWN_COMMANDS.has(cmd)) {
    throw new MindError("UNKNOWN_COMMAND", `Unknown command "${cmd}"`, {
      try: "meru-mind --help",
    });
  }

  const asJson = flagBool(flags, "json");
  const orgFlag = flagStr(flags, "org");

  const output = (data: unknown, markdown?: string) => {
    if (asJson) {
      process.stdout.write(`${JSON.stringify(data)}\n`);
    } else if (markdown !== undefined) {
      process.stdout.write(`${markdown}\n`);
    } else {
      process.stdout.write(`${formatGenericMarkdown(cmd, data)}\n`);
    }
  };

  // Discover hardened `.meru-mind-realm` and default-about (`MERU_MIND_DEFAULT_ABOUT` > `.meru-mind-about`)
  // strictly at CLI process entrypoint. Never read inside `LocalMindSurface` or `meru-mind serve` (S6).
  let workspaceMarkerRef: string | null = null;
  let workspaceMarkerError: unknown = null;
  try {
    workspaceMarkerRef =
      discoverWorkspaceRealmMarker(process.cwd())?.ref ?? null;
  } catch (err) {
    workspaceMarkerError = err;
  }
  const defaultAboutDiscovered = discoverProcessDefaultAbout(process.cwd());

  // `meru-mind login` runs the self-issued OIDC device-code flow (SSH/headless safe) and saves 0600 credentials.
  if (cmd === "login") {
    assertAllowedFlags(flags, ["kind", "label", "timeout"], "login");
    const targetUrl = (
      flagStr(flags, "url") ?? process.env.MERU_MIND_URL?.trim()
    )?.trim().replace(/\/+$/, "");
    if (!targetUrl) {
      throw new MindError(
        "INVALID_INPUT",
        "login requires --url <serverUrl> or MERU_MIND_URL",
        { try: "meru-mind login --url https://mind.example.com" },
      );
    }
    let parsedTargetUrl: URL;
    try {
      parsedTargetUrl = new URL(targetUrl);
    } catch {
      throw new MindError("INVALID_INPUT", `Invalid --url: "${targetUrl}"`);
    }
    const targetIsLoopback =
      parsedTargetUrl.hostname === "127.0.0.1" ||
      parsedTargetUrl.hostname === "localhost" ||
      parsedTargetUrl.hostname === "::1" ||
      parsedTargetUrl.hostname === "[::1]";
    if (parsedTargetUrl.protocol !== "https:" && !(parsedTargetUrl.protocol === "http:" && targetIsLoopback)) {
      throw new MindError(
        "INVALID_INPUT",
        `Refusing insecure login URL "${parsedTargetUrl.origin}": remote servers must use https:// (http:// is allowed only on loopback).`,
      );
    }
    const kindRaw = (flagStr(flags, "kind") ?? "human").trim().toLowerCase();
    if (kindRaw !== "human" && kindRaw !== "agent") {
      throw new MindError("INVALID_INPUT", '--kind must be "human" or "agent"');
    }
    const clientLabel = flagStr(flags, "label") ?? "meru-mind-cli";
    const timeoutSec = Math.min(600, parseIntFlag(flags, "timeout", { min: 5 }) ?? 300);

    const startResp = await fetch(`${targetUrl}/_meru/device/start`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        hostname: os.hostname(),
        clientLabel,
        kind: kindRaw,
      }),
    });
    const startBody = (await startResp.json()) as {
      deviceCode?: string;
      userCode?: string;
      verificationUri?: string;
      verificationUriComplete?: string;
      interval?: number;
      expiresIn?: number;
      message?: string;
    };
    if (!startResp.ok || !startBody.deviceCode || !startBody.userCode) {
      throw new MindError(
        startResp.status === 404 ? "NOT_FOUND" : "INVALID_INPUT",
        startBody.message ?? `Device login start failed (HTTP ${startResp.status})`,
      );
    }

    // Print instructions immediately to stderr so stdout stays pure JSON when `--json` is used
    process.stderr.write(
      [
        `Open this URL in any browser to authorize this terminal:`,
        `  ${startBody.verificationUriComplete ?? startBody.verificationUri}`,
        `Verification code: ${startBody.userCode}`,
        `Waiting for fresh SSO approval...`,
        "",
      ].join("\n"),
    );

    const pollIntervalMs = Math.max(250, Math.min(5000, (startBody.interval ?? 2) * 1000));
    const deadlineMs = Date.now() + Math.min(timeoutSec, startBody.expiresIn ?? 600) * 1000;
    while (Date.now() < deadlineMs) {
      await new Promise((r) => setTimeout(r, Math.min(pollIntervalMs, 400)));
      const pollResp = await fetch(`${targetUrl}/_meru/device/poll`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ deviceCode: startBody.deviceCode }),
      });
      const pollBody = (await pollResp.json()) as {
        status?: string;
        token?: string;
        tokenId?: string;
        actorId?: string;
        actorKind?: "human" | "agent";
        expiresAt?: string | null;
        orgId?: string;
        message?: string;
      };
      if (pollBody.status === "authorization_pending") {
        continue;
      }
      if (pollBody.status === "access_denied") {
        throw new MindError("ACCESS_DENIED", "Device login was denied in browser");
      }
      if (pollBody.status === "expired_token") {
        throw new MindError("ACCESS_DENIED", "Device login code expired; run 'meru-mind login' again");
      }
      if (pollBody.status === "approved" && pollBody.token) {
        const credentialsPath = saveProfileCredential({
          serverUrl: targetUrl,
          credential: {
            token: pollBody.token,
            tokenId: pollBody.tokenId ?? "",
            actorId: pollBody.actorId ?? "",
            actorKind: pollBody.actorKind === "agent" ? "agent" : "human",
            expiresAt: pollBody.expiresAt ?? null,
            savedAt: new Date().toISOString(),
          },
        });
        const result = {
          authenticated: true,
          url: targetUrl,
          actorId: pollBody.actorId,
          actorKind: pollBody.actorKind,
          tokenId: pollBody.tokenId,
          expiresAt: pollBody.expiresAt,
          credentialsPath,
        };
        output(
          result,
          [
            `Signed in to ${targetUrl} as ${pollBody.actorId} (${pollBody.actorKind}).`,
            `Saved credentials (0600): ${credentialsPath}`,
            pollBody.expiresAt ? `Expires: ${pollBody.expiresAt}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        );
        return;
      }
      throw new MindError(
        "INVALID_INPUT",
        pollBody.message ?? `Unexpected device poll status: ${String(pollBody.status)}`,
      );
    }
    throw new MindError("ACCESS_DENIED", "Timed out waiting for device login approval");
  }

  // `meru-mind upgrade` (alias `update`) works without opening local SQLite directly.
  if (cmd === "upgrade" || cmd === "update") {
    assertAllowedFlags(flags, ["check"], cmd);
    const checkOnly = flagBool(flags, "check");
    const remoteUrl =
      flagStr(flags, "url")?.trim() ||
      process.env.MERU_MIND_URL?.trim() ||
      null;
    const res = await runUpgrade({
      checkOnly,
      remoteUrl,
    });
    output(res, formatUpgradeMarkdown(res));
    return;
  }

  // `meru-mind ui eject <dir>` and `meru-mind ui login` work without opening local SQLite directly.
  if (cmd === "ui") {
    if (sub === "eject") {
      assertAllowedFlags(flags, [], "ui eject");
      if (!third?.trim()) {
        throw new MindError("INVALID_INPUT", "ui eject requires a <targetDir> path", {
          try: "meru-mind ui eject ./my-ui",
        });
      }
      const files = ejectDefaultUiShell(third.trim());
      output(
        { ejected: true, targetDir: third.trim(), files },
        formatGenericMarkdown("Ejected Official Default Shell (imports /_meru/client.js)", {
          targetDir: third.trim(),
          files,
          next: `meru-mind serve --demo --host 127.0.0.1 --web-dir ${third.trim()}`,
        }),
      );
      return;
    }
    if (sub === "login") {
      assertAllowedFlags(flags, [], "ui login");
      const targetUrl = (
        flagStr(flags, "url") ??
        process.env.MERU_MIND_URL?.trim() ??
        "http://127.0.0.1:3800"
      ).replace(/\/+$/, "");
      const targetToken = (
        flagStr(flags, "token")?.trim() ||
        process.env.MERU_MIND_TOKEN?.trim() ||
        lookupSavedCredential(targetUrl)?.token?.trim() ||
        ""
      );
      if (!targetToken) {
        throw new MindError(
          "ACCESS_DENIED",
          "ui login requires --token or MERU_MIND_TOKEN (human Bearer token)",
          { try: `MERU_MIND_URL=${targetUrl} MERU_MIND_TOKEN=<token> meru-mind ui login` },
        );
      }
      const resp = await fetch(`${targetUrl}/v1/ui/login-code`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${targetToken}`,
          Accept: "application/json",
        },
      });
      const body = (await resp.json()) as {
        code?: string;
        path?: string;
        loginUrl?: string;
        expiresAt?: string;
        message?: string;
      };
      if (!resp.ok || !body.code) {
        throw new MindError(
          resp.status === 401 || resp.status === 403 ? "ACCESS_DENIED" : "INVALID_INPUT",
          body.message ?? `Failed to mint login code (HTTP ${resp.status})`,
        );
      }
      // P0 #2: Always assemble public loginUrl from the CLI's reachable targetUrl,
      // never trusting an internal bind address (e.g., 0.0.0.0:3800 inside Docker).
      const resolvedLoginUrl = `${targetUrl}/_meru/auth?code=${encodeURIComponent(body.code)}`;
      output(
        { ...body, loginUrl: resolvedLoginUrl },
        [
          "One-time browser login URL (valid 60s, single-use, HttpOnly Cookie):",
          `  ${resolvedLoginUrl}`,
        ].join("\n"),
      );
      return;
    }
    throw new MindError("UNKNOWN_COMMAND", `Unknown ui subcommand "${sub ?? ""}"`, {
      try: "meru-mind ui --help",
    });
  }

  // `meru-mind serve` owns the exclusive writer lock itself before opening SQLite.
  if (cmd === "serve") {
    assertAllowedFlags(
      flags,
      ["host", "port", "init-token", "demo", "fixtures", "web-dir", "origin"],
      "serve",
    );
    const isDemo = flagBool(flags, "demo");
    const withFixtures = flagBool(flags, "fixtures");
    if (withFixtures && !isDemo) {
      throw new MindError(
        "INVALID_INPUT",
        'Flag "--fixtures" requires "--demo"',
        { try: "meru-mind serve --demo --fixtures" },
      );
    }
    const host =
      flagStr(flags, "host")?.trim() ||
      process.env.MERU_MIND_HOST?.trim() ||
      "127.0.0.1";
    const cliPort = parseIntFlag(flags, "port", { min: 0 });
    let envPort: number | undefined;
    if (cliPort === undefined) {
      const rawEnvPort = process.env.MERU_MIND_PORT?.trim();
      if (rawEnvPort) {
        if (!/^\d+$/.test(rawEnvPort)) {
          throw new MindError(
            "INVALID_INPUT",
            `MERU_MIND_PORT must be an integer between 0 and 65535, got "${rawEnvPort}"`,
            { try: "MERU_MIND_PORT=3800 meru-mind serve" },
          );
        }
        const parsedEnvPort = Number.parseInt(rawEnvPort, 10);
        if (
          !Number.isSafeInteger(parsedEnvPort) ||
          parsedEnvPort < 0 ||
          parsedEnvPort > 65535
        ) {
          throw new MindError(
            "INVALID_INPUT",
            `MERU_MIND_PORT must be an integer between 0 and 65535, got "${rawEnvPort}"`,
            { try: "MERU_MIND_PORT=3800 meru-mind serve" },
          );
        }
        envPort = parsedEnvPort;
      }
    }
    const port = cliPort ?? envPort ?? 3800;
    const allowedOrigins = flagMulti(multiFlags, "origin");
    const explicitHome = flagStr(flags, "home")?.trim();
    const envHome = process.env.MERU_MIND_HOME?.trim();
    const implicitDemoHome =
      isDemo && !explicitHome && !envHome
        ? fs.mkdtempSync(path.join(os.tmpdir(), "meru-mind-demo-"))
        : undefined;
    let srv: Awaited<ReturnType<typeof startMindServer>>;
    try {
      srv = await startMindServer({
        homeDir: explicitHome || implicitDemoHome,
        host,
        port,
        orgId: orgFlag,
        demo: isDemo ? (withFixtures ? "adversarial" : true) : false,
        webDir: flagStr(flags, "web-dir"),
        allowedOrigins: allowedOrigins.length > 0 ? allowedOrigins : undefined,
      });
    } catch (err) {
      if (implicitDemoHome) {
        fs.rmSync(implicitDemoHome, { recursive: true, force: true });
      }
      throw err;
    }
    let bootstrapToken: string | null = null;
    let demoLoginUrl: string | null = null;
    if (isDemo) {
      const existing = srv.engine.db.listTokens(srv.orgId, false);
      const root = srv.engine.db.getRealmByPath(srv.orgId, "/")!;
      const activeHumans = existing
        .filter((tok) => tok.actorKind === "human")
        .map((tok) => {
          const actorRec = srv.engine.db.getActor(srv.orgId, tok.actorId);
          return {
            tok,
            principal: {
              tokenId: tok.id,
              orgId: srv.orgId,
              actor: {
                id: tok.actorId,
                kind: tok.actorKind,
                ...(actorRec?.role ? { role: actorRec.role } : {}),
                ...(actorRec?.displayName
                  ? { displayName: actorRec.displayName }
                  : {}),
              },
              boundRealmId: tok.boundRealmId ?? root.id,
              boundSource: "demo" as const,
              authKind: "bearer" as const,
            },
          };
        })
        .filter(({ principal }) =>
          isPrincipalTokenActive(srv.engine.db, principal),
        );
      const chosen =
        activeHumans.find(({ tok }) => tok.label === "demo-human") ??
        activeHumans.find(({ tok }) => tok.actorId === "demo-lead") ??
        activeHumans[0];
      if (chosen) {
        demoLoginUrl = srv.mintUiLoginCode(chosen.principal).loginUrl;
      } else {
        const minted = srv.createToken({
          actorId: flagStr(flags, "actor") ?? "demo-lead",
          actorKind: "human",
          label: "demo-human",
          createdBy: "serve-init",
        });
        bootstrapToken = minted.token;
        const actorRec = srv.engine.db.getActor(
          srv.orgId,
          minted.record.actorId,
        );
        demoLoginUrl = srv.mintUiLoginCode({
          tokenId: minted.record.id,
          orgId: srv.orgId,
          actor: {
            id: minted.record.actorId,
            kind: "human",
            ...(actorRec?.role ? { role: actorRec.role } : {}),
            ...(actorRec?.displayName
              ? { displayName: actorRec.displayName }
              : {}),
          },
          boundRealmId: root.id,
          boundSource: "demo",
          authKind: "bearer",
        }).loginUrl;
      }
    } else if (flagBool(flags, "init-token")) {
      const existing = srv.engine.db.listTokens(srv.orgId, false);
      if (existing.length === 0) {
        const minted = srv.createToken({
          actorId: flagStr(flags, "actor") ?? "admin",
          actorKind: "human",
          label: "bootstrap-admin",
          createdBy: "serve-init",
        });
        bootstrapToken = minted.token;
      }
    }
    const displayUrl = srv.browserUrl;
    const startPayload = {
      url: srv.url,
      browserUrl: displayUrl,
      orgId: srv.orgId,
      homeDir: srv.homeDir,
      mcpEndpoint: `${displayUrl}/mcp`,
      wsEndpoint: `${displayUrl.replace(/^http/, "ws")}/v1/ws`,
      officialShellUrl: `${displayUrl}/_meru/shell`,
      ...(bootstrapToken
        ? {
            bootstrapToken,
            note: "Save this human admin token now; plaintext is shown ONCE.",
          }
        : {}),
      ...(demoLoginUrl ? { demoLoginUrl } : {}),
    };
    output(
      startPayload,
      [
        `Meru Mind server listening at ${srv.url} (org: ${srv.orgId})`,
        ...(implicitDemoHome
          ? [`  Data: ${srv.homeDir} (isolated temporary demo directory)`]
          : []),
        `  UI:   ${displayUrl}/   (official fallback: ${displayUrl}/_meru/shell)`,
        `  REST: ${displayUrl}/v1/whoami`,
        `  WS:   ${displayUrl.replace(/^http/, "ws")}/v1/ws`,
        `  MCP:  ${displayUrl}/mcp`,
        ...(bootstrapToken
          ? [`  Admin Token (shown ONCE): ${bootstrapToken}`]
          : []),
        ...(demoLoginUrl
          ? [`  Demo 60s Login URL: ${demoLoginUrl}`]
          : []),
      ].join("\n"),
    );
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        srv
          .close()
          .catch(() => {})
          .finally(() => resolve());
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
    return;
  }

  // `meru-mind admin restore`, `admin restore-verify`, & `admin migrate` operate standalone
  // without opening the live store via `createMindEngine` or bypassing a daemon writer lock.
  if (cmd === "admin" && sub === "migrate") {
    assertAllowedFlags(flags, ["into"], "admin migrate");
    const rawHome = flagStr(flags, "home");
    if ("home" in flags && (!rawHome || !rawHome.trim())) {
      throw new MindError(
        "INVALID_INPUT",
        'Missing value for --home in "admin migrate"',
        { try: "meru-mind admin migrate --home <v18_dir> --into <new_v19_dir>" },
      );
    }
    const resolvedHomeDir = path.resolve(
      rawHome?.trim() || resolveDefaultHomeDir(),
    );
    const intoDir = requireFlag(flags, "into", "admin migrate");
    const res = migrateV18StoreOffline({
      sourceHomeDir: resolvedHomeDir,
      intoDir,
    });
    output(
      res,
      formatGenericMarkdown("Offline v18->v19 Migration Completed", res),
    );
    return;
  }

  if (cmd === "admin" && sub === "restore") {
    assertAllowedFlags(flags, ["bundle", "into"], "admin restore");
    const bundleDir = requireFlag(flags, "bundle", "admin restore");
    const intoDir = requireFlag(flags, "into", "admin restore");
    const res = restoreBackupBundle({ bundleDir, intoDir });
    output(res, formatGenericMarkdown("Backup Bundle Restored", res));
    return;
  }

  if (cmd === "admin" && sub === "restore-verify") {
    assertAllowedFlags(flags, ["bundle"], "admin restore-verify");
    const bundleDir = requireFlag(flags, "bundle", "admin restore-verify");
    const explicitHome = flagStr(flags, "home")?.trim();
    const res = verifyBackupBundle({ bundleDir });
    let metaStatus: Record<string, unknown> = {};
    if (explicitHome) {
      const resolvedExplicitHome = path.resolve(explicitHome);
      const candidateDbPath = path.join(resolvedExplicitHome, "mind.sqlite");
      if (!fs.existsSync(resolvedExplicitHome)) {
        metaStatus = {
          metaRecorded: false,
          metaSkipReason: "store_not_found",
        };
      } else {
        const writerLease = tryAcquireStoreWriterLease({
          homeDir: resolvedExplicitHome,
          url: "local://admin-restore-verify",
          createDir: false,
        });
        if (!writerLease) {
          metaStatus = {
            metaRecorded: false,
            metaSkipReason: "daemon_running",
          };
        } else {
          try {
            if (!fs.existsSync(candidateDbPath)) {
              metaStatus = {
                metaRecorded: false,
                metaSkipReason: "store_not_found",
              };
            } else {
              let storeSchemaVersion = 0;
              const readSchemaVersion = (dbHandle: DatabaseSync): number => {
                const hasTable = Boolean(
                  dbHandle
                    .prepare(
                      `SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations' LIMIT 1`,
                    )
                    .get(),
                );
                if (!hasTable) return 0;
                const row = dbHandle
                  .prepare(
                    `SELECT MAX(version) AS max_v FROM schema_migrations`,
                  )
                  .get() as { max_v: number | null } | undefined;
                return row?.max_v !== null && row?.max_v !== undefined
                  ? Number(row.max_v)
                  : 0;
              };
              const roDb = new DatabaseSync(candidateDbPath, {
                readOnly: true,
              });
              try {
                storeSchemaVersion = readSchemaVersion(roDb);
              } finally {
                roDb.close();
              }
              if (storeSchemaVersion !== CURRENT_SCHEMA_VERSION) {
                metaStatus = {
                  metaRecorded: false,
                  metaSkipReason: "schema_version_mismatch",
                  storeSchemaVersion,
                };
              } else {
                const rwDb = new DatabaseSync(candidateDbPath);
                try {
                  rwDb.exec("PRAGMA busy_timeout = 5000;");
                  rwDb.exec("BEGIN IMMEDIATE;");
                  const liveVersion = readSchemaVersion(rwDb);
                  if (liveVersion !== CURRENT_SCHEMA_VERSION) {
                    rwDb.exec("ROLLBACK;");
                    metaStatus = {
                      metaRecorded: false,
                      metaSkipReason: "schema_version_mismatch",
                      storeSchemaVersion: liveVersion,
                    };
                  } else {
                    const recRes = recordRestoreVerificationOnRawDb(
                      rwDb,
                      {
                        verifiedAt: res.verifiedAt,
                        bundleId: res.bundleId,
                        bundleSha256: res.bundleSha256,
                      },
                      { manageTransaction: false },
                    );
                    rwDb.exec("COMMIT;");
                    metaStatus = {
                      metaRecorded: recRes.updated,
                      ...(recRes.updated ? {} : { ignoredStale: true }),
                    };
                  }
                } catch (err) {
                  try {
                    rwDb.exec("ROLLBACK;");
                  } catch {
                    // ignore rollback failure
                  }
                  throw err;
                } finally {
                  rwDb.close();
                }
              }
            }
          } finally {
            writerLease.release();
          }
        }
      }
    } else {
      const restoreRemoteUrl = (
        flagStr(flags, "url") ?? process.env.MERU_MIND_URL?.trim()
      )?.trim();
      const restoreRemoteToken =
        flagStr(flags, "token")?.trim() ||
        process.env.MERU_MIND_TOKEN?.trim() ||
        (restoreRemoteUrl
          ? lookupSavedCredential(restoreRemoteUrl)?.token?.trim() || ""
          : "");
      if (restoreRemoteUrl && restoreRemoteToken) {
        const baseUrl = restoreRemoteUrl.replace(/\/+$/, "");
        try {
          const resp = await fetch(
            `${baseUrl}/v1/admin/backup/verify-complete`,
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${restoreRemoteToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                verifiedAt: res.verifiedAt,
                bundleId: res.bundleId,
                bundleSha256: res.bundleSha256,
              }),
              signal: AbortSignal.timeout(15_000),
            },
          );
          if (resp.ok) {
            const respJson = (await resp.json()) as {
              recorded?: unknown;
              ignoredStale?: unknown;
              lastRestoreVerifiedAt?: unknown;
              bundleId?: unknown;
              bundleSha256?: unknown;
            };
            metaStatus = {
              metaRecorded: Boolean(respJson.recorded),
              metaRecordMode: "http",
              ...(respJson.ignoredStale === true ? { ignoredStale: true } : {}),
              ...(typeof respJson.lastRestoreVerifiedAt === "string"
                ? { lastRestoreVerifiedAt: respJson.lastRestoreVerifiedAt }
                : {}),
            };
          } else {
            metaStatus = {
              metaRecorded: false,
              metaRecordMode: "http",
              metaSkipReason: `http_${resp.status}`,
            };
          }
        } catch (err) {
          metaStatus = {
            metaRecorded: false,
            metaRecordMode: "http",
            metaSkipReason:
              err instanceof Error && err.message
                ? `http_error:${err.message}`
                : "http_error",
          };
        }
      } else if (restoreRemoteUrl) {
        metaStatus = {
          metaRecorded: false,
          metaRecordMode: "http",
          metaSkipReason: "missing_token",
        };
      }
    }
    const outPayload = { ...res, ...metaStatus };
    output(
      outPayload,
      formatGenericMarkdown("Backup Bundle Verified", outPayload),
    );
    return;
  }

  if (cmd === "object" && sub === "create") {
    assertAllowedFlags(
      flags,
      ["in", "kind", "name", "parent", "alias", "if-not-exists"],
      "object create",
    );
    validateObjectCreateBaseInputs({
      kind: requireFlag(flags, "kind", "object create"),
      name: requireFlag(flags, "name", "object create"),
      targetRealmRef: flagStr(flags, "in") ?? third,
      ifNotExists: flagBool(flags, "if-not-exists"),
      aliases: multiFlags["alias"],
    });
  }

  // Remote HTTP mode (--url / MERU_MIND_URL): route through RemoteMindSurface and never touch local SQLite.
  const remoteUrl = (
    flagStr(flags, "url") ?? process.env.MERU_MIND_URL?.trim()
  )?.trim();
  const isRemote = Boolean(remoteUrl);
  let ifRulesChangedDigests: string[] = [];
  let searchSort: SearchSort | undefined;
  let grepSort: GrepSort | undefined;
  let grepContext: number | undefined;
  let grepLimit: number | undefined;
  let changesSinceSeq = 0;
  if (isEverydayVerb(cmd)) {
    assertAllowedEverydayFlags(cmd, flags, isRemote ? "remote" : "local", {
      positionalRef: sub,
    });
    if (
      cmd === "ls" ||
      cmd === "show" ||
      cmd === "search" ||
      cmd === "grep" ||
      cmd === "write"
    ) {
      ifRulesChangedDigests = parseIfRulesChangedFlag(flags, multiFlags);
    }
    if (cmd === "search") {
      searchSort = parseSearchSortFlag(flags, multiFlags);
    } else if (cmd === "grep") {
      grepSort = parseGrepSortFlag(flags, multiFlags);
      grepContext = parseIntFlag(flags, "context", { min: 0, max: 2 });
      grepLimit = parseIntFlag(flags, "limit", { min: 1, max: 200 });
    } else if (cmd === "changes") {
      changesSinceSeq = parseChangesSinceFlag(flags, multiFlags, {
        inRef: flagStr(flags, "in") ?? sub,
        aboutRef: flagStr(flags, "about"),
      });
    }
  }
  const guidanceOpts =
    ifRulesChangedDigests.length > 0 ? { ifRulesChangedDigests } : undefined;
  if (remoteUrl) {
    const explicitCliToken = flagStr(flags, "token")?.trim() || "";
    const envToken = process.env.MERU_MIND_TOKEN?.trim() || "";
    const savedToken =
      explicitCliToken || envToken
        ? ""
        : lookupSavedCredential(remoteUrl)?.token?.trim() || "";
    const tokenSource: "flag" | "env" | "saved" = explicitCliToken
      ? "flag"
      : envToken
        ? "env"
        : "saved";
    const remoteToken = explicitCliToken || envToken || savedToken;
    if (!remoteToken) {
      throw new MindError(
        "ACCESS_DENIED",
        "Remote mode (--url / MERU_MIND_URL) requires --token, MERU_MIND_TOKEN, or saved credentials from 'meru-mind login'",
        { try: `meru-mind login --url ${remoteUrl}` },
      );
    }
    await runRemoteCliCommand({
      baseUrl: remoteUrl,
      token: remoteToken,
      tokenSource,
      positionals,
      flags,
      multiFlags,
      workspaceHint: workspaceMarkerRef,
      defaultAboutHint: defaultAboutDiscovered.hint,
      defaultAboutEnvError: defaultAboutDiscovered.envError,
      output,
    });
    return;
  }

  const engine = await createMindEngine({
    homeDir: flagStr(flags, "home"),
  });

  const actor = buildActor(flags);

  try {
    // ======== EVERYDAY 7 VERBS ========

    if (cmd === "whoami") {
      const ctx = resolveSessionContext({ engine, flags });
      const res = engine.sea.whoami({
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        boundSource: ctx.boundSource,
        storePath: engine.homeDir,
        scopeCeiling: ctx.boundScope,
      });
      output(res, formatWhoamiMarkdown(res));
      return;
    }

    if (cmd === "tree") {
      const ctx = resolveSessionContext({ engine, flags });
      const includeObjects = flagBool(flags, "no-objects") ? false : true;
      const res = engine.sea.tree({
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        target: sub,
        depth: parseDepthFlag(flags),
        includeObjects,
        includeArchived: flagBool(flags, "all"),
        limit: parseIntFlag(flags, "limit", { min: 1 }),
        scopeCeiling: ctx.boundScope,
      });
      output(res, formatTreeMarkdown(res));
      return;
    }

    if (cmd === "ls") {
      const wantUnfiled = flagBool(flags, "unfiled");
      const wantMentions = flagBool(flags, "mentions");
      if (wantUnfiled && wantMentions) {
        throw new MindError(
          "INVALID_INPUT",
          "Cannot combine --unfiled and --mentions",
          { try: "meru-mind ls --help" },
        );
      }
      const mode: LsMode | undefined = wantUnfiled
        ? "unfiled"
        : wantMentions
          ? "mentions"
          : undefined;
      const includeImported = flagBool(flags, "include-imported");
      const declaredNone = flagBool(flags, "declared-none");
      const includeDescendantSeabed = flagBool(
        flags,
        "include-descendant-seabed",
      );
      const ctx = resolveSessionContext({
        engine,
        flags,
        includeDescendantSeabed,
      });
      const res = await engine.sea.ls({
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        ref: sub,
        only: flagStr(flags, "only") as LsOnlyFilter | undefined,
        mode,
        includeImported,
        declaredNone,
        kind: flagStr(flags, "kind"),
        about: flagStr(flags, "about"),
        since: flagStr(flags, "since"),
        until: flagStr(flags, "until"),
        history: flagBool(flags, "history"),
        includeDescendantSeabed,
        limit: parseIntFlag(flags, "limit", { min: 1 }),
        cursor: flagStr(flags, "cursor"),
        scopeCeiling: ctx.boundScope,
      });
      output(res, formatLsMarkdown(res, guidanceOpts));
      return;
    }

    if (cmd === "show") {
      const includeDescendantSeabed = flagOptBool(
        flags,
        "include-descendant-seabed",
      );
      if (!sub?.trim()) {
        throw new MindError(
          "INVALID_REF",
          "show requires a <ref> argument (/realm, kind:name, rec_.../sea_..., att_..., or file:/realm/path)",
          { try: "meru-mind show /" },
        );
      }
      const trimmedSub = sub.trim();
      const outFlag = flagStr(flags, "out");
      const force = flagBool(flags, "force");
      if (force && outFlag === undefined) {
        throw new MindError("INVALID_INPUT", "Flag --force requires --out <path>", {
          try: `meru-mind show ${trimmedSub} --out <path> --force`,
        });
      }
      const isExactSeaOrAtt =
        outFlag !== undefined ||
        trimmedSub.startsWith("sea_") ||
        trimmedSub.startsWith("att_");
      const ceilingIncludeDescendantSeabed = isExactSeaOrAtt
        ? (includeDescendantSeabed ?? true)
        : (includeDescendantSeabed ?? false);
      const ctx = resolveSessionContext({
        engine,
        flags,
        includeDescendantSeabed: ceilingIncludeDescendantSeabed,
      });
      if (outFlag !== undefined) {
        const parsed = parseRefSyntax(trimmedSub);
        if (parsed.kind !== "attachment") {
          throw new MindError(
            "INVALID_INPUT",
            "--out is only supported when showing an attachment ref (att_...)",
            { try: "meru-mind show att_<id> --out <path>" },
          );
        }
        const outPath = prepareAttachmentOutputPath({
          outFlag,
          attachmentId: parsed.attachmentId,
          force,
        });
        const resolved = engine.sea.resolveVisibleAttachment({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          attachmentId: parsed.attachmentId,
          includeDescendantSeabed,
          scopeCeiling: ctx.boundScope,
          sandboxAllowed: false,
        });
        if (!engine.attachmentStorage.openReadStream) {
          throw new MindError(
            "INVALID_INPUT",
            "Configured attachment storage does not support local direct streaming reads",
          );
        }
        const openReadStream = engine.attachmentStorage.openReadStream.bind(
          engine.attachmentStorage,
        );
        const bytes = await streamReadableToOutputFile({
          openSource: () => openReadStream(resolved.blob.storageKey),
          outPath,
          force,
          expectedBytes: resolved.blob.bytes,
        });
        const downloadSummary = {
          downloaded: true,
          attachmentId: parsed.attachmentId,
          outPath,
          filename: resolved.blob.filename,
          mime: resolved.blob.mime,
          bytes,
        };
        output(
          downloadSummary,
          `Downloaded \`${parsed.attachmentId}\` (${resolved.blob.filename}, ${bytes} bytes, ${resolved.blob.mime}) -> \`${outPath}\``,
        );
        return;
      }
      const rawWith = multiFlags["with"];
      const diveCtx = !ceilingIncludeDescendantSeabed
        ? resolveSessionContext({
            engine,
            flags,
            includeDescendantSeabed: true,
          })
        : null;
      const res = await engine.sea.show({
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        ref: sub,
        with: rawWith && rawWith.length > 0 ? rawWith : undefined,
        around: flagStr(flags, "around"),
        cursor: flagStr(flags, "cursor"),
        chars: parseIntFlag(flags, "chars", { min: 1 }),
        full: flagBool(flags, "full") ? true : undefined,
        history: flagBool(flags, "history"),
        context: parseIntFlag(flags, "context", { min: 0 }),
        includeDescendantSeabed,
        scopeCeiling: ctx.boundScope,
        ...(diveCtx ? { diveScopeCeiling: diveCtx.boundScope } : {}),
      });
      output(res, formatShowMarkdown(res, guidanceOpts));
      return;
    }

    if (cmd === "search") {
      const includeDescendantSeabed = flagOptBool(
        flags,
        "include-descendant-seabed",
      );
      const ctx = resolveSessionContext({
        engine,
        flags,
        includeDescendantSeabed: includeDescendantSeabed ?? true,
      });
      const queryText = positionals.slice(1).join(" ").trim();
      if (!queryText) {
        throw new MindError(
          "INVALID_INPUT",
          'search requires a <query> argument (e.g. meru-mind search "deployment")',
          { try: 'meru-mind search "keyword"' },
        );
      }
      const res = await engine.sea.search({
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        query: queryText,
        in: flagStr(flags, "in"),
        about: flagStr(flags, "about"),
        kind: flagStr(flags, "kind"),
        since: flagStr(flags, "since"),
        until: flagStr(flags, "until"),
        sort: searchSort,
        history: flagBool(flags, "history"),
        includeDescendantSeabed,
        limit: parseIntFlag(flags, "limit", { min: 1 }),
        cursor: flagStr(flags, "cursor"),
        scopeCeiling: ctx.boundScope,
      });
      const resForFormat =
        includeDescendantSeabed !== undefined &&
        res.includeDescendantSeabed === undefined
          ? { ...res, includeDescendantSeabed }
          : res;
      output(res, formatSearchMarkdown(resForFormat, guidanceOpts));
      return;
    }

    if (cmd === "grep") {
      const includeDescendantSeabed = flagOptBool(
        flags,
        "include-descendant-seabed",
      );
      const ctx = resolveSessionContext({
        engine,
        flags,
        includeDescendantSeabed: includeDescendantSeabed ?? true,
      });
      const literal = flagOptBool(flags, "literal");
      const pattern = validateGrepPatternInput(positionals.slice(1).join(" "), {
        literal,
      });
      const grepKind =
        multiFlags["kind"] && multiFlags["kind"].length > 0
          ? multiFlags["kind"].join(",")
          : flagStr(flags, "kind");
      const caseSensitive = flagOptBool(flags, "case-sensitive");
      const res = await engine.sea.grep({
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        pattern,
        in: flagStr(flags, "in"),
        about: flagStr(flags, "about"),
        kind: grepKind,
        since: flagStr(flags, "since"),
        until: flagStr(flags, "until"),
        sort: grepSort,
        history: flagBool(flags, "history"),
        includeDescendantSeabed,
        caseSensitive,
        caseSensitiveExplicit: caseSensitive !== undefined,
        literal,
        context: grepContext,
        limit: grepLimit,
        cursor: flagStr(flags, "cursor"),
        scopeCeiling: ctx.boundScope,
      });
      const resForFormat =
        includeDescendantSeabed !== undefined &&
        res.includeDescendantSeabed === undefined
          ? { ...res, includeDescendantSeabed }
          : res;
      output(res, formatGrepMarkdown(resForFormat, guidanceOpts));
      return;
    }

    if (cmd === "changes") {
      const includeDescendantSeabed = flagBool(
        flags,
        "include-descendant-seabed",
      );
      const sinceSeq = changesSinceSeq;
      const generation = parseIntFlag(flags, "generation", { min: 0 });
      const limit = parseIntFlag(flags, "limit", { min: 1 });
      const ctx = resolveSessionContext({
        engine,
        flags,
        includeDescendantSeabed,
      });
      const res = engine.sea.changes({
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        in: flagStr(flags, "in") ?? sub,
        about: flagStr(flags, "about"),
        sinceSeq,
        generation,
        limit,
        includeDescendantSeabed,
        scopeCeiling: ctx.boundScope,
      });
      output(res, formatChangesMarkdown(res));
      return;
    }

    if (cmd === "write") {
      const ctx = resolveSessionContext({ engine, flags });
      const mounts = engine.db.listMounts();
      const explicitIn = flagStr(flags, "in");
      const isExplicitlyBound = ctx.boundSource === "MERU_MIND_VIEWER_REALM_ID";
      if (
        !explicitIn &&
        !isExplicitlyBound &&
        ctx.org.policy === "open" &&
        workspaceMarkerError
      ) {
        throw workspaceMarkerError;
      }
      let explicitInRealm: ExplicitInRealm | null = null;
      if (explicitIn?.trim()) {
        let resolvedIn: Realm | null = null;
        try {
          resolvedIn = resolveVisibleRealm({
            realms: ctx.realms,
            orgId: ctx.org.id,
            ref: explicitIn.trim(),
            scope: ctx.boundScope,
          });
        } catch {
          resolvedIn = null;
        }
        if (resolvedIn) {
          assertWritePermission({
            realms: ctx.realms,
            mounts,
            actor,
            viewerRealmId: ctx.boundViewerRealmId,
            targetRealmId: resolvedIn.id,
            assetKind: "ledger",
            orgPolicy: ctx.org.policy,
            writeScope: "self",
            category: "content",
          });
          explicitInRealm = { id: resolvedIn.id, path: resolvedIn.path };
        }
      }
      const rawWriteIdemKey = flagStr(flags, "idempotency-key");
      assertValidIdempotencyKeyChars(rawWriteIdemKey);
      const hasExplicitAboutFlag = "about" in flags;
      const explicitAbout = hasExplicitAboutFlag
        ? (multiFlags["about"] ?? []).slice()
        : undefined;
      const aboutRes = resolveEffectiveWriteAbout({
        db: engine.db,
        realms: ctx.realms,
        orgId: ctx.org.id,
        scope: ctx.boundScope,
        explicitAbout,
        defaultAboutHint: defaultAboutDiscovered.hint,
        defaultAboutEnvError: defaultAboutDiscovered.envError,
      });
      const allowAliasResolution = aboutRes.aboutSource === "explicit";
      const hasExplicitStrictAbout = "strict-about" in flags;
      const strictAbout = hasExplicitStrictAbout
        ? flagBool(flags, "strict-about")
        : parseStrictAboutEnv();
      const retryStrictAbout: boolean | undefined = hasExplicitStrictAbout
        ? strictAbout
        : strictAbout
          ? true
          : undefined;
      const hasWhenFlag = "when" in flags;
      const hasFromNowOnFlag = "from-now-on" in flags;
      if (hasWhenFlag && hasFromNowOnFlag) {
        throw new MindError(
          "INVALID_INPUT",
          'Cannot combine "--when" and "--from-now-on" (they are aliases for appliesWhen)',
          { try: 'Pass only --when "<when future work should follow this>"' },
        );
      }
      const writeAppliesWhen = hasWhenFlag
        ? (flagStr(flags, "when") ?? "")
        : hasFromNowOnFlag
          ? (flagStr(flags, "from-now-on") ?? "")
          : undefined;
      const writeSupersedes = flagMulti(multiFlags, "supersedes");
      const writeRetires = flagMulti(multiFlags, "retires");
      const writeBecause = flagMulti(multiFlags, "because");
      const writeOccurredAt = parseOccurredAtFlag(flagStr(flags, "occurred-at"));
      const writeKind = flagStr(flags, "kind");
      const writeSensitivity = flagStr(flags, "sensitivity") as
        | Sensitivity
        | undefined;
      const preparedAttachments = await prepareCliAttachments({
        attachPaths: multiFlags["attach"] ?? [],
        attachCaptions: multiFlags["attach-caption"] ?? [],
        sensitivity: writeSensitivity,
        maxBytes: engine.maxAttachmentBytes,
        commandLabel: "write",
      });
      const localActorRetry = extractLocalActorRetryFlags(flags);
      const writeRetryContext = {
        command: "write" as const,
        kind: writeKind,
        sensitivity: writeSensitivity,
        supersedes: writeSupersedes,
        retires: writeRetires,
        appliesWhen: writeAppliesWhen,
        because: writeBecause,
        occurredAt: writeOccurredAt,
        idempotencyKey: rawWriteIdemKey?.trim() || undefined,
        strictAbout: retryStrictAbout,
        localActor: localActorRetry,
        about: aboutRes.effectiveAbout,
      };
      // Pre-routing zero-side-effect strict `--about` validation (v0.8.2 C7):
      // MUST run strictly BEFORE resolveWriteTargetRealm so open-mode Tier 4 never lazily creates `/inbox`.
      assertStrictAboutResolved({
        db: engine.db,
        realms: ctx.realms,
        mounts,
        scope: ctx.boundScope,
        orgId: ctx.org.id,
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        about: aboutRes.effectiveAbout,
        allowAliasResolution,
        strictAbout,
        explicitInRealm,
        retryContext: writeRetryContext,
      });
      const routed = resolveWriteTargetRealm({
        db: engine.db,
        ledger: engine.ledger,
        realms: ctx.realms,
        mounts,
        scope: ctx.boundScope,
        orgId: ctx.org.id,
        orgPolicy: ctx.org.policy,
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        isExplicitlyBound,
        explicitIn,
        workspaceMarkerRef,
        about: aboutRes.effectiveAbout,
        allowAliasResolution,
        retryContext: writeRetryContext,
        deferArchiveCheck: true,
      });
      const effectiveScope =
        routed.routedBy === "inbox"
          ? resolveAccessScope({
              realms: routed.realms,
              mounts,
              viewerRealmId: ctx.boundViewerRealmId,
              orgPolicy: ctx.org.policy,
              includeDescendantSeabed: false,
            })
          : ctx.boundScope;
      // Note: local direct-DB CLI runs without a server auth token and is therefore not subject
      // to token-level `require_about` / `strict_about` (only explicit --strict-about / MERU_MIND_STRICT_ABOUT).
      const effectiveKind = (flagStr(flags, "kind") ?? "finding").trim().toLowerCase();
      const aboutExplicitNone =
        aboutRes.aboutSource === "explicit_none" &&
        UNFILED_RECORD_KINDS_SET.has(effectiveKind);
      const writeTitle = requireFlag(flags, "title", "write");
      const writeBody = requireFlag(flags, "body", "write");
      let uploadedAttachments: Array<{ uploadId: string; caption: string }> = [];
      if (preparedAttachments.length > 0) {
        const localSurface = new LocalMindSurface({
          engine,
          principal: {
            tokenId: null,
            orgId: ctx.org.id,
            actor,
            boundRealmId: ctx.boundViewerRealmId,
            boundSource: ctx.boundSource,
            authKind: "local",
          },
          ownsEngine: false,
        });
        try {
          uploadedAttachments = await uploadCliAttachmentsLocal({
            surface: localSurface,
            engine,
            specs: preparedAttachments,
          });
        } finally {
          await localSurface.close();
        }
      }
      const rec = await writeEverydayConclusion({
        db: engine.db,
        ledger: engine.ledger,
        realms: routed.realms,
        mounts,
        scope: effectiveScope,
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        targetRealmId: routed.realm.id,
        title: writeTitle,
        body: writeBody,
        kind: flagStr(flags, "kind"),
        about: aboutRes.effectiveAbout,
        allowAliasResolution,
        strictAbout,
        retryStrictAbout,
        retryLocalActor: localActorRetry,
        explicitInRealm,
        aboutExplicitNone,
        supersedes: writeSupersedes,
        retires: writeRetires,
        appliesWhen: writeAppliesWhen,
        because: writeBecause,
        occurredAt: writeOccurredAt,
        originSessionId: resolvePrivateOriginSessionId(process.env),
        sensitivity: writeSensitivity,
        explicitIdempotencyKey: flagStr(flags, "idempotency-key"),
        allowRedactedReingest: flagBool(flags, "as-human"),
        ...(uploadedAttachments.length > 0
          ? { attachments: uploadedAttachments }
          : {}),
      });
      const retiredIds =
        writeRetires.length > 0
          ? engine.db.listRecordIdsRetiredBy(ctx.org.id, rec.id)
          : [];
      const echo = await buildWriteEcho({
        db: engine.db,
        sea: engine.sea,
        realms: routed.realms,
        mounts,
        actor,
        viewerRealmId: ctx.boundViewerRealmId,
        scope: effectiveScope,
        newRecord: rec,
        about: aboutRes.effectiveAbout,
        allowAliasResolution,
        retiredIds,
        writeScope: "self",
        strictAbout,
        localActor: localActorRetry,
      });
      const payloadOut = {
        ...rec,
        realmPath: routed.realm.path,
        routedBy: routed.routedBy,
        aboutSource: aboutRes.aboutSource,
        ...(aboutRes.ignoredDefaultAbout.length > 0
          ? { ignoredDefaultAbout: aboutRes.ignoredDefaultAbout }
          : {}),
        ...(echo.relatedActive ? { relatedActive: echo.relatedActive } : {}),
        ...(echo.proposalHint ? { proposalHint: echo.proposalHint } : {}),
        ...(echo.openProposalsOnObject
          ? { openProposalsOnObject: echo.openProposalsOnObject }
          : {}),
        ...(retiredIds.length > 0 ? { retiredIds } : {}),
        ...(echo.boundRules ? { boundRules: echo.boundRules } : {}),
        ...(echo.applicableGuidance
          ? { applicableGuidance: echo.applicableGuidance }
          : {}),
        ...(echo.guidanceDigest !== undefined
          ? { guidanceDigest: echo.guidanceDigest }
          : {}),
        ...(echo.resolvedViaAlias
          ? { resolvedViaAlias: echo.resolvedViaAlias }
          : {}),
        ...(echo.unfiled ? { unfiled: true } : {}),
        ...(echo.suggestedObjects
          ? { suggestedObjects: echo.suggestedObjects }
          : {}),
        ...(echo.suggestionsSkipped ? { suggestionsSkipped: true } : {}),
        ...(echo.createObjectHint
          ? { createObjectHint: echo.createObjectHint }
          : {}),
        ...(echo.unlinkedBodyMentions
          ? { unlinkedBodyMentions: echo.unlinkedBodyMentions }
          : {}),
      };
      output(
        payloadOut,
        formatWriteResultMarkdown({
          title: `Written [${rec.kind}] -> \`${routed.realm.path}\` (routed: ${routed.routedBy})`,
          payloadOut,
          echo,
          ifRulesChangedDigests,
        }),
      );
      return;
    }

    // ======== MANAGEMENT / STRUCTURE / HUMAN-ONLY NOUN-VERB COMMANDS ========

    if (cmd === "admin") {
      if (sub === "init") {
        assertAllowedFlags(flags, ["personal", "policy"], "admin init");
        const existing = engine.ledger.listOrgs();
        if (existing.length > 0) {
          const rootRealm = engine.db.getRealmByPath(existing[0]!.id, "/");
          const res = {
            initialized: false,
            homeDir: engine.homeDir,
            org: existing[0],
            rootRealm: rootRealm ?? null,
          };
          output(res, formatGenericMarkdown("Initialized (existing)", res));
          return;
        }
        const created = engine.ledger.createOrg({
          name: flagStr(flags, "org") ?? "Personal",
          isPersonalRoot: !flags["personal"]
            ? true
            : flagBool(flags, "personal"),
          policy: flagStr(flags, "policy") as OrgPolicy | undefined,
        });
        const res = { initialized: true, homeDir: engine.homeDir, ...created };
        output(res, formatGenericMarkdown("Initialized", res));
        return;
      }
      if (sub === "doctor") {
        assertAllowedFlags(flags, [], "admin doctor");
        const ctx = resolveSessionContext({ engine, flags });
        const treeRes = engine.sea.tree({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          depth: "all",
          includeObjects: true,
          scopeCeiling: ctx.boundScope,
        });
        const doctorMounts = engine.db.listMounts();
        const governanceCtx = collectDoctorGovernanceContext({
          db: engine.db,
          realms: ctx.realms,
          mounts: doctorMounts,
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          orgId: ctx.org.id,
          tree: treeRes,
          scope: ctx.boundScope,
        });
        const report = runRealmDoctor(
          treeRes,
          engine.db.getStorageBloatStats(),
          governanceCtx,
          {
            db: engine.db,
            realms: ctx.realms,
            mounts: doctorMounts,
            actor,
            viewerRealmId: ctx.boundViewerRealmId,
            scope: ctx.boundScope,
            visibleRealmIds: ctx.boundScope.readableLedgerIds,
            visibleSeabedRealmIds: ctx.boundScope.readableSeabedIds,
            embedderConfigured: engine.embedder.configured,
            embedderModel: engine.embedder.modelId,
            ...(engine.embedder.configured && engine.embedder.dimensions > 0
              ? { embedderDimensions: engine.embedder.dimensions }
              : {}),
            includeBackupFreshness: true,
          },
        );
        output(report, formatDoctorMarkdown(report));
        return;
      }
      if (sub === "backup") {
        assertAllowedFlags(flags, ["out", "bundle"], "admin backup");
        const rawBundleFlag = flags["bundle"];
        if (
          rawBundleFlag !== undefined &&
          rawBundleFlag !== true &&
          rawBundleFlag !== false &&
          rawBundleFlag !== "true" &&
          rawBundleFlag !== "false"
        ) {
          throw new MindError(
            "INVALID_INPUT",
            `Flag "--bundle" expects a boolean value, got "${String(rawBundleFlag)}"`,
            { try: "meru-mind admin backup --out ./backups/mind.mmb --bundle" },
          );
        }
        const outPath = requireFlag(flags, "out", "admin backup");
        const isLocalAttachments = engine.attachmentStorage.kind === "local";
        const attachmentsDir = isLocalAttachments
          ? engine.attachmentStorage instanceof LocalSignedAttachmentAdapter
            ? engine.attachmentStorage.getBlobsDir()
            : path.join(path.resolve(engine.homeDir), "attachments", "blobs")
          : undefined;
        if (flagBool(flags, "bundle")) {
          if (!isLocalAttachments || !attachmentsDir) {
            throw new MindError(
              "INVALID_INPUT",
              "Bundle backups (--bundle) require local attachment storage",
            );
          }
          const resolveCanonicalForGuard = (rawTarget: string): string => {
            const abs = path.resolve(rawTarget);
            const missingTail: string[] = [];
            let cur = abs;
            while (!fs.existsSync(cur)) {
              const parent = path.dirname(cur);
              if (parent === cur) break;
              missingTail.unshift(path.basename(cur));
              cur = parent;
            }
            const baseReal = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
            return missingTail.length > 0
              ? path.join(baseReal, ...missingTail)
              : baseReal;
          };
          const canonicalHome = resolveCanonicalForGuard(engine.homeDir);
          const canonicalOut = resolveCanonicalForGuard(outPath);
          const relFromHome = path.relative(canonicalHome, canonicalOut);
          if (
            relFromHome === "" ||
            (!relFromHome.startsWith("..") && !path.isAbsolute(relFromHome))
          ) {
            throw new MindError(
              "INVALID_INPUT",
              `Bundle backup destination "${outPath}" cannot resolve to or inside the store home directory "${engine.homeDir}"`,
              {
                try: "Choose an --out path outside MERU_MIND_HOME (e.g. ./backups/mind.mmb)",
              },
            );
          }
          const bundle = createBackupBundle({
            db: engine.db,
            homeDir: engine.homeDir,
            destDir: outPath,
            attachmentsDir,
            appVersion: MERU_MIND_VERSION,
          });
          const res = {
            backedUp: true,
            format: bundle.format,
            outPath: bundle.bundleDir,
            createdAt: bundle.createdAt,
            schemaVersion: bundle.schemaVersion,
            appVersion: bundle.appVersion,
            database: bundle.database,
            activeAttachmentCount: bundle.activeAttachmentCount,
            legacyBlobCount: bundle.legacyBlobCount,
            driveFileCount: bundle.driveFileCount,
            coverage: bundle.coverage,
          };
          output(
            res,
            formatGenericMarkdown("Atomic 4-Surface Backup Bundle Created", res),
          );
          return;
        }
        engine.db.vacuumInto(outPath);
        const createdAt = new Date().toISOString();
        engine.db.setMeta("last_backup_at", createdAt);
        engine.db.setMeta("last_backup_format", "sqlite");
        const activeAttachmentCount = engine.db.countActiveEntryBlobs();
        const attachmentsNote =
          activeAttachmentCount > 0
            ? isLocalAttachments
              ? `SQLite snapshot (VACUUM INTO) covers text memory and attachment metadata only; SQLite runs in WAL mode (mind.sqlite, mind.sqlite-wal, mind.sqlite-shm), so NEVER copy mind.sqlite alone, and copying ${attachmentsDir} online can race with concurrent writes or redactions. For a consistent attachment backup, either take an atomic filesystem/volume snapshot covering ${path.resolve(engine.homeDir)} (including mind.sqlite, mind.sqlite-wal, mind.sqlite-shm, and ${attachmentsDir}) OR stop/quiesce meru-mind serve (pausing attachment mutations), run meru-mind admin backup (VACUUM INTO), and copy ${attachmentsDir} while stopped/quiesced. On restore, verify every active entry_blobs.storage_key, bytes, and sha256 (SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL) exists in ${attachmentsDir} with matching byte length and SHA-256.`
              : "SQLite snapshot (VACUUM INTO) covers text memory and attachment metadata only; SQLite runs in WAL mode (mind.sqlite, mind.sqlite-wal, mind.sqlite-shm), so NEVER copy mind.sqlite alone, and copying external attachment storage online can race with concurrent writes or redactions. Stop/quiesce attachment mutations, run meru-mind admin backup (VACUUM INTO), and snapshot your external attachment store coherently; on restore, verify every active entry_blobs.storage_key, bytes, and sha256 (SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL) exists with matching byte length and SHA-256."
            : undefined;
        const res = {
          backedUp: true,
          outPath,
          createdAt,
          activeAttachmentCount,
          ...(attachmentsDir ? { attachmentsDir } : {}),
          ...(attachmentsNote ? { attachmentsNote } : {}),
        };
        output(res, formatGenericMarkdown("Atomic Backup Created (VACUUM INTO)", res));
        return;
      }
      if (sub === "sync-embeddings") {
        assertAllowedFlags(
          flags,
          ["batch-size", "max-items", "retry-failed"],
          "admin sync-embeddings",
        );
        const rawRetryFailed = flags["retry-failed"];
        if (
          rawRetryFailed !== undefined &&
          rawRetryFailed !== true &&
          rawRetryFailed !== false &&
          rawRetryFailed !== "true" &&
          rawRetryFailed !== "false"
        ) {
          throw new MindError(
            "INVALID_INPUT",
            `Flag "--retry-failed" expects a boolean value, got "${String(rawRetryFailed)}"`,
            { try: "meru-mind admin sync-embeddings --retry-failed" },
          );
        }
        const res = await engine.sea.syncEmbeddings({
          batchSize: parseIntFlag(flags, "batch-size", { min: 1, max: 512 }),
          maxItems: parseIntFlag(flags, "max-items", { min: 1 }),
          ...(flagBool(flags, "retry-failed") ? { retryFailed: true } : {}),
        });
        output(res, formatGenericMarkdown("Embeddings Synced", res));
        return;
      }
      if (sub === "rebuild") {
        assertAllowedFlags(flags, ["no-restore-drive"], "admin rebuild");
        const res = await engine.sea.rebuild({
          restoreDrive: !flagBool(flags, "no-restore-drive"),
        });
        output(res, formatGenericMarkdown("Rebuild Completed", res));
        return;
      }
      if (sub === "export-slice") {
        assertAllowedFlags(flags, ["in", "out"], "admin export-slice");
        const ctx = resolveSessionContext({ engine, flags });
        const inRef = flagStr(flags, "in") ?? third;
        const targetId = inRef
          ? resolveVisibleRealm({
              realms: ctx.realms,
              orgId: ctx.org.id,
              ref: inRef,
              scope: ctx.boundScope,
            }).id
          : ctx.boundViewerRealmId;
        const res = await engine.slice.exportSlice({
          actor,
          viewerRealmId: targetId,
          outDir: requireFlag(flags, "out", "admin export-slice"),
        });
        output(res, formatGenericMarkdown("Slice Exported", res));
        return;
      }
      if (sub === "export-md") {
        assertAllowedFlags(
          flags,
          ["in", "out", "include-confidential", "dry-run"],
          "admin export-md",
        );
        const ctx = resolveSessionContext({ engine, flags });
        const outDir = flagStr(flags, "out") ?? third;
        if (!outDir) {
          throw new MindError(
            "INVALID_INPUT",
            "Missing output directory for 'admin export-md <out-dir>'",
            { try: "meru-mind admin export-md ./export-wiki --dry-run" },
          );
        }
        const res = exportRecordsAsMarkdown({
          db: engine.db,
          viewerRealmId: ctx.boundViewerRealmId,
          outDir,
          targetRealmRef: flagStr(flags, "in"),
          includeConfidential: flagBool(flags, "include-confidential"),
          dryRun: flagBool(flags, "dry-run"),
        });
        output(res, formatExportMdMarkdown(res));
        return;
      }
      if (sub === "archive-seabed") {
        assertAllowedFlags(
          flags,
          [
            "unarchive",
            "source-ref-prefix",
            "source-ref-pattern",
            "id",
            "kind",
            "in",
            "created-before",
            "occurred-before",
            "reason",
            "dry-run",
          ],
          "admin archive-seabed",
        );
        if (actor.kind !== "human") {
          throw new MindError(
            "ACCESS_DENIED",
            `Local admin archive-seabed requires --as-human (actor "${actor.id}" is "${actor.kind}")`,
            {
              try: "meru-mind admin archive-seabed --source-ref-prefix <prefix> --dry-run --as-human",
            },
          );
        }
        const ctx = resolveSessionContext({ engine, flags });
        const inRef = flagStr(flags, "in");
        const targetRealmId = inRef
          ? resolveVisibleRealm({
              realms: ctx.realms,
              orgId: ctx.org.id,
              ref: inRef,
              scope: ctx.boundScope,
            }).id
          : undefined;
        const ids = flagMulti(multiFlags, "id");
        const rawKind = flagStr(flags, "kind")?.trim().toLowerCase();
        const action = flagBool(flags, "unarchive") ? "unarchive" : "archive";
        const res = engine.ledger.archiveSeabedEntries({
          actor,
          orgId: ctx.org.id,
          action,
          ...(ids.length > 0 ? { ids } : {}),
          sourceRefPrefix: flagStr(flags, "source-ref-prefix"),
          sourceRefPattern: flagStr(flags, "source-ref-pattern"),
          kind: rawKind as SeabedKind | undefined,
          realmId: targetRealmId,
          createdBefore: flagStr(flags, "created-before"),
          occurredBefore: flagStr(flags, "occurred-before"),
          reason: flagStr(flags, "reason"),
          dryRun: flagBool(flags, "dry-run"),
        });
        const title = res.dryRun
          ? `Seabed ${res.action === "archive" ? "Archive" : "Unarchive"} Dry Run`
          : `Seabed ${res.action === "archive" ? "Archived" : "Unarchived"}`;
        output(res, formatGenericMarkdown(title, res));
        return;
      }
      if (sub === "reclassify") {
        assertAllowedFlags(
          flags,
          ["manifest", "undo-out", "dry-run"],
          "admin reclassify",
        );
        if (actor.kind !== "human") {
          throw new MindError(
            "ACCESS_DENIED",
            `Local admin reclassify requires --as-human (actor "${actor.id}" is "${actor.kind}")`,
            {
              try: "meru-mind admin reclassify --manifest <file.jsonl> --dry-run --as-human",
            },
          );
        }
        const manifestPath = requireFlag(flags, "manifest", "admin reclassify");
        const dryRun = flagBool(flags, "dry-run");
        const undoOutFlag = flagStr(flags, "undo-out");
        let rawManifest: string;
        try {
          rawManifest = fs.readFileSync(manifestPath, "utf8");
        } catch (err) {
          throw new MindError(
            "NOT_FOUND",
            `Cannot read reclassify manifest "${manifestPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const manifestItems: ReclassifyManifestItem[] = [];
        const lines = rawManifest.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!.trim();
          if (!line) continue;
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch (err) {
            throw new MindError(
              "INVALID_INPUT",
              `Invalid JSON on line ${i + 1} of "${manifestPath}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          manifestItems.push(parsed as ReclassifyManifestItem);
        }
        const ctx = resolveSessionContext({ engine, flags });
        const res = engine.ledger.reclassifyRecords({
          actor,
          orgId: ctx.org.id,
          items: manifestItems,
          dryRun,
        });
        let undoOutPath: string | undefined;
        if (!dryRun) {
          undoOutPath = undoOutFlag?.trim() || `${manifestPath}.undo.jsonl`;
          const resolvedUndoPath = path.resolve(undoOutPath);
          const undoDir = path.dirname(resolvedUndoPath);
          fs.mkdirSync(undoDir, { recursive: true });
          const undoJsonl =
            res.undoManifest.map((item) => JSON.stringify(item)).join("\n") +
            "\n";
          const tmpUndoPath = path.join(
            undoDir,
            `.${path.basename(resolvedUndoPath)}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString("hex")}.tmp`,
          );
          let fd: number | undefined;
          try {
            fd = fs.openSync(
              tmpUndoPath,
              fs.constants.O_WRONLY |
                fs.constants.O_CREAT |
                fs.constants.O_EXCL,
              0o600,
            );
            fs.writeFileSync(fd, undoJsonl, "utf8");
            fs.fsyncSync(fd);
            fs.closeSync(fd);
            fd = undefined;
            fs.renameSync(tmpUndoPath, resolvedUndoPath);
          } catch (err) {
            if (fd !== undefined) {
              try {
                fs.closeSync(fd);
              } catch {
                // ignore close error
              }
            }
            try {
              fs.rmSync(tmpUndoPath, { force: true });
            } catch {
              // ignore temp cleanup error
            }
            throw err;
          }
        }
        const outPayload = {
          ...res,
          ...(undoOutPath ? { undoOutPath } : {}),
        };
        const title = dryRun
          ? "Record Reclassify Dry Run"
          : "Records Reclassified";
        output(outPayload, formatGenericMarkdown(title, outPayload));
        return;
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown admin subcommand "${sub ?? ""}"`,
        { try: "meru-mind admin --help" },
      );
    }

    if (cmd === "token") {
      if (actor.kind !== "human") {
        throw new MindError(
          "ACCESS_DENIED",
          `Local token management requires --as-human (actor "${actor.id}" is "${actor.kind}")`,
          { try: "meru-mind token list --as-human" },
        );
      }
      const assertValidBoolFlag = (flagName: string): void => {
        const raw = flags[flagName];
        if (
          raw !== undefined &&
          raw !== true &&
          raw !== false &&
          raw !== "true" &&
          raw !== "false"
        ) {
          throw new MindError(
            "INVALID_INPUT",
            `Flag --${flagName} must be a boolean, got "${String(raw)}"`,
          );
        }
      };
      const orgId = resolveAdminOrgId(engine, orgFlag);
      if (sub === "create") {
        assertAllowedFlags(
          flags,
          [
            "actor-id",
            "kind",
            "role",
            "in",
            "write-scope",
            "no-pulse",
            "strict-about",
            "require-about",
            "family",
            "label",
          ],
          "token create",
        );
        assertValidBoolFlag("no-pulse");
        assertValidBoolFlag("strict-about");
        assertValidBoolFlag("require-about");
        const targetActorId = requireFlag(flags, "actor-id", "token create");
        const targetKind = requireFlag(flags, "kind", "token create") as
          | "human"
          | "agent";
        const boundRealmInput = flagStr(flags, "in");
        const rawRole = flagStr(flags, "role");
        if (
          rawRole !== undefined &&
          rawRole !== "admin" &&
          rawRole !== "member"
        ) {
          throw new MindError(
            "INVALID_INPUT",
            `Flag --role must be "admin" or "member", got "${rawRole}"`,
          );
        }
        const rootRealm = engine.db.getRealmByPath(orgId, "/");
        const isRootInput =
          !boundRealmInput?.trim() ||
          boundRealmInput.trim() === "/" ||
          (rootRealm !== null && boundRealmInput.trim() === rootRealm.id);
        const existingActor = engine.db.getActor(orgId, targetActorId);
        // Preserve local bootstrap behavior: local --as-human token create for a brand-new root-realm human
        // defaults to admin unless --role is explicitly passed (never elevating an existing member silently).
        const resolvedRole: ActorRole | undefined =
          (rawRole as ActorRole | undefined) ??
          (targetKind === "human" && isRootInput && !existingActor
            ? "admin"
            : undefined);
        const minted = createAuthToken({
          db: engine.db,
          orgId,
          actorId: targetActorId,
          actorKind: targetKind,
          actorFamily: flagStr(flags, "family"),
          actorRole: resolvedRole,
          boundRealmId: boundRealmInput,
          writeScope: flagStr(flags, "write-scope") as TokenWriteScope | undefined,
          noPulse: flagBool(flags, "no-pulse"),
          strictAbout: flagBool(flags, "strict-about"),
          requireAbout: flagBool(flags, "require-about"),
          label: flagStr(flags, "label"),
          createdBy: actor.id,
        });
        output(
          minted,
          formatGenericMarkdown(
            "Token Created (plaintext shown ONCE — store securely)",
            minted,
          ),
        );
        return;
      }
      if (sub === "list") {
        assertAllowedFlags(flags, ["all"], "token list");
        const tokens = engine.db
          .listTokens(orgId, flagBool(flags, "all"))
          .map(toPublicToken);
        output(tokens, formatTokenListMarkdown(tokens));
        return;
      }
      if (sub === "update") {
        assertAllowedFlags(
          flags,
          [
            "strict-about",
            "no-strict-about",
            "require-about",
            "no-require-about",
            "no-pulse",
            "pulse",
          ],
          "token update",
        );
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "token update requires <tokenId>", {
            try: "meru-mind token update tok_... --strict-about --as-human",
          });
        }
        assertValidBoolFlag("strict-about");
        assertValidBoolFlag("no-strict-about");
        assertValidBoolFlag("require-about");
        assertValidBoolFlag("no-require-about");
        assertValidBoolFlag("no-pulse");
        assertValidBoolFlag("pulse");
        if ("strict-about" in flags && "no-strict-about" in flags) {
          throw new MindError(
            "INVALID_INPUT",
            "Cannot combine --strict-about and --no-strict-about",
          );
        }
        if ("require-about" in flags && "no-require-about" in flags) {
          throw new MindError(
            "INVALID_INPUT",
            "Cannot combine --require-about and --no-require-about",
          );
        }
        if ("no-pulse" in flags && "pulse" in flags) {
          throw new MindError(
            "INVALID_INPUT",
            "Cannot combine --no-pulse and --pulse",
          );
        }
        const strictAbout =
          "strict-about" in flags
            ? flagBool(flags, "strict-about")
            : "no-strict-about" in flags
              ? !flagBool(flags, "no-strict-about")
              : undefined;
        const requireAbout =
          "require-about" in flags
            ? flagBool(flags, "require-about")
            : "no-require-about" in flags
              ? !flagBool(flags, "no-require-about")
              : undefined;
        const noPulse =
          "no-pulse" in flags
            ? flagBool(flags, "no-pulse")
            : "pulse" in flags
              ? !flagBool(flags, "pulse")
              : undefined;
        const updated = updateAuthToken({
          db: engine.db,
          orgId,
          tokenId: third.trim(),
          actorId: actor.id,
          strictAbout,
          requireAbout,
          noPulse,
        });
        output(updated, formatGenericMarkdown("Token Updated", updated));
        return;
      }
      if (sub === "revoke") {
        assertAllowedFlags(flags, [], "token revoke");
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "token revoke requires <tokenId>", {
            try: "meru-mind token revoke tok_... --as-human",
          });
        }
        const revoked = engine.db.revokeToken(
          orgId,
          third.trim(),
          new Date().toISOString(),
        );
        const res = { tokenId: third.trim(), revoked };
        output(res, formatGenericMarkdown("Token Revoked", res));
        return;
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown token subcommand "${sub ?? ""}"`,
        { try: "meru-mind token --help" },
      );
    }

    if (cmd === "invite") {
      if (actor.kind !== "human") {
        throw new MindError(
          "ACCESS_DENIED",
          `Local invite management requires --as-human (actor "${actor.id}" is "${actor.kind}")`,
          { try: "meru-mind invite list --as-human" },
        );
      }
      const orgId = resolveAdminOrgId(engine, orgFlag);
      if (sub === "create") {
        assertAllowedFlags(
          flags,
          ["actor-id", "kind", "role", "in", "ttl-hours"],
          "invite create",
        );
        const rawRole = flagStr(flags, "role") ?? "member";
        if (rawRole !== "admin" && rawRole !== "member") {
          throw new MindError(
            "INVALID_INPUT",
            `Flag --role must be "admin" or "member", got "${rawRole}"`,
          );
        }
        const created = createInvite({
          db: engine.db,
          orgId,
          actorId: requireFlag(flags, "actor-id", "invite create"),
          actorKind: (flagStr(flags, "kind") ?? "human") as "human" | "agent",
          actorRole: rawRole,
          boundRealmRef: flagStr(flags, "in") ?? null,
          createdBy: actor.id,
          ttlHours: parseIntFlag(flags, "ttl-hours", { min: 1 }),
          publicBaseUrl: process.env.MERU_MIND_PUBLIC_URL?.trim() || null,
        });
        output(created, formatGenericMarkdown("Invite Created (code shown ONCE)", created));
        return;
      }
      if (sub === "list") {
        assertAllowedFlags(flags, [], "invite list");
        const invites = engine.db.listInvites(orgId).map(toPublicInvite);
        output({ invites }, formatGenericMarkdown("Invites", { invites }));
        return;
      }
      if (sub === "revoke") {
        assertAllowedFlags(flags, [], "invite revoke");
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "invite revoke requires <inviteId>", {
            try: "meru-mind invite revoke inv_... --as-human",
          });
        }
        const revoked = engine.db.revokeInvite(
          orgId,
          third.trim(),
          new Date().toISOString(),
        );
        const res = { inviteId: third.trim(), revoked };
        output(res, formatGenericMarkdown("Invite Revoked", res));
        return;
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown invite subcommand "${sub ?? ""}"`,
        { try: "meru-mind invite --help" },
      );
    }

    if (cmd === "actor") {
      if (actor.kind !== "human") {
        throw new MindError(
          "ACCESS_DENIED",
          `Local actor management requires --as-human (actor "${actor.id}" is "${actor.kind}")`,
          { try: "meru-mind actor list --as-human" },
        );
      }
      const orgId = resolveAdminOrgId(engine, orgFlag);
      if (sub === "list") {
        assertAllowedFlags(flags, [], "actor list");
        const res = {
          actors: engine.db.listActors(orgId),
          identities: engine.db.listIdentities(orgId),
          disabledActors: engine.db.listDisabledActors(orgId),
        };
        output(res, formatGenericMarkdown("Actors, SSO Identities & Disabled Actors", res));
        return;
      }
      if (sub === "set-role") {
        assertAllowedFlags(flags, ["role"], "actor set-role");
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_INPUT",
            "actor set-role requires <actorId> --role admin|member",
            {
              try: "meru-mind actor set-role alice --role admin --as-human",
            },
          );
        }
        const targetActorId = third.trim();
        const rawRole = requireFlag(flags, "role", "actor set-role");
        if (rawRole !== "admin" && rawRole !== "member") {
          throw new MindError(
            "INVALID_INPUT",
            `Flag --role must be "admin" or "member", got "${rawRole}"`,
          );
        }
        const updated = engine.db.transaction(() => {
          if (rawRole === "member") {
            const existing = engine.db.getActor(orgId, targetActorId);
            if (
              existing?.role === "admin" &&
              !engine.db.isActorDisabled(orgId, targetActorId) &&
              engine.db.countActiveAdmins(orgId) <= 1
            ) {
              throw new MindError(
                "CONFLICT",
                "Cannot demote the last active organization administrator.",
              );
            }
          }
          return engine.db.setActorRole(orgId, targetActorId, rawRole);
        });
        const res = {
          actorId: updated.actorId,
          role: updated.role,
          displayName: updated.displayName,
          updatedAt: updated.updatedAt,
        };
        output(res, formatGenericMarkdown("Actor Role Updated", res));
        return;
      }
      if (sub === "disable") {
        assertAllowedFlags(flags, ["reason"], "actor disable");
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "actor disable requires <actorId>", {
            try: "meru-mind actor disable alice --as-human",
          });
        }
        const targetActorId = third.trim();
        const disabledAt = new Date().toISOString();
        const dbRes = engine.db.transaction(() => {
          const existing = engine.db.getActor(orgId, targetActorId);
          if (
            existing?.role === "admin" &&
            !engine.db.isActorDisabled(orgId, targetActorId) &&
            engine.db.countActiveAdmins(orgId) <= 1
          ) {
            throw new MindError(
              "CONFLICT",
              "Cannot disable the last active organization administrator.",
            );
          }
          return engine.db.disableActor({
            orgId,
            actorId: targetActorId,
            reason: flagStr(flags, "reason") ?? null,
            disabledBy: actor.id,
            disabledAt,
          });
        });
        const res = { actorId: targetActorId, disabled: true, disabledAt, ...dbRes };
        output(res, formatGenericMarkdown("Actor Disabled", res));
        return;
      }
      if (sub === "enable") {
        assertAllowedFlags(flags, [], "actor enable");
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "actor enable requires <actorId>", {
            try: "meru-mind actor enable alice --as-human",
          });
        }
        const enabled = engine.db.enableActor(orgId, third.trim());
        const res = { actorId: third.trim(), enabled };
        output(res, formatGenericMarkdown("Actor Enabled", res));
        return;
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown actor subcommand "${sub ?? ""}"`,
        { try: "meru-mind actor --help" },
      );
    }

    if (cmd === "work") {
      const ctx = resolveSessionContext({ engine, flags });
      const surface = new LocalMindSurface({
        engine,
        principal: {
          tokenId: null,
          orgId: ctx.org.id,
          actor,
          boundRealmId: ctx.boundViewerRealmId,
          boundSource: ctx.boundSource,
          authKind: "local",
        },
        ownsEngine: false,
      });
      try {
        if (sub === "bind") {
          assertAllowedFlags(
            flags,
            ["in", "provider", "config", "team", "project", "repo", "token-env"],
            "work bind",
          );
          let config: Record<string, unknown> = {};
          const rawConfig = flagStr(flags, "config");
          if (rawConfig) {
            try {
              const parsed = JSON.parse(rawConfig) as unknown;
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                throw new Error("must be a JSON object");
              }
              config = parsed as Record<string, unknown>;
            } catch (err) {
              throw new MindError(
                "INVALID_INPUT",
                `Invalid --config JSON: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          const provider = requireFlag(flags, "provider", "work bind");
          const team = flagStr(flags, "team");
          const project = flagStr(flags, "project");
          const repo = flagStr(flags, "repo");
          const tokenEnv = flagStr(flags, "token-env");
          if (team) config.teamKey = team;
          if (project) config.projectSlug = project;
          if (repo) {
            const slash = repo.indexOf("/");
            if (slash > 0 && slash < repo.length - 1) {
              config.owner = repo.slice(0, slash);
              config.repo = repo.slice(slash + 1);
            } else {
              config.repo = repo;
            }
          }
          if (tokenEnv) {
            const envRef = tokenEnv.startsWith("env:")
              ? tokenEnv
              : `env:${tokenEnv}`;
            if (provider === "linear") {
              config.apiKeyRef = envRef;
            } else {
              config.tokenRef = envRef;
            }
          }
          const res = await surface.bindWork({
            realmRef: requireFlag(flags, "in", "work bind"),
            provider,
            config,
          });
          output(res, formatGenericMarkdown("Work Provider Bound", res));
          return;
        }
        if (sub === "unbind") {
          assertAllowedFlags(flags, ["in"], "work unbind");
          const realmRef = requireFlag(flags, "in", "work unbind");
          const unbound = await surface.unbindWork({ realmRef });
          output({ realmRef, unbound }, formatGenericMarkdown("Work Provider Unbound", { realmRef, unbound }));
          return;
        }
        if (sub === "list") {
          assertAllowedFlags(flags, [], "work list");
          const bindings = await surface.listWorkBindings();
          output(bindings, formatGenericMarkdown("Work Provider Bindings", bindings));
          return;
        }
        if (sub === "ready") {
          assertAllowedFlags(flags, ["in", "limit", "cursor"], "work ready");
          const res = await surface.listReadyWork({
            realmRef: flagStr(flags, "in"),
            limit: parseIntFlag(flags, "limit", { min: 1 }),
            cursor: flagStr(flags, "cursor"),
          });
          output(res, formatGenericMarkdown("Ready Work Items", res));
          return;
        }
        if (sub === "resolve") {
          assertAllowedFlags(flags, ["in"], "work resolve");
          const items = positionals.slice(2).filter(Boolean);
          if (items.length === 0) {
            throw new MindError(
              "INVALID_INPUT",
              "work resolve requires one or more <itemRef> arguments",
              { try: "meru-mind work resolve OPS-42 --in /ops" },
            );
          }
          const res = await surface.resolveWork({
            realmRef: flagStr(flags, "in"),
            items,
          });
          output(res, formatGenericMarkdown("Resolved Work Items", res));
          return;
        }
        throw new MindError(
          "UNKNOWN_COMMAND",
          `Unknown work subcommand "${sub ?? ""}"`,
          { try: "meru-mind work --help" },
        );
      } finally {
        await surface.close();
      }
    }

    if (cmd === "org") {
      if (sub === "list") {
        assertAllowedFlags(flags, [], "org list");
        const orgs = engine.ledger.listOrgs();
        const md = [
          `# Organizations (${orgs.length})`,
          "",
          ...orgs.map(
            (o) => `- **${o.name}** (\`${o.id}\`, policy: \`${o.policy}\`)`,
          ),
        ].join("\n");
        output(orgs, md);
        return;
      }
      if (sub === "create") {
        assertAllowedFlags(flags, ["name", "personal", "policy"], "org create");
        const res = engine.ledger.createOrg({
          name: requireFlag(flags, "name", "org create"),
          isPersonalRoot: flagBool(flags, "personal"),
          policy: flagStr(flags, "policy") as OrgPolicy | undefined,
        });
        output(res, formatGenericMarkdown("Organization Created", res));
        return;
      }
      if (sub === "set-policy") {
        assertAllowedFlags(flags, ["policy"], "org set-policy");
        const res = engine.ledger.setOrgPolicy({
          orgId: requireFlag(flags, "org", "org set-policy"),
          policy: requireFlag(flags, "policy", "org set-policy") as OrgPolicy,
          actor,
        });
        output(res, formatGenericMarkdown("Organization Policy Updated", res));
        return;
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown org subcommand "${sub ?? ""}"`,
        { try: "meru-mind org --help" },
      );
    }

    if (cmd === "realm") {
      if (sub === "create") {
        assertAllowedFlags(
          flags,
          ["parent", "slug", "name", "scope"],
          "realm create",
        );
        const orgId = resolveAdminOrgId(engine, orgFlag);
        const parentRef = requireFlag(flags, "parent", "realm create");
        const parentId = resolveAdminRealmId(engine, parentRef, orgId);
        const scope = requireFlag(flags, "scope", "realm create");
        const res = engine.ledger.createRealm({
          actor,
          orgId,
          parentId,
          slug: requireFlag(flags, "slug", "realm create"),
          name: requireFlag(flags, "name", "realm create"),
          scope,
        });
        output(res, formatGenericMarkdown("Realm Created", res));
        return;
      }
      if (sub === "set") {
        assertAllowedFlags(flags, ["name", "scope"], "realm set");
        const realmRef = third?.trim();
        if (!realmRef) {
          throw new MindError(
            "INVALID_INPUT",
            "Missing <realmRef> for 'realm set'",
            {
              try: 'meru-mind realm set /ops --scope "Include: ... Exclude: ..." --as-human',
            },
          );
        }
        const orgId = resolveAdminOrgId(engine, orgFlag);
        const realmId = resolveAdminRealmId(engine, realmRef, orgId);
        const res = engine.ledger.updateRealm({
          actor,
          orgId,
          realmId,
          name: flagStr(flags, "name"),
          scope: flagStr(flags, "scope"),
        });
        output(res, formatGenericMarkdown("Realm Updated", res));
        return;
      }
      if (sub === "archive") {
        assertAllowedFlags(flags, [], "realm archive");
        const realmRef = third?.trim();
        if (!realmRef) {
          throw new MindError(
            "INVALID_INPUT",
            "Missing <realmRef> for 'realm archive'",
            { try: "meru-mind realm archive /old-project --as-human" },
          );
        }
        const orgId = resolveAdminOrgId(engine, orgFlag);
        const realmId = resolveAdminRealmId(engine, realmRef, orgId);
        const res = engine.ledger.archiveRealm({ actor, orgId, realmId });
        output(res, formatGenericMarkdown("Realm Archived", res));
        return;
      }
      if (sub === "unarchive") {
        assertAllowedFlags(flags, [], "realm unarchive");
        const realmRef = third?.trim();
        if (!realmRef) {
          throw new MindError(
            "INVALID_INPUT",
            "Missing <realmRef> for 'realm unarchive'",
            { try: "meru-mind realm unarchive /old-project --as-human" },
          );
        }
        const orgId = resolveAdminOrgId(engine, orgFlag);
        const realmId = resolveAdminRealmId(engine, realmRef, orgId);
        const res = engine.ledger.unarchiveRealm({ actor, orgId, realmId });
        output(res, formatGenericMarkdown("Realm Unarchived", res));
        return;
      }
      if (sub === "list") {
        assertAllowedFlags(flags, ["all", "limit"], "realm list");
        const ctx = resolveSessionContext({ engine, flags });
        const includeArchived = flagBool(flags, "all");
        const rawOrgRealms = engine.db.listRealms(ctx.org.id);
        const archivedIds = new Set(
          rawOrgRealms
            .filter((r) => isRealmEffectivelyArchived(rawOrgRealms, r.id))
            .map((r) => r.id),
        );
        const allVisible = engine.ledger.listRealms({
          orgId: ctx.org.id,
          viewerRealmId: ctx.boundViewerRealmId,
          scopeCeiling: ctx.boundScope,
        });
        const hiddenArchived = includeArchived
          ? 0
          : allVisible.filter((r) => archivedIds.has(r.id)).length;
        const filtered = includeArchived
          ? allVisible
          : allVisible.filter((r) => !archivedIds.has(r.id));
        const limit = parseIntFlag(flags, "limit", { min: 1 }) ?? 50;
        const sliced = filtered.slice(0, limit);
        const omitted = Math.max(0, filtered.length - sliced.length);
        const md = [
          `# Realms (${sliced.length}/${filtered.length}${omitted > 0 ? `, omitted: ${omitted}` : ""})`,
          "",
          ...sliced.map((r) => {
            const arch = archivedIds.has(r.id) ? " [archived]" : "";
            const sc = r.scope ? ` | ${r.scope}` : "";
            return `- **${r.path}** — ${r.name}${arch} (\`${r.id}\`)${sc}`;
          }),
          ...(omitted > 0 ? [`... and ${omitted} more`] : []),
          ...(hiddenArchived > 0
            ? [
                "",
                `_(${hiddenArchived} archived realm(s) hidden; pass --all to show)_`,
              ]
            : []),
        ].join("\n");
        output(sliced, md);
        return;
      }
      if (sub === "mount") {
        assertAllowedFlags(
          flags,
          ["viewer", "target", "scope"],
          "realm mount",
        );
        const res = engine.ledger.mountRealm({
          actor,
          viewerRealmId: resolveAdminRealmId(
            engine,
            requireFlag(flags, "viewer", "realm mount"),
            orgFlag,
          ),
          targetRealmId: resolveAdminRealmId(
            engine,
            requireFlag(flags, "target", "realm mount"),
            orgFlag,
          ),
          scope: (flagStr(flags, "scope") as MountScope | undefined) ?? "all",
        });
        output(res, formatGenericMarkdown("Realm Mounted", res));
        return;
      }
      if (sub === "unmount") {
        assertAllowedFlags(flags, ["viewer", "target"], "realm unmount");
        const res = {
          removed: engine.ledger.unmountRealm({
            actor,
            viewerRealmId: resolveAdminRealmId(
              engine,
              requireFlag(flags, "viewer", "realm unmount"),
              orgFlag,
            ),
            targetRealmId: resolveAdminRealmId(
              engine,
              requireFlag(flags, "target", "realm unmount"),
              orgFlag,
            ),
          }),
        };
        output(res, formatGenericMarkdown("Realm Unmounted", res));
        return;
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown realm subcommand "${sub ?? ""}"`,
        { try: "meru-mind realm --help" },
      );
    }

    if (cmd === "entry") {
      if (sub === "move") {
        assertAllowedFlags(
          flags,
          ["to", "from", "ids-file", "dry-run"],
          "entry move",
        );
        const idsFromPos = positionals.slice(2).map((s) => s.trim()).filter(Boolean);
        const idsFile = flagStr(flags, "ids-file");
        const idsFromFile: string[] = [];
        if (idsFile) {
          const raw =
            idsFile === "-"
              ? fs.readFileSync(0, "utf8")
              : fs.readFileSync(idsFile, "utf8");
          for (const line of raw.split(/\r?\n/)) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith("#")) continue;
            for (const tok of trimmed.split(/\s+/)) {
              if (tok) idsFromFile.push(tok);
            }
          }
        }
        const entryIds = Array.from(new Set([...idsFromPos, ...idsFromFile]));
        if (entryIds.length === 0) {
          throw new MindError(
            "INVALID_INPUT",
            "Missing <entryId>... or --ids-file <path|-> for 'entry move'",
            {
              try: "meru-mind entry move <entryId> --to /ops --as-human",
            },
          );
        }
        const ctx = resolveSessionContext({ engine, flags });
        const toRef = requireFlag(flags, "to", "entry move");
        const fromRef = flagStr(flags, "from");
        const dryRun = flagBool(flags, "dry-run");
        const surface = new LocalMindSurface({
          engine,
          principal: {
            tokenId: null,
            orgId: ctx.org.id,
            actor,
            boundRealmId: ctx.boundViewerRealmId,
            boundSource: ctx.boundSource,
            authKind: "local",
          },
          ownsEngine: false,
        });
        try {
          const BATCH_SIZE = 250;
          const allMoved: Array<{
            id: string;
            entityType: "record" | "seabed";
            fromRealmId: string;
            fromRealmPath: string;
            toRealmId: string;
            toRealmPath: string;
            chainExpanded?: boolean;
          }> = [];
          const seenMovedIds = new Set<string>();
          const seenSkippedIds = new Set<string>();
          const allSkipped: string[] = [];
          let targetRealmId = "";
          let targetRealmPath = "";
          let batches = 0;

          for (let i = 0; i < entryIds.length; i += BATCH_SIZE) {
            const chunk = entryIds.slice(i, i + BATCH_SIZE);
            const part = await surface.move({
              entryIds: chunk,
              targetRealmRef: toRef,
              expectedFromRealmRef: fromRef,
              dryRun,
            });
            targetRealmId = part.targetRealmId;
            targetRealmPath = part.targetRealmPath;
            for (const item of part.moved) {
              if (!seenMovedIds.has(item.id)) {
                seenMovedIds.add(item.id);
                allMoved.push(item);
              }
            }
            for (const id of part.skippedAlreadyInTargetIds) {
              if (!seenMovedIds.has(id) && !seenSkippedIds.has(id)) {
                seenSkippedIds.add(id);
                allSkipped.push(id);
              }
            }
            batches += 1;
          }

          const merged = {
            dryRun,
            targetRealmId,
            targetRealmPath,
            moved: allMoved,
            skippedAlreadyInTargetIds: allSkipped,
            ...(batches > 1 ? { batches } : {}),
          };
          const mdLines = [
            `# Entry Move${merged.dryRun ? " (Dry Run)" : ""}: -> \`${merged.targetRealmPath}\``,
            `- Moved: ${merged.moved.length}${batches > 1 ? ` (${batches} batches)` : ""}`,
            `- Skipped (already in target): ${merged.skippedAlreadyInTargetIds.length}`,
            ...merged.moved.slice(0, 50).map(
              (m) =>
                `- \`${m.id}\` (${m.entityType}): \`${m.fromRealmPath}\` -> \`${m.toRealmPath}\`${m.chainExpanded ? " _(chain-expanded)_" : ""}`,
            ),
            ...(merged.moved.length > 50
              ? [`... and ${merged.moved.length - 50} more`]
              : []),
          ];
          output(merged, mdLines.join("\n"));
          return;
        } finally {
          await surface.close();
        }
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown entry subcommand "${sub ?? ""}"`,
        { try: "meru-mind entry --help" },
      );
    }

    if (cmd === "object") {
      if (sub === "create") {
        assertAllowedFlags(
          flags,
          ["in", "kind", "name", "parent", "alias", "if-not-exists"],
          "object create",
        );
        const rawIn = flagStr(flags, "in") ?? third;
        const kind = requireFlag(flags, "kind", "object create");
        const name = requireFlag(flags, "name", "object create");
        const ifNotExists = flagBool(flags, "if-not-exists");
        const rawAliases = multiFlags["alias"];
        validateObjectCreateBaseInputs({
          kind,
          name,
          targetRealmRef: rawIn,
          ifNotExists,
          aliases: rawAliases && rawAliases.length > 0 ? rawAliases : undefined,
        });
        const ctx = resolveSessionContext({ engine, flags });
        const parentRaw = flagStr(flags, "parent");
        const parentObjectId = parentRaw
          ? resolveSingleObjectIdForManage({
              engine,
              ctx,
              actor,
              rawRef: parentRaw,
            })
          : undefined;
        const createdRes = engine.objects.createObjectWithStatus({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          targetRealmRef: rawIn,
          parentObjectId,
          kind,
          name,
          aliases: rawAliases && rawAliases.length > 0 ? rawAliases : undefined,
          ifNotExists,
        });
        const outObj = ifNotExists
          ? {
              ...createdRes.object,
              created: createdRes.created,
              ...(createdRes.drift ? { drift: createdRes.drift } : {}),
            }
          : createdRes.object;
        output(
          outObj,
          formatObjectCreateMarkdown(
            createdRes,
            outObj,
            extractLocalActorRetryFlags(flags),
          ),
        );
        return;
      }
      if (sub === "move") {
        assertAllowedFlags(flags, ["parent"], "object move");
        const ctx = resolveSessionContext({ engine, flags });
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_REF",
            "object move requires an <objRef> argument",
            { try: "meru-mind object move service:api --parent none" },
          );
        }
        const objectId = resolveSingleObjectIdForManage({
          engine,
          ctx,
          actor,
          rawRef: third,
        });
        const parentRaw = requireFlag(flags, "parent", "object move").trim();
        const nextParentId =
          parentRaw.toLowerCase() === "none" ||
          parentRaw.toLowerCase() === "null"
            ? null
            : resolveSingleObjectIdForManage({
                engine,
                ctx,
                actor,
                rawRef: parentRaw,
              });
        const orgAdmin = isOrgRootHumanAdmin(engine.db, {
          orgId: ctx.org.id,
          actor,
          boundRealmId: ctx.boundViewerRealmId,
          authKind: "local",
        });
        const moved = engine.objects.moveObject({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          objectId,
          parentObjectId: nextParentId,
          scopeCeiling: ctx.boundScope,
          orgAdmin,
        });
        output(moved, formatGenericMarkdown("Object Moved", moved));
        return;
      }
      if (sub === "delete") {
        assertAllowedFlags(flags, [], "object delete");
        const ctx = resolveSessionContext({ engine, flags });
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_REF",
            "object delete requires an <objRef> argument",
            { try: "meru-mind object delete service:api" },
          );
        }
        const objectId = resolveSingleObjectIdForManage({
          engine,
          ctx,
          actor,
          rawRef: third,
        });
        const orgAdmin = isOrgRootHumanAdmin(engine.db, {
          orgId: ctx.org.id,
          actor,
          boundRealmId: ctx.boundViewerRealmId,
          authKind: "local",
        });
        const removed = engine.objects.deleteObject({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          objectId,
          scopeCeiling: ctx.boundScope,
          orgAdmin,
        });
        output(
          { removed },
          formatGenericMarkdown("Object Deleted", { removed }),
        );
        return;
      }
      if (sub === "link") {
        assertAllowedFlags(flags, ["to"], "object link");
        const ctx = resolveSessionContext({ engine, flags });
        const toFlag = flagStr(flags, "to")?.trim();
        const posTarget = fourth?.trim();
        if (toFlag && posTarget) {
          throw new MindError(
            "INVALID_INPUT",
            'Cannot pass both positional <objRef> and --to <objRef> to "object link"',
            { try: "meru-mind object link rec_... --to none" },
          );
        }
        const rawTargetRef = toFlag || posTarget;
        if (!third?.trim() || !rawTargetRef) {
          throw new MindError(
            "INVALID_INPUT",
            "object link requires <entryId> and <objRef> (or --to <objRef|none>)",
            { try: "meru-mind object link rec_... service:api" },
          );
        }
        const isExplicitNone = rawTargetRef.toLowerCase() === "none";
        const objectId = isExplicitNone
          ? null
          : resolveSingleObjectIdForManage({
              engine,
              ctx,
              actor,
              rawRef: rawTargetRef,
            });
        const orgAdmin = isOrgRootHumanAdmin(engine.db, {
          orgId: ctx.org.id,
          actor,
          boundRealmId: ctx.boundViewerRealmId,
          authKind: "local",
        });
        const link = engine.objects.linkEntryObject({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          entryId: third.trim(),
          objectId,
          scopeCeiling: ctx.boundScope,
          orgAdmin,
        });
        output(
          link,
          formatGenericMarkdown(
            isExplicitNone
              ? "Entry Marked as No-Object (--to none)"
              : "Entry Linked to Object",
            link,
          ),
        );
        return;
      }
      if (sub === "unlink") {
        assertAllowedFlags(flags, ["from"], "object unlink");
        const ctx = resolveSessionContext({ engine, flags });
        const fromFlag = flagStr(flags, "from")?.trim();
        const posTarget = fourth?.trim();
        if (fromFlag && posTarget) {
          throw new MindError(
            "INVALID_INPUT",
            'Cannot pass both positional <objRef> and --from <objRef> to "object unlink"',
            { try: "meru-mind object unlink rec_... service:api" },
          );
        }
        const rawTargetRef = fromFlag || posTarget;
        if (!third?.trim() || !rawTargetRef) {
          throw new MindError(
            "INVALID_INPUT",
            "object unlink requires <entryId> and <objRef> (or --from <objRef>)",
            { try: "meru-mind object unlink rec_... service:api" },
          );
        }
        const objectId = resolveSingleObjectIdForManage({
          engine,
          ctx,
          actor,
          rawRef: rawTargetRef,
        });
        const orgAdmin = isOrgRootHumanAdmin(engine.db, {
          orgId: ctx.org.id,
          actor,
          boundRealmId: ctx.boundViewerRealmId,
          authKind: "local",
        });
        const removed = engine.objects.unlinkEntryObject({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          entryId: third.trim(),
          objectId,
          scopeCeiling: ctx.boundScope,
          orgAdmin,
        });
        output(
          { removed },
          formatGenericMarkdown("Entry Unlinked from Object", { removed }),
        );
        return;
      }
      if (sub === "set") {
        assertAllowedFlags(
          flags,
          ["state", "label", "since", "because", "scope"],
          "object set",
        );
        const ctx = resolveSessionContext({ engine, flags });
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_REF",
            "object set requires an <objRef> argument",
            {
              try: "meru-mind object set service:api --state inactive --label deprecated --because rec_...",
            },
          );
        }
        const hasState = flagStr(flags, "state") !== undefined;
        const hasScope = flagStr(flags, "scope") !== undefined;
        if (hasState && hasScope) {
          throw new MindError(
            "INVALID_INPUT",
            'Cannot combine --state and --scope in a single "object set" call',
            {
              try: 'Run separate commands: meru-mind object set <ref> --scope "..." --as-human',
            },
          );
        }
        if (!hasState && !hasScope) {
          throw new MindError(
            "INVALID_INPUT",
            'object set requires either --state <active|inactive> or --scope "<text>"',
            { try: "meru-mind object --help" },
          );
        }
        if (
          hasScope &&
          (flagStr(flags, "label") !== undefined ||
            flagStr(flags, "since") !== undefined ||
            flagStr(flags, "because") !== undefined)
        ) {
          throw new MindError(
            "INVALID_INPUT",
            "--scope cannot be combined with --label, --since, or --because",
            { try: 'meru-mind object set <ref> --scope "<text>" --as-human' },
          );
        }
        const objectId = resolveSingleObjectIdForManage({
          engine,
          ctx,
          actor,
          rawRef: third,
        });
        const orgAdmin = isOrgRootHumanAdmin(engine.db, {
          orgId: ctx.org.id,
          actor,
          boundRealmId: ctx.boundViewerRealmId,
          authKind: "local",
        });
        if (hasScope) {
          const res = engine.objects.setObjectScope({
            actor,
            viewerRealmId: ctx.boundViewerRealmId,
            objectId,
            scope: flagStr(flags, "scope")!,
            scopeCeiling: ctx.boundScope,
            orgAdmin,
          });
          output(res, formatGenericMarkdown("Object Scope Updated", res));
          return;
        }
        const state = requireFlag(flags, "state", "object set") as ObjectState;
        const res = engine.objects.setObjectState({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          objectId,
          state,
          label: flagStr(flags, "label"),
          since: flagStr(flags, "since"),
          because: flagStr(flags, "because"),
          scopeCeiling: ctx.boundScope,
          orgAdmin,
        });
        output(res, formatGenericMarkdown("Object State Updated", res));
        return;
      }
      if (sub === "alias") {
        assertAllowedFlags(flags, ["add", "remove"], "object alias");
        const ctx = resolveSessionContext({ engine, flags });
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_REF",
            "object alias requires an <objRef> argument",
            { try: 'meru-mind object alias service:api --add "Billing API"' },
          );
        }
        const objectId = resolveSingleObjectIdForManage({
          engine,
          ctx,
          actor,
          rawRef: third,
        });
        const orgAdmin = isOrgRootHumanAdmin(engine.db, {
          orgId: ctx.org.id,
          actor,
          boundRealmId: ctx.boundViewerRealmId,
          authKind: "local",
        });
        const res = engine.objects.updateObjectAliases({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          objectId,
          add: multiFlags["add"] ?? [],
          remove: multiFlags["remove"] ?? [],
          scopeCeiling: ctx.boundScope,
          orgAdmin,
        });
        output(res, formatGenericMarkdown("Object Aliases Updated", res));
        return;
      }
      const subLower = (sub ?? "").trim().toLowerCase();
      const tryHint =
        subLower === "ls" || subLower === "list"
          ? "meru-mind ls <realm> --only objects"
          : "meru-mind object --help";
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown object subcommand "${sub ?? ""}"`,
        { try: tryHint },
      );
    }

    if (cmd === "file") {
      if (sub === "write") {
        assertAllowedFlags(
          flags,
          ["content", "file", "expected-version", "message"],
          "file write",
        );
        const ctx = resolveSessionContext({ engine, flags });
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_REF",
            "file write requires a <file:/realm/relPath> argument",
            {
              try: 'meru-mind file write file:/ops/sop.md --content "# SOP"',
            },
          );
        }
        const resolvedFile = resolveFileRef({
          realms: ctx.realms,
          orgId: ctx.org.id,
          ref: third,
          scope: ctx.boundScope,
          db: engine.db,
        });
        const localFile = flagStr(flags, "file");
        const content = localFile
          ? fs.readFileSync(localFile, "utf8")
          : requireFlag(flags, "content", "file write");
        const expectedVersion = parseIntFlag(flags, "expected-version", {
          min: 0,
        });
        const res = await engine.ledger.writeDriveFile({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          targetRealmId: resolvedFile.realm.id,
          relPath: resolvedFile.relPath,
          content,
          expectedVersion,
          message: flagStr(flags, "message"),
          allowRedactedReingest: flagBool(flags, "as-human"),
        });
        output(
          { ...res, ref: resolvedFile.canonicalRef },
          formatGenericMarkdown(`File Written (${resolvedFile.canonicalRef})`, res),
        );
        return;
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown file subcommand "${sub ?? ""}" (use 'meru-mind show file:...' to read, 'meru-mind ls --only files' to list)`,
        { try: "meru-mind file --help" },
      );
    }

    if (cmd === "rule") {
      const parseBindingModeFlag = (): RuleBindingMode | undefined => {
        if (!("binding-mode" in flags)) return undefined;
        const raw = flags["binding-mode"];
        if (raw === "preserve" || raw === "realm" || raw === "explicit") {
          return raw;
        }
        throw new MindError(
          "INVALID_INPUT",
          'Flag --binding-mode must be "preserve", "realm", or "explicit"',
          { reason: "invalid_binding_mode" },
        );
      };
      if (sub === "add") {
        assertAllowedFlags(
          flags,
          [
            "in",
            "title",
            "body",
            "methodology",
            "reclassify",
            "binding-mode",
            "about",
            "strict-about",
            "supersedes",
            "because",
            "occurred-at",
            "sensitivity",
            "idempotency-key",
          ],
          "rule add",
        );
        const ctx = resolveSessionContext({ engine, flags });
        const inRef = requireFlag(flags, "in", "rule add");
        const title = requireFlag(flags, "title", "rule add");
        const body = requireFlag(flags, "body", "rule add");
        const isMethodology = flagBool(flags, "methodology");
        const reclassify = flagBool(flags, "reclassify");
        const bindingMode = parseBindingModeFlag();
        const hasExplicitRuleStrict = "strict-about" in flags;
        const ruleStrictAbout = hasExplicitRuleStrict
          ? flagBool(flags, "strict-about")
          : parseStrictAboutEnv();
        const ruleRetryStrictAbout: boolean | undefined = hasExplicitRuleStrict
          ? ruleStrictAbout
          : undefined;
        const surface = new LocalMindSurface({
          engine,
          principal: {
            tokenId: null,
            orgId: ctx.org.id,
            actor,
            boundRealmId: ctx.boundViewerRealmId,
            boundSource: ctx.boundSource,
            authKind: "local",
            strictAbout: ruleStrictAbout,
          },
          ownsEngine: false,
        });
        try {
          const ruleActorFlag = flagStr(flags, "actor");
          const ruleFamilyFlag = flagStr(flags, "family");
          const ruleOrgFlag = flagStr(flags, "org")?.trim();
          const ruleHomeFlag = flagStr(flags, "home");
          const ruleLocalActorRetry: LocalActorRetryFlags = {
            ...(flagBool(flags, "as-human") ? { asHuman: true } : {}),
            ...(ruleActorFlag ? { actorId: ruleActorFlag } : {}),
            ...(ruleFamilyFlag ? { actorFamily: ruleFamilyFlag } : {}),
            ...(ruleOrgFlag ? { orgId: ruleOrgFlag } : {}),
            ...(ruleHomeFlag !== undefined && ruleHomeFlag.length > 0
              ? { home: ruleHomeFlag }
              : {}),
          };
          const rec = await surface.addRule({
            in: inRef,
            title,
            body,
            ...(isMethodology ? { subtype: RULE_SUBTYPE_METHODOLOGY } : {}),
            ...(bindingMode !== undefined ? { bindingMode } : {}),
            ...(reclassify ? { reclassify: true } : {}),
            about:
              multiFlags["about"] !== undefined
                ? multiFlags["about"].slice()
                : undefined,
            supersedes: flagMulti(multiFlags, "supersedes"),
            because: flagMulti(multiFlags, "because"),
            occurredAt: parseOccurredAtFlag(flagStr(flags, "occurred-at")),
            originSessionId: resolvePrivateOriginSessionId(process.env),
            sensitivity: flagStr(flags, "sensitivity") as
              | Sensitivity
              | undefined,
            idempotencyKey: flagStr(flags, "idempotency-key"),
            retryStrictAbout: ruleRetryStrictAbout,
            retryLocalActor: ruleLocalActorRetry,
          });
          output(rec, formatGenericMarkdown("Rule Added", rec));
          return;
        } finally {
          await surface.close();
        }
      }
      if (sub === "approve") {
        assertAllowedFlags(
          flags,
          [
            "methodology",
            "in",
            "binding-mode",
            "about",
            "supersedes",
            "title",
            "body",
            "verdict-body",
            "note",
            "sensitivity",
            "reclassify",
            "sha",
            "expect-head",
            "preview",
            "yes",
          ],
          "rule approve",
        );
        const proposalId = third?.trim();
        if (!proposalId) {
          throw new MindError(
            "INVALID_REF",
            "rule approve requires <proposal_id>",
            { try: "meru-mind rule approve <proposal_id> --preview --as-human" },
          );
        }
        const ctx = resolveSessionContext({ engine, flags });
        const surface = new LocalMindSurface({
          engine,
          principal: {
            tokenId: null,
            orgId: ctx.org.id,
            actor,
            boundRealmId: ctx.boundViewerRealmId,
            boundSource: ctx.boundSource,
            authKind: "local",
          },
          ownsEngine: false,
        });
        try {
          const isMethodology = flagBool(flags, "methodology");
          const reclassify = flagBool(flags, "reclassify");
          const bindingMode = parseBindingModeFlag();
          const previewFlag = flagBool(flags, "preview");
          const shaFlag = flagStr(flags, "sha")?.trim();
          const rawExpectHead = flagStr(flags, "expect-head");
          let expectedHead: string | null | undefined;
          if (rawExpectHead !== undefined) {
            const trimmed = rawExpectHead.trim();
            if (!trimmed) {
              throw new MindError(
                "INVALID_INPUT",
                "Flag --expect-head requires 'none' or a record ID",
              );
            }
            expectedHead =
              trimmed.toLowerCase() === "none" || trimmed.toLowerCase() === "null"
                ? null
                : trimmed;
          }
          const ruleActorFlag = flagStr(flags, "actor");
          const ruleFamilyFlag = flagStr(flags, "family");
          const ruleOrgFlag = flagStr(flags, "org")?.trim();
          const ruleHomeFlag = flagStr(flags, "home");
          const ruleLocalActorRetry: LocalActorRetryFlags = {
            ...(flagBool(flags, "as-human") ? { asHuman: true } : {}),
            ...(ruleActorFlag ? { actorId: ruleActorFlag } : {}),
            ...(ruleFamilyFlag ? { actorFamily: ruleFamilyFlag } : {}),
            ...(ruleOrgFlag ? { orgId: ruleOrgFlag } : {}),
            ...(ruleHomeFlag !== undefined && ruleHomeFlag.length > 0
              ? { home: ruleHomeFlag }
              : {}),
          };
          const verdictBodyFlag = flagStr(flags, "verdict-body");
          const noteFlag = flagStr(flags, "note");
          if (verdictBodyFlag !== undefined && noteFlag !== undefined) {
            throw new MindError(
              "INVALID_INPUT",
              "Pass either --verdict-body or --note, not both",
            );
          }
          const verdictBody = verdictBodyFlag ?? noteFlag;
          const commonInput = {
            proposalId,
            ...(flagStr(flags, "in") ? { in: flagStr(flags, "in") } : {}),
            ...(isMethodology ? { subtype: RULE_SUBTYPE_METHODOLOGY } : {}),
            ...(bindingMode !== undefined ? { bindingMode } : {}),
            ...(multiFlags["about"] !== undefined
              ? { about: multiFlags["about"].slice() }
              : {}),
            ...(flagStr(flags, "title") !== undefined
              ? { title: flagStr(flags, "title") }
              : {}),
            ...(flagStr(flags, "body") !== undefined
              ? { body: flagStr(flags, "body") }
              : {}),
            ...(verdictBody !== undefined ? { verdictBody } : {}),
            ...(flagStr(flags, "sensitivity") !== undefined
              ? { sensitivity: flagStr(flags, "sensitivity") as Sensitivity }
              : {}),
            supersedes: flagMulti(multiFlags, "supersedes"),
            ...(reclassify ? { reclassify: true } : {}),
            ...(expectedHead !== undefined ? { expectedHead } : {}),
            originSessionId: resolvePrivateOriginSessionId(process.env),
            retryLocalActor: ruleLocalActorRetry,
          };

          const isInteractiveTty = Boolean(
            process.stdin.isTTY && process.stdout.isTTY,
          );
          if (previewFlag || (!shaFlag && !isInteractiveTty)) {
            const previewRes = await surface.approveRule({
              ...commonInput,
              mode: "preview",
            });
            output(previewRes, formatRuleApproveMarkdown(previewRes));
            return;
          }
          if (shaFlag) {
            const commitRes = await surface.approveRule({
              ...commonInput,
              mode: "commit",
              reviewSha: shaFlag,
            });
            output(commitRes, formatRuleApproveMarkdown(commitRes));
            return;
          }
          // Interactive TTY without --sha / --preview: preview first, then confirm y/N
          const previewRes = await surface.approveRule({
            ...commonInput,
            mode: "preview",
          });
          if (previewRes.preview) {
            process.stdout.write(`${formatRuleApproveMarkdown(previewRes)}\n\n`);
            const rl = readline.createInterface({
              input: process.stdin,
              output: process.stdout,
            });
            let answer = "";
            try {
              answer = (await rl.question("Approve and publish this rule? [y/N]: "))
                .trim()
                .toLowerCase();
            } finally {
              rl.close();
            }
            if (answer !== "y" && answer !== "yes") {
              process.stdout.write("Cancelled. No changes were written.\n");
              return;
            }
            const commitRes = await surface.approveRule({
              ...commonInput,
              mode: "commit",
              reviewSha: previewRes.reviewSha,
            });
            output(commitRes, formatRuleApproveMarkdown(commitRes));
            return;
          }
          output(previewRes, formatRuleApproveMarkdown(previewRes));
          return;
        } finally {
          await surface.close();
        }
      }
      if (sub === "reject") {
        assertAllowedFlags(flags, ["reason"], "rule reject");
        const proposalId = third?.trim();
        if (!proposalId) {
          throw new MindError(
            "INVALID_REF",
            "rule reject requires <proposal_id>",
            { try: 'meru-mind rule reject <proposal_id> --reason "<reason>" --as-human' },
          );
        }
        const reason = requireFlag(flags, "reason", "rule reject");
        const ctx = resolveSessionContext({ engine, flags });
        const surface = new LocalMindSurface({
          engine,
          principal: {
            tokenId: null,
            orgId: ctx.org.id,
            actor,
            boundRealmId: ctx.boundViewerRealmId,
            boundSource: ctx.boundSource,
            authKind: "local",
          },
          ownsEngine: false,
        });
        try {
          const res = await surface.rejectRule({
            proposalId,
            reason,
            originSessionId: resolvePrivateOriginSessionId(process.env),
          });
          output(res, formatRuleRejectMarkdown(res));
          return;
        } finally {
          await surface.close();
        }
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown rule subcommand "${sub ?? ""}"`,
        { try: "meru-mind rule --help" },
      );
    }

    if (cmd === "raw") {
      if (sub === "add") {
        assertAllowedFlags(
          flags,
          [
            "in",
            "kind",
            "text",
            "topic",
            "file",
            "attach",
            "attach-caption",
            "source-ref",
            "about",
            "strict-about",
            "occurred-at",
            "sensitivity",
            "idempotency-key",
          ],
          "raw add",
        );
        const ctx = resolveSessionContext({ engine, flags });
        const mounts = engine.db.listMounts();
        const explicitIn = flagStr(flags, "in");
        const isExplicitlyBound = ctx.boundSource === "MERU_MIND_VIEWER_REALM_ID";
        let explicitInRealm: ExplicitInRealm | null = null;
        if (explicitIn?.trim()) {
          let resolvedIn: Realm | null = null;
          try {
            resolvedIn = resolveVisibleRealm({
              realms: ctx.realms,
              orgId: ctx.org.id,
              ref: explicitIn.trim(),
              scope: ctx.boundScope,
            });
          } catch {
            resolvedIn = null;
          }
          if (resolvedIn) {
            assertWritePermission({
              realms: ctx.realms,
              mounts,
              actor,
              viewerRealmId: ctx.boundViewerRealmId,
              targetRealmId: resolvedIn.id,
              assetKind: "seabed",
              orgPolicy: ctx.org.policy,
              writeScope: "self",
              category: "content",
            });
            explicitInRealm = { id: resolvedIn.id, path: resolvedIn.path };
          }
        }
        const rawIdemKey = flagStr(flags, "idempotency-key");
        if (rawIdemKey !== undefined && !rawIdemKey.trim()) {
          throw new MindError(
            "INVALID_INPUT",
            "idempotencyKey cannot be empty when provided",
          );
        }
        assertValidIdempotencyKeyChars(rawIdemKey);
        if (
          !explicitIn &&
          !isExplicitlyBound &&
          ctx.org.policy === "open" &&
          workspaceMarkerError
        ) {
          throw workspaceMarkerError;
        }
        const rawSensitivity = flagStr(flags, "sensitivity") as
          | Sensitivity
          | undefined;
        const preparedAttachments = await prepareCliAttachments({
          attachPaths: multiFlags["attach"] ?? [],
          attachCaptions: multiFlags["attach-caption"] ?? [],
          sensitivity: rawSensitivity,
          maxBytes: engine.maxAttachmentBytes,
          commandLabel: "raw add",
        });
        const aboutRefs = flagMulti(multiFlags, "about");
        const hasExplicitStrictAbout = "strict-about" in flags;
        const strictAbout = hasExplicitStrictAbout
          ? flagBool(flags, "strict-about")
          : parseStrictAboutEnv();
        const rawRetryStrictAbout: boolean | undefined = hasExplicitStrictAbout
          ? strictAbout
          : strictAbout
            ? true
            : undefined;
        const rawOccurredAt = parseOccurredAtFlag(flagStr(flags, "occurred-at"));
        const rawActorFlag = flagStr(flags, "actor");
        const rawActorKindFlag = flagStr(flags, "actor-kind");
        const rawFamilyFlag = flagStr(flags, "family");
        const rawOrgFlag = flagStr(flags, "org")?.trim();
        const rawHomeFlag = flagStr(flags, "home");
        const rawLocalActorRetry: LocalActorRetryFlags | undefined =
          flagBool(flags, "as-human") ||
          rawActorFlag ||
          rawActorKindFlag ||
          rawFamilyFlag ||
          rawOrgFlag ||
          (rawHomeFlag !== undefined && rawHomeFlag.length > 0)
            ? {
                ...(flagBool(flags, "as-human") ? { asHuman: true } : {}),
                ...(rawActorFlag ? { actorId: rawActorFlag } : {}),
                ...(!flagBool(flags, "as-human") &&
                (rawActorKindFlag === "agent" || rawActorKindFlag === "system")
                  ? { actorKind: rawActorKindFlag as "agent" | "system" }
                  : {}),
                ...(rawFamilyFlag ? { actorFamily: rawFamilyFlag } : {}),
                ...(rawOrgFlag ? { orgId: rawOrgFlag } : {}),
                ...(rawHomeFlag !== undefined && rawHomeFlag.length > 0
                  ? { home: rawHomeFlag }
                  : {}),
              }
            : undefined;
        const rawRetryContext = {
          command: "raw" as const,
          kind: flagStr(flags, "kind"),
          sensitivity: rawSensitivity,
          topicId: flagStr(flags, "topic")?.trim() || undefined,
          sourceRef: flagStr(flags, "source-ref")?.trim() || undefined,
          occurredAt: rawOccurredAt,
          idempotencyKey: rawIdemKey?.trim() || undefined,
          strictAbout: rawRetryStrictAbout,
          localActor: rawLocalActorRetry,
          about: aboutRefs,
        };
        if (strictAbout && aboutRefs.length > 0) {
          assertStrictAboutResolved({
            db: engine.db,
            realms: ctx.realms,
            mounts,
            scope: ctx.boundScope,
            orgId: ctx.org.id,
            actor,
            viewerRealmId: ctx.boundViewerRealmId,
            about: aboutRefs,
            allowAliasResolution: true,
            strictAbout: true,
            explicitInRealm,
            command: "raw",
            retryContext: rawRetryContext,
          });
        }
        const routed = resolveWriteTargetRealm({
          db: engine.db,
          ledger: engine.ledger,
          realms: ctx.realms,
          mounts,
          scope: ctx.boundScope,
          orgId: ctx.org.id,
          orgPolicy: ctx.org.policy,
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          isExplicitlyBound,
          explicitIn,
          workspaceMarkerRef,
          about: aboutRefs,
          retryContext: rawRetryContext,
          deferArchiveCheck: true,
        });
        const effectiveScope =
          routed.routedBy === "inbox"
            ? resolveAccessScope({
                realms: routed.realms,
                mounts,
                viewerRealmId: ctx.boundViewerRealmId,
                orgPolicy: ctx.org.policy,
                includeDescendantSeabed: false,
              })
            : ctx.boundScope;
        const vis = createVisibilityHelpers({
          db: engine.db,
          realms: routed.realms,
          mounts,
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          scope: effectiveScope,
        });
        const resolvedAbout = resolveAboutRefsForWrite({
          db: engine.db,
          realms: routed.realms,
          orgId: ctx.org.id,
          about: aboutRefs,
          scope: effectiveScope,
          vis,
          explicitInRealm,
          command: "raw",
          retryContext: rawRetryContext,
        });
        const rawKind = requireFlag(flags, "kind", "raw add") as SeabedKind;
        let uploadedAttachments: Array<{ uploadId: string; caption: string }> =
          [];
        if (preparedAttachments.length > 0) {
          const localSurface = new LocalMindSurface({
            engine,
            principal: {
              tokenId: null,
              orgId: ctx.org.id,
              actor,
              boundRealmId: ctx.boundViewerRealmId,
              boundSource: ctx.boundSource,
              authKind: "local",
            },
            ownsEngine: false,
          });
          try {
            uploadedAttachments = await uploadCliAttachmentsLocal({
              surface: localSurface,
              engine,
              specs: preparedAttachments,
            });
          } finally {
            await localSurface.close();
          }
        }
        const filePath = flagStr(flags, "file");
        const blobContent = filePath ? fs.readFileSync(filePath) : undefined;
        const entry = await engine.ledger.captureSeabed({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          targetRealmId: routed.realm.id,
          kind: rawKind,
          text: flagStr(flags, "text") ?? "",
          topicId: flagStr(flags, "topic"),
          blobContent,
          sourceRef: flagStr(flags, "source-ref"),
          objectIds: resolvedAbout.objectIds,
          resourceTags: resolvedAbout.resourceTags,
          occurredAt: rawOccurredAt,
          originSessionId: resolvePrivateOriginSessionId(process.env),
          sensitivity: rawSensitivity,
          idempotencyKey: flagStr(flags, "idempotency-key"),
          allowRedactedReingest: flagBool(flags, "as-human"),
          ...(uploadedAttachments.length > 0
            ? { attachments: uploadedAttachments }
            : {}),
        });
        const payloadOut = {
          ...entry,
          realmPath: routed.realm.path,
          routedBy: routed.routedBy,
        };
        output(
          payloadOut,
          formatGenericMarkdown(
            `Raw Entry Added -> \`${routed.realm.path}\` (routed: ${routed.routedBy})`,
            payloadOut,
          ),
        );
        return;
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown raw subcommand "${sub ?? ""}"`,
        { try: "meru-mind raw --help" },
      );
    }

    if (cmd === "redact") {
      assertAllowedFlags(flags, ["reason"], "redact");
      if (!sub?.trim()) {
        throw new MindError(
          "INVALID_REF",
          "redact requires a positional <entryId> (rec_... or sea_...)",
          { try: "meru-mind redact rec_... --reason \"...\" --as-human" },
        );
      }
      const envViewer = process.env.MERU_MIND_VIEWER_REALM_ID?.trim();
      const viewerRealmId = envViewer
        ? resolveAdminRealmId(engine, envViewer, orgFlag)
        : undefined;
      let redactScopeFields:
        | Pick<
            RedactInput,
            | "visibleDriveRealmIds"
            | "visibleLedgerRealmIds"
            | "canSeeRecord"
            | "resolveRealmPath"
          >
        | undefined;
      if (viewerRealmId) {
        const viewerRealm = engine.db.getRealm(viewerRealmId);
        if (viewerRealm) {
          const realms = engine.db.listRealms();
          const mounts = engine.db.listMounts();
          const orgPolicy =
            engine.db.getOrg(viewerRealm.orgId)?.policy ?? "tree";
          const scope = resolveAccessScope({
            realms,
            mounts,
            viewerRealmId: viewerRealm.id,
            orgPolicy,
            includeDescendantSeabed: false,
          });
          const redactVis = createVisibilityHelpers({
            db: engine.db,
            realms,
            mounts,
            actor,
            viewerRealmId: viewerRealm.id,
            scope,
            includeDescendantSeabed: false,
          });
          redactScopeFields = {
            visibleDriveRealmIds: new Set(scope.readableDriveIds),
            visibleLedgerRealmIds: new Set(scope.readableLedgerIds),
            canSeeRecord: redactVis.canSeeRecord,
            resolveRealmPath: redactVis.getSanitizedRealmPath,
          };
        }
      }
      const rawRes = engine.ledger.redact({
        actor,
        entryId: sub.trim(),
        reason: flagStr(flags, "reason"),
        viewerRealmId,
        ...redactScopeFields,
      });
      const res = await finalizeRedactedAttachments(engine, rawRes);
      output(res, formatGenericMarkdown("Redacted", res));
      return;
    }

    if (cmd === "settle") {
      assertAllowedFlags(
        flags,
        ["in", "about", "layer", "period", "narrative", "sources"],
        "settle",
      );
      const ctx = resolveSessionContext({ engine, flags });
      const layer = requireFlag(flags, "layer", "settle") as DistillationLayer;
      const sourceIds = parseCsvFlag(flags, "sources");
      const surface = new LocalMindSurface({
        engine,
        principal: {
          tokenId: null,
          orgId: ctx.org.id,
          actor,
          boundRealmId: ctx.boundViewerRealmId,
          boundSource: ctx.boundSource,
          authKind: "local",
        },
        ownsEngine: false,
      });
      try {
        const res = await surface.settle({
          in: flagStr(flags, "in"),
          about: flagStr(flags, "about"),
          layer,
          periodKey: flagStr(flags, "period"),
          narrativeMd: flagStr(flags, "narrative"),
          sourceIds: sourceIds.length > 0 ? sourceIds : undefined,
        });
        output(res, formatGenericMarkdown("Settled Distillation", res));
        return;
      } finally {
        await surface.close();
      }
    }

    if (cmd === "import") {
      const resolveCliImportTarget = (opts: {
        ctx: ReturnType<typeof resolveSessionContext>;
        explicitIn?: string;
        mapping?: ImportMappingConfig;
        readOnly: boolean;
      }): { targetRealmRef?: string; virtualDefaultRealmPath?: string } => {
        if (opts.explicitIn?.trim()) {
          return { targetRealmRef: opts.explicitIn.trim() };
        }
        if (opts.mapping?.defaultRealm?.trim()) {
          return { targetRealmRef: opts.mapping.defaultRealm.trim() };
        }
        const isExplicitlyBound =
          opts.ctx.boundSource === "MERU_MIND_VIEWER_REALM_ID";
        if (
          !isExplicitlyBound &&
          opts.ctx.org.policy === "open" &&
          workspaceMarkerError
        ) {
          throw workspaceMarkerError;
        }
        if (opts.readOnly) {
          if (isExplicitlyBound) {
            const bound = opts.ctx.realms.find(
              (r) => r.id === opts.ctx.boundViewerRealmId,
            );
            return { targetRealmRef: bound?.path };
          }
          if (opts.ctx.org.policy === "open" && workspaceMarkerRef) {
            return { targetRealmRef: workspaceMarkerRef };
          }
          if (opts.ctx.org.policy === "open") {
            const existingInbox = opts.ctx.realms.find(
              (r) => r.orgId === opts.ctx.org.id && r.path === "/inbox",
            );
            return existingInbox
              ? { targetRealmRef: "/inbox" }
              : { virtualDefaultRealmPath: "/inbox" };
          }
          throw new MindError(
            "NOT_BOUND",
            "Target realm could not be determined; pass --in <realm> or bind MERU_MIND_VIEWER_REALM_ID.",
            { try: "MERU_MIND_VIEWER_REALM_ID=/team/project meru-mind import md ./notes" },
          );
        }
        const routed = resolveWriteTargetRealm({
          db: engine.db,
          ledger: engine.ledger,
          realms: opts.ctx.realms,
          mounts: engine.db.listMounts(),
          scope: opts.ctx.boundScope,
          orgId: opts.ctx.org.id,
          orgPolicy: opts.ctx.org.policy,
          actor,
          viewerRealmId: opts.ctx.boundViewerRealmId,
          isExplicitlyBound,
          workspaceMarkerRef,
        });
        return { targetRealmRef: routed.realm.path };
      };

      if (sub === "md") {
        assertAllowedFlags(
          flags,
          [
            "in",
            "target",
            "map",
            "base-dir",
            "source-ref",
            "kind",
            "ext-kind",
            "sensitivity",
            "about",
            "exclude",
            "relocate",
            "include-secret",
            "sync-embeddings",
            "dry-run",
          ],
          "import md",
        );
        const ctx = resolveSessionContext({ engine, flags });
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_INPUT",
            "import md requires a Markdown file or directory path",
            { try: "meru-mind import md ./notes --in /ops" },
          );
        }
        const mapPath = flagStr(flags, "map");
        const mapping = mapPath ? loadMappingFile(mapPath) : undefined;
        const isDryRun = flagBool(flags, "dry-run");
        const exclude = flagMulti(multiFlags, "exclude");
        const importTarget = resolveCliImportTarget({
          ctx,
          explicitIn: flagStr(flags, "in"),
          mapping,
          readOnly: isDryRun,
        });
        if (isDryRun) {
          const preview = engine.importer.previewImport({
            viewerRealmId: ctx.boundViewerRealmId,
            sourcePath: third,
            sourceType: "md",
            mapping,
            baseDir: flagStr(flags, "base-dir"),
            targetRealmRef: importTarget.targetRealmRef,
            virtualDefaultRealmPath: importTarget.virtualDefaultRealmPath,
            skipSecret: flagBool(flags, "include-secret")
              ? false
              : undefined,
            exclude,
          });
          output(preview, formatImportDryRunMarkdown(preview));
          if (!preview.valid) {
            process.exitCode = 1;
          }
          return;
        }
        const vis = createVisibilityHelpers({
          db: engine.db,
          realms: ctx.realms,
          mounts: engine.db.listMounts(),
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          scope: ctx.boundScope,
        });
        const resolvedAbout = resolveAboutRefsForWrite({
          db: engine.db,
          realms: ctx.realms,
          orgId: ctx.org.id,
          about: flagMulti(multiFlags, "about"),
          scope: ctx.boundScope,
          vis,
        });
        const res = await engine.importer.importMd({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          targetRealmRef: importTarget.targetRealmRef,
          inputPath: third,
          baseDir: flagStr(flags, "base-dir"),
          sourceRef: flagStr(flags, "source-ref"),
          target: flagStr(flags, "target") as ImportTargetLayer | undefined,
          kind: flagStr(flags, "kind") as RecordKind | SeabedKind | undefined,
          extKind: flagStr(flags, "ext-kind"),
          sensitivity: flagStr(flags, "sensitivity") as Sensitivity | undefined,
          skipSecret: flagBool(flags, "include-secret") ? false : undefined,
          objectIds: resolvedAbout.objectIds,
          resourceTags: resolvedAbout.resourceTags,
          mapping,
          exclude,
          relocate: flagBool(flags, "relocate"),
          syncEmbeddings: flagBool(flags, "sync-embeddings"),
        });
        output(res, formatImportMdMarkdown(res));
        return;
      }
      if (sub === "jsonl") {
        assertAllowedFlags(
          flags,
          ["in", "target", "map", "relocate", "sync-embeddings", "dry-run"],
          "import jsonl",
        );
        const ctx = resolveSessionContext({ engine, flags });
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_INPUT",
            "import jsonl requires a JSONL file path",
            { try: "meru-mind import jsonl ./events.jsonl --map ./map.json" },
          );
        }
        const mapping = loadMappingFile(
          requireFlag(flags, "map", "import jsonl"),
        );
        const isDryRun = flagBool(flags, "dry-run");
        const importTarget = resolveCliImportTarget({
          ctx,
          explicitIn: flagStr(flags, "in"),
          mapping,
          readOnly: isDryRun,
        });
        if (isDryRun) {
          const preview = engine.importer.previewImport({
            viewerRealmId: ctx.boundViewerRealmId,
            sourcePath: third,
            sourceType: "jsonl",
            mapping,
            targetRealmRef: importTarget.targetRealmRef,
            virtualDefaultRealmPath: importTarget.virtualDefaultRealmPath,
          });
          output(preview, formatImportDryRunMarkdown(preview));
          if (!preview.valid) {
            process.exitCode = 1;
          }
          return;
        }
        const res = await engine.importer.importJsonl({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          targetRealmRef: importTarget.targetRealmRef,
          jsonlPath: third,
          mapping,
          target: flagStr(flags, "target") as ImportTargetLayer | undefined,
          relocate: flagBool(flags, "relocate"),
          syncEmbeddings: flagBool(flags, "sync-embeddings"),
        });
        output(res, formatImportJsonlMarkdown(res));
        return;
      }
      if (sub === "verify") {
        assertAllowedFlags(
          flags,
          [
            "source",
            "in",
            "target",
            "map",
            "base-dir",
            "exclude",
            "check-realm",
            "allow-skips",
            "include-secret",
          ],
          "import verify",
        );
        const ctx = resolveSessionContext({ engine, flags });
        const sourcePath = flagStr(flags, "source") ?? third;
        if (!sourcePath) {
          throw new MindError(
            "INVALID_INPUT",
            "import verify requires --source <file|dir>",
            { try: "meru-mind import verify --source ./notes" },
          );
        }
        const mapPath = flagStr(flags, "map");
        const mapping = mapPath ? loadMappingFile(mapPath) : undefined;
        const importTarget = resolveCliImportTarget({
          ctx,
          explicitIn: flagStr(flags, "in"),
          mapping,
          readOnly: true,
        });
        const checkRealmRefs = flagMulti(multiFlags, "check-realm");
        const res = engine.importer.verifyImportConsistency({
          actor,
          viewerRealmId: ctx.boundViewerRealmId,
          sourcePath,
          mapping,
          baseDir: flagStr(flags, "base-dir"),
          target: flagStr(flags, "target") as ImportTargetLayer | undefined,
          targetRealmRef: importTarget.targetRealmRef,
          exclude: flagMulti(multiFlags, "exclude"),
          checkUnexpectedInRealmRefs:
            checkRealmRefs.length > 0 ? checkRealmRefs : undefined,
          allowSkips: parseIntFlag(flags, "allow-skips", { min: 0 }) ?? 0,
          skipSecret: flagBool(flags, "include-secret") ? false : undefined,
        });
        output(res, formatImportVerifyMarkdown(res));
        if (!res.passed) {
          process.exitCode = 1;
        }
        return;
      }
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown import subcommand "${sub ?? ""}"`,
        { try: "meru-mind import --help" },
      );
    }
  } finally {
    await engine.close();
  }
}

let wantsJsonErrors = false;
let isRemoteCliInvocation = Boolean(process.env.MERU_MIND_URL?.trim());
try {
  const errorFormatFlags = parseArgs(process.argv.slice(2), {
    tolerant: true,
  }).flags;
  wantsJsonErrors = flagBool(errorFormatFlags, "json");
  isRemoteCliInvocation = Boolean(
    (flagStr(errorFormatFlags, "url") ?? process.env.MERU_MIND_URL?.trim())?.trim(),
  );
} catch {
  // Keep fallback error formatting flags; main() will emit the structured error.
}

main().catch((err: unknown) => {
  const payload = toSurfaceError(err, {
    surface: "cli",
    remote: isRemoteCliInvocation,
  });
  if (wantsJsonErrors) {
    process.stderr.write(`${JSON.stringify(payload)}\n`);
  } else {
    process.stderr.write(`${formatSurfaceErrorText(payload)}\n`);
  }
  process.exit(1);
});
