---
name: meru-mind-curator
description: Use on demand when bootstrapping a new Meru Mind realm tree, migrating an existing Markdown/JSONL knowledge base, or running periodic realm hygiene (`admin doctor`, `/inbox` triage, `supersedes` cleanup, archiving finished projects, and distilling rules). Do NOT preload on every everyday coding turn; use `meru-mind` for routine reads/writes.
---

# Meru Mind Curator (Architecture, Migration & Hygiene)

Reference methodology: [`docs/REALM_METHOD.md`](../../docs/REALM_METHOD.md).

**Four-layer separation**: the official Skill teaches everyday usage, the write surface (`write --help` and MCP tool schemas) clarifies choices at write time, diagnostics (`admin doctor`) catch identifiable errors, and `/` binding `rule`s stay strictly for org-specific behavioral redlines — **never put universal Meru Mind tool-usage instructions into `/` binding rules**.

## Hard Governance Rule (Plan-Only for Agents)

Creating realms, updating realm `scope`, setting object `scope` (`object set --scope`), adding `/old-path` path aliases, adding `rule`s, moving entries (`entry move`), archiving realms, and redacting are **human-only** operations.
- **NEVER** pass `--as-human` autonomously on behalf of a human.
- **Always** produce a reviewable plan: exact commands, mapping files, and `--ids-file` ID lists for the human operator to inspect and run (or preview with `--dry-run` first).

---

## Workflow 1: Cold-Start Bootstrap (New Organization)

1. Interview the human briefly (max 5 questions):
   - Solo or multi-person team? Do branches need hard sibling isolation (`tree`) or shared visibility (`open`)?
   - What are the 2–5 durable working areas (teams, repos, or domains) that each need a distinct `show <realm>` brief?
   - Which active finite projects should live under `/projects/<slug>` so they can be archived when done?
   - Which (if any — zero is valid) non-negotiable org-specific guardrails should become binding `rule`s on `/` or core domains on day one? Do not put universal Meru Mind tool-usage instructions into `/` rules.
   - Which cross-cutting entities (`person:*`, `vendor:*`) belong on `/`, and which domain objects (`service:*`, `project:*`) belong in domain realms?
2. Reject type-bucket realms (`/decisions`, `/notes`, `/facts`, `/resources`, or catch-all `/people`) unless a realm passes the **Brief Test** ("an agent working here needs this exact `show <realm>` brief, while others do not") plus at least one of Rule / Boundary / Lifecycle.
3. Draft an executable plan for the human:
   - `realm create` commands with one-line `Include: ... Exclude: ...` scopes (never pre-create `/inbox`; it is lazy).
   - `.meru-mind-realm` files for each code repository (single-line realm path, e.g. `/engineering/api`).
   - Initial `rule add` commands so `show <realm>` immediately delivers high-value constraints.

---

## Workflow 2: Legacy Vault Migration (Markdown / JSONL)

Never dump an unsorted vault into `/` or rely on `/inbox` to absorb thousands of unmatched historical records.

1. **Sample first**: Inspect 50–100 representative files/rows and list the natural directory/domain boundaries.
2. **Distill rules & key decisions first**: Before bulk importing history, distill the most important org-specific rules and active decisions per realm — zero rules is valid (never put universal tool-usage instructions into `/` rules) — so every realm's `show` brief is useful immediately.
3. **Anchor objects cleanly**:
   - Domain-owned objects (`service:billing-api` -> `/engineering/billing`) become Tier-3 auto-routing magnets.
   - Cross-cutting objects (`person:alice`, `vendor:cloudflare`) belong on `/` so they never hijack routing into a bucket.
4. **Use directory-scoped imports + mandatory `--dry-run`**:
   - Markdown frontmatter often lacks a realm field; directory paths carry the real structure. Import each subfolder explicitly with `--in <realm> --base-dir <vault-root>`:
     ```bash
     meru-mind import md ./vault/ops --in /ops --base-dir ./vault --dry-run
     ```
   - For JSONL, test your `mapping.json` with `meru-mind import jsonl ./events.jsonl --map ./mapping.json --dry-run`.
   - Fix **every** entry under `unresolvedRealms` and minimize `defaultRealmCount` before handing the final non-dry-run commands to the human.
5. **Post-import gate**: Run `meru-mind admin doctor` and triage every actionable finding (note: `info`-level diagnostics like `zero_rules_org` do not require adding dummy root rules).

---

## Workflow 3: Periodic Hygiene, Unfiled Triage & Path-Alias Migration (Weekly / Monthly)

1. Run read-only diagnostics:
   ```bash
   meru-mind admin doctor
   ```
   (Works identically locally and remotely via `MERU_MIND_URL` + `MERU_MIND_TOKEN`.)
2. **Triage `/inbox` and any bloated parent realm (`/` or non-leaf parents)**:
   - List entries (`meru-mind ls /inbox --only entries --json` or `meru-mind ls / --only entries --json`).
   - Group entry IDs by target realm into plain ID files (one `rec_...` per line, `#` comments allowed) and hand the human exact preview + commit commands:
     ```bash
     meru-mind entry move --ids-file ./move-to-ops.txt --from /inbox --to /ops --dry-run --as-human
     meru-mind entry move --ids-file ./move-to-ops.txt --from /inbox --to /ops --as-human
     ```
3. **Triage unfiled records and object mentions (content-write level for everyday records)**:
   - Inspect each active realm's unfiled queue (excludes `rule` and `thing` automatically; scoped strictly to visible objects) and check recent 90-day mentions for key objects:
     ```bash
     meru-mind ls /ops --unfiled
     meru-mind ls service:billing-api --mentions
     ```
   - Link confirmed everyday records (`finding`, `decision`, `proposal`, `claim`, `verdict`) to their owning object with `object link` (agents with content write permission can link non-rule records; linking `rule` records stays human-only and CLI-only):
     ```bash
     meru-mind object link rec_01... service:billing-api
     ```
   - Add a 1–3 line `.meru-mind-about` marker file in each repository root (non-symlink, `<= 512` bytes, e.g. `service:billing-api`) so daily `write` calls attach `--about` automatically without needing manual triage later.
4. **Set human-authored `objects.scope` and migrate over-split topic realms via `/old-path` aliases (human-only plan)**:
   - Give every core object a crisp single-line `scope` (`<= 280` chars, single-line) so `show <realm>` and `show <object>` orient agents immediately:
     ```bash
     meru-mind object set service:billing-api --scope "Owns Stripe webhooks, invoice ledger, and retry workers." --as-human
     ```
   - When consolidating an over-split topic realm (e.g. `/ops/billing-legacy`) into an object under its parent governance realm, register a `/old-path` path alias (human+admin only, isolated from regular name aliases) so read-only `show /ops/billing-legacy` and `ls /ops/billing-legacy` still resolve seamlessly while writes require the real realm path:
     ```bash
     meru-mind object alias service:billing-api --add /ops/billing-legacy --as-human
     ```
5. **Repair missing realm scopes**: For every `missing_scope` warning, draft exact `meru-mind realm set <realm> --scope "Include: ... Exclude: ..." --as-human` commands.
6. **Fight truth rot**:
   - Inspect active decisions in core realms (`show <realm>`) and core objects (`show <kind>:<name>`); identify stale/contradictory entries that should be superseded (`write --supersedes <rec_id>`).
   - Identify finished `/projects/<slug>` realms for `meru-mind realm archive /projects/<slug> --as-human`.
   - Spot repeated incident findings and first distinguish **product defect** (fix the tool or surface) vs **reusable methodology** (on-demand `rule add --methodology` procedure) vs **org-specific redline** (binding `rule add`) before proposing promotion.
