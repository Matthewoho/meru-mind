# Task-Governance Template (`1 + 1 + N` Pattern)

An official, zero-schema-change pattern for governing external issue trackers (Linear, Jira, GitHub Issues) inside Meru Mind using **Object-as-Physical-Carrier** ontology.

## Why `Object` as Carrier (Not Dedicated Tool Realms or Local Ticket Tables)

Meru Mind is a memory and governance kernel, not a second copy of your ticket tracker. Modeling an external tracker as **one org-root `tool:*` object** (`/tool:linear`) keeps your realm tree focused on real team/repo walls while giving every agent a single, deterministic lookup anchor:

- **1 Org Hard Rule** on `/` (short binding rule): forbids guessing team/project mappings and directs every agent to look up the current realm's mapping decision before creating or updating tickets.
- **1 Object-Scoped Methodology** on `/tool:linear` (`rule add --in / --about /tool:linear --methodology`): stores the full ticket creation, triage, and status-update procedure on demand — zero token bloat in unrelated realms, automatically surfaced whenever an agent touches `/tool:linear`.
- **N Realm Mapping Decisions** (`write --in <realm> --kind decision --when ... --about /tool:linear`) covering every realm created by the template (`/engineering` and `/product`):
  - **Enabled realms** (`/engineering`) declare exact team, project, label, and workflow-state mappings.
  - **Disabled realms** (`/product`) declare an **explicit negative decision** (`No Linear mapping — do not file tickets`) so an agent never confuses an intentionally unmapped realm with missing configuration.

## Zero-Eviction Deterministic Discovery

Because every realm mapping is an active `decision` linked to `/tool:linear`, any agent can discover the exact mapping for its current realm in one deterministic call — never evicted by high-volume findings or receipts in that realm:

```bash
meru-mind ls /engineering --only entries --kind decision --about /tool:linear
```

This single read returns:
1. The realm's active mapping decision (enabled mapping or explicit disabled decision), and
2. The `/tool:linear` methodology trigger in the `applicableGuidance` footer so the agent can `show <rec_id>` the full workflow on demand.

## Quick Start

The starter script is **idempotent and resumable** (re-running reuses existing realms, `/tool:linear`, rules, and mapping decisions using canonical checks plus stable `--idempotency-key` values) and compatible with macOS `/bin/bash` 3.2+.

### Local Store

```bash
MERU_MIND_HOME="$(mktemp -d)" MERU_ORG_NAME="Acme" ./examples/task-governance/linear-1-1-n.sh
```

### Remote Server (`meru-mind serve`)

```bash
MERU_MIND_URL="https://mind.example.com" MERU_MIND_TOKEN="<human-admin-token>" ./examples/task-governance/linear-1-1-n.sh
```

### Custom Binary Paths (Including Spaces)

`MERU_MIND_BIN` is invoked verbatim without whitespace splitting, so paths containing spaces work directly. When invoking via `node` + a built entrypoint, pass extra flags in `MERU_MIND_ARGS` and the entrypoint path in `MERU_MIND_ENTRY`:

```bash
MERU_MIND_BIN="/opt/meru review/bin/meru-mind" ./examples/task-governance/linear-1-1-n.sh
MERU_MIND_BIN="node" MERU_MIND_ARGS="--no-warnings" MERU_MIND_ENTRY="/opt/meru review/dist/cli.js" ./examples/task-governance/linear-1-1-n.sh
```

## Portability (Jira / GitHub Issues)

The `1 + 1 + N` pattern requires zero core schema or CLI changes for other trackers:
- Replace `tool:linear` with `/tool:jira` or `/tool:github-issues`.
- Keep the same 1 org hard rule, 1 object-scoped methodology, and N per-realm enabled/disabled mapping decisions.
- Query with `meru-mind ls <realm> --only entries --kind decision --about /tool:jira` (or `/tool:github-issues`).
