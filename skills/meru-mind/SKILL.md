---
name: meru-mind
description: Use when the meru-mind CLI or mind_* MCP tools are available and the task needs prior decisions or findings recalled, or durable conclusions recorded. Covers realm orientation, guidance footers, choosing where and how to write, quoting human terms, and attaching finalized artifacts.
---

# Meru Mind

Scoped long-term memory partitioned into realms (`/`, `/ops`, `/engineering`). The 7 everyday verbs (`whoami`, `tree`, `ls`, `show`, `search`, `changes`, `write`) match across CLI (`meru-mind <verb>`) and MCP (`mind_<verb>`); shared flags map to fields (`--in` → `in`; `--when` → `applies_when`; `--about`, `--supersedes`, `--retires`, `--because` → arrays). Syntax: `meru-mind <verb> --help`. Errors carry `try:`; follow it subject to Limits.

## Orient (cold start & after compaction)
1. Run `whoami`, then the `tree` call it names under Next to inspect realm scopes and pick the realm owning your task.
2. Run `show <realm>` for rules (including inherited ancestor rules), active decisions, recent entries, and `activePeers` (coordinate before colliding). Even when bound to `/`, pick a sub-realm: the root brief covers only root's own entries.
3. For a specific entity, run `show <kind>:<name> [--with <other>]` for its scope, object-scoped rules, active decisions, and summary. Run `search "<words>"` before asking the user or re-deriving prior work: default search covers conclusions, receipts, `.md`/`.txt` attachment bodies, and non-archived authorized seabed; snippets are truncated, so call `show rec_…` for full text and attachments. Treat `evidenceState` (`strong`/`weak_only`/`none`) and `absentTerms` as independent signals: a query can still return strong partial/semantic hits when one term is absent; when `evidenceState` is `weak_only`/`none`, inspect any `[weak]` or historical fallback leads cautiously and retry with shorter terms, `--about`, or `--sort recent`.
4. **规矩 footer**: When binding rules, methodologies, or a non-`complete` status apply, reads and writes end with a `规矩` block (`applicableGuidance` + `digest`; omitted when `complete` and empty). Obey all `[rule]` lines; if `digest` changed in the same scope, re-run `show <realm>`. On CLI `show`/`ls`/`search`/`write`, `--if-rules-changed <digest>` folds unchanged `[rule]` lines in Markdown while keeping methodology triggers; discard memorized digests after compaction or cold start. Because `digest` covers binding rules only, still check matching methodology triggers and call `show <rec_id>` before acting even when `digest` is unchanged.

## When you learn something durable
Write once a conclusion is settled or verified, or an undecided plan is worth sharing: one fact per entry, self-contained without this conversation (absolute dates, real names).
- **Where & entity**: pass `--in <realm>` when a scope clearly owns it (reserve `--in /` for org-wide decisions); otherwise omit it (workspace default or `/inbox`). Pass `--about <kind>:<name>` for the owning object (`--about none` / `about: []` to opt out).
- **Kind**: `decision` = settled choice steering later work (requires `--when "<when it applies>"`); `finding` (default) = reusable fact/observation; `receipt` = execution outcome/release/check/report (requires `--because` or `--about`, never enters Brief Active Decisions or Recent Findings); `proposal` = undecided plan.
- **Ending an entry**: new answer replaces old → `--supersedes <id>` (`search` first; inspect head if already superseded); ended with no replacement → write a closing `finding` with `--retires <id>`; only citing evidence/plan → `--because <id>`; wrong kind → rewrite with the right kind + `--retires <wrong_id>`.
- **Human terms & isolation**: quote human approvals, conditions, and exceptions verbatim in the body with speaker and a verifiable source anchor (quoting stays agent-authored and never flips `confirmedByHuman`). Copy only clauses permitted in that realm; keep sensitive raw messages separate outside the broader ledger and cite their source.
- **Attachments**: bind finalized, scrubbed, realm-appropriate files in the same CLI `write` via `--attach <file> --attach-caption "<description>"` (skip drafts and `secret`). MCP `mind_write` cannot upload files: disclose any unbound artifact explicitly and inspect existing ones via `mind_show`.

## Limits
Creating realms, writing rules (propose via `--kind proposal`; a human runs `rule approve`), `object set --scope`, path aliases, moving entries, reclassifying kinds, and `redact` (sensitive removal) are human-only; human-authored decisions/rules are protected from agent supersede/retire. On `forbidden`, `not_found`, or a `conflict` indicating an archived realm, stop and tell the human; do not probe other paths or retry.
