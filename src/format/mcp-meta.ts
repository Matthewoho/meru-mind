import { z } from "zod";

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
    "[read] Search visible memory (FTS5 + vector). Optional in (/realm) narrows scope; about (kind:name) filters by object; sort (relevance|recent).",
  mind_changes:
    "[read] Read incremental visible change log after since (integer seq, not ISO; time filters: mind_ls/mind_search since). Optional in (/realm) or about (kind:name) filters in SQL.",
  mind_write:
    "[write] Save decision (choice), finding (fact/run receipt), claim, proposal, or verdict. Omit in to auto-route. Link about; quote human terms + speaker/source. rule forbidden; files via CLI write --attach.",
} as const;

export const MIND_WRITE_KIND_DESCRIPTION =
  "decision (settled choice) | finding (default; fact, observation, or run receipt) | proposal (undecided plan) | claim | verdict. rule forbidden.";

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

export function createMindWriteInputSchema() {
  return z
    .object(
      {
        in: z.string().optional(),
        title: z.string(),
        body: z.string(),
        kind: z.string().describe(MIND_WRITE_KIND_DESCRIPTION).optional(),
        about: z.array(z.string()).optional(),
        supersedes: z.array(z.string()).optional(),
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
