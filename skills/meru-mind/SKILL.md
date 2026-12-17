---
name: meru-mind
description: Use when the meru-mind CLI or mind_* MCP tools are available and the task needs prior decisions or findings recalled, or durable conclusions recorded. Covers realm orientation, guidance footers, choosing where and how to write, quoting human terms, and attaching finalized artifacts.
---

# Meru Mind

Scoped long-term memory partitioned into realms (`/`, `/ops`, `/engineering`). The 7 everyday verbs (`whoami`, `tree`, `ls`, `show`, `search`, `changes`, `write`) match across CLI (`meru-mind <verb>`) and MCP (`mind_<verb>`); shared flags map to fields (`--in` → `in`; `--about`, `--supersedes`, `--because` → arrays), though capabilities differ by surface. Syntax: `meru-mind <verb> --help`. Errors carry `try:`; follow it subject to Limits.

## Orient (cold start & after compaction)
1. Run `whoami`, then the `tree` call it names under Next to inspect realm scopes and pick the realm owning your task.
2. Run `show <realm>` for rules (including inherited ancestor rules), active decisions, recent entries, and `activePeers` (coordinate before colliding). Even when bound to `/`, pick a sub-realm: the root brief covers only root's own entries.
3. For a specific entity, run `show <kind>:<name> [--with <other>]` for its scope, object-scoped rules, active decisions, and summary. Run `search "<words>"` (or `search "<words>" --sort recent` for newest lexical matches) before asking the user or re-deriving prior work; snippets are truncated, so call `show rec_…` for full text and attachments.
4. **规矩 footer**: When binding rules, methodologies, or a non-`complete` status apply, reads and writes end with a `规矩` block (`applicableGuidance` + `digest`; omitted when `complete` and empty, keeping `guidanceDigest` on writes). Obey all `[rule]` lines; if `digest` changed (compare within the same scope), re-run `show <realm>`. On CLI `show`/`ls`/`search`/`write`, `--if-rules-changed <digest>` folds unchanged `[rule]` lines in Markdown while keeping methodology triggers; discard memorized digests after compaction or cold start and re-run `show <realm>`. Because `digest` covers binding rules only, still check matching methodology triggers and call `show <rec_id>` before acting even when `digest` is unchanged.

## When you learn something durable
Write once a conclusion is settled or verified, or an undecided plan is worth sharing: one fact per entry, self-contained without this conversation (absolute dates, real names).
- **Where**: pass `--in <realm>` when a scope clearly owns it; otherwise omit it (workspace default or `/inbox`). Reserve `--in /` for org-wide decisions, and check where it landed.
- **Kind**: settled choice → `decision`; fact, observation, or execution receipt (release, upgrade, check, load test) → `finding` (default); undecided plan → `proposal`. Keep a settled plan on its `decision` and link execution receipts with `--because <plan_rec_id>`.
- **Entity & updates**: pass `--about <kind>:<name>` for the owning object (`--about none` / `about: []` to opt out). Use `--supersedes <rec_id>` only when replacing an existing conclusion (`search` first; if already superseded, inspect the named head first).
- **Human terms & isolation**: quote human approvals, conditions, and exceptions verbatim in the body with speaker and a verifiable source anchor (quoting stays agent-authored and never flips `confirmedByHuman`). Copy only clauses permitted in that realm; when a full raw message needs independent access or redaction, keep it separate outside the broader ledger instead of pasting sensitive text verbatim, and cite its source.
- **Attachments**: bind finalized, scrubbed, realm-appropriate files in the same CLI `write` via `--attach <file> --attach-caption "<description>"` (skip drafts and `secret`). MCP `mind_write` cannot upload files: disclose any unbound artifact explicitly and inspect existing ones via `mind_show`.

## Limits
Creating realms, writing rules (propose via `--kind proposal`; a human runs `rule approve`), `object set --scope`, path aliases, and moving or redacting entries are human-only. On `forbidden`, `not_found`, or a `conflict` indicating an archived realm, stop and tell the human; do not probe other paths or retry.
