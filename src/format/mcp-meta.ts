import { z } from "zod";
import { MindError } from "../types.js";

export const MCP_TOOL_DESCRIPTIONS = {
  mind_whoami:
    "[read] Show bound org, actor, realm scope, visible corpus counts, latestSeq, and next step.",
  mind_tree:
    "[read] Browse visible realm & object tree with counts. Printed refs work verbatim in mind_ls and mind_show.",
  mind_ls:
    "[read] List visible contents of a realm (/path, @mounted/<alias>) or entries about an object (kind:name, /realm/kind:name). Optional mode: unfiled|mentions.",
  mind_show:
    "[read] Inspect any ref: /realm (brief), kind:name (object brief + optional with), rec_/sea_/att_ (bounded window), or file:/realm/path.",
  mind_search:
    "[read] Search visible memory (FTS5) or line regex (mode=grep, foo.*(bar|baz), literal=true for fixed text). Optional in, about, sort (relevance|recent), context (0-2 for grep).",
  mind_changes:
    "[read] Read incremental visible change log after since (integer seq, not ISO; time filters: mind_ls/mind_search since). Optional in (/realm) or about (kind:name) filters in SQL.",
  mind_write:
    "[write] Save finding, receipt, decision (needs applies_when), proposal, claim, or verdict. Omit in to auto-route; link about; rule forbidden; files via CLI write --attach.",
} as const;

export const MIND_WRITE_KIND_DESCRIPTION =
  "finding (default) | receipt (anchored run/check) | decision (standing choice; needs applies_when) | proposal | claim | verdict. rule forbidden.";

export const MIND_CHANGES_SINCE_ERROR_MESSAGE =
  `invalid_input — since must be an integer change-log seq in 0..${Number.MAX_SAFE_INTEGER} (not an ISO timestamp). try: mind_ls({since:"<iso>"}) or mind_search({query:"<words>",since:"<iso>"})`;

export function createMindChangesSinceSchema() {
  return z
    .number({
      errorMap: () => ({ message: MIND_CHANGES_SINCE_ERROR_MESSAGE }),
    })
    .int(MIND_CHANGES_SINCE_ERROR_MESSAGE)
    .nonnegative(MIND_CHANGES_SINCE_ERROR_MESSAGE)
    .max(Number.MAX_SAFE_INTEGER, MIND_CHANGES_SINCE_ERROR_MESSAGE)
    .optional();
}

export const MIND_SEARCH_SORT_SCHEMA = z
  .enum(["relevance", "recent"])
  .optional()
  .describe(
    "Ranking mode: relevance (default) or recent (newest verified lexical matches, skips vector).",
  );

export const MIND_SEARCH_MODE_SCHEMA = z.enum(["search", "grep"]).optional();
export const MIND_SEARCH_CONTEXT_SCHEMA = z
  .number()
  .int()
  .min(0)
  .max(2)
  .optional();
export const MIND_SEARCH_CASE_SENSITIVE_SCHEMA = z.boolean().optional();
export const MIND_SEARCH_LITERAL_SCHEMA = z.boolean().optional();

export const MIND_SEARCH_INPUT_SHAPE = {
  query: z.string(),
  mode: MIND_SEARCH_MODE_SCHEMA,
  in: z.string().optional(),
  about: z.string().optional(),
  kind: z.string().optional(),
  since: z.string().optional(),
  until: z.string().optional(),
  sort: MIND_SEARCH_SORT_SCHEMA,
  history: z.boolean().optional(),
  include_descendant_seabed: z.boolean().optional(),
  context: MIND_SEARCH_CONTEXT_SCHEMA,
  case_sensitive: MIND_SEARCH_CASE_SENSITIVE_SCHEMA,
  literal: MIND_SEARCH_LITERAL_SCHEMA,
  limit: z.number().int().positive().max(200).optional(),
  cursor: z.string().optional(),
};

export function assertValidMindSearchArgs(args: {
  mode?: "search" | "grep";
  context?: number;
  case_sensitive?: boolean;
  literal?: boolean;
}): void {
  if (
    args.mode !== "grep" &&
    (args.context !== undefined ||
      args.case_sensitive !== undefined ||
      args.literal !== undefined)
  ) {
    throw new MindError(
      "INVALID_INPUT",
      'Parameters context, case_sensitive, and literal require mode="grep"',
    );
  }
}

export function createMindWriteInputSchema() {
  return z
    .object(
      {
        in: z.string().optional(),
        title: z.string(),
        body: z.string(),
        kind: z.string().describe(MIND_WRITE_KIND_DESCRIPTION).optional(),
        applies_when: z
          .string()
          .describe("Required for decision: when future work follows this (1..160 chars).")
          .optional(),
        about: z.array(z.string()).optional(),
        supersedes: z.array(z.string()).optional(),
        retires: z
          .array(z.string())
          .describe("Active record IDs to retire without replacement.")
          .optional(),
        because: z.array(z.string()).optional(),
        occurred_at: z.string().nullable().optional(),
        sensitivity: z
          .enum(["public", "internal", "confidential", "secret"])
          .optional(),
        idempotency_key: z.string().optional(),
      },
      {
        errorMap: (issue, ctx) => {
          if (issue.code === z.ZodIssueCode.unrecognized_keys) {
            const keys = issue.keys.map((k) => `'${k}'`).join(", ");
            const hasRefs = issue.keys.includes("refs");
            return {
              message: hasRefs
                ? `invalid_input — Unrecognized key(s) in object: ${keys}. Field "refs" is not supported on mind_write; use "because" (string[]) to link causal/evidence references.`
                : `invalid_input — Unrecognized key(s) in object: ${keys}`,
            };
          }
          return { message: ctx.defaultError };
        },
      },
    )
    .strict();
}
