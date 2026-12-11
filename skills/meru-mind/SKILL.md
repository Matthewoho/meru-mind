---
name: meru-mind
description: Use when the meru-mind CLI or mind_* MCP tools are available and the task needs prior decisions or findings recalled, or new ones recorded. Covers orienting in realms, choosing where to write, attaching finalized artifacts, and superseding outdated entries.
---

# Meru Mind

Shared long-term memory, partitioned into realms (`/`, `/ops`, `/ops/cicd`). The seven everyday verbs share names across CLI (`meru-mind <verb>`) and MCP (`mind_<verb>`); shared flags map to fields (`--in` → `in`; `--about`, `--supersedes` → arrays), while some capabilities differ by surface. Syntax: `meru-mind <verb> --help`. Errors carry `try:`; follow it subject to Limits.

## Before you work
1. Run `whoami`, then the `tree` call it names under Next. Tree prints each realm's scope; pick the realm your task belongs to.
2. Run `show <that realm>` for its rules (inherited ones included), active decisions, recent entries, and `activePeers` (other humans/agents recently active here — coordinate before colliding). Even when bound to `/`, still pick a sub-realm: the root brief covers only root's own entries.
3. When working on a specific entity, run `show <kind>:<name> [--with <other>]` for its scope, object-scoped rules, active decisions, and summary (`show`/`ls` also resolve read-only `/old-path` object aliases).
4. Run `search "<words>"` before asking the user or re-deriving something. Snippets are truncated; `show rec_…` gives the full entry and direct attachments. Reads end with a 规矩 block: obey its [rule] lines; when a methodology trigger matches your task, show its ID before acting and follow it; if digest changed, re-run show <realm>.

## When you learn something durable
Write once a conclusion is settled or verified: one fact per entry, readable without this conversation (absolute dates, real names).
- **Where**: pass `--in <realm>` when a scope clearly owns it. Otherwise omit it (workspace default or `/inbox` triage). Reserve `--in /` for org-wide decisions. Check where it landed.
- **Kind**: use `--kind decision` for a settled choice listed in that realm's brief (only `rule` binds child realms); default to `finding`. Keep a settled plan on its `decision` and link execution updates with `--because <plan_rec_id>`.
- **Updates**: if replacing an existing conclusion, `search` first and pass `--supersedes <rec_id>` (same kind, or `decision` over `proposal`/`claim`/`finding`, or `finding` over `claim`/`proposal`); otherwise both stay current. On an already-superseded error, inspect the head it names before replacing.
- **Entity**: pass `--about <kind>:<name>` unless `.meru-mind-about` or `MERU_MIND_DEFAULT_ABOUT` sets it (`--about none` / `about: []` to opt out); unfiled writes return `unfiled: true` and `suggestedObjects`.
- **Attachments**: when a finalized, realm-appropriate artifact or scrubbed exhibit backs a conclusion, bind it in the same CLI `write` via `--attach <file> --attach-caption "<searchable description>"` (skip drafts and `secret` material). MCP `mind_write` cannot upload files: report any unbound artifact explicitly and inspect existing attachments via `mind_show`.
- **Triage**: find unlinked records with `ls <realm> --unfiled` or object mentions with `ls <kind>:<name> --mentions` (90d window); link via `object link`.
## Limits
Creating realms, writing rules (propose via --kind proposal; a human runs rule approve), `object set --scope`, path aliases, and moving or redacting entries are human-only. On `forbidden`, `not_found` or `realm_archived`, stop and tell the human; do not probe other paths or retry.
