# The Meru Mind Realm Method

> How to design, migrate, and keep a **MindRealm** tree clean so `show <realm>` stays a crisp, trustworthy working brief for humans and agents.

---

## Why Realm Structure Matters

- **Flat vector stores** dump everything into one retrieval soup with no ownership, boundary, or binding constraints.
- **Folder-based note vaults** split files by document form (`/decisions`, `/notes`, `/resources`), so entering a work area never gives you the rules and current decisions that govern it.
- **Meru Mind's differentiator**: entering a realm and running `show <realm>` returns **the exact binding rules (including inherited ancestor rules), active decisions, and recent findings** for that area, where newer truths explicitly `supersede` older ones.

**The gold standard of a healthy tree**: *Can a brand-new teammate or agent run `show <realm>` once and immediately work within the right constraints?*

---

## 1. Four Ordered Design Questions (and Two Deliberate Couplings)

Do not treat Meru Mind primitives as generic folders. Decide placement by asking four questions in order:

1. **Realm (`--in /path`) — Where does this work happen, and what governs it?**
   A realm is a **working brief and governance unit**, not a file-type bucket.
2. **Object (`--about kind:name`) — Who or what entity is this about?**
   Objects span across realms and aggregate via `ls <kind>:<name>` across your visible scope.
   - **Deliberate Coupling #1 (Object Ownership -> Tier-3 Auto-Routing)**: When `--in` is omitted on `write`, an object owned by a non-root domain realm (e.g. `service:billing-api` owned by `/engineering/billing`) automatically routes the write to that realm. An org-wide cross-cutting object owned by `/` (e.g. `person:alice`, `vendor:cloudflare`) is **intentionally skipped** by Tier-3 routing so it never hijacks placement back to `/`.
3. **Kind + Supersedes (`--kind`, `--supersedes`) — What is its force and lifecycle?**
   - **Wall/realm `rule`** (human-only): **Deliberate Coupling #2** — an org-specific binding redline that inherits downward to every descendant realm and is never truncated on `show`. Do **not** put universal tool-usage instructions here.
   - **Object-scoped `rule`** (human-only): a binding `rule` linked to an object; it applies only within that object's scope instead of every unrelated entry in a realm (on `show <object>`, object-scoped rules display in full while inherited wall rules appear as 1-line summaries).
   - **`methodology`** (human-only, `kind = "rule"` with `extKind = "methodology"`): an on-demand procedure surfaced only by trigger title in the `规矩` footer (agents run `show <rec_id>` when a trigger matches).
   - **`decision`**: a settled choice surfaced in that realm's brief (requires `--when`). Keep a settled plan on its `decision`.
   - **`finding`**: reusable facts and observations.
   - **`receipt`**: execution outcomes (releases, upgrades, checks, load tests) anchored via `--because` or `--about` — kept out of Brief Active Decisions and Recent Findings.
   - **`proposal`**: an undecided plan (not yet settled or approved).
   - **`verdict`**: a review or audit outcome (for example, closing a rule proposal).
   - Use `--supersedes <rec_id>` **only** when replacing an outdated conclusion; otherwise leave prior records linked via `--because` or standalone.
4. **Sensitivity & Org Policy (`--sensitivity`, `org set-policy open|tree`) — Who is allowed to read it?**
   - `open | tree` is an **organization-level policy**, not a per-realm flag.
   - In an **`open`** org, creating `/people/hr` isolates **nothing** — protect sensitive records individually with `--sensitivity secret` (excluded from search/brief/list) or `confidential` (excluded from exported slices).
   - In a **`tree`** org, **the realm tree is your access-control table** (ancestors read descendants; siblings are invisible without `@mount`). Design access boundaries *before* splitting sub-realms.

### Progressive Disclosure & Entry-Surface Sync (Four-Layer Boundary)
Never optimize the core engine while neglecting the entry surfaces that teach humans and agents how to use it — and never dump detailed manuals into top-level host files. Keep guidance strictly in the lightest layer that owns it:
1. **Host Instruction Files (`AGENTS.md` / `GEMINI.md` / `CLAUDE.md`)**: Minimal, version-agnostic connection shell ONLY (daemon URL, host-scoped token path, active realm list, hard security redlines, "load the symlinked `meru-mind` Skill", and runtime `规矩` footer obedience). Never hardcode static verb tables, version numbers, or flag reference lists here so new capabilities do not cause cross-host drift or upfront context bloat.
2. **Official Skill (`skills/meru-mind/SKILL.md`, hard cap `<= 25` lines, symlinked to `current/skills/meru-mind`)**: Everyday orientation rhythm, routing between capabilities (e.g., `search` vs `grep`, `write` kinds), and limits — updated in the same release as any everyday capability change.
3. **Runtime On-Demand Surface (`--help`, `TOP_LEVEL_HELP <= 30` lines, MCP tool descriptions `<= 6000` wire JSON chars, error `try:` hints, write echoes, and `admin doctor`)**: Discloses exact flags, pairing rules, and hygiene diagnostics only when an agent invokes that command or hits an edge case.
4. **Org-Specific Binding Rules (`/` and realm/object `rule`s)**: Reserved strictly for org-specific behavioral redlines — never for universal Meru Mind tool-usage instructions.
5. **Repository Entry Docs (`README.md`, `README.zh-CN.md`, `docs/deployment-and-frontend.md`)**: Treated as part of the release surface; whenever user/agent-facing verbs or operational commands evolve, update the top-level architecture diagram, Quick Start, onboarding template, and smoke-check examples in the same release (not only bottom changelog entries).

---

## 2. How to Decide Whether to Create a Realm

### Necessary Condition: The Brief Test
> *Would an agent starting work here need THIS realm's `show <realm>` brief, while an agent working elsewhere does not?*

No agent works "inside `/decisions`" or "inside `/facts`" — type buckets fail the Brief Test immediately.

### Three Valid Reasons (Pass the Brief Test + at least one)
1. **Rule Boundary**: This area carries distinct binding `rule`s that agents entering it must inherit.
2. **Ownership / Repo / Visibility Boundary**: It corresponds to a distinct team, product area, Git repository (`.meru-mind-realm`), or `tree`-mode isolation branch.
3. **Independent Lifecycle**: It is a finite initiative that should be frozen cleanly via `meru-mind realm archive <realm> --as-human` when finished (e.g. `/projects/q4-migration`).

### Bucket vs. Real Boundary (Same Name, Different Test)
- `/people` storing scattered facts about coworkers is a **type bucket** -> anchor `person:*` objects on `/` and write entries in the realm where the work happened.
- `/people` owned by a dedicated People/HR team with explicit owner & exclusion in `scope` (and `tree` isolation when needed) is a **real boundary**.
- `/resources` holding general playbooks is a **form bucket** -> move each playbook into the realm whose work it governs, and promote mandatory guardrails into `rule`s.
- **Beware self-reinforcing buckets**: if a bucket realm owns `service:*` or `person:*` objects, Tier-3 routing will pull future `--about` writes right back into that bucket. Anchor domain objects in domain realms and cross-cutting objects on `/`.

---

## 3. The Non-Leaf Constitution Principle & Scope Contract

- **Every non-leaf realm (root `/` and any parent realm with children)** holds **only rules and decisions that apply to its entire subtree**. Never use `/` or `/projects` as a fallback dumping ground for everyday notes.
- **`/inbox` is the single unassigned buffer**: omitted `--in` on `write` and unmatched fallback items on `import` (in `open` orgs) land in lazy `/inbox` for triage — never silently in `/`.
- **Every realm must have a one-line routing `scope`**:
  ```text
  Include: <what belongs here>. Exclude: <what belongs elsewhere>.
  ```
  Keep `scope` policy-agnostic and free of CLI flags so it stays valid in both `open` and `tree` organizations.

---

## 4. Starter Skeletons

Do not pre-create `/inbox` (Meru Mind creates it lazily only when needed). Executable starter scripts live under [`examples/realm-skeletons/`](../examples/realm-skeletons/), and the official `1 + 1 + N` external task-tracker governance template (`tool:linear`, portable to Jira / GitHub Issues) lives under [`examples/task-governance/`](../examples/task-governance/).

### Skeleton A — Solo + Multi-Agent (`examples/realm-skeletons/solo.sh`)
- `/` — Org-wide personal rules, cross-cutting `person:*` / `vendor:*` objects
- `/ops` — Infrastructure, deployments, credentials hygiene, production runbooks
- `/engineering` — Codebases, architecture decisions, reusable technical standards
- `/projects/<slug>` — Active finite initiatives (archive each upon completion)

### Skeleton B — Small Team, 2–10 Humans + Agents (`examples/realm-skeletons/team.sh`)
- `/` — Company-wide constitution, security/compliance rules, org-wide decisions
- `/engineering` — Shared engineering standards (add child realms per repo/domain with `.meru-mind-realm`)
- `/ops` — Production infra, release pipelines, incidents, SLOs
- `/product` — Roadmap decisions, specs, customer findings
- `/projects/<slug>` — Cross-functional finite initiatives (archive when done)

---

## 5. Walls Pass the Audience Test; Topics Belong to Objects

Keep the realm tree shallow. **Realms are walls** — create a realm only when it passes the Brief Test plus a real audience, rule, visibility (`tree`), or lifecycle boundary. **Topics, services, repositories, and people belong to objects** (`project:*`, `service:*`, `repo:*`, `person:*`), structured via `within` hierarchy rather than proliferating one sub-realm per component.

1. **Human-authored `objects.scope` & repeatable `--alias` (single-line positioning + visible query bridging)**:
   - Give every core object a crisp single-line `scope` (`<= 280` chars) so agents inspecting `show <realm>`, `ls --only objects`, or `show <kind>:<name>` immediately know what belongs on that object (human+admin only; omitted from `tree` to keep 500-object trees compact):
     ```bash
     meru-mind object set service:billing-api --scope "Owns Stripe webhooks, invoice ledger, and retry workers." --as-human
     ```
   - Register common shortnames or localized names directly at creation time via repeatable `meru-mind object create --alias <name>` (or `object alias --add`; agents are blocked from creating cross-realm duplicate objects when a visible `(kind, name)` already exists — reuse the existing object across realms): `search` automatically bridges eligible multi-token canonical object names and visible `object_aliases` at query time (strictly within caller scope, surfacing visible-only ambiguity hints), while `grep` runs linear-safe restricted RE2 regex by default (`-F`/`--literal` for fixed text) without auto-expanding aliases (emitting an escaped alias tip only on AST-provable standalone literals).
2. **Workspace default `--about` (`.meru-mind-about` & `MERU_MIND_DEFAULT_ABOUT`)**:
   - Place a non-symlink `.meru-mind-about` file (`<= 512` bytes, 1–3 lines of `<kind>:<name>` or `/<realm>/<kind>:<name>`, no `obj_`) at a repository root alongside `.meru-mind-realm` so everyday writes attach to the right object automatically.
   - Precedence is strictly **explicit `--about` > `MERU_MIND_DEFAULT_ABOUT` > `.meru-mind-about`** (fallback, never merged), with explicit opt-out via CLI `--about none` or MCP `about: []`.
   - Default `about` is read only at CLI / stdio MCP process entry (never inside `meru-mind serve`) and applies strictly to daily `write` — it **never** flows into `rule add`, `settle`, `raw`, or `import` so wall rules cannot silently narrow into object rules.
   - Daily non-secret writes that remain unfiled echo `unfiled: true` plus up to 3 `suggestedObjects` so agents or humans can link them right away.
3. **Relative-visibility unfiled & mentions triage**:
   - An active record is **unfiled** relative to the caller's visible scope when it cannot be reached from any visible object page (no visible object link, no tag matching a visible object `kind:name`, and no `thingId`). Links to hidden sibling-realm objects never remove a record from `--unfiled` (zero 1-bit existence oracle), and `rule`/`thing` records are excluded at the SQL layer so wall rules never enter triage.
   - Audit unlinked entries per realm (`meru-mind ls <realm> --unfiled`) or scan 90-day `created_at` unfiled mentions per object (`meru-mind ls <kind>:<name> --mentions`, with an in-scope `> 200` generic-alias circuit breaker), and file confirmed everyday records via `meru-mind object link <entryId> <kind>:<name>` (or Studio's per-item triage view). Separately, `show <kind>:<name>` surfaces read-time derived `relatedMentions` (up to 5 visible active mentions not bound to this object — discovering `project:*`-bound or cross-service mentions with zero backfill while staying strictly isolated from object-scoped rules, `Active Decisions`, `digest`, and bound counts) plus live `crossRealmEvidence` summarizing visible bound `decision`/`finding` records in other realms (zero hidden-realm oracle).
4. **Migrating legacy topic realms via `/old-path` path aliases**:
   - When collapsing an over-split topic realm (e.g. `/ops/billing-legacy`) into an object under its governance realm, register a `/old-path` alias on the object (human+admin only, stored in an isolated leading-`/` namespace so `/ops/ci-cd`, `/ops-ci/cd`, and `team:ops` never collide):
     ```bash
     meru-mind object alias service:billing-api --add /ops/billing-legacy --as-human
     ```
   - Read-only positional `show /ops/billing-legacy` and `ls /ops/billing-legacy` fall back cleanly to the visible object (only after `resolveVisibleRealm` returns opaque `NOT_FOUND`, preserving zero existence oracle for hidden realms), while every write verb (`write --in`, `rule add --in`, `entry move --to`, `import --in`, etc.) still requires an explicit real realm path.

---

## 6. Migration & Periodic Hygiene Workflow

1. **Migrate cleanly (never dump a legacy vault blindly into `/`)**:
   - First distill the most important org-specific binding `rule`s and active `decision`s for each core realm (zero rules is valid; keep universal tool usage out of `/`) — that delivers most of Meru Mind's value immediately.
   - Import Markdown vaults **per directory** with explicit `--in <realm> --base-dir <vault-root>` and always run **`--dry-run`** first:
     ```bash
     meru-mind import md ./vault/ops --in /ops --base-dir ./vault --dry-run
     ```
2. **Weekly / Monthly Hygiene (`meru-mind admin doctor` + unfiled triage)**:
   - Run `meru-mind admin doctor` (works both locally and remotely over HTTP; pure read-only check on your visible `tree`), including reviewing advisory `partial_supersede_suspects` (`info`) signals where an active sibling `finding`/`decision` on the same visible object was left open within 24h of a supersede.
   - Clear `/inbox` or any bloated parent realm using deterministic batch moves (previewed and executed on the exact same ID list):
     ```bash
     meru-mind entry move --ids-file ./triage-ops.txt --from /inbox --to /ops --dry-run --as-human
     meru-mind entry move --ids-file ./triage-ops.txt --from /inbox --to /ops --as-human
     ```
   - Sweep unfiled entries (`meru-mind ls <realm> --unfiled`) and object mentions (`meru-mind ls <kind>:<name> --mentions`), linking confirmed records via `meru-mind object link <entryId> <kind>:<name>`, and fill missing `objects.scope` lines (`meru-mind object set <kind>:<name> --scope "..." --as-human`).
   - Archive completed project realms (`meru-mind realm archive /projects/<done> --as-human`).
   - Before promoting recurring incident findings into binding `rule`s (`meru-mind rule add --in <realm> ... --as-human`), distinguish **product defect** (fix the tool or surface) vs **reusable methodology** (on-demand `rule add --methodology` procedure) vs **org-specific redline** (binding `rule add`).

For guided agent-assisted bootstrapping, migration planning, and periodic hygiene plans, pair this guide with [`skills/meru-mind-curator/SKILL.md`](../skills/meru-mind-curator/SKILL.md).
