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
    "[read] Search visible memory (FTS5 + vector). Optional in (/realm) narrows scope; about (kind:name) filters by object.",
  mind_changes:
    "[read] Read incremental visible change log after since seq. Optional in (/realm) or about (kind:name) filters in SQL.",
  mind_write:
    "[write] Save decision (choice), finding (fact/run receipt), claim, proposal, or verdict. Omit in to auto-route. Link about; quote human terms + speaker/source. rule forbidden; files via CLI write --attach.",
} as const;

export const MIND_WRITE_KIND_DESCRIPTION =
  "decision (settled choice) | finding (default; fact, observation, or run receipt) | proposal (undecided plan) | claim | verdict. rule forbidden.";
