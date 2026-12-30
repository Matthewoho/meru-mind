#!/usr/bin/env bash
set -euo pipefail

# Official 1 + 1 + N Task-Governance starter around /tool:linear (Acme example).
# Idempotent and resumable in both local and remote modes (compatible with macOS Bash 3.2+).
# Creates/reuses:
#   - /engineering and /product realms (every template realm gets an explicit 1/1 mapping decision)
#   - /tool:linear object (physical carrier for Linear task governance)
#   - 1 org-level binding rule on /
#   - 1 object-scoped methodology on /tool:linear
#   - N per-realm mapping decisions (enabled on /engineering, explicitly disabled on /product)
#
# Usage (local):
#   MERU_MIND_HOME="$HOME/.meru-mind-acme" MERU_ORG_NAME="Acme" ./examples/task-governance/linear-1-1-n.sh
# Usage (remote server):
#   MERU_MIND_URL="https://mind.example.com" MERU_MIND_TOKEN="<human-admin-token>" ./examples/task-governance/linear-1-1-n.sh
# Usage (custom binary path, including paths with spaces):
#   MERU_MIND_BIN="/path/with spaces/bin/meru-mind" ./examples/task-governance/linear-1-1-n.sh
#   MERU_MIND_BIN="node" MERU_MIND_ARGS="--no-warnings" MERU_MIND_ENTRY="/path/with spaces/dist/cli.js" ./examples/task-governance/linear-1-1-n.sh

MERU_MIND_BIN="${MERU_MIND_BIN:-meru-mind}"
CLI_EXTRA_ARGS=()
if [[ -n "${MERU_MIND_ARGS:-}" ]]; then
  set -f
  for _arg in ${MERU_MIND_ARGS}; do
    CLI_EXTRA_ARGS+=("${_arg}")
  done
  set +f
fi
if [[ -n "${MERU_MIND_ENTRY:-}" ]]; then
  CLI_EXTRA_ARGS+=("${MERU_MIND_ENTRY}")
fi

HUMAN_FLAGS=()
if [[ -z "${MERU_MIND_URL:-}" ]]; then
  HUMAN_FLAGS=(--as-human)
fi

run_mind() {
  "${MERU_MIND_BIN}" "${CLI_EXTRA_ARGS[@]+"${CLI_EXTRA_ARGS[@]}"}" "$@"
}

run_mind_human() {
  run_mind "$@" "${HUMAN_FLAGS[@]+"${HUMAN_FLAGS[@]}"}"
}

json_has_field_value() {
  local json="$1"
  local field="$2"
  local value="$3"
  printf '%s\n' "${json}" | grep -Fq "\"${field}\": \"${value}\"" \
    || printf '%s\n' "${json}" | grep -Fq "\"${field}\":\"${value}\""
}

if [[ -z "${MERU_MIND_URL:-}" ]]; then
  run_mind admin init --org "${MERU_ORG_NAME:-Acme}" --policy "${MERU_ORG_POLICY:-open}"
fi

# 1. Core team realms (verify existing realms first so re-runs and partial retries reuse cleanly)
ROOT_TREE_JSON="$(run_mind tree / --depth 1 --no-objects --json)"

ensure_realm() {
  local slug="$1"
  local name="$2"
  local scope="$3"
  local realm_path="/${slug}"
  if json_has_field_value "${ROOT_TREE_JSON}" "path" "${realm_path}"; then
    echo "Realm ${realm_path} already exists; reusing."
  else
    run_mind_human realm create --parent / --slug "${slug}" --name "${name}" --scope "${scope}"
  fi
}

ensure_realm \
  "engineering" \
  "Engineering" \
  "Include: services, architecture, implementation decisions, and engineering task routing. Exclude: product marketing and HR."

ensure_realm \
  "product" \
  "Product" \
  "Include: product specs, customer research, and roadmap trade-offs. Exclude: infrastructure topology and secrets."

# 2. Physical carrier object: /tool:linear
run_mind_human object create --in / --kind tool --name linear \
  --alias "Linear" \
  --if-not-exists

run_mind_human object set /tool:linear \
  --scope "External issue tracker carrier for 1+1+N task-governance rules, workflow methodology, and per-realm routing decisions."

# 3. [1] Org hard rule on /
ORG_RULE_TITLE="Check /tool:linear realm mapping before creating tickets"
ORG_RULES_JSON="$(run_mind ls / --only entries --kind rule --limit 200 --json)"
if json_has_field_value "${ORG_RULES_JSON}" "title" "${ORG_RULE_TITLE}"; then
  echo "Org rule already exists on /; reusing."
else
  run_mind_human rule add --in / \
    --idempotency-key "tpl:task-governance:linear:v1:org-rule" \
    --title "${ORG_RULE_TITLE}" \
    --body 'Before creating, updating, or closing any Linear issue, run `meru-mind ls <realm> --only entries --kind decision --about /tool:linear` to verify whether the realm maps to a Linear team/project or explicitly forbids ticket filing. Never guess team keys or file tickets in disabled realms.'
fi

# 4. [+1] Object-scoped methodology on /tool:linear (loaded on demand)
METHODOLOGY_TITLE="Linear ticket creation and update workflow (1+1+N)"
METHODOLOGY_BODY='## When to use
Whenever a human or agent needs to create, triage, update, or close a Linear issue for work tracked in any realm.

## Steps
1. Discover the current realm'\''s active mapping with zero eviction:
   `meru-mind ls <realm> --only entries --kind decision --about /tool:linear`
2. If the active decision declares no Linear mapping, stop and do not create a ticket.
3. If enabled, read the exact team, default state, and project policy from that decision before querying Linear live to deduplicate existing issues.
4. Use one assignee, a concrete title, explicit acceptance criteria, and native relations (`blocks` / `blocked by` / `related`). Keep deep context in Meru Mind rather than duplicating transcripts into Linear.
5. After mutating Linear, read back the live issue state and record any durable architectural or operational conclusion in the owning realm.

## Definition of Done
- The realm'\''s `/tool:linear` decision was checked and obeyed.
- No duplicate issue was created, and live issue status matches the actual state of work.
- Durable technical context stays settled in Meru Mind with issue identifiers referenced cleanly.

## Controlled Entry
- Discovery: `meru-mind ls <realm> --only entries --kind decision --about /tool:linear`
- Object brief: `meru-mind show /tool:linear`
- External write target: Linear MCP or CLI configured for the workspace.'

LINEAR_RULES_JSON="$(run_mind ls / --only entries --kind rule --about /tool:linear --limit 200 --json)"
if json_has_field_value "${LINEAR_RULES_JSON}" "title" "${METHODOLOGY_TITLE}"; then
  echo "Methodology already exists on /tool:linear; reusing."
else
  run_mind_human rule add --in / \
    --about /tool:linear \
    --methodology \
    --idempotency-key "tpl:task-governance:linear:v1:methodology" \
    --title "${METHODOLOGY_TITLE}" \
    --body "${METHODOLOGY_BODY}"
fi

# 5. [+N] Per-realm mapping decisions (enabled on /engineering + explicitly disabled on /product)
ensure_mapping_decision() {
  local realm_path="$1"
  local idem_key="$2"
  local when_text="$3"
  local title="$4"
  local body="$5"
  local existing_json
  existing_json="$(run_mind ls "${realm_path}" --only entries --kind decision --about /tool:linear --limit 50 --json)"
  if json_has_field_value "${existing_json}" "title" "${title}"; then
    echo "Linear mapping decision already exists on ${realm_path}; reusing."
  else
    run_mind_human write --in "${realm_path}" \
      --kind decision \
      --when "${when_text}" \
      --about /tool:linear \
      --idempotency-key "${idem_key}" \
      --title "${title}" \
      --body "${body}"
  fi
}

ensure_mapping_decision \
  "/engineering" \
  "tpl:task-governance:linear:v1:decision:engineering" \
  "When creating or updating Linear issues for /engineering work" \
  "Engineering Linear mapping: Team ENG (enabled)" \
  "Linear routing for /engineering is ENABLED. Owning Linear Team: ENG (Engineering). Default intake state: Backlog (use Triage only for external/unrouted intake). Use no Project for standalone tasks; attach an existing Project only when the issue contributes to a finite multi-issue outcome with a lead and target date."

ensure_mapping_decision \
  "/product" \
  "tpl:task-governance:linear:v1:decision:product" \
  "When deciding whether to file Linear issues for /product notes" \
  "Product Linear mapping: No Linear mapping — do not file tickets" \
  "No Linear mapping — do not file tickets from /product discovery notes or roadmap drafts. Keep product exploration in Meru Mind until scoped engineering work is accepted in /engineering."

shell_quote() {
  local s="$1"
  local sq="'"
  local esc="'\\''"
  printf "'%s'" "${s//${sq}/${esc}}"
}

VERIFY_CMD=(
  "${MERU_MIND_BIN}"
  "${CLI_EXTRA_ARGS[@]+"${CLI_EXTRA_ARGS[@]}"}"
  ls
  /engineering
  --only
  entries
  --kind
  decision
  --about
  /tool:linear
)
VERIFY_LINE=""
for _tok in "${VERIFY_CMD[@]}"; do
  if [[ -n "${VERIFY_LINE}" ]]; then
    VERIFY_LINE+=" "
  fi
  VERIFY_LINE+="$(shell_quote "${_tok}")"
done

echo "Task-governance 1+1+N template ready around /tool:linear."
echo "Verify with: ${VERIFY_LINE}"
