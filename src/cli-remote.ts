import fs from "node:fs";
import readline from "node:readline/promises";
import { parseOccurredAtFlag } from "./engine/surface-write.js";
import {
  assertAllowedEverydayFlags,
  isEverydayVerb,
} from "./cli-flags.js";
import {
  formatGrepMarkdown,
  formatObjectCreateMarkdown,
  formatWriteResultMarkdown,
} from "./format/markdown.js";
import { resolvePrivateOriginSessionId } from "./harness-session.js";
import {
  formatChangesSinceError,
  parseStrictInt,
  validateIfRulesChangedDigests,
} from "./query/params.js";
import {
  prepareAttachmentOutputPath,
  prepareCliAttachments,
  streamUrlGetToOutputFile,
  uploadCliAttachmentsRemote,
} from "./cli-attachments.js";
import {
  chunkImportBatchItems,
  chunkVerifyManifestItems,
  formatChangesMarkdown,
  formatDoctorMarkdown,
  formatGenericMarkdown,
  formatImportBatchMarkdown,
  formatImportVerifyMarkdown,
  formatLosslessShellArg,
  formatLsMarkdown,
  formatRuleApproveMarkdown,
  formatRuleRejectMarkdown,
  formatSearchMarkdown,
  formatShowMarkdown,
  formatTokenListMarkdown,
  formatTreeMarkdown,
  formatWhoamiMarkdown,
  mergeVerifyImportResults,
  MindError,
  parseRefSyntax,
  planJsonlImport,
  planMarkdownImport,
  planSourceVerification,
  RemoteMindSurface,
  RULE_SUBTYPE_METHODOLOGY,
  runRealmDoctor,
  validateExplicitWriteAbout,
  validateObjectCreateBaseInputs,
  type ActorRole,
  type ApproveRuleResult,
  type DefaultAboutHint,
  type DistillationLayer,
  type DoctorReport,
  type GrepSort,
  type ImportBatchItemResult,
  type ImportBatchRealmProjection,
  type ImportBatchResult,
  type ImportMappingConfig,
  type ImportTargetLayer,
  type LsMode,
  type LsOnlyFilter,
  type MountScope,
  type ObjectState,
  type OrgPolicy,
  type RuleBindingMode,
  type SeabedKind,
  type SearchSort,
  type Sensitivity,
  type TokenWriteScope,
  type VerifyImportResult,
} from "./index.js";

export interface RemoteCliDispatchParams {
  baseUrl: string;
  token: string;
  tokenSource?: "flag" | "env" | "saved";
  positionals: string[];
  flags: Record<string, string | boolean>;
  multiFlags: Record<string, string[]>;
  workspaceHint: string | null;
  defaultAboutHint?: DefaultAboutHint | null;
  defaultAboutEnvError?: unknown;
  output: (data: unknown, markdown?: string) => void;
}

function str(
  flags: Record<string, string | boolean>,
  key: string,
): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function reqStr(
  flags: Record<string, string | boolean>,
  key: string,
  cmdLabel: string,
): string {
  const v = str(flags, key);
  if (!v) {
    throw new MindError(
      "INVALID_INPUT",
      `Missing required flag --${key} for "${cmdLabel}"`,
    );
  }
  return v;
}

function bool(flags: Record<string, string | boolean>, key: string): boolean {
  return flags[key] === true || flags[key] === "true";
}

function flagOptBool(
  flags: Record<string, string | boolean>,
  key: string,
): boolean | undefined {
  const val = flags[key];
  if (val === undefined) return undefined;
  if (val === true || val === "true") return true;
  if (val === false || val === "false") return false;
  throw new MindError("INVALID_INPUT", `Flag --${key} expects true or false`);
}

function multi(multiFlags: Record<string, string[]>, key: string): string[] {
  return (multiFlags[key] ?? []).map((s) => s.trim()).filter(Boolean);
}

function intFlag(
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
    rawList && rawList.length === 1 ? rawList[0] : str(flags, "since");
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
    rawList && rawList.length === 1 ? rawList[0] : str(flags, "sort");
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
    rawList && rawList.length === 1 ? rawList[0] : str(flags, "sort");
  if (raw === undefined) return undefined;
  if (raw === "relevance" || raw === "recent") return raw;
  throw new MindError(
    "INVALID_INPUT",
    `Invalid --sort value "${raw}". Allowed values: relevance, recent`,
    { try: 'meru-mind grep "<A|B>" --sort recent' },
  );
}

/**
 * Dispatches CLI commands to a remote `meru-mind serve` instance through `RemoteMindSurface`.
 * Strictly forbids `--as-human` (remote actor identity is fixed by the server token).
 */
export async function runRemoteCliCommand(
  params: RemoteCliDispatchParams,
): Promise<void> {
  const { baseUrl, token, positionals, flags, multiFlags, workspaceHint, output } =
    params;

  if (bool(flags, "as-human") || str(flags, "actor-kind")) {
    throw new MindError(
      "INVALID_INPUT",
      "--as-human and --actor-kind are local-only and cannot be used against a remote server. Remote actor identity is fixed by your server token.",
      {
        try: `MERU_MIND_URL=${baseUrl} MERU_MIND_TOKEN=<human-token> meru-mind ${positionals.join(" ")}`,
      },
    );
  }

  const [cmd, sub, third, fourth] = positionals;
  let ifRulesChangedDigests: string[] = [];
  let treeDepth: number | "all" | undefined;
  let treeLimit: number | undefined;
  let lsLimit: number | undefined;
  let showChars: number | undefined;
  let showContext: number | undefined;
  let searchSort: SearchSort | undefined;
  let searchLimit: number | undefined;
  let grepSort: GrepSort | undefined;
  let grepContext: number | undefined;
  let grepLimit: number | undefined;
  let changesSinceSeq = 0;
  let changesGeneration: number | undefined;
  let changesLimit: number | undefined;
  let changesWait: number | undefined;
  if (isEverydayVerb(cmd)) {
    assertAllowedEverydayFlags(cmd, flags, "remote", { positionalRef: sub });
    if (
      cmd === "ls" ||
      cmd === "show" ||
      cmd === "search" ||
      cmd === "grep" ||
      cmd === "write"
    ) {
      ifRulesChangedDigests = parseIfRulesChangedFlag(flags, multiFlags);
    }
    if (cmd === "tree") {
      treeDepth = parseDepthFlag(flags);
      treeLimit = intFlag(flags, "limit", { min: 1 });
    } else if (cmd === "ls") {
      lsLimit = intFlag(flags, "limit", { min: 1 });
    } else if (cmd === "show") {
      showChars = intFlag(flags, "chars", { min: 1 });
      showContext = intFlag(flags, "context", { min: 0 });
    } else if (cmd === "search") {
      searchSort = parseSearchSortFlag(flags, multiFlags);
      searchLimit = intFlag(flags, "limit", { min: 1 });
    } else if (cmd === "grep") {
      grepSort = parseGrepSortFlag(flags, multiFlags);
      grepContext = intFlag(flags, "context", { min: 0, max: 2 });
      grepLimit = intFlag(flags, "limit", { min: 1, max: 200 });
    } else if (cmd === "changes") {
      changesSinceSeq = parseChangesSinceFlag(flags, multiFlags, {
        inRef: str(flags, "in") ?? sub,
        aboutRef: str(flags, "about"),
      });
      changesGeneration = intFlag(flags, "generation", { min: 0 });
      changesLimit = intFlag(flags, "limit", { min: 1 });
      changesWait = intFlag(flags, "wait", { min: 0 });
    }
  }
  const guidanceOpts =
    ifRulesChangedDigests.length > 0 ? { ifRulesChangedDigests } : undefined;
  if (cmd === "object" && sub === "create") {
    validateObjectCreateBaseInputs({
      kind: reqStr(flags, "kind", "object create"),
      name: reqStr(flags, "name", "object create"),
      targetRealmRef: str(flags, "in") ?? third,
      ifNotExists: bool(flags, "if-not-exists"),
      aliases: multiFlags["alias"],
    });
  }
  const surface = await RemoteMindSurface.connect({
    baseUrl,
    token,
    workspaceHint,
    originSessionId: resolvePrivateOriginSessionId(process.env),
  });

  try {
    if (cmd === "whoami") {
      const res = await surface.whoami();
      output(res, formatWhoamiMarkdown(res));
      return;
    }

    if (cmd === "tree") {
      const res = await surface.tree({
        ref: sub,
        depth: treeDepth,
        includeObjects: bool(flags, "no-objects") ? false : true,
        limit: treeLimit,
      });
      output(res, formatTreeMarkdown(res));
      return;
    }

    if (cmd === "ls") {
      const wantUnfiled = bool(flags, "unfiled");
      const wantMentions = bool(flags, "mentions");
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
      const res = await surface.ls({
        ref: sub,
        only: str(flags, "only") as LsOnlyFilter | undefined,
        mode,
        includeImported: bool(flags, "include-imported") ? true : undefined,
        declaredNone: bool(flags, "declared-none") ? true : undefined,
        kind: str(flags, "kind"),
        about: str(flags, "about"),
        since: str(flags, "since"),
        until: str(flags, "until"),
        history: bool(flags, "history"),
        includeDescendantSeabed: bool(flags, "include-descendant-seabed"),
        limit: lsLimit,
        cursor: str(flags, "cursor"),
      });
      output(res, formatLsMarkdown(res, guidanceOpts));
      return;
    }

    if (cmd === "show") {
      if (!sub?.trim()) {
        throw new MindError("INVALID_REF", "show requires a <ref> argument");
      }
      const includeDescendantSeabed = flagOptBool(
        flags,
        "include-descendant-seabed",
      );
      const outFlag = str(flags, "out");
      const force = bool(flags, "force");
      if (force && outFlag === undefined) {
        throw new MindError("INVALID_INPUT", "Flag --force requires --out <path>", {
          try: `meru-mind show ${sub.trim()} --out <path> --force`,
        });
      }
      if (outFlag !== undefined) {
        const parsed = parseRefSyntax(sub.trim());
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
        const ticket = await surface.getAttachmentDownloadTicket(
          parsed.attachmentId,
          {
            includeDescendantSeabed,
          },
        );
        const bytes = await streamUrlGetToOutputFile({
          url: ticket.url,
          outPath,
          force,
          expectedBytes: ticket.bytes,
        });
        const downloadSummary = {
          downloaded: true,
          attachmentId: parsed.attachmentId,
          outPath,
          filename: ticket.filename,
          mime: ticket.mime,
          bytes,
        };
        output(
          downloadSummary,
          `Downloaded \`${parsed.attachmentId}\` (${ticket.filename}, ${bytes} bytes, ${ticket.mime}) -> \`${outPath}\``,
        );
        return;
      }
      const rawWith = multiFlags["with"];
      const res = await surface.show({
        ref: sub.trim(),
        with: rawWith && rawWith.length > 0 ? rawWith : undefined,
        around: str(flags, "around"),
        cursor: str(flags, "cursor"),
        chars: showChars,
        full: bool(flags, "full"),
        history: bool(flags, "history"),
        context: showContext,
        includeDescendantSeabed,
      });
      output(res, formatShowMarkdown(res, guidanceOpts));
      return;
    }

    if (cmd === "search") {
      const query = positionals.slice(1).join(" ").trim();
      if (!query) {
        throw new MindError("INVALID_INPUT", "search requires a <query>");
      }
      const includeDescendantSeabed = flagOptBool(
        flags,
        "include-descendant-seabed",
      );
      const res = await surface.search({
        query,
        in: str(flags, "in"),
        about: str(flags, "about"),
        kind: str(flags, "kind"),
        since: str(flags, "since"),
        until: str(flags, "until"),
        sort: searchSort,
        history: bool(flags, "history"),
        includeDescendantSeabed,
        limit: searchLimit,
        cursor: str(flags, "cursor"),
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
      const pattern = positionals.slice(1).join(" ");
      if (!pattern.trim()) {
        throw new MindError(
          "INVALID_INPUT",
          'grep requires a <pattern> argument (e.g. meru-mind grep "foo|bar")',
          { try: 'meru-mind grep "foo|bar"' },
        );
      }
      const includeDescendantSeabed = flagOptBool(
        flags,
        "include-descendant-seabed",
      );
      const grepKind =
        multiFlags["kind"] && multiFlags["kind"].length > 0
          ? multiFlags["kind"].join(",")
          : str(flags, "kind");
      const res = await surface.grep({
        pattern,
        in: str(flags, "in"),
        about: str(flags, "about"),
        kind: grepKind,
        since: str(flags, "since"),
        until: str(flags, "until"),
        sort: grepSort,
        history: bool(flags, "history"),
        includeDescendantSeabed,
        caseSensitive: flagOptBool(flags, "case-sensitive"),
        literal: flagOptBool(flags, "literal"),
        context: grepContext,
        limit: grepLimit,
        cursor: str(flags, "cursor"),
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
      const res = await surface.changes({
        sinceSeq: changesSinceSeq,
        generation: changesGeneration,
        in: str(flags, "in") ?? sub,
        about: str(flags, "about"),
        limit: changesLimit,
        includeDescendantSeabed: bool(flags, "include-descendant-seabed"),
        waitSeconds: changesWait,
      });
      output(res, formatChangesMarkdown(res));
      return;
    }

    if (cmd === "write") {
      const occurredAt = parseOccurredAtFlag(str(flags, "occurred-at"));
      const hasExplicitAboutFlag = "about" in flags;
      let explicitAbout: string[] | undefined;
      if (hasExplicitAboutFlag) {
        const rawAbout = (multiFlags["about"] ?? []).slice();
        validateExplicitWriteAbout(rawAbout);
        explicitAbout = rawAbout;
      } else if (params.defaultAboutEnvError) {
        throw params.defaultAboutEnvError;
      }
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
        ? (str(flags, "when") ?? "")
        : hasFromNowOnFlag
          ? (str(flags, "from-now-on") ?? "")
          : undefined;
      const strictAbout =
        "strict-about" in flags ? bool(flags, "strict-about") : undefined;
      const writeTitle = reqStr(flags, "title", "write");
      const writeBody = reqStr(flags, "body", "write");
      const writeSensitivity = str(flags, "sensitivity") as
        | Sensitivity
        | undefined;
      const preparedAttachments = await prepareCliAttachments({
        attachPaths: multiFlags["attach"] ?? [],
        attachCaptions: multiFlags["attach-caption"] ?? [],
        sensitivity: writeSensitivity,
        commandLabel: "write",
      });
      const uploadedAttachments =
        preparedAttachments.length > 0
          ? await uploadCliAttachmentsRemote(surface, preparedAttachments)
          : [];
      const res = await surface.write({
        in: str(flags, "in"),
        title: writeTitle,
        body: writeBody,
        kind: str(flags, "kind"),
        ...(writeAppliesWhen !== undefined
          ? { appliesWhen: writeAppliesWhen }
          : {}),
        about: explicitAbout,
        ...(strictAbout !== undefined ? { strictAbout } : {}),
        defaultAboutHint:
          explicitAbout === undefined
            ? (params.defaultAboutHint ?? undefined)
            : undefined,
        supersedes: multi(multiFlags, "supersedes"),
        retires: multi(multiFlags, "retires"),
        because: multi(multiFlags, "because"),
        occurredAt,
        sensitivity: writeSensitivity,
        idempotencyKey: str(flags, "idempotency-key"),
        workspaceHint,
        ...(uploadedAttachments.length > 0
          ? { attachments: uploadedAttachments }
          : {}),
      });
      const payloadOut = {
        ...res.record,
        ...(res.realmPath ? { realmPath: res.realmPath } : {}),
        routedBy: res.routedBy,
        aboutSource: res.aboutSource,
        ...(res.ignoredDefaultAbout
          ? { ignoredDefaultAbout: res.ignoredDefaultAbout }
          : {}),
        ...(res.relatedActive ? { relatedActive: res.relatedActive } : {}),
        ...(res.proposalHint ? { proposalHint: res.proposalHint } : {}),
        ...(res.openProposalsOnObject
          ? { openProposalsOnObject: res.openProposalsOnObject }
          : {}),
        ...(res.retiredIds && res.retiredIds.length > 0
          ? { retiredIds: res.retiredIds }
          : {}),
        ...(res.boundRules ? { boundRules: res.boundRules } : {}),
        ...(res.applicableGuidance
          ? { applicableGuidance: res.applicableGuidance }
          : {}),
        ...(res.guidanceDigest !== undefined
          ? { guidanceDigest: res.guidanceDigest }
          : {}),
        ...(res.resolvedViaAlias
          ? { resolvedViaAlias: res.resolvedViaAlias }
          : {}),
        ...(res.collisionHints ? { collisionHints: res.collisionHints } : {}),
        ...(res.unfiled ? { unfiled: true } : {}),
        ...(res.suggestedObjects
          ? { suggestedObjects: res.suggestedObjects }
          : {}),
        ...(res.suggestionsSkipped ? { suggestionsSkipped: true } : {}),
        ...(res.createObjectHint
          ? { createObjectHint: res.createObjectHint }
          : {}),
        ...(res.unlinkedBodyMentions
          ? { unlinkedBodyMentions: res.unlinkedBodyMentions }
          : {}),
      };
      const title = res.realmPath
        ? `Written [${res.record.kind}] -> \`${res.realmPath}\` (routed: ${res.routedBy})`
        : `Written [${res.record.kind}] (routed: ${res.routedBy})`;
      output(
        payloadOut,
        formatWriteResultMarkdown({
          title,
          payloadOut,
          echo: res,
          ifRulesChangedDigests,
        }),
      );
      return;
    }

    if (cmd === "entry" && sub === "move") {
      const idsFromPos = positionals.slice(2).map((s) => s.trim()).filter(Boolean);
      const idsFile = str(flags, "ids-file");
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
          "entry move requires one or more <entryId> arguments or --ids-file <path|->",
        );
      }
      const targetRealmRef = reqStr(flags, "to", "entry move");
      const expectedFromRealmRef = str(flags, "from");
      const dryRun = bool(flags, "dry-run");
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
          targetRealmRef,
          expectedFromRealmRef,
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
      output(merged, formatGenericMarkdown("Moved Entries", merged));
      return;
    }

    if (cmd === "rule" && sub === "add") {
      const occurredAt = parseOccurredAtFlag(str(flags, "occurred-at"));
      const isMethodology = bool(flags, "methodology");
      const reclassify = bool(flags, "reclassify");
      let bindingMode: RuleBindingMode | undefined;
      if ("binding-mode" in flags) {
        const rawMode = flags["binding-mode"];
        if (
          rawMode === "preserve" ||
          rawMode === "realm" ||
          rawMode === "explicit"
        ) {
          bindingMode = rawMode;
        } else {
          throw new MindError(
            "INVALID_INPUT",
            'Flag --binding-mode must be "preserve", "realm", or "explicit"',
            { reason: "invalid_binding_mode" },
          );
        }
      }
      const res = await surface.addRule({
        in: reqStr(flags, "in", "rule add"),
        title: reqStr(flags, "title", "rule add"),
        body: reqStr(flags, "body", "rule add"),
        ...(isMethodology ? { subtype: RULE_SUBTYPE_METHODOLOGY } : {}),
        ...(bindingMode !== undefined ? { bindingMode } : {}),
        ...(reclassify ? { reclassify: true } : {}),
        about:
          multiFlags["about"] !== undefined
            ? multiFlags["about"].slice()
            : undefined,
        supersedes: multi(multiFlags, "supersedes"),
        because: multi(multiFlags, "because"),
        occurredAt,
        sensitivity: str(flags, "sensitivity") as Sensitivity | undefined,
        idempotencyKey: str(flags, "idempotency-key"),
      });
      output(res, formatGenericMarkdown("Rule Added", res));
      return;
    }

    if (cmd === "rule" && sub === "approve") {
      const proposalId = third?.trim();
      if (!proposalId) {
        throw new MindError(
          "INVALID_REF",
          "rule approve requires <proposal_id>",
          { try: "meru-mind rule approve <proposal_id> --preview" },
        );
      }
      const isMethodology = bool(flags, "methodology");
      const reclassify = bool(flags, "reclassify");
      let bindingMode: RuleBindingMode | undefined;
      if ("binding-mode" in flags) {
        const rawMode = flags["binding-mode"];
        if (
          rawMode === "preserve" ||
          rawMode === "realm" ||
          rawMode === "explicit"
        ) {
          bindingMode = rawMode;
        } else {
          throw new MindError(
            "INVALID_INPUT",
            'Flag --binding-mode must be "preserve", "realm", or "explicit"',
            { reason: "invalid_binding_mode" },
          );
        }
      }
      const previewFlag = bool(flags, "preview");
      const shaFlag = str(flags, "sha")?.trim();
      const rawExpectHead = str(flags, "expect-head");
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
      const verdictBodyFlag = str(flags, "verdict-body");
      const noteFlag = str(flags, "note");
      if (verdictBodyFlag !== undefined && noteFlag !== undefined) {
        throw new MindError(
          "INVALID_INPUT",
          "Pass either --verdict-body or --note, not both",
        );
      }
      const verdictBody = verdictBodyFlag ?? noteFlag;
      const commonInput = {
        proposalId,
        ...(str(flags, "in") ? { in: str(flags, "in") } : {}),
        ...(isMethodology ? { subtype: RULE_SUBTYPE_METHODOLOGY } : {}),
        ...(bindingMode !== undefined ? { bindingMode } : {}),
        ...(multiFlags["about"] !== undefined
          ? { about: multiFlags["about"].slice() }
          : {}),
        ...(str(flags, "title") !== undefined ? { title: str(flags, "title") } : {}),
        ...(str(flags, "body") !== undefined ? { body: str(flags, "body") } : {}),
        ...(verdictBody !== undefined ? { verdictBody } : {}),
        ...(str(flags, "sensitivity") !== undefined
          ? { sensitivity: str(flags, "sensitivity") as Sensitivity }
          : {}),
        supersedes: multi(multiFlags, "supersedes"),
        ...(reclassify ? { reclassify: true } : {}),
        ...(expectedHead !== undefined ? { expectedHead } : {}),
      };
      const explicitUrlFlag = str(flags, "url")?.trim();
      const authViaExplicitTokenFlag =
        params.tokenSource === "flag" ||
        (params.tokenSource === undefined &&
          Boolean(str(flags, "token")?.trim()));
      const decorateRemotePreview = <T extends ApproveRuleResult>(res: T): T => {
        if (!res.preview) return res;
        let confirmCommand = res.confirmCommand;
        if (explicitUrlFlag) {
          const urlFlagPart = `--url ${formatLosslessShellArg(explicitUrlFlag)}`;
          confirmCommand = confirmCommand.startsWith("meru-mind ")
            ? `meru-mind ${urlFlagPart} ${confirmCommand.slice("meru-mind ".length)}`
            : `${confirmCommand} ${urlFlagPart}`;
        }
        return {
          ...res,
          confirmCommand,
          ...(authViaExplicitTokenFlag
            ? {
                authHint:
                  "Pass --token, export MERU_MIND_TOKEN, or use saved credentials from 'meru-mind login' when running confirmCommand (plaintext token omitted from preview for safety).",
              }
            : {}),
        };
      };
      const isInteractiveTty = Boolean(
        process.stdin.isTTY && process.stdout.isTTY,
      );
      if (previewFlag || (!shaFlag && !isInteractiveTty)) {
        const previewRes = decorateRemotePreview(
          await surface.approveRule({
            ...commonInput,
            mode: "preview",
          }),
        );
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
      const previewRes = decorateRemotePreview(
        await surface.approveRule({
          ...commonInput,
          mode: "preview",
        }),
      );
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
    }

    if (cmd === "rule" && sub === "reject") {
      const proposalId = third?.trim();
      if (!proposalId) {
        throw new MindError(
          "INVALID_REF",
          "rule reject requires <proposal_id>",
          { try: 'meru-mind rule reject <proposal_id> --reason "<reason>"' },
        );
      }
      const res = await surface.rejectRule({
        proposalId,
        reason: reqStr(flags, "reason", "rule reject"),
      });
      output(res, formatRuleRejectMarkdown(res));
      return;
    }

    if (cmd === "rule") {
      throw new MindError(
        "UNKNOWN_COMMAND",
        `Unknown rule subcommand "${sub ?? ""}"`,
        { try: "meru-mind rule --help" },
      );
    }

    if (cmd === "redact") {
      if (!sub?.trim()) {
        throw new MindError("INVALID_REF", "redact requires <entryId>");
      }
      const res = await surface.redact({
        entryId: sub.trim(),
        reason: str(flags, "reason"),
      });
      output(res, formatGenericMarkdown("Redacted", res));
      return;
    }

    if (cmd === "settle") {
      const rawSources = str(flags, "sources");
      const sourceIds = rawSources
        ? rawSources
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined;
      const res = await surface.settle({
        in: str(flags, "in"),
        about: str(flags, "about"),
        layer: reqStr(flags, "layer", "settle") as DistillationLayer,
        periodKey: str(flags, "period"),
        narrativeMd: str(flags, "narrative"),
        sourceIds: sourceIds && sourceIds.length > 0 ? sourceIds : undefined,
      });
      output(res, formatGenericMarkdown("Settled Distillation", res));
      return;
    }

    if (cmd === "raw" && sub === "add") {
      const rawSensitivity = str(flags, "sensitivity") as
        | Sensitivity
        | undefined;
      const preparedAttachments = await prepareCliAttachments({
        attachPaths: multiFlags["attach"] ?? [],
        attachCaptions: multiFlags["attach-caption"] ?? [],
        sensitivity: rawSensitivity,
        commandLabel: "raw add",
      });
      const rawText =
        preparedAttachments.length > 0
          ? (str(flags, "text") ?? "")
          : reqStr(flags, "text", "raw add");
      const occurredAt = parseOccurredAtFlag(str(flags, "occurred-at"));
      const uploadedAttachments =
        preparedAttachments.length > 0
          ? await uploadCliAttachmentsRemote(surface, preparedAttachments)
          : [];
      const explicitAbout = multi(multiFlags, "about");
      const strictAbout =
        "strict-about" in flags ? bool(flags, "strict-about") : undefined;
      const res = await surface.rawAdd({
        in: str(flags, "in"),
        kind: (str(flags, "kind") ?? "message") as SeabedKind,
        text: rawText,
        topicId: str(flags, "topic"),
        sourceRef: str(flags, "source-ref"),
        ...(explicitAbout.length > 0 ? { about: explicitAbout } : {}),
        ...(strictAbout !== undefined ? { strictAbout } : {}),
        occurredAt,
        sensitivity: rawSensitivity,
        idempotencyKey: str(flags, "idempotency-key"),
        workspaceHint,
        ...(uploadedAttachments.length > 0
          ? { attachments: uploadedAttachments }
          : {}),
      });
      output(res, formatGenericMarkdown("Raw Entry Added", res));
      return;
    }

    if (cmd === "realm") {
      if (sub === "create") {
        const res = await surface.createRealm({
          parentRef: str(flags, "parent") ?? "/",
          slug: reqStr(flags, "slug", "realm create"),
          name: reqStr(flags, "name", "realm create"),
          scope: reqStr(flags, "scope", "realm create"),
        });
        output(res, formatGenericMarkdown("Realm Created", res));
        return;
      }
      if (sub === "set") {
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "Missing <realmRef> for 'realm set'", {
            try: 'meru-mind realm set /ops --scope "Include: ... Exclude: ..."',
          });
        }
        const res = await surface.updateRealm({
          ref: third.trim(),
          name: str(flags, "name"),
          scope: str(flags, "scope"),
        });
        output(res, formatGenericMarkdown("Realm Updated", res));
        return;
      }
      if (sub === "mount") {
        const res = await surface.mountRealm({
          viewerRef: reqStr(flags, "viewer", "realm mount"),
          targetRef: reqStr(flags, "target", "realm mount"),
          scope: str(flags, "scope") as MountScope | undefined,
        });
        output(res, formatGenericMarkdown("Realm Mounted", res));
        return;
      }
      if (sub === "unmount") {
        const unmounted = await surface.unmountRealm({
          viewerRef: reqStr(flags, "viewer", "realm unmount"),
          targetRef: reqStr(flags, "target", "realm unmount"),
        });
        output({ unmounted }, formatGenericMarkdown("Realm Unmounted", { unmounted }));
        return;
      }
      if (sub === "archive") {
        if (!third?.trim()) {
          throw new MindError("INVALID_REF", "realm archive requires <realm>");
        }
        const res = await surface.archiveRealm({ ref: third.trim() });
        output(res, formatGenericMarkdown("Realm Archived", res));
        return;
      }
      if (sub === "unarchive") {
        if (!third?.trim()) {
          throw new MindError("INVALID_REF", "realm unarchive requires <realm>");
        }
        const res = await surface.unarchiveRealm({ ref: third.trim() });
        output(res, formatGenericMarkdown("Realm Unarchived", res));
        return;
      }
    }

    if (cmd === "org" && sub === "set-policy") {
      const res = await surface.setOrgPolicy({
        policy: reqStr(flags, "policy", "org set-policy") as OrgPolicy,
      });
      output(res, formatGenericMarkdown("Organization Policy Updated", res));
      return;
    }

    if (cmd === "token") {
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
      if (sub === "create") {
        assertValidBoolFlag("no-pulse");
        assertValidBoolFlag("strict-about");
        assertValidBoolFlag("require-about");
        const res = await surface.createToken({
          actorId: reqStr(flags, "actor-id", "token create"),
          actorKind: reqStr(flags, "kind", "token create") as "human" | "agent",
          actorFamily: str(flags, "family"),
          actorRole: str(flags, "role") as ActorRole | undefined,
          boundRealmRef: str(flags, "in"),
          writeScope: str(flags, "write-scope") as TokenWriteScope | undefined,
          noPulse: bool(flags, "no-pulse") ? true : undefined,
          strictAbout: bool(flags, "strict-about") ? true : undefined,
          requireAbout: bool(flags, "require-about") ? true : undefined,
          label: str(flags, "label"),
        });
        output(
          res,
          formatGenericMarkdown(
            "Token Created (plaintext shown ONCE — store securely)",
            res,
          ),
        );
        return;
      }
      if (sub === "list") {
        const res = await surface.listTokens({
          includeRevoked: bool(flags, "all"),
        });
        output(res, formatTokenListMarkdown(res));
        return;
      }
      if (sub === "update") {
        const allowedUpdateFlags = new Set([
          "strict-about",
          "no-strict-about",
          "require-about",
          "no-require-about",
          "no-pulse",
          "pulse",
          "home",
          "url",
          "token",
          "drive",
          "actor",
          "org",
          "json",
          "help",
          "version",
        ]);
        for (const k of Object.keys(flags)) {
          if (!allowedUpdateFlags.has(k)) {
            throw new MindError(
              "UNKNOWN_FLAG",
              `Unknown or immutable flag "--${k}" for "token update" (only --strict-about/--no-strict-about, --require-about/--no-require-about, --no-pulse/--pulse are mutable)`,
              { try: "meru-mind token --help" },
            );
          }
        }
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "token update requires <tokenId>", {
            try: "meru-mind token update tok_... --strict-about",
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
            ? bool(flags, "strict-about")
            : "no-strict-about" in flags
              ? !bool(flags, "no-strict-about")
              : undefined;
        const requireAbout =
          "require-about" in flags
            ? bool(flags, "require-about")
            : "no-require-about" in flags
              ? !bool(flags, "no-require-about")
              : undefined;
        const noPulse =
          "no-pulse" in flags
            ? bool(flags, "no-pulse")
            : "pulse" in flags
              ? !bool(flags, "pulse")
              : undefined;
        const updated = await surface.updateToken({
          tokenId: third.trim(),
          ...(strictAbout !== undefined ? { strictAbout } : {}),
          ...(requireAbout !== undefined ? { requireAbout } : {}),
          ...(noPulse !== undefined ? { noPulse } : {}),
        });
        output(updated, formatGenericMarkdown("Token Updated", updated));
        return;
      }
      if (sub === "revoke") {
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "token revoke requires <tokenId>");
        }
        const revoked = await surface.revokeToken({ tokenId: third.trim() });
        output({ tokenId: third.trim(), revoked }, formatGenericMarkdown("Token Revoked", { tokenId: third.trim(), revoked }));
        return;
      }
    }

    if (cmd === "object") {
      if (sub === "create") {
        const rawAliases = multiFlags["alias"];
        const res = await surface.createObject({
          in: str(flags, "in") ?? third,
          kind: reqStr(flags, "kind", "object create"),
          name: reqStr(flags, "name", "object create"),
          parentRef: str(flags, "parent"),
          aliases: rawAliases && rawAliases.length > 0 ? rawAliases : undefined,
          ifNotExists: bool(flags, "if-not-exists"),
        });
        const payload = {
          ...res.object,
          created: res.created,
          ...(res.drift ? { drift: res.drift } : {}),
        };
        output(payload, formatObjectCreateMarkdown(res, payload));
        return;
      }
      if (sub === "move") {
        if (!third?.trim()) {
          throw new MindError("INVALID_REF", "object move requires an <objRef> argument", {
            try: "meru-mind object move service:api --parent none",
          });
        }
        const parentRaw = reqStr(flags, "parent", "object move").trim();
        const nextParentRef =
          parentRaw.toLowerCase() === "none" ||
          parentRaw.toLowerCase() === "null"
            ? null
            : parentRaw;
        const moved = await surface.moveObject({
          ref: third.trim(),
          parentRef: nextParentRef,
        });
        output(moved, formatGenericMarkdown("Object Moved", moved));
        return;
      }
      if (sub === "delete") {
        if (!third?.trim()) {
          throw new MindError("INVALID_REF", "object delete requires an <objRef> argument", {
            try: "meru-mind object delete service:api",
          });
        }
        const removed = await surface.deleteObject({ ref: third.trim() });
        output({ removed }, formatGenericMarkdown("Object Deleted", { removed }));
        return;
      }
      if (sub === "link") {
        const toFlag = str(flags, "to")?.trim();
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
        const link = await surface.linkObject({
          entryId: third.trim(),
          objectRef: rawTargetRef,
        });
        const isExplicitNone = "explicitNone" in link && link.explicitNone === true;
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
        const fromFlag = str(flags, "from")?.trim();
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
        const removed = await surface.unlinkObject({
          entryId: third.trim(),
          objectRef: rawTargetRef,
        });
        output(
          { removed },
          formatGenericMarkdown("Entry Unlinked from Object", { removed }),
        );
        return;
      }
      if (sub === "set") {
        if (!third?.trim()) {
          throw new MindError("INVALID_REF", "object set requires an <objRef> argument", {
            try: "meru-mind object set service:api --state inactive --label deprecated --because rec_...",
          });
        }
        const hasState = str(flags, "state") !== undefined;
        const hasScope = str(flags, "scope") !== undefined;
        if (hasState && hasScope) {
          throw new MindError(
            "INVALID_INPUT",
            'Cannot combine --state and --scope in a single "object set" call',
            {
              try: 'Run separate commands: meru-mind object set <ref> --scope "..."',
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
          (str(flags, "label") !== undefined ||
            str(flags, "since") !== undefined ||
            str(flags, "because") !== undefined)
        ) {
          throw new MindError(
            "INVALID_INPUT",
            "--scope cannot be combined with --label, --since, or --because",
            { try: 'meru-mind object set <ref> --scope "<text>"' },
          );
        }
        if (hasScope) {
          const res = await surface.setObjectScope({
            ref: third.trim(),
            scope: str(flags, "scope")!,
          });
          output(res, formatGenericMarkdown("Object Scope Updated", res));
          return;
        }
        const res = await surface.setObjectState({
          ref: third.trim(),
          state: reqStr(flags, "state", "object set") as ObjectState,
          label: str(flags, "label"),
          since: str(flags, "since"),
          because: str(flags, "because"),
        });
        output(res, formatGenericMarkdown("Object State Updated", res));
        return;
      }
      if (sub === "alias") {
        if (!third?.trim()) {
          throw new MindError("INVALID_REF", "object alias requires an <objRef> argument", {
            try: 'meru-mind object alias service:api --add "Billing API"',
          });
        }
        const res = await surface.updateObjectAliases({
          ref: third.trim(),
          add: multi(multiFlags, "add"),
          remove: multi(multiFlags, "remove"),
        });
        output(res, formatGenericMarkdown("Object Aliases Updated", res));
        return;
      }
      const subLower = (sub ?? "").trim().toLowerCase();
      const tryHint =
        subLower === "ls" || subLower === "list"
          ? "meru-mind ls <realm> --only objects"
          : "meru-mind object --help";
      throw new MindError("UNKNOWN_COMMAND", `Unknown object subcommand "${sub ?? ""}"`, {
        try: tryHint,
      });
    }

    if (cmd === "import") {
      const loadRemoteMapping = (mapPath?: string): ImportMappingConfig | undefined => {
        if (!mapPath) return undefined;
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
      };

      const runChunkedBatch = async (
        items: ReturnType<typeof planMarkdownImport>["items"],
        opts: {
          defaultRealmRef?: string;
          skipSecret: boolean;
          dryRun: boolean;
          relocate: boolean;
        },
      ): Promise<ImportBatchResult> => {
        const sanitizedItems = items.map(({ filePath: _omit, ...rest }) => rest);
        const chunks = chunkImportBatchItems(sanitizedItems);
        if (chunks.length === 0) {
          return {
            dryRun: opts.dryRun,
            totalItems: 0,
            created: 0,
            superseded: 0,
            relocated: 0,
            skippedUnchanged: 0,
            skippedRedacted: 0,
            skippedSecret: 0,
            treeDegradedCrossRealmSupersedes: 0,
            undatedCount: 0,
            defaultRealmCount: 0,
            items: [],
            ...(opts.dryRun ? { realmProjections: [] } : {}),
          };
        }
        let created = 0;
        let superseded = 0;
        let relocated = 0;
        let skippedUnchanged = 0;
        let skippedRedacted = 0;
        let skippedSecret = 0;
        let treeDegradedCrossRealmSupersedes = 0;
        let undatedCount = 0;
        let defaultRealmCount = 0;
        const mergedItems: ImportBatchItemResult[] = [];
        const projMap = new Map<string, ImportBatchRealmProjection>();

        for (const chunk of chunks) {
          const part = await surface.importBatch({
            items: chunk,
            defaultRealmRef: opts.defaultRealmRef,
            skipSecret: opts.skipSecret,
            dryRun: opts.dryRun,
            relocate: opts.relocate,
          });
          created += part.created;
          superseded += part.superseded;
          relocated += part.relocated;
          skippedUnchanged += part.skippedUnchanged;
          skippedRedacted += part.skippedRedacted;
          skippedSecret += part.skippedSecret;
          treeDegradedCrossRealmSupersedes += part.treeDegradedCrossRealmSupersedes;
          undatedCount += part.undatedCount;
          defaultRealmCount += part.defaultRealmCount;
          const offset = mergedItems.length;
          for (const it of part.items) {
            mergedItems.push({ ...it, index: offset + it.index });
          }
          if (part.realmProjections) {
            for (const p of part.realmProjections) {
              const prev = projMap.get(p.realmId);
              if (!prev) {
                projMap.set(p.realmId, { ...p });
              } else {
                const nextDelta = prev.projectedDelta + p.projectedDelta;
                const nextProjected = prev.existingDirectCount + nextDelta;
                projMap.set(p.realmId, {
                  ...prev,
                  projectedDelta: nextDelta,
                  projectedDirectCount: nextProjected,
                  exceedsDoctorThreshold: nextProjected > prev.doctorThreshold,
                });
              }
            }
          }
        }

        return {
          dryRun: opts.dryRun,
          totalItems: mergedItems.length,
          created,
          superseded,
          relocated,
          skippedUnchanged,
          skippedRedacted,
          skippedSecret,
          treeDegradedCrossRealmSupersedes,
          undatedCount,
          defaultRealmCount,
          items: mergedItems,
          ...(opts.dryRun
            ? {
                realmProjections: Array.from(projMap.values()).sort((a, b) =>
                  a.realmPath.localeCompare(b.realmPath),
                ),
              }
            : {}),
        };
      };

      if (sub === "md") {
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_INPUT",
            "import md requires a Markdown file or directory path",
            { try: "meru-mind import md ./notes --in /ops" },
          );
        }
        const mapping = loadRemoteMapping(str(flags, "map"));
        const planned = planMarkdownImport({
          inputPath: third,
          baseDir: str(flags, "base-dir"),
          sourceRef: str(flags, "source-ref"),
          target: str(flags, "target") as ImportTargetLayer | undefined,
          targetRealmRef: str(flags, "in"),
          kind: str(flags, "kind"),
          extKind: str(flags, "ext-kind"),
          sensitivity: str(flags, "sensitivity") as Sensitivity | undefined,
          objectRefs: multi(multiFlags, "about"),
          mapping,
          exclude: multi(multiFlags, "exclude"),
        });
        const merged = await runChunkedBatch(planned.items, {
          defaultRealmRef: str(flags, "in") ?? mapping?.defaultRealm,
          skipSecret: bool(flags, "include-secret")
            ? false
            : (mapping?.skipSecret ?? true),
          dryRun: bool(flags, "dry-run"),
          relocate: bool(flags, "relocate"),
        });
        output(merged, formatImportBatchMarkdown(merged));
        return;
      }

      if (sub === "jsonl") {
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_INPUT",
            "import jsonl requires a JSONL file path",
            { try: "meru-mind import jsonl ./events.jsonl --map ./map.json" },
          );
        }
        const mapping = loadRemoteMapping(reqStr(flags, "map", "import jsonl"))!;
        const planned = planJsonlImport({
          jsonlPath: third,
          mapping,
          target: str(flags, "target") as ImportTargetLayer | undefined,
          targetRealmRef: str(flags, "in"),
        });
        const merged = await runChunkedBatch(planned.items, {
          defaultRealmRef: str(flags, "in") ?? mapping.defaultRealm,
          skipSecret: bool(flags, "include-secret")
            ? false
            : (mapping.skipSecret ?? true),
          dryRun: bool(flags, "dry-run"),
          relocate: bool(flags, "relocate"),
        });
        output(merged, formatImportBatchMarkdown(merged));
        return;
      }

      if (sub === "verify") {
        const sourcePath = str(flags, "source") ?? third;
        if (!sourcePath?.trim()) {
          throw new MindError(
            "INVALID_INPUT",
            "import verify requires --source <file|dir>",
            { try: "meru-mind import verify --source ./notes" },
          );
        }
        const mapping = loadRemoteMapping(str(flags, "map"));
        const whoami = await surface.whoami();
        const explicitTarget = str(flags, "target") as
          | ImportTargetLayer
          | undefined;
        const planned = planSourceVerification({
          sourcePath,
          mapping,
          baseDir: str(flags, "base-dir"),
          target: explicitTarget,
          targetRealmRef: str(flags, "in"),
          defaultRealmRef: whoami.bound.realmPath,
          skipSecret: bool(flags, "include-secret")
            ? false
            : (mapping?.skipSecret ?? true),
          exclude: multi(multiFlags, "exclude"),
        });
        const allowSkips = intFlag(flags, "allow-skips") ?? 0;
        const checkRealmRefs = multi(multiFlags, "check-realm");
        // Strip local filesystem path before sending over HTTP (P2 privacy hygiene)
        const sanitizedVerifyItems = planned.items.map(
          ({ filePath: _omit, ...rest }) => rest,
        );
        const chunks = chunkVerifyManifestItems(sanitizedVerifyItems, 200);
        const parts: VerifyImportResult[] = [];
        if (chunks.length === 0) {
          parts.push(
            await surface.verifyImport({
              items: [],
              target: explicitTarget,
              checkUnexpectedInRealmRefs:
                checkRealmRefs.length > 0 ? checkRealmRefs : undefined,
              allExpectedSourceRefs: planned.allExpectedSourceRefs,
              allExpectedEntries: planned.allExpectedEntries,
              allowSkips,
              totalSourceFiles: planned.totalSourceFiles,
              excludedCount: planned.excludedCount,
              unaccountedPaths: planned.unaccountedPaths,
            }),
          );
        } else {
          for (let i = 0; i < chunks.length; i += 1) {
            parts.push(
              await surface.verifyImport({
                items: chunks[i]!,
                target: explicitTarget,
                checkUnexpectedInRealmRefs:
                  i === 0 && checkRealmRefs.length > 0
                    ? checkRealmRefs
                    : undefined,
                allExpectedSourceRefs:
                  i === 0 ? planned.allExpectedSourceRefs : undefined,
                allExpectedEntries:
                  i === 0 ? planned.allExpectedEntries : undefined,
                allowSkips,
              }),
            );
          }
        }
        const merged = mergeVerifyImportResults(parts, {
          totalSourceFiles: planned.totalSourceFiles,
          excludedCount: planned.excludedCount,
          unaccountedPaths: planned.unaccountedPaths,
          allowSkips,
          checkedLayers: explicitTarget
            ? [explicitTarget]
            : ["record", "seabed"],
          undatedCount: planned.undatedCount,
          defaultRealmFallbackCount: planned.defaultRealmFallbackCount,
        });
        output(merged, formatImportVerifyMarkdown(merged));
        if (!merged.passed) {
          process.exitCode = 1;
        }
        return;
      }

      throw new MindError("UNKNOWN_COMMAND", `Unknown import subcommand "${sub ?? ""}"`, {
        try: "meru-mind import --help",
      });
    }

    if (cmd === "work") {
      if (sub === "bind") {
        let config: Record<string, unknown> = {};
        const rawConfig = str(flags, "config");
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
        const provider = reqStr(flags, "provider", "work bind");
        const team = str(flags, "team");
        const project = str(flags, "project");
        const repo = str(flags, "repo");
        const tokenEnv = str(flags, "token-env");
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
          realmRef: reqStr(flags, "in", "work bind"),
          provider,
          config,
        });
        output(res, formatGenericMarkdown("Work Provider Bound", res));
        return;
      }
      if (sub === "unbind") {
        const realmRef = reqStr(flags, "in", "work unbind");
        const unbound = await surface.unbindWork({ realmRef });
        output({ realmRef, unbound }, formatGenericMarkdown("Work Provider Unbound", { realmRef, unbound }));
        return;
      }
      if (sub === "list") {
        const bindings = await surface.listWorkBindings();
        output(bindings, formatGenericMarkdown("Work Provider Bindings", bindings));
        return;
      }
      if (sub === "ready") {
        const res = await surface.listReadyWork({
          realmRef: str(flags, "in"),
          limit: intFlag(flags, "limit"),
          cursor: str(flags, "cursor"),
        });
        output(res, formatGenericMarkdown("Ready Work Items", res));
        return;
      }
      if (sub === "resolve") {
        const items = positionals.slice(2).filter(Boolean);
        if (items.length === 0) {
          throw new MindError(
            "INVALID_INPUT",
            "work resolve requires one or more <itemRef> arguments",
          );
        }
        const res = await surface.resolveWork({
          realmRef: str(flags, "in"),
          items,
        });
        output(res, formatGenericMarkdown("Resolved Work Items", res));
        return;
      }
    }

    if (cmd === "invite") {
      const apiBase = baseUrl.replace(/\/+$/, "");
      if (sub === "create") {
        const resp = await fetch(`${apiBase}/v1/invites`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            actorId: reqStr(flags, "actor-id", "invite create"),
            actorKind: (str(flags, "kind") ?? "human") as "human" | "agent",
            ...(str(flags, "role") ? { role: str(flags, "role") } : {}),
            boundRealmRef: str(flags, "in") ?? null,
            ttlHours: intFlag(flags, "ttl-hours"),
          }),
        });
        const payload = (await resp.json()) as Record<string, unknown>;
        if (!resp.ok) {
          throw new MindError(
            resp.status === 401 || resp.status === 403 ? "ACCESS_DENIED" : "INVALID_INPUT",
            typeof payload.message === "string"
              ? payload.message
              : `Invite create failed (HTTP ${resp.status})`,
          );
        }
        output(payload, formatGenericMarkdown("Invite Created (code shown ONCE)", payload));
        return;
      }
      if (sub === "list") {
        const resp = await fetch(`${apiBase}/v1/invites`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
        });
        const payload = (await resp.json()) as Record<string, unknown>;
        if (!resp.ok) {
          throw new MindError(
            resp.status === 401 || resp.status === 403 ? "ACCESS_DENIED" : "INVALID_INPUT",
            typeof payload.message === "string"
              ? payload.message
              : `Invite list failed (HTTP ${resp.status})`,
          );
        }
        output(payload, formatGenericMarkdown("Invites", payload));
        return;
      }
      if (sub === "revoke") {
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "invite revoke requires <inviteId>");
        }
        const resp = await fetch(`${apiBase}/v1/invites/revoke`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ inviteId: third.trim() }),
        });
        const payload = (await resp.json()) as Record<string, unknown>;
        if (!resp.ok) {
          throw new MindError(
            resp.status === 401 || resp.status === 403 ? "ACCESS_DENIED" : "INVALID_INPUT",
            typeof payload.message === "string"
              ? payload.message
              : `Invite revoke failed (HTTP ${resp.status})`,
          );
        }
        output(payload, formatGenericMarkdown("Invite Revoked", payload));
        return;
      }
    }

    if (cmd === "actor") {
      const apiBase = baseUrl.replace(/\/+$/, "");
      if (sub === "set-role") {
        if (!third?.trim()) {
          throw new MindError(
            "INVALID_INPUT",
            "actor set-role requires <actorId> --role admin|member",
          );
        }
        const role = reqStr(flags, "role", "actor set-role");
        const resp = await fetch(`${apiBase}/v1/actors/role`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            actorId: third.trim(),
            role,
          }),
        });
        const payload = (await resp.json()) as Record<string, unknown>;
        if (!resp.ok) {
          throw new MindError(
            resp.status === 401 || resp.status === 403
              ? "ACCESS_DENIED"
              : resp.status === 409
                ? "CONFLICT"
                : "INVALID_INPUT",
            typeof payload.message === "string"
              ? payload.message
              : `Actor set-role failed (HTTP ${resp.status})`,
          );
        }
        output(payload, formatGenericMarkdown("Actor Role Updated", payload));
        return;
      }
      if (sub === "disable") {
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "actor disable requires <actorId>");
        }
        const resp = await fetch(`${apiBase}/v1/actors/disable`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            actorId: third.trim(),
            reason: str(flags, "reason") ?? null,
          }),
        });
        const payload = (await resp.json()) as Record<string, unknown>;
        if (!resp.ok) {
          throw new MindError(
            resp.status === 401 || resp.status === 403
              ? "ACCESS_DENIED"
              : resp.status === 409
                ? "CONFLICT"
                : "INVALID_INPUT",
            typeof payload.message === "string"
              ? payload.message
              : `Actor disable failed (HTTP ${resp.status})`,
          );
        }
        output(payload, formatGenericMarkdown("Actor Disabled", payload));
        return;
      }
      if (sub === "enable") {
        if (!third?.trim()) {
          throw new MindError("INVALID_INPUT", "actor enable requires <actorId>");
        }
        const resp = await fetch(`${apiBase}/v1/actors/enable`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ actorId: third.trim() }),
        });
        const payload = (await resp.json()) as Record<string, unknown>;
        if (!resp.ok) {
          throw new MindError(
            resp.status === 401 || resp.status === 403 ? "ACCESS_DENIED" : "INVALID_INPUT",
            typeof payload.message === "string"
              ? payload.message
              : `Actor enable failed (HTTP ${resp.status})`,
          );
        }
        output(payload, formatGenericMarkdown("Actor Enabled", payload));
        return;
      }
      if (sub === "list") {
        const resp = await fetch(`${apiBase}/v1/identities`, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
          },
        });
        const payload = (await resp.json()) as Record<string, unknown>;
        if (!resp.ok) {
          throw new MindError(
            resp.status === 401 || resp.status === 403 ? "ACCESS_DENIED" : "INVALID_INPUT",
            typeof payload.message === "string"
              ? payload.message
              : `Actor list failed (HTTP ${resp.status})`,
          );
        }
        output(payload, formatGenericMarkdown("SSO Identities & Disabled Actors", payload));
        return;
      }
    }

    if (cmd === "admin" && sub === "doctor") {
      const targetUrl = `${baseUrl.replace(/\/+$/, "")}/v1/admin/doctor`;
      const resp = await fetch(targetUrl, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
      });
      if (resp.ok) {
        const report = (await resp.json()) as DoctorReport;
        output(report, formatDoctorMarkdown(report));
        return;
      }
      if (resp.status !== 404) {
        const text = await resp.text();
        let payload: Record<string, unknown> = {};
        if (text) {
          try {
            payload = JSON.parse(text) as Record<string, unknown>;
          } catch {
            payload = { message: text };
          }
        }
        throw new MindError(
          resp.status === 401 || resp.status === 403
            ? "ACCESS_DENIED"
            : "INVALID_INPUT",
          typeof payload.message === "string"
            ? payload.message
            : `Remote doctor failed (HTTP ${resp.status})`,
        );
      }
      const treeRes = await surface.tree({
        depth: "all",
        includeObjects: true,
      });
      const report = runRealmDoctor(treeRes);
      output(report, formatDoctorMarkdown(report));
      return;
    }

    if (cmd === "admin" && sub === "backup") {
      const targetUrl = `${baseUrl.replace(/\/+$/, "")}/v1/admin/backup`;
      const name = str(flags, "name");
      const rawBundle = flags["bundle"];
      if (
        rawBundle !== undefined &&
        rawBundle !== true &&
        rawBundle !== false &&
        rawBundle !== "true" &&
        rawBundle !== "false"
      ) {
        throw new MindError(
          "INVALID_INPUT",
          `Flag "--bundle" expects a boolean value, got "${String(rawBundle)}"`,
        );
      }
      const asBundle = bool(flags, "bundle");
      const reqBody: { name?: string; format?: "bundle-v1" } = {};
      if (name) reqBody.name = name;
      if (asBundle) reqBody.format = "bundle-v1";
      const resp = await fetch(targetUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(reqBody),
      });
      const text = await resp.text();
      let payload: Record<string, unknown> = {};
      if (text) {
        try {
          payload = JSON.parse(text) as Record<string, unknown>;
        } catch {
          payload = { message: text };
        }
      }
      if (!resp.ok) {
        throw new MindError(
          resp.status === 401 || resp.status === 403
            ? "ACCESS_DENIED"
            : resp.status === 409
              ? "CONFLICT"
              : "INVALID_INPUT",
          typeof payload.message === "string"
            ? payload.message
            : `Remote backup failed (HTTP ${resp.status})`,
        );
      }
      output(
        payload,
        formatGenericMarkdown(
          asBundle
            ? "Online Server 4-Surface Backup Bundle Created"
            : "Online Server Backup Created",
          payload,
        ),
      );
      return;
    }

    if (cmd === "admin" && sub === "sync-embeddings") {
      const targetUrl = `${baseUrl.replace(/\/+$/, "")}/v1/admin/sync-embeddings`;
      const batchSize = intFlag(flags, "batch-size", { min: 1, max: 512 });
      const maxItems = intFlag(flags, "max-items", { min: 1 });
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
        );
      }
      const retryFailed = bool(flags, "retry-failed");
      const reqBody: {
        batchSize?: number;
        maxItems?: number;
        retryFailed?: boolean;
      } = {};
      if (batchSize !== undefined) reqBody.batchSize = batchSize;
      if (maxItems !== undefined) reqBody.maxItems = maxItems;
      if (retryFailed) reqBody.retryFailed = true;
      const resp = await fetch(targetUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(reqBody),
      });
      const text = await resp.text();
      let payload: Record<string, unknown> = {};
      if (text) {
        try {
          payload = JSON.parse(text) as Record<string, unknown>;
        } catch {
          payload = { message: text };
        }
      }
      if (!resp.ok) {
        throw new MindError(
          resp.status === 401 || resp.status === 403
            ? "ACCESS_DENIED"
            : resp.status === 409
              ? "CONFLICT"
              : "INVALID_INPUT",
          typeof payload.message === "string"
            ? payload.message
            : `Remote sync-embeddings failed (HTTP ${resp.status})`,
        );
      }
      output(payload, formatGenericMarkdown("Embedding Sync", payload));
      return;
    }

    throw new MindError(
      "UNKNOWN_COMMAND",
      `Command "${positionals.join(" ")}" is not supported in remote HTTP mode`,
      { try: "meru-mind --help" },
    );
  } finally {
    await surface.close();
  }
}
