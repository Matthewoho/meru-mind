import { MindError } from "./types.js";

export type EverydayVerb =
  | "whoami"
  | "tree"
  | "ls"
  | "show"
  | "search"
  | "grep"
  | "changes"
  | "write";

export type CliMode = "local" | "remote";

export const EVERYDAY_VERBS: readonly EverydayVerb[] = [
  "whoami",
  "tree",
  "ls",
  "show",
  "search",
  "grep",
  "changes",
  "write",
];

const EVERYDAY_VERB_SET = new Set<string>(EVERYDAY_VERBS);

export function isEverydayVerb(cmd: string | undefined): cmd is EverydayVerb {
  return typeof cmd === "string" && EVERYDAY_VERB_SET.has(cmd);
}

export const GLOBAL_FLAGS: ReadonlySet<string> = new Set([
  "home",
  "url",
  "token",
  "drive",
  "actor",
  "actor-kind",
  "as-human",
  "family",
  "org",
  "json",
  "help",
  "version",
]);

export const REMOVED_FLAG_HINTS: Readonly<Record<string, string>> = {
  realm: "Use --in <realm>, positional <ref>, or MERU_MIND_VIEWER_REALM_ID",
  type: "Use --only realms|objects|entries|files (or typed ref <kind>:<name>)",
  target: "Use --in <realm> or positional <ref>",
  focus: "Use --in <realm> to scope reads (or set MERU_MIND_VIEWER_REALM_ID)",
  "focus-boost":
    "Focus tie-breaking is SDK-only; use 'meru-mind search \"<query>\" --in <realm>'",
  offset: "Use --cursor <cursor> returned by the previous page",
  tag: "Use --about <type>:<name>",
  tags: "Use repeatable --about <type>:<name>",
  class:
    "Use 'meru-mind write' (conclusions), 'meru-mind rule add --as-human' (rules), or 'meru-mind raw add' (raw)",
  "include-superseded": "Use --history",
  "include-history": "Use --history",
  window: "Use 'meru-mind show <entryId> --context <N>'",
  refs: "Use repeatable --because <rec_id|sea_id> to link causal evidence (meru-mind write --help)",
};

export interface EverydayVerbFlagSpec {
  common: readonly string[];
  localOnly?: readonly string[];
  remoteOnly?: readonly string[];
}

export const EVERYDAY_VERB_FLAGS: Readonly<
  Record<EverydayVerb, EverydayVerbFlagSpec>
> = {
  whoami: {
    common: [],
  },
  tree: {
    common: ["depth", "objects", "no-objects", "limit"],
    localOnly: ["all"],
  },
  ls: {
    common: [
      "only",
      "unfiled",
      "mentions",
      "include-imported",
      "declared-none",
      "kind",
      "about",
      "since",
      "until",
      "history",
      "include-descendant-seabed",
      "limit",
      "cursor",
      "if-rules-changed",
    ],
  },
  show: {
    common: [
      "with",
      "around",
      "cursor",
      "chars",
      "full",
      "history",
      "context",
      "out",
      "force",
      "include-descendant-seabed",
      "if-rules-changed",
    ],
  },
  search: {
    common: [
      "in",
      "about",
      "kind",
      "since",
      "until",
      "history",
      "include-descendant-seabed",
      "limit",
      "cursor",
      "sort",
      "if-rules-changed",
    ],
  },
  grep: {
    common: [
      "in",
      "about",
      "kind",
      "since",
      "until",
      "sort",
      "history",
      "include-descendant-seabed",
      "case-sensitive",
      "literal",
      "context",
      "limit",
      "cursor",
      "if-rules-changed",
    ],
  },
  changes: {
    common: [
      "since",
      "generation",
      "in",
      "about",
      "limit",
      "include-descendant-seabed",
    ],
    remoteOnly: ["wait"],
  },
  write: {
    common: [
      "in",
      "title",
      "body",
      "kind",
      "when",
      "from-now-on",
      "about",
      "strict-about",
      "supersedes",
      "retires",
      "because",
      "attach",
      "attach-caption",
      "occurred-at",
      "sensitivity",
      "idempotency-key",
      "if-rules-changed",
    ],
  },
};

export function getAllowedEverydayFlags(
  cmd: EverydayVerb,
  mode: CliMode,
): ReadonlySet<string> {
  const spec = EVERYDAY_VERB_FLAGS[cmd];
  return new Set([
    ...GLOBAL_FLAGS,
    ...spec.common,
    ...(mode === "local" ? (spec.localOnly ?? []) : (spec.remoteOnly ?? [])),
  ]);
}

export function assertAllowedFlags(
  flags: Record<string, string | boolean>,
  allowed: Iterable<string>,
  cmdLabel: string,
): void {
  const allowSet = new Set([...GLOBAL_FLAGS, ...allowed]);
  for (const key of Object.keys(flags)) {
    if (!allowSet.has(key)) {
      const hint = Object.prototype.hasOwnProperty.call(REMOVED_FLAG_HINTS, key)
        ? REMOVED_FLAG_HINTS[key]
        : undefined;
      throw new MindError(
        "UNKNOWN_FLAG",
        `Unknown flag "--${key}" for "${cmdLabel}"`,
        {
          try: hint ?? `meru-mind ${cmdLabel} --help`,
        },
      );
    }
  }
}

export function assertAllowedEverydayFlags(
  cmd: EverydayVerb,
  flags: Record<string, string | boolean>,
  mode: CliMode,
  opts?: { positionalRef?: string },
): void {
  if (cmd === "show" && Object.prototype.hasOwnProperty.call(flags, "limit")) {
    const refHint = opts?.positionalRef?.trim() || "<ref>";
    const nHint = typeof flags["limit"] === "string" ? flags["limit"] : "<N>";
    throw new MindError(
      "UNKNOWN_FLAG",
      "show does not accept --limit (which counts items on search/ls)",
      { try: `meru-mind show ${refHint} --chars ${nHint}` },
    );
  }

  const spec = EVERYDAY_VERB_FLAGS[cmd];
  const commonSet = new Set(spec.common);
  const localOnlySet = new Set(spec.localOnly ?? []);
  const remoteOnlySet = new Set(spec.remoteOnly ?? []);

  for (const key of Object.keys(flags)) {
    if (GLOBAL_FLAGS.has(key) || commonSet.has(key)) {
      continue;
    }
    if (mode === "local" && localOnlySet.has(key)) {
      continue;
    }
    if (mode === "remote" && remoteOnlySet.has(key)) {
      continue;
    }
    if (mode === "remote" && localOnlySet.has(key)) {
      throw new MindError(
        "INVALID_INPUT",
        `Flag "--${key}" for "${cmd}" is only supported in local mode (not supported over remote HTTP)`,
        { try: `meru-mind ${cmd} --help` },
      );
    }
    if (mode === "local" && remoteOnlySet.has(key)) {
      throw new MindError(
        "INVALID_INPUT",
        `Flag "--${key}" for "${cmd}" is only supported in remote server mode (set MERU_MIND_URL or --url)`,
        { try: `meru-mind ${cmd} --help` },
      );
    }
    const hint = Object.prototype.hasOwnProperty.call(REMOVED_FLAG_HINTS, key)
      ? REMOVED_FLAG_HINTS[key]
      : undefined;
    throw new MindError(
      "UNKNOWN_FLAG",
      `Unknown flag "--${key}" for "${cmd}"`,
      {
        try: hint ?? `meru-mind ${cmd} --help`,
      },
    );
  }
}
