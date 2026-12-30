import { escapeRegexLiteral } from "../engine/grep-regex.js";
import {
  formatShortGuidanceDigest,
  shouldRenderApplicableGuidanceFooter,
} from "../engine/object-rules.js";
import { RECENT_PROPOSAL_WINDOW_DAYS } from "../engine/proposals.js";
import {
  computeDuplicateObjectKeys,
  formatCanonicalObjectRef,
  formatLocalRetryFlagParts,
  formatLosslessShellArg,
  formatShellSafeArg,
  formatShellSafeObjectRef,
  type AboutAliasResolutionItem,
  type LocalActorRetryFlags,
} from "../engine/refs.js";
import type {
  OpenProposalsOnObjectEcho,
  RelatedActiveEcho,
  SuggestedObjectEcho,
} from "../engine/surface-write.js";
import { isUnfiledSearchHit } from "../engine/unfiled.js";
import { matchesGuidanceDigest } from "../query/params.js";
import { formatInactiveBadgesMarkdown } from "./inactive-badges.js";
import type { DoctorReport } from "../engine/doctor.js";
import {
  isMethodologyRule,
  isObjectInactive,
  isRuleAsset,
  isRuleGuidanceKindMethodology,
  type ApplicableGuidance,
  type ApproveRuleResult,
  type AttachmentCard,
  type AuthTokenPublic,
  type BehaviorClass,
  type BriefOutput,
  type CatResult,
  type ChangesResult,
  type CreateObjectResult,
  type ExportMdResult,
  type GrepMatchLine,
  type GrepResult,
  type ImportBatchResult,
  type ImportConsistencyResult,
  type ImportDryRunResult,
  type ImportJsonlResult,
  type ObjectCard,
  type ImportMdResult,
  type LedgerRecord,
  type LsEntry,
  type LsResult,
  type MatchedAttachmentHint,
  type MindObject,
  type ObjectTreeNode,
  type RealmTreeCounts,
  type RealmTreeNode,
  type RecallResult,
  type ReferencingRecord,
  type RefStatus,
  type RejectRuleResult,
  type ReplayResult,
  type ResourceTagSummary,
  type SearchAliasHint,
  type SearchResult,
  type ShowContextResult,
  type ShowResult,
  type ShowWindow,
  type TreeResult,
  type UnlinkedBodyMentions,
  type WhoamiResult,
} from "../types.js";

const METHODOLOGY_IMPERATIVE_HINT =
  '若当前任务匹配以下任一触发条件，行动前先执行 `meru-mind show <id>` 或 `mind_show("<id>")` 读取完整步骤并遵循其完成定义';

export interface GuidanceFormatOptions {
  ifRulesChangedDigests?: readonly string[];
}

/**
 * Formats the self-contained imperative `规矩` guidance footer appended to `show <rec>`,
 * `ls`, `search`, and `write` outputs so binding rules and methodology trigger lines
 * survive context compaction without relying on host skill recall.
 */
export function formatApplicableGuidanceFooter(
  guidance: ApplicableGuidance | null | undefined,
  opts?: GuidanceFormatOptions,
): string | null {
  if (!guidance) return null;
  if (guidance.status === "unavailable") {
    const retryTarget = guidance.retryRef ?? guidance.scopeLabel;
    return `> 规矩暂不可用（status=unavailable），请执行 \`meru-mind show ${formatShellSafeArg(retryTarget)}\` 复核生效硬规矩。`;
  }
  if (guidance.status === "withheld") {
    return "> 规矩已按保密/撤回边界隐藏（status=withheld）。";
  }

  const ifRulesChangedDigests = opts?.ifRulesChangedDigests;
  const hasIfRulesChanged = Boolean(
    ifRulesChangedDigests && ifRulesChangedDigests.length > 0,
  );
  const shortDigest = formatShortGuidanceDigest(guidance.digest);

  const isZeroBindingComplete =
    guidance.status === "complete" &&
    guidance.bindingCount === 0 &&
    (!guidance.omittedScopes || guidance.omittedScopes.length === 0);

  const methodologyLine =
    guidance.methodologies.length > 0
      ? `> 方法论 ${guidance.methodologyCount}（${METHODOLOGY_IMPERATIVE_HINT}）: ${guidance.methodologies
          .map((m) => `\`${m.id}\` ${m.title}`)
          .join(" · ")}`
      : null;

  if (isZeroBindingComplete) {
    if (!hasIfRulesChanged) {
      if (guidance.methodologyCount === 0 && !methodologyLine) {
        return null;
      }
      const lines: string[] = [
        `> 规矩 ${guidance.scopeLabel} · 硬规矩 0${shortDigest ? ` · digest ${shortDigest}` : ""}`,
      ];
      if (methodologyLine) {
        lines.push(methodologyLine);
      }
      return lines.join("\n");
    }
    if (matchesGuidanceDigest(ifRulesChangedDigests!, guidance.digest)) {
      if (guidance.methodologyCount === 0 && !methodologyLine) {
        return null;
      }
      const unchangedDigestPart = shortDigest
        ? ` · digest ${shortDigest} (unchanged)`
        : " (unchanged)";
      const lines: string[] = [
        `> 规矩 ${guidance.scopeLabel} · 硬规矩 0${unchangedDigestPart}`,
      ];
      if (methodologyLine) {
        lines.push(methodologyLine);
      }
      return lines.join("\n");
    }
    const changedDigestPart = shortDigest
      ? ` · digest ${shortDigest} (changed)`
      : " (changed)";
    const lines: string[] = [
      `> 规矩 ${guidance.scopeLabel} · 硬规矩 0${changedDigestPart}`,
    ];
    if (methodologyLine) {
      lines.push(methodologyLine);
    }
    return lines.join("\n");
  }

  const canFoldBinding =
    hasIfRulesChanged &&
    guidance.status === "complete" &&
    (!guidance.omittedScopes || guidance.omittedScopes.length === 0) &&
    guidance.bindingCount === guidance.binding.length &&
    guidance.digest !== null &&
    matchesGuidanceDigest(ifRulesChangedDigests!, guidance.digest);

  const lines: string[] = [];
  const digestPart = shortDigest ? ` · digest ${shortDigest}` : "";
  const partialPart = guidance.status === "partial" ? " [partial]" : "";
  if (canFoldBinding) {
    const primaryBinding = guidance.binding.filter((r) => !r.fromHitObject);
    const hitObjectBinding = guidance.binding.filter(
      (r) => r.fromHitObject === true,
    );
    if (hitObjectBinding.length === 0) {
      lines.push(
        `> 规矩 ${guidance.scopeLabel} · 硬规矩 ${guidance.bindingCount}${digestPart} · 未变，已折叠（去掉 --if-rules-changed 可展开）`,
      );
    } else if (primaryBinding.length > 0) {
      lines.push(
        `> 规矩 ${guidance.scopeLabel} · 主域硬规矩 ${primaryBinding.length}${digestPart} · 未变，已折叠（去掉 --if-rules-changed 可展开）· 命中对象附带硬规矩 ${hitObjectBinding.length}`,
      );
      for (const r of hitObjectBinding) {
        lines.push(`> - [rule] \`${r.id}\` ${r.title} (${r.sourceRef})`);
      }
    } else {
      lines.push(
        `> 规矩 ${guidance.scopeLabel} · 主域硬规矩 0${digestPart} (unchanged) · 命中对象附带硬规矩 ${hitObjectBinding.length}`,
      );
      for (const r of hitObjectBinding) {
        lines.push(`> - [rule] \`${r.id}\` ${r.title} (${r.sourceRef})`);
      }
    }
  } else {
    lines.push(
      `> 规矩 ${guidance.scopeLabel} · 硬规矩 ${guidance.bindingCount}${digestPart}${partialPart}`,
    );
    for (const r of guidance.binding) {
      lines.push(`> - [rule] \`${r.id}\` ${r.title} (${r.sourceRef})`);
    }
  }
  if (methodologyLine) {
    lines.push(methodologyLine);
  }
  if (
    guidance.status === "partial" &&
    guidance.omittedScopes &&
    guidance.omittedScopes.length > 0
  ) {
    const omittedParts = guidance.omittedScopes
      .map((s) => `${s.realm} 硬规矩 ${s.bindingCount} → \`${s.try}\``)
      .join(" · ");
    lines.push(`> 其他命中识界（未展开）: ${omittedParts}`);
  }
  return lines.join("\n");
}

export function formatBehaviorBadge(
  behaviorClass: BehaviorClass,
  kind?: string,
  extKind?: string | null,
): string {
  if (behaviorClass === "rule") {
    return isMethodologyRule({ kind: kind ?? "rule", extKind: extKind ?? null })
      ? "[rule/methodology]"
      : "[rule]";
  }
  const detail = extKind || kind;
  return detail ? `[${behaviorClass}/${detail}]` : `[${behaviorClass}]`;
}

function formatDateLabel(occurredAt: string | null): string {
  return occurredAt ?? "undated";
}

function formatAttachmentCountBadge(count?: number): string {
  if (!count || count <= 0) return "";
  return count === 1 ? " [1 attachment]" : ` [${count} attachments]`;
}

function formatMatchedAttachmentsLine(
  matched?: ReadonlyArray<MatchedAttachmentHint>,
): string | null {
  if (!matched || matched.length === 0) return null;
  const parts = matched.map(
    (m) => `\`${m.id}\` ${formatMarkdownCodeSpan(m.filename)} (${m.matchedIn})`,
  );
  return `  - Matched attachments: ${parts.join(", ")}`;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) {
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  const mb = kb / 1024;
  if (mb < 1024) {
    return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  }
  const gb = mb / 1024;
  return `${gb < 10 ? gb.toFixed(1) : Math.round(gb)} GB`;
}

const ATTACHMENT_LINE_CAPTION_MAX = 160;
const ATTACHMENT_CTRL_STRIP_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function formatMarkdownCodeSpan(raw: string): string {
  const clean = raw
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(ATTACHMENT_CTRL_STRIP_RE, "")
    .trim();
  if (!clean) return "`(unnamed)`";
  let maxRun = 0;
  for (const m of clean.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = "`".repeat(maxRun + 1);
  const needsPad =
    clean.startsWith("`") ||
    clean.endsWith("`") ||
    (clean.startsWith(" ") && clean.endsWith(" ") && clean.trim().length > 0);
  return needsPad ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
}

function formatAttachmentShortCaption(raw: string): string {
  const collapsed = raw
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    .replace(ATTACHMENT_CTRL_STRIP_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!collapsed) return "";
  let clipped = collapsed;
  if (clipped.length > ATTACHMENT_LINE_CAPTION_MAX) {
    let end = ATTACHMENT_LINE_CAPTION_MAX - 1;
    const code = clipped.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      end -= 1;
    }
    clipped = `${clipped.slice(0, end)}…`;
  }
  return clipped
    .replace(/([\\`[\]<>|*_~&:@])/g, "\\$1")
    .replace(/\b(www)\./gi, "$1\\.");
}

function formatAttachmentMarkdownLines(
  attachments: ReadonlyArray<AttachmentCard>,
): string[] {
  if (attachments.length === 0) return [];
  return [
    "",
    `## Attachments (${attachments.length})`,
    ...attachments.map((a) => {
      const safeName = formatMarkdownCodeSpan(a.filename);
      const size = formatBytes(a.bytes);
      const caption = formatAttachmentShortCaption(a.caption);
      const captionPart = caption ? ` — ${caption}` : "";
      return `- \`${a.id}\` ${safeName} (${size})${captionPart}`;
    }),
  ];
}

const DESCENDANT_SEABED_SCOPE_HINT_MD =
  "> Descendant seabed is excluded by default. Use `--include-descendant-seabed` to inspect additional permitted evidence.";

function formatRefStatusDetail(st: RefStatus): string {
  if (st.targetType === "seabed") {
    return `\`${st.id}\` (seabed, status: \`${st.status}\`)`;
  }
  const parts: string[] = ["record", `status: \`${st.status}\``];
  if (st.status === "superseded") {
    if (st.currentHeadId) {
      parts.push(`current head: \`${st.currentHeadId}\``);
    } else if (st.orphanSuperseded) {
      parts.push("orphan superseded");
    }
  } else if (st.status === "retired" && st.retiredById) {
    parts.push(`retired by: \`${st.retiredById}\``);
  }
  return `\`${st.id}\` (${parts.join(", ")})`;
}

function formatRefStatusesSectionLines(
  refStatuses: readonly RefStatus[] | undefined,
): string[] {
  if (!refStatuses || refStatuses.length === 0) return [];
  return [
    "",
    "### Citation Statuses",
    ...refStatuses.map((st) => `- ${formatRefStatusDetail(st)}`),
  ];
}

function formatReferencedBySectionLines(
  referencedBy: readonly ReferencingRecord[] | undefined,
  referencedByTotal: number | undefined,
): string[] {
  if (!referencedBy || referencedBy.length === 0) return [];
  const total = referencedByTotal ?? referencedBy.length;
  const truncNote =
    total > referencedBy.length
      ? ` (showing ${referencedBy.length} of ${total})`
      : "";
  return [
    "",
    `### Referenced By (${total})${truncNote}`,
    ...referencedBy.map((refRec) => {
      const kindLabel = refRec.extKind
        ? `${refRec.kind}/${refRec.extKind}`
        : refRec.kind;
      return `- [${kindLabel}] \`${refRec.id}\` (${refRec.status}, \`${refRec.realmPath}\`, @ ${formatDateLabel(refRec.occurredAt)}) **${refRec.title}**`;
    }),
  ];
}

function isReferencingRecordLike(item: unknown): item is ReferencingRecord {
  if (!item || typeof item !== "object") return false;
  const r = item as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    typeof r.kind === "string" &&
    typeof r.title === "string" &&
    (r.status === "active" ||
      r.status === "superseded" ||
      r.status === "retired") &&
    typeof r.realmPath === "string"
  );
}

function isRedactResultLike(data: unknown): data is Record<string, unknown> {
  if (!data || typeof data !== "object") return false;
  const obj = data as Record<string, unknown>;
  return (
    typeof obj.entryId === "string" &&
    (obj.entityType === "record" || obj.entityType === "seabed") &&
    typeof obj.redactedAt === "string"
  );
}

function extractRedactReferencingRecords(
  data: unknown,
): ReferencingRecord[] | null {
  if (!isRedactResultLike(data) || !Array.isArray(data.referencingRecords)) {
    return null;
  }
  const records = data.referencingRecords.filter(isReferencingRecordLike);
  return records.length > 0 ? records : null;
}

function formatCountsTag(counts: RealmTreeCounts, collapsedChildren: number): string {
  const rawStr = counts.directRaw === null ? "—" : String(counts.directRaw);
  const parts: string[] = [
    `rules=${counts.directRules}`,
    `conclusions=${counts.directConclusions}`,
    `raw=${rawStr}`,
    `objects=${counts.directObjects}`,
  ];
  if (counts.subtreeConclusions !== null) {
    const subRaw = counts.subtreeRaw === null ? "—" : String(counts.subtreeRaw);
    const subObj =
      counts.subtreeObjects === null ? "" : `, objects=${counts.subtreeObjects}`;
    parts.push(
      `subtree(conclusions=${counts.subtreeConclusions}, raw=${subRaw}${subObj})`,
    );
  }
  if (counts.linkedViaObjects !== null && counts.linkedViaObjects > 0) {
    parts.push(`linked=${counts.linkedViaObjects}`);
  }
  if (collapsedChildren > 0) {
    parts.push(`+${collapsedChildren} child realm(s)`);
  }
  return `[${parts.join(", ")}]`;
}

const MAX_INLINE_OBJECTS_PER_REALM = 5;

function countObjectTreeNodes(nodes: ObjectTreeNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += 1 + countObjectTreeNodes(node.children);
  }
  return total;
}

function renderObjectTreeLines(
  nodes: ObjectTreeNode[],
  realmPathById: Map<string, string>,
  duplicateKeys: Set<string>,
  indent = "",
  remainingBudget?: { left: number },
): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    if (remainingBudget && remainingBudget.left <= 0) break;
    const o = node.object;
    const rPath = realmPathById.get(o.realmId) ?? "/";
    const canonicalRef = formatCanonicalObjectRef(o, rPath, duplicateKeys);
    const stateSuffix = isObjectInactive(o)
      ? ` [${o.stateLabel || "inactive"}]`
      : "";
    lines.push(`${indent}- \`${canonicalRef}\` (\`${o.id}\`)${stateSuffix}`);
    if (remainingBudget) remainingBudget.left -= 1;
    if (node.children.length > 0 && (!remainingBudget || remainingBudget.left > 0)) {
      lines.push(
        ...renderObjectTreeLines(
          node.children,
          realmPathById,
          duplicateKeys,
          `${indent}  `,
          remainingBudget,
        ),
      );
    }
  }
  return lines;
}

function renderRealmTreeLines(
  nodes: RealmTreeNode[],
  realmPathById: Map<string, string>,
  duplicateKeys: Set<string>,
  indent = "",
): string[] {
  const lines: string[] = [];
  for (const node of nodes) {
    const r = node.realm;
    const collapsed = Math.max(
      0,
      node.counts.childRealmsCount - node.children.length,
    );
    const countsStr = formatCountsTag(node.counts, collapsed);
    const archivedTag = node.effectivelyArchived ? " [archived]" : "";
    const scopeSuffix = r.scope ? ` | ${r.scope}` : "";
    lines.push(
      `${indent}- **${r.path}** — ${r.name}${archivedTag} (\`${r.id}\`) ${countsStr}${scopeSuffix}`,
    );
    if (node.objects.length > 0) {
      const totalObjects = countObjectTreeNodes(node.objects);
      if (totalObjects > MAX_INLINE_OBJECTS_PER_REALM + 1) {
        const budget = { left: MAX_INLINE_OBJECTS_PER_REALM };
        lines.push(
          ...renderObjectTreeLines(
            node.objects,
            realmPathById,
            duplicateKeys,
            `${indent}  `,
            budget,
          ),
        );
        const omittedObjects = totalObjects - MAX_INLINE_OBJECTS_PER_REALM;
        lines.push(
          `${indent}  - ... (+${omittedObjects} more objects; run \`meru-mind ls ${r.path} --only objects\`)`,
        );
      } else {
        lines.push(
          ...renderObjectTreeLines(
            node.objects,
            realmPathById,
            duplicateKeys,
            `${indent}  `,
          ),
        );
      }
    }
    if (node.children.length > 0) {
      lines.push(
        ...renderRealmTreeLines(
          node.children,
          realmPathById,
          duplicateKeys,
          `${indent}  `,
        ),
      );
    }
  }
  return lines;
}

export function formatTreeMarkdown(res: TreeResult): string {
  const realmPathById = new Map(res.realms.map((r) => [r.id, r.path]));
  const duplicateKeys = computeDuplicateObjectKeys(res.objects);
  const lines: string[] = [
    `# Tree: ${res.org.name} (\`${res.org.id}\`, policy: \`${res.org.policy}\`, depth: \`${String(res.depth)}\`)`,
    "",
    `## Realms (${res.realms.length})`,
  ];
  if (res.realmTree.length === 0) {
    lines.push("- _(none)_");
  } else {
    lines.push(...renderRealmTreeLines(res.realmTree, realmPathById, duplicateKeys));
  }
  if (res.hiddenArchivedCount && res.hiddenArchivedCount > 0) {
    lines.push(
      "",
      `_(${res.hiddenArchivedCount} archived realm(s) hidden; pass --all to show)_`,
    );
  }

  const cap = Math.max(1, res.lineLimit || 60);
  if (lines.length > cap) {
    const omitted = lines.length - cap;
    return [
      ...lines.slice(0, cap),
      `... and ${omitted} more (drill down: meru-mind tree <path> -L 2, or increase --limit ${cap + 60})`,
    ].join("\n");
  }
  return lines.join("\n");
}

function formatLsEntryLine(item: LsEntry): string {
  const badge = formatBehaviorBadge(item.behaviorClass, item.kind, item.extKind);
  const tags =
    item.resourceTags.length > 0 ? ` {${item.resourceTags.join(", ")}}` : "";
  const ext = item.externalRef ? ` <${item.externalRef}>` : "";
  const statusTag =
    item.status !== "active" && item.status !== "evidence"
      ? ` (${item.status})`
      : "";
  const attBadge = formatAttachmentCountBadge(item.attachmentCount);
  const inactiveSuffix = formatInactiveBadgesMarkdown(item.inactive);
  return `- ${badge} \`${item.id}\` ${item.title}${ext}${statusTag} — ${item.realmPath} @ ${formatDateLabel(item.occurredAt)}${tags}${attBadge}${inactiveSuffix}`;
}

export function formatLsMarkdown(
  res: LsResult,
  opts?: GuidanceFormatOptions,
): string {
  const archivedTag = res.realmArchived ? " [archived]" : "";
  const modeTag = res.mode ? ` [${res.mode}]` : "";
  const lines: string[] = [
    ...(res.resolvedFrom
      ? [
          `解析为 ${res.resolvedAs ?? res.target}（来自 ${res.resolvedFrom}）`,
        ]
      : []),
    `# ls ${res.targetType}${modeTag}: \`${res.target}\`${archivedTag} (resolved: \`${res.resolvedId}\`)`,
  ];
  if (!res.only || res.only === "entries") {
    const approxNote = res.approximate
      ? " (approximate; >5000 recent unfiled records)"
      : "";
    const importedNote =
      res.importedUnfiledCount && res.importedUnfiledCount > 0
        ? ` (imported unfiled: ${res.importedUnfiledCount})`
        : "";
    lines.push(
      `Showing ${res.items.length} of ${res.totalMatched} (omitted: ${res.omittedCount})${approxNote}${importedNote}`,
    );
  }
  if (res.skippedGenericAliases && res.skippedGenericAliases.length > 0) {
    lines.push(
      `Skipped generic aliases (>200 hits): ${res.skippedGenericAliases.map((a) => `\`${a}\``).join(", ")}`,
    );
  }
  if (res.subRealms && res.subRealms.length > 0) {
    lines.push(
      `Sub-realms (${res.subRealms.length}): ${res.subRealms.map((s) => `\`${s.path}\``).join(", ")}`,
    );
  }
  if (res.objects && res.objects.length > 0) {
    lines.push(
      `Objects (${res.objects.length}): ${res.objects
        .map((o) => {
          const statePart = isObjectInactive(o)
            ? ` [${o.stateLabel || "inactive"}]`
            : "";
          const scopePart = o.scope ? ` — ${o.scope}` : "";
          return `\`${o.ref}\`${statePart}${scopePart}`;
        })
        .join(", ")}`,
    );
  }
  if (!res.only || res.only === "entries") {
    lines.push("");
    if (res.items.length === 0) {
      lines.push("_(empty)_");
    } else {
      for (const item of res.items) {
        lines.push(formatLsEntryLine(item));
      }
      if (res.omittedCount > 0 && res.nextCursor) {
        const pageSize = Math.max(1, res.items.length);
        const safeLsTarget = formatShellSafeObjectRef(res.target, res.resolvedId);
        lines.push(
          `... and ${res.omittedCount} more (next page: meru-mind ls ${safeLsTarget} --cursor ${res.nextCursor} --limit ${pageSize}; inspect: meru-mind show <ref>)`,
        );
      }
    }
  }
  if (res.driveFiles && res.driveFiles.length > 0) {
    lines.push("", `## Files (${res.driveFiles.length})`);
    for (const df of res.driveFiles) {
      lines.push(`- \`${df.ref}\` (v${df.version}, updated ${df.updatedAt})`);
    }
  }
  const guidanceFooter = formatApplicableGuidanceFooter(
    res.applicableGuidance,
    opts,
  );
  if (guidanceFooter) {
    lines.push("", guidanceFooter);
  }
  return lines.join("\n");
}

export function formatCatMarkdown(res: CatResult): string {
  if (res.kind === "record") {
    const r = res.record;
    const badge = formatBehaviorBadge(res.behaviorClass, r.kind, r.extKind);
    const lines: string[] = [
      `# ${badge} ${r.title}`,
      "",
      `- **ID**: \`${r.id}\``,
      `- **Realm**: \`${res.realmPath}\` (\`${r.realmId}\`)`,
      `- **Status**: \`${r.status}\`${res.orphanSuperseded ? " _(orphan superseded)_" : ""}`,
      `- **Author**: \`${r.authorId}\` (${r.authorKind}, written by human: ${r.confirmedByHuman}${r.originSessionHash ? `, session: \`${r.originSessionHash}\`` : ""})`,
      `- **Occurred**: ${formatDateLabel(r.occurredAt)}`,
      `- **Sensitivity**: \`${r.sensitivity}\``,
    ];
    if (r.externalRef) lines.push(`- **External Ref**: \`${r.externalRef}\``);
    if (r.sourceRef) lines.push(`- **Source Ref**: \`${r.sourceRef}\``);
    if (r.supersedesIds && r.supersedesIds.length > 1) {
      lines.push(
        `- **Supersedes**: ${r.supersedesIds.map((id) => `\`${id}\``).join(", ")}`,
      );
    } else if (r.supersedesId) {
      lines.push(`- **Supersedes**: \`${r.supersedesId}\``);
    }
    if (r.supersededById)
      lines.push(`- **Superseded By**: \`${r.supersededById}\``);
    if (r.retiredById)
      lines.push(`- **Retired By**: \`${r.retiredById}\``);
    if (r.appliesWhen)
      lines.push(`- **Applies When**: ${r.appliesWhen}`);
    if (res.currentHeadId)
      lines.push(`- **Current Head**: \`${res.currentHeadId}\``);
    if (res.objectIds.length > 0)
      lines.push(
        `- **Objects**: ${res.objectIds.map((o) => `\`${o}\``).join(", ")}`,
      );
    else if (r.aboutExplicitNone)
      lines.push(`- **Objects**: none (\`--about none\`)`);
    if (res.resourceTags.length > 0)
      lines.push(
        `- **Tags**: ${res.resourceTags.map((t) => `\`${t}\``).join(", ")}`,
      );
    if (r.refs.length > 0) {
      lines.push(`- **Refs**: ${r.refs.map((ref) => `\`${ref}\``).join(", ")}`);
    } else {
      lines.push("- **Refs**: No visible refs in scope");
    }
    if (res.refStatuses && res.refStatuses.length > 0) {
      lines.push(...formatRefStatusesSectionLines(res.refStatuses));
    }
    if (res.referencedBy && res.referencedBy.length > 0) {
      lines.push(
        ...formatReferencedBySectionLines(
          res.referencedBy,
          res.referencedByTotal,
        ),
      );
    }
    if (res.seabedScopeHint === "descendant_dive_available") {
      lines.push("", DESCENDANT_SEABED_SCOPE_HINT_MD);
    }

    if (res.attachments && res.attachments.length > 0) {
      lines.push(...formatAttachmentMarkdownLines(res.attachments));
    }

    const body =
      typeof r.payload.body === "string" && r.payload.body.trim()
        ? r.payload.body.trim()
        : null;
    if (body) {
      lines.push("", "## Body", "", body);
    }
    const extraPayload: Record<string, unknown> = { ...r.payload };
    delete extraPayload.body;
    if (Object.keys(extraPayload).length > 0) {
      lines.push(
        "",
        "## Payload",
        "",
        "```json",
        JSON.stringify(extraPayload, null, 2),
        "```",
      );
    }
    return lines.join("\n");
  }

  if (res.kind === "seabed") {
    const s = res.seabed;
    const badge = formatBehaviorBadge("raw", s.kind);
    const lines: string[] = [
      `# ${badge} ${s.kind}${s.topicId ? ` (${s.topicId})` : ""}`,
      "",
      `- **ID**: \`${s.id}\``,
      `- **Realm**: \`${res.realmPath}\` (\`${s.realmId}\`)`,
      `- **Author**: \`${s.authorId}\` (${s.authorKind}${s.originSessionHash ? `, session: \`${s.originSessionHash}\`` : ""})`,
      `- **Occurred**: ${formatDateLabel(s.occurredAt)}`,
      `- **Sensitivity**: \`${s.sensitivity}\``,
    ];
    if (s.sourceRef) lines.push(`- **Source Ref**: \`${s.sourceRef}\``);
    if (res.objectIds.length > 0)
      lines.push(
        `- **Objects**: ${res.objectIds.map((o) => `\`${o}\``).join(", ")}`,
      );
    if (res.resourceTags.length > 0)
      lines.push(
        `- **Tags**: ${res.resourceTags.map((t) => `\`${t}\``).join(", ")}`,
      );
    if (res.referencedBy && res.referencedBy.length > 0) {
      lines.push(
        ...formatReferencedBySectionLines(
          res.referencedBy,
          res.referencedByTotal,
        ),
      );
    }
    if (res.attachments && res.attachments.length > 0) {
      lines.push(...formatAttachmentMarkdownLines(res.attachments));
    }
    lines.push("", "## Content", "", s.text);
    return lines.join("\n");
  }

  if (res.kind === "distillation") {
    const d = res.distillation;
    return [
      `# [conclusion/${d.layer}] ${d.periodKey}`,
      "",
      `- **ID**: \`${d.id}\``,
      `- **Realm**: \`${res.realmPath}\` (\`${d.realmId}\`)`,
      `- **Status**: \`${d.status}\``,
      ...(res.freshness
        ? [`- **Freshness**: \`${res.freshness.status}\``]
        : []),
      `- **Created**: ${d.createdAt}`,
      `- **Sources**: ${d.sourceIds.length}`,
      "",
      d.narrativeMd,
    ].join("\n");
  }

  const f = res.file;
  return [
    `# [raw/drive] ${f.relPath} (v${f.version})`,
    "",
    `- **Realm**: \`${res.realmPath}\` (\`${f.realmId}\`)`,
    `- **Updated**: ${f.updatedAt} by \`${f.updatedBy}\``,
    `- **SHA-256**: \`${f.sha256}\``,
    "",
    f.content,
  ].join("\n");
}

export function formatBriefMarkdown(brief: BriefOutput): string {
  const archivedTag = brief.realmArchived ? " [archived]" : "";
  const lines: string[] = [
    `# Brief: ${brief.realm.name}${archivedTag} (\`${brief.realm.path}\`, \`${brief.realm.id}\`)`,
    ...(brief.realm.scope ? [`Scope: ${brief.realm.scope}`] : []),
  ];

  // L1 Section 1: Rules (self + ancestors, NEVER silently truncated; grouped into realm wall vs object-scoped)
  const briefShortDigest = shouldRenderApplicableGuidanceFooter(
    brief.applicableGuidance,
  )
    ? formatShortGuidanceDigest(brief.applicableGuidance?.digest)
    : null;
  const briefDigestSuffix = briefShortDigest ? ` · digest ${briefShortDigest}` : "";
  lines.push(
    "",
    `## Rules (${brief.middleMind.rules.items.length}/${brief.middleMind.rules.totalCount}, omitted: ${brief.middleMind.rules.omittedCount})${briefDigestSuffix}`,
  );
  if (brief.middleMind.rules.items.length === 0) {
    lines.push("- _(none)_");
  } else if (
    brief.middleMind.realmRules !== undefined ||
    brief.middleMind.scopedObjectRules !== undefined
  ) {
    const wall = brief.middleMind.realmRules ?? [];
    const scoped = brief.middleMind.scopedObjectRules ?? [];
    for (const r of wall) {
      lines.push(
        `- [rule] \`${r.id}\` ${r.title}${r.inherited ? " _(inherited)_" : ""}`,
      );
    }
    if (scoped.length > 0) {
      lines.push("", `### Object-Scoped Rules (${scoped.length})`);
      for (const r of scoped) {
        const refsLabel = r.objectRefs.map((ref) => `\`${ref}\``).join(", ");
        lines.push(
          `- [rule] \`${r.id}\` ${r.title} [${refsLabel}]${r.inherited ? " _(inherited)_" : ""}`,
        );
      }
    }
  } else {
    for (const r of brief.middleMind.rules.items) {
      lines.push(
        `- [rule] \`${r.id}\` ${r.title}${r.inherited ? " _(inherited)_" : ""}`,
      );
    }
  }
  if (
    brief.middleMind.rules.omittedCount > 0 ||
    brief.governanceStats?.overBudget ||
    brief.middleMind.rules.totalCount > 50
  ) {
    const budgetDetail =
      brief.governanceStats?.overBudget &&
      brief.governanceStats.warnings.length > 0
        ? ` ${brief.governanceStats.warnings.join(" ")}`
        : "";
    lines.push(
      `> Governance notice: ${brief.middleMind.rules.totalCount} active binding rules (${brief.middleMind.rules.omittedCount} omitted);${budgetDetail} review via \`meru-mind ls ${brief.realm.path} --kind rule\` or \`meru-mind admin doctor\`.`,
    );
  }

  // L1 Section 1b: Methodologies (trigger titles ONLY, NEVER bodies; self-contained imperative instruction)
  const briefMethodologies = brief.middleMind.methodologies ?? [];
  if (briefMethodologies.length > 0) {
    lines.push(
      "",
      `## Methodologies (${briefMethodologies.length})`,
      `> ${METHODOLOGY_IMPERATIVE_HINT}。`,
    );
    for (const m of briefMethodologies) {
      lines.push(
        `- [rule/methodology] \`${m.id}\` ${m.title} (\`${m.sourceRef}\`) → \`meru-mind show ${m.id}\``,
      );
    }
  }

  // L1 Section 2: Active Decisions (self listed in full; ancestor decisions folded with count + drill-down)
  lines.push(
    "",
    `## Active Decisions (${brief.upperLedger.activeDecisions.items.length}/${brief.upperLedger.activeDecisions.totalCount}, omitted: ${brief.upperLedger.activeDecisions.omittedCount})`,
  );
  if (brief.upperLedger.activeDecisions.items.length === 0) {
    lines.push("- _(none)_");
  } else {
    for (const d of brief.upperLedger.activeDecisions.items) {
      const attBadge = formatAttachmentCountBadge(d.attachmentCount);
      const whenBadge = d.appliesWhen?.trim()
        ? ` [when: ${d.appliesWhen.trim()}]`
        : "";
      lines.push(
        `- [conclusion/decision] \`${d.id}\` ${d.title}${whenBadge} @ ${formatDateLabel(d.occurredAt)}${attBadge}`,
      );
    }
    if (brief.upperLedger.activeDecisions.omittedCount > 0) {
      lines.push(
        `... (+${brief.upperLedger.activeDecisions.omittedCount} more; inspect: \`meru-mind ls ${brief.realm.path} --kind decision\`)`,
      );
    }
  }
  if ((brief.upperLedger.inheritedDecisionsCount ?? 0) > 0) {
    lines.push(
      `_(+${brief.upperLedger.inheritedDecisionsCount} inherited ancestor decision(s) folded; inspect: \`meru-mind ls / --kind decision\`)_`,
    );
  }

  // L1 Section 3: Recent Proposals (unified 30-day window; omit entirely when both recent & older are 0)
  const propSec =
    brief.upperLedger.recentProposals ?? brief.upperLedger.pendingQuestions;
  const propOlderCount = propSec.olderCount ?? 0;
  const propWindowDays = propSec.windowDays ?? RECENT_PROPOSAL_WINDOW_DAYS;
  if (propSec.totalCount > 0 || propOlderCount > 0) {
    lines.push(
      "",
      propSec.totalCount > 0
        ? `## Recent Proposals (${propSec.items.length}/${propSec.totalCount}, omitted: ${propSec.omittedCount})`
        : "## Recent Proposals",
    );
    for (const q of propSec.items) {
      const attBadge = formatAttachmentCountBadge(q.attachmentCount);
      lines.push(
        `- [conclusion/proposal] \`${q.id}\` ${q.title} @ ${formatDateLabel(q.occurredAt)}${attBadge}`,
      );
    }
    if (propSec.omittedCount > 0) {
      lines.push(
        `... (+${propSec.omittedCount} more; inspect: \`meru-mind ls ${brief.realm.path} --kind proposal\`)`,
      );
    }
    if (propOlderCount > 0) {
      lines.push(
        `- _(${propOlderCount} older proposal(s) >${propWindowDays}d not shown; run \`meru-mind ls ${brief.realm.path} --kind proposal\`)_`,
      );
    }
  }

  // L1 Section 4: Recent Findings (clean signal; bulk claims & raw messages folded with explicit drill-down counts)
  const findingsSec = brief.upperLedger.recentFindings;
  if (findingsSec) {
    lines.push(
      "",
      `## Recent Findings (${findingsSec.items.length}/${findingsSec.totalCount}, omitted: ${findingsSec.omittedCount})`,
    );
    if (findingsSec.items.length === 0) {
      lines.push("- _(none)_");
    } else {
      for (const f of findingsSec.items) {
        const attBadge = formatAttachmentCountBadge(f.attachmentCount);
        lines.push(
          `- [conclusion/finding] \`${f.id}\` ${f.title} @ ${formatDateLabel(f.occurredAt)}${attBadge}`,
        );
      }
      if (findingsSec.omittedCount > 0) {
        lines.push(
          `... (+${findingsSec.omittedCount} more; inspect: \`meru-mind ls ${brief.realm.path} --kind finding\`)`,
        );
      }
    }
  }

  const receiptsSummary = brief.upperLedger.recentReceiptsSummary;
  if (receiptsSummary && receiptsSummary.totalCount > 0) {
    lines.push(
      "",
      `Recent receipts (7d): ${receiptsSummary.count7d} (total: ${receiptsSummary.totalCount}) — \`meru-mind ls ${brief.realm.path} --kind receipt\``,
    );
  }

  // Explicit folded counts & drill-down commands for claims, things, and raw messages
  const claimCount = brief.kindHistogram?.claim ?? 0;
  const thingCount = brief.upperLedger.activeThings.totalCount;
  const rawMsgCount = brief.surface.recentMessages.totalCount;
  const foldedHints: string[] = [];
  if (claimCount > 0) {
    foldedHints.push(
      `${claimCount} claim(s) (\`meru-mind ls ${brief.realm.path} --kind claim\`)`,
    );
  }
  if (thingCount > 0) {
    foldedHints.push(
      `${thingCount} thing(s) (\`meru-mind ls ${brief.realm.path} --kind thing\`)`,
    );
  }
  if (rawMsgCount > 0) {
    foldedHints.push(
      `${rawMsgCount} raw message(s) (\`meru-mind ls ${brief.realm.path} --kind message\`)`,
    );
  }
  if (foldedHints.length > 0) {
    lines.push("", `Folded L2 inventory: ${foldedHints.join(" · ")}`);
  }
  const attachedRecentMessages = brief.surface.recentMessages.items.filter(
    (m) => (m.attachmentCount ?? 0) > 0,
  );
  if (attachedRecentMessages.length > 0) {
    lines.push(
      "",
      `## Recent Messages with Attachments (${attachedRecentMessages.length})`,
    );
    for (const m of attachedRecentMessages) {
      const preview = formatAttachmentShortCaption(m.text);
      const attBadge = formatAttachmentCountBadge(m.attachmentCount);
      lines.push(
        `- [raw/${m.kind}] \`${m.id}\`${preview ? ` ${preview}` : ""} @ ${formatDateLabel(m.occurredAt)}${attBadge}`,
      );
    }
  }

  if (brief.middleMind.realmCard) {
    const meta = brief.middleMind.realmCardMeta;
    const seqSuffix = meta
      ? ` (seq: ${meta.cardSeq ?? "unknown"}, changes since card: ${meta.changesSinceCard})`
      : "";
    lines.push(
      "",
      `## Narrative Card${seqSuffix}`,
      brief.middleMind.realmCard.narrativeMd,
    );
  }

  if (brief.objectIndex && brief.objectIndex.length > 0) {
    const totalObjs = brief.objectIndex.reduce(
      (acc, g) => acc + g.items.length,
      0,
    );
    lines.push("", `## Objects (${totalObjs})`);
    for (const group of brief.objectIndex) {
      lines.push(`### ${group.rootKind}`);
      for (const item of group.items) {
        const stateTag = isObjectInactive(item)
          ? ` [${item.stateLabel || item.state}]`
          : "";
        const scopeSuffix = item.scope ? ` — ${item.scope}` : "";
        lines.push(`- \`${item.ref}\`${stateTag}${scopeSuffix}`);
      }
    }
  }

  if (brief.middleMind.childSummaries.totalCount > 0) {
    lines.push(
      "",
      `## Child Realms (${brief.middleMind.childSummaries.items.length}/${brief.middleMind.childSummaries.totalCount}, omitted: ${brief.omittedChildRealmsCount})`,
    );
    for (const c of brief.middleMind.childSummaries.items) {
      const pendingSuffix =
        c.pendingQuestions > 0 ? `, pendingQ=${c.pendingQuestions}` : "";
      lines.push(
        `- **${c.realmPath}** (${c.realmName}): conclusions=${c.activeConclusions}, rules=${c.activeRules}, objects=${c.activeObjects}${pendingSuffix}`,
      );
    }
    if (brief.omittedChildRealmsCount > 0) {
      lines.push(
        `... and ${brief.omittedChildRealmsCount} more (explore: meru-mind tree ${brief.realm.path} -L 1)`,
      );
    }
  }

  if (
    brief.middleMind.mountedRealms &&
    brief.middleMind.mountedRealms.length > 0
  ) {
    lines.push(
      "",
      `## Mounted Realms (${brief.middleMind.mountedRealms.length})`,
      "Mounted realms are readable as listed; their rules are not inherited here.",
    );
    for (const m of brief.middleMind.mountedRealms) {
      const scopesLabel = m.visibleScopes.join(", ");
      const archivedSuffix = m.archived ? " [archived]" : "";
      const isDriveOnly =
        m.visibleScopes.length === 1 && m.visibleScopes[0] === "drive";
      const inspectCmd = isDriveOnly
        ? `meru-mind ls ${formatShellSafeArg(m.realmPath)} --only files`
        : `meru-mind show ${formatShellSafeArg(m.realmPath)}`;
      lines.push(
        `- \`${m.realmPath}\` · ${scopesLabel}${archivedSuffix} · \`${inspectCmd}\``,
      );
    }
  }

  // Spec 3.3: Move metadata (Generated / Buckets / Kinds) to footer
  const footerMeta: string[] = [`Generated: ${brief.generatedAt}`];
  if (brief.buckets) {
    footerMeta.push(
      `Buckets: **rules**=${brief.buckets.rules}, **conclusions**=${brief.buckets.conclusions}, **raw**=${brief.buckets.raw}`,
    );
  }
  const histEntries = Object.entries(brief.kindHistogram ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  if (histEntries.length > 0) {
    footerMeta.push(
      `Kinds: ${histEntries.map(([k, c]) => `${k}=${c}`).join(", ")}`,
    );
  }
  if (brief.unfiledCount && brief.unfiledCount > 0) {
    footerMeta.push(
      `Unfiled: ${brief.unfiledCountDisplay ?? String(brief.unfiledCount)} (\`meru-mind ls ${brief.realm.path} --unfiled\`)`,
    );
  }
  lines.push("", "---", ...footerMeta);

  return lines.join("\n");
}

export function formatReplayMarkdown(
  res: ReplayResult | ShowContextResult,
): string {
  const lines: string[] = [
    `# Replay: \`${res.anchorId}\` (${formatDateLabel(res.anchorOccurredAt)}, basis: \`${res.timeBasis}\`, window: ±${res.window})`,
    "",
    `## Before (${res.before.length})`,
  ];
  if (res.before.length === 0) {
    lines.push("- _(none)_");
  } else {
    for (const item of res.before) {
      lines.push(formatLsEntryLine(item));
    }
  }

  lines.push("", "## Anchor", formatLsEntryLine(res.anchor));

  lines.push("", `## After (${res.after.length})`);
  if (res.after.length === 0) {
    lines.push("- _(none)_");
  } else {
    for (const item of res.after) {
      lines.push(formatLsEntryLine(item));
    }
  }

  if (res.supersedeChain.length > 1) {
    lines.push("", `## Supersede Chain (${res.supersedeChain.length})`);
    for (const node of res.supersedeChain) {
      const attCount =
        "attachmentCount" in node ? node.attachmentCount : undefined;
      lines.push(
        `- \`${node.id}\` (${node.status}) ${node.title} @ ${formatDateLabel(node.occurredAt)}${formatAttachmentCountBadge(attCount)}`,
      );
    }
  }

  return lines.join("\n");
}

export function formatChangesMarkdown(res: ChangesResult): string {
  const lines: string[] = [
    `# Changes (generation: ${res.generation}, sinceSeq: ${res.sinceSeq}, latestSeq: ${res.latestSeq})`,
    "",
  ];
  if (res.resetRequired) {
    lines.push(
      `Reset required: requested generation/cursor is stale (current generation: ${res.generation}, latestSeq: ${res.latestSeq}). Re-read current state via show/ls before polling changes again.`,
    );
    if (res.entries.length === 0) {
      return lines.join("\n");
    }
    lines.push("");
  }
  if (res.entries.length === 0) {
    lines.push("_(no changes)_");
  } else {
    for (const e of res.entries) {
      lines.push(
        `- #${e.seq} \`${e.op}\` ${e.entityType}:\`${e.entityId}\` (realm \`${e.realmId}\`, actor \`${e.actorId}\`, ${e.createdAt})`,
      );
    }
  }
  return lines.join("\n");
}

export function formatRecallMarkdown(res: RecallResult): string {
  const dateSuffix =
    res.interpretedDates && res.interpretedDates.length > 0
      ? ` [dates=${res.interpretedDates.map((d) => `\`${d}\``).join(", ")}]`
      : "";
  const lines: string[] = [
    `# Recall${dateSuffix} (${res.items.length}/${res.totalMatched}, omitted: ${res.omittedCount})`,
    res.message,
    "",
  ];
  if (res.items.length === 0) {
    lines.push(
      res.totalMatched > 0
        ? "_(no more results at this cursor)_"
        : res.resultsCapped
          ? "_(no verified matches within scan cap)_"
          : "_(no matches)_",
    );
  } else {
    for (const item of res.items) {
      const cls: BehaviorClass =
        item.behaviorClass ??
        (item.sourceType === "seabed"
          ? "raw"
          : isRuleAsset(item)
            ? "rule"
            : "conclusion");
      const badge = formatBehaviorBadge(cls, item.kind, item.extKind);
      const headHint = item.orphanSuperseded
        ? " (orphan superseded)"
        : item.currentHeadId !== undefined
          ? ` -> head:\`${item.currentHeadId ?? "none"}\``
          : "";
      const archivedSuffix = item.realmArchived ? " [archived]" : "";
      const attBadge = formatAttachmentCountBadge(item.attachmentCount);
      const inactiveSuffix = formatInactiveBadgesMarkdown(item.inactive);
      const isMeth =
        isRuleGuidanceKindMethodology(item.guidanceKind) ||
        isMethodologyRule({ kind: item.kind, extKind: item.extKind ?? null });
      const snippetPart = item.snippet
        ? ` — ${item.snippet}`
        : isMeth
          ? ` → \`meru-mind show ${item.id}\``
          : "";
      lines.push(
        `- ${badge} \`${item.id}\` **${item.title}**${archivedSuffix} (${item.status}${headHint}, @ ${formatDateLabel(item.occurredAt)})${snippetPart}${attBadge}${inactiveSuffix}`,
      );
      const matchedAttLine = formatMatchedAttachmentsLine(
        item.matchedAttachments,
      );
      if (matchedAttLine) {
        lines.push(matchedAttLine);
      }
    }
    if (res.omittedCount > 0) {
      lines.push(
        `... and ${res.omittedCount} more (next page: --offset ${res.items.length}; inspect: meru-mind cat <id>)`,
      );
    }
  }
  return lines.join("\n");
}

export function formatThingsMarkdown(
  items: LedgerRecord[],
  total: number,
): string {
  const omitted = Math.max(0, total - items.length);
  const lines: string[] = [
    `# Things (${items.length}/${total}, omitted: ${omitted})`,
    "",
  ];
  if (items.length === 0) {
    lines.push("_(none)_");
  } else {
    for (const t of items) {
      const ext = t.externalRef ? ` <${t.externalRef}>` : "";
      lines.push(
        `- [conclusion/thing] \`${t.id}\` **${t.title}**${ext} (realm \`${t.realmId}\`, ${t.status})`,
      );
    }
    if (omitted > 0) {
      lines.push(
        `... and ${omitted} more (next page: meru-mind thing list --offset ${items.length})`,
      );
    }
  }
  return lines.join("\n");
}

export function formatObjectsMarkdown(
  objects: MindObject[],
  total = objects.length,
): string {
  const omitted = Math.max(0, total - objects.length);
  const lines: string[] = [
    `# Objects (${objects.length}/${total}${omitted > 0 ? `, omitted: ${omitted}` : ""})`,
    "",
  ];
  if (objects.length === 0) {
    lines.push("_(none)_");
  } else {
    for (const o of objects) {
      const parent = o.parentObjectId ? ` parent:\`${o.parentObjectId}\`` : "";
      lines.push(
        `- \`${o.kind}\` **${o.name}** (\`${o.id}\`, realm \`${o.realmId}\`${parent})`,
      );
    }
    if (omitted > 0) {
      lines.push(
        `... and ${omitted} more (list more: meru-mind object list --limit ${objects.length + 50}; inspect: meru-mind ls obj:<id>)`,
      );
    }
  }
  return lines.join("\n");
}

export function formatTagsMarkdown(
  tags: ResourceTagSummary[],
  total = tags.length,
): string {
  const omitted = Math.max(0, total - tags.length);
  const lines: string[] = [
    `# Resource Tags (${tags.length}/${total}${omitted > 0 ? `, omitted: ${omitted}` : ""})`,
    "",
  ];
  if (tags.length === 0) {
    lines.push("_(none)_");
  } else {
    for (const t of tags) {
      lines.push(`- \`${t.tag}\` (${t.count})`);
    }
    if (omitted > 0) {
      lines.push(
        `... and ${omitted} more (list more: meru-mind tag list --limit ${tags.length + 50}; inspect: meru-mind ls tag:<type:name>)`,
      );
    }
  }
  return lines.join("\n");
}

export function formatImportMdMarkdown(res: ImportMdResult): string {
  const lines: string[] = [
    `# import-md Summary`,
    `- Files: ${res.totalFiles}`,
    `- Created: ${res.created}`,
    `- Superseded: ${res.superseded}`,
    `- Skipped (unchanged): ${res.skippedUnchanged}`,
    `- Skipped (redacted): ${res.skippedRedacted}`,
    `- Skipped (secret): ${res.skippedSecret}`,
    `- Undated: ${res.undatedCount}`,
    `- Default realm fallback: ${res.defaultRealmCount}`,
  ];
  if (res.items.length > 0) {
    lines.push("");
    for (const it of res.items.slice(0, 50)) {
      lines.push(
        `- \`${it.action}\` \`${it.sourceRef}\`${it.recordId ? ` -> \`${it.recordId}\`` : ""}${it.supersedesId ? ` (supersedes \`${it.supersedesId}\`)` : ""}`,
      );
    }
    if (res.items.length > 50) {
      lines.push(`... and ${res.items.length - 50} more`);
    }
  }
  return lines.join("\n");
}

export function formatImportJsonlMarkdown(res: ImportJsonlResult): string {
  return [
    `# import-jsonl Summary`,
    `- Rows: ${res.totalRows}`,
    `- Imported: ${res.imported}`,
    `- Superseded: ${res.superseded}`,
    `- Skipped (secret): ${res.skippedSecret}`,
    `- Skipped (redacted): ${res.skippedRedacted}`,
    `- Tree-degraded cross-realm supersedes: ${res.treeDegradedCrossRealmSupersedes}`,
    `- Undated: ${res.undatedCount}`,
    `- Default realm fallback: ${res.defaultRealmCount}`,
  ].join("\n");
}

export function formatImportBatchMarkdown(res: ImportBatchResult): string {
  const lines: string[] = [
    `# Import Batch${res.dryRun ? " (Dry Run)" : ""}`,
    `- Total items: ${res.totalItems}`,
    `- Created: ${res.created}`,
    `- Superseded: ${res.superseded}`,
    `- Relocated: ${res.relocated}`,
    `- Skipped (unchanged): ${res.skippedUnchanged}`,
    `- Skipped (redacted): ${res.skippedRedacted}`,
    `- Skipped (secret): ${res.skippedSecret}`,
    `- Undated: ${res.undatedCount}`,
    `- Default realm fallback: ${res.defaultRealmCount}`,
  ];
  if (res.realmProjections && res.realmProjections.length > 0) {
    lines.push("", "## Realm Doctor Projections");
    for (const p of res.realmProjections) {
      const warn = p.exceedsDoctorThreshold ? " [EXCEEDS THRESHOLD]" : "";
      lines.push(
        `- \`${p.realmPath}\`: ${p.existingDirectCount} + ${p.projectedDelta} = ${p.projectedDirectCount} (threshold ${p.doctorThreshold})${warn}`,
      );
    }
  }
  return lines.join("\n");
}

export function formatImportVerifyMarkdown(
  res: ImportConsistencyResult,
): string {
  const lines: string[] = [
    `# import-verify: ${res.passed ? "PASSED" : "FAILED"}`,
    `- Source files: ${res.totalSourceFiles} (expected: ${res.expectedCount}, excluded: ${res.excludedCount}, unaccounted: ${res.unaccountedCount})`,
    `- Found: ${res.foundCount} | Missing: ${res.missingCount} | Unexpected: ${res.unexpectedCount}`,
    `- Content mismatches: ${res.contentMismatchCount} | Realm mismatches: ${res.realmMismatchCount} | Layer mismatches: ${res.layerMismatchCount}`,
    `- Status mismatches: ${res.statusMismatchCount} | Timestamp mismatches: ${res.timestampMismatchCount}`,
    `- Skipped: secret=${res.skippedSecretCount}, redacted=${res.skippedRedactedCount} (allowSkips=${res.allowSkips})`,
    ...(res.checkedLayers && res.checkedLayers.length > 0
      ? [`- Checked layers: ${res.checkedLayers.join(", ")}`]
      : []),
    `- Undated: ${res.undatedCount} | Default realm fallback: ${res.defaultRealmFallbackCount}`,
  ];
  if (res.unaccountedPaths.length > 0) {
    lines.push("", "## Unaccounted Source Files");
    for (const p of res.unaccountedPaths.slice(0, 20)) {
      lines.push(`- \`${p}\``);
    }
  }
  if (res.mismatches.length > 0) {
    lines.push("", "## Mismatches");
    for (const m of res.mismatches.slice(0, 20)) {
      lines.push(
        `- \`${m.sourceRef}\` (\`${m.recordId ?? "missing"}\`): ${m.reason} (expected \`${m.expected ?? "null"}\`, got \`${m.actual ?? "null"}\`)`,
      );
    }
  }
  if (res.unexpectedEntries.length > 0) {
    lines.push("", "## Unexpected Imported Entries");
    for (const u of res.unexpectedEntries.slice(0, 20)) {
      lines.push(
        `- \`${u.sourceRef}\` (\`${u.entryId}\`, ${u.layer} in \`${u.realmPath}\`)`,
      );
    }
  }
  return lines.join("\n");
}

export function formatGenericMarkdown(title: string, data: unknown): string {
  const lines: string[] = [
    `# ${title}`,
    "",
    "```json",
    JSON.stringify(data, null, 2),
    "```",
  ];
  if (isRedactResultLike(data)) {
    const referencingRecords = extractRedactReferencingRecords(data);
    if (referencingRecords) {
      lines.push(
        "",
        "Visible records citing this entry (inspect manually for any copied/transcribed material; citations do not establish transcription):",
        ...referencingRecords.map((refRec) => {
          const kindLabel = refRec.extKind
            ? `${refRec.kind}/${refRec.extKind}`
            : refRec.kind;
          return `- [${kindLabel}] \`${refRec.id}\` (${refRec.status}, \`${refRec.realmPath}\`) **${refRec.title}**`;
        }),
      );
    } else {
      lines.push(
        "",
        "Manual inspection guidance: inspect any records that may have copied or transcribed material from this entry; redacting an entry does not automatically redact citing records, and citations do not establish transcription.",
      );
    }
  }
  return lines.join("\n");
}

export function formatObjectCreateMarkdown(
  res: CreateObjectResult,
  payload?: unknown,
  localActor?: LocalActorRetryFlags,
): string {
  const title = res.created ? "Object Created" : "Object Already Exists";
  const data =
    payload ?? {
      ...res.object,
      created: res.created,
      ...(res.drift ? { drift: res.drift } : {}),
    };
  const lines: string[] = [formatGenericMarkdown(title, data)];
  if (!res.created && res.drift) {
    const notes: string[] = [];
    if (res.drift.parentObjectId) {
      notes.push(
        `> **Drift (parent)**: existing object kept \`${res.drift.parentObjectId.existing ?? "none"}\` (requested \`${res.drift.parentObjectId.requested ?? "none"}\`).`,
      );
    }
    const missingAliases = res.drift.aliases?.missing ?? [];
    if (missingAliases.length > 0) {
      const refArg = formatShellSafeArg(res.object.id);
      const addFlags = missingAliases
        .map((a) => `--add ${formatShellSafeArg(a)}`)
        .join(" ");
      const localFlagParts = formatLocalRetryFlagParts(localActor, "write");
      const localFlagSuffix =
        localFlagParts.length > 0 ? ` ${localFlagParts.join(" ")}` : "";
      notes.push(
        `> **Drift (aliases)**: requested alias(es) were not added to existing object: ${missingAliases.map((a) => formatMarkdownCodeSpan(a)).join(", ")}. Add them with \`meru-mind object alias ${refArg} ${addFlags}${localFlagSuffix}\`.`,
      );
    }
    if (notes.length > 0) {
      lines.push("", ...notes);
    }
  }
  return lines.join("\n");
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function formatWriteMarkdown(
  title: string,
  data: unknown,
  applicableGuidance: ApplicableGuidance | null | undefined,
): string {
  if (!isPlainObjectRecord(data)) {
    return formatGenericMarkdown(title, data);
  }
  const hasPlainGuidance = isPlainObjectRecord(applicableGuidance);
  const hasUnlinkedBodyMentions =
    Object.prototype.hasOwnProperty.call(data, "unlinkedBodyMentions") &&
    data.unlinkedBodyMentions !== undefined;
  const hasOpenProposalsOnObject =
    Object.prototype.hasOwnProperty.call(data, "openProposalsOnObject") &&
    data.openProposalsOnObject !== undefined;
  if (!hasPlainGuidance && !hasUnlinkedBodyMentions && !hasOpenProposalsOnObject) {
    return formatGenericMarkdown(title, data);
  }
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(data)) {
    if (
      hasPlainGuidance &&
      (key === "boundRules" || key === "applicableGuidance")
    ) {
      continue;
    }
    if (key === "unlinkedBodyMentions" || key === "openProposalsOnObject") {
      continue;
    }
    Object.defineProperty(projected, key, {
      value: data[key],
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  if (hasPlainGuidance) {
    const hasGuidanceDigest =
      Object.prototype.hasOwnProperty.call(projected, "guidanceDigest") &&
      projected.guidanceDigest !== undefined;
    if (!hasGuidanceDigest && typeof applicableGuidance.digest === "string") {
      Object.defineProperty(projected, "guidanceDigest", {
        value: applicableGuidance.digest,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return formatGenericMarkdown(title, projected);
}

export interface WriteResultMarkdownEcho {
  applicableGuidance?: ApplicableGuidance | null;
  resolvedViaAlias?: AboutAliasResolutionItem[];
  suggestedObjects?: SuggestedObjectEcho[];
  createObjectHint?: string;
  proposalHint?: string;
  openProposalsOnObject?: OpenProposalsOnObjectEcho;
  unlinkedBodyMentions?: UnlinkedBodyMentions;
  relatedActive?: RelatedActiveEcho[];
}

function formatUnlinkedBodyMentionsFooter(
  mentions?: UnlinkedBodyMentions,
): string {
  if (!mentions || mentions.ids.length === 0) {
    return "";
  }
  const idList = mentions.ids.map((id) => `\`${id}\``).join(", ");
  const extraCount = Math.max(0, mentions.total - mentions.ids.length);
  const morePart = extraCount > 0 ? ` (+${extraCount} more)` : "";
  return (
    `\n\nTip: body mentions ${idList}${morePart} that are NOT linked refs (text mentions are never auto-linked; IDs unverified).` +
    `\n     Link causal/evidence refs with \`--because <id>\` (not \`--refs\`), or replace a prior conclusion with \`--supersedes <rec_id>\`.`
  );
}

export function formatWriteResultMarkdown(params: {
  title: string;
  payloadOut: unknown;
  echo: WriteResultMarkdownEcho;
  ifRulesChangedDigests?: readonly string[];
}): string {
  const { title, payloadOut, echo, ifRulesChangedDigests } = params;
  const baseMd = formatWriteMarkdown(
    title,
    payloadOut,
    echo.applicableGuidance,
  );
  const aliasFooter =
    echo.resolvedViaAlias && echo.resolvedViaAlias.length > 0
      ? "\n\nResolved --about aliases:\n" +
        echo.resolvedViaAlias
          .map((a) => {
            const via =
              a.matchedBy === "alias" && a.matchedAlias
                ? `alias "${a.matchedAlias}"`
                : "normalized name";
            const warn = a.inactive
              ? ` ⚠ INACTIVE (${a.inactiveBadge ?? "inactive"})`
              : "";
            return `- \`${a.input}\` -> \`${a.canonicalRef}\` (via ${via})${warn}`;
          })
          .join("\n")
      : "";
  const renderedGuidance = formatApplicableGuidanceFooter(
    echo.applicableGuidance,
    ifRulesChangedDigests && ifRulesChangedDigests.length > 0
      ? { ifRulesChangedDigests }
      : undefined,
  );
  const ruleFooter = renderedGuidance ? `\n\n${renderedGuidance}` : "";
  const suggestFooter =
    echo.suggestedObjects && echo.suggestedObjects.length > 0
      ? "\n\nUnfiled entry — suggested objects to link:\n" +
        echo.suggestedObjects
          .map((s) => `- \`${s.ref}\` (${s.matchedBy}) · \`${s.linkCommand}\``)
          .join("\n")
      : "";
  const createHintFooter = echo.createObjectHint
    ? `\n\nTip: no visible object matched that tag; create one with \`${echo.createObjectHint}\``
    : "";
  const proposalHintFooter = echo.proposalHint
    ? `\n\nTip: ${echo.proposalHint}`
    : "";
  const openProposalsFooter = (() => {
    const op = echo.openProposalsOnObject;
    if (!op || op.items.length === 0) return "";
    const newRecId =
      isPlainObjectRecord(payloadOut) && typeof payloadOut.id === "string"
        ? payloadOut.id
        : "<newId>";
    const firstPropId = op.items[0]!.id;
    const header =
      op.totalCount > op.items.length
        ? `Open proposals on linked object(s) (showing ${op.items.length} of ${op.totalCount}):`
        : `Open proposals on linked object(s) (${op.totalCount}):`;
    const rows = op.items.map(
      (p) =>
        `- [proposal] \`${p.id}\` ${p.title} (${p.realmPath}${p.occurredAt ? ` @ ${p.occurredAt.slice(0, 10)}` : ""})`,
    );
    return (
      `\n\n${header}\n${rows.join("\n")}` +
      `\nTip: settle an open proposal without creating a duplicate decision via \`--supersedes ${newRecId} --supersedes ${firstPropId}\` or \`--retires ${firstPropId}\`.`
    );
  })();
  const unlinkedMentionsFooter = formatUnlinkedBodyMentionsFooter(
    echo.unlinkedBodyMentions,
  );
  const relatedActive = echo.relatedActive ?? [];
  const echoFooter = (() => {
    if (relatedActive.length === 0) return "";
    const rows = relatedActive.map(
      (r) =>
        `- [${r.kind}] \`${r.id}\` ${r.title} (${r.realmPath}${r.occurredAt ? ` @ ${r.occurredAt.slice(0, 10)}` : ""})`,
    );
    const firstRunnable = relatedActive.find(
      (r) =>
        typeof r.retireCommand === "string" &&
        r.retireCommand.trim().length > 0,
    );
    if (firstRunnable) {
      return (
        "\n\nRelated active entries (context only; to retire one already replaced by this entry without creating a duplicate, run):\n" +
        rows.join("\n") +
        `\n\`${firstRunnable.retireCommand}\``
      );
    }
    return "\n\nRelated active entries (context only):\n" + rows.join("\n");
  })();
  return `${baseMd}${aliasFooter}${ruleFooter}${suggestFooter}${createHintFooter}${proposalHintFooter}${openProposalsFooter}${unlinkedMentionsFooter}${echoFooter}`;
}

export function formatTokenListMarkdown(tokens: AuthTokenPublic[]): string {
  const lines: string[] = [`# Auth Tokens (${tokens.length})`];
  if (tokens.length === 0) {
    lines.push("", "_(none)_");
    return lines.join("\n");
  }
  lines.push("");
  for (const t of tokens) {
    const activeFlags: string[] = [];
    if (t.strictAbout) activeFlags.push("strict_about");
    if (t.requireAbout) activeFlags.push("require_about");
    if (t.noPulse) activeFlags.push("no_pulse");
    const flagsLabel =
      activeFlags.length > 0 ? activeFlags.join(", ") : "none";
    const statusLabel = t.revokedAt ? `revoked (${t.revokedAt})` : "active";
    const labelPart = t.label ? ` · label: "${t.label}"` : "";
    lines.push(
      `- \`${t.id}\` — actor \`${t.actorId}\` (${t.actorKind}), scope \`${t.writeScope}\`, realm \`${t.boundRealmId ?? "/"}\`, flags: [${flagsLabel}], status: ${statusLabel}${labelPart}`,
    );
  }
  return lines.join("\n");
}

export function formatWhoamiMarkdown(res: WhoamiResult): string {
  return [
    `# Whoami: ${res.org.name} (\`${res.org.id}\`, policy: \`${res.org.policy}\`)`,
    `- **Actor**: \`${res.actor.id}\` (${res.actor.kind}${res.actor.family ? `, ${res.actor.family}` : ""})`,
    `- **Bound Realm**: \`${res.bound.realmPath}\` (\`${res.bound.realmId}\`, source: ${res.bound.source})`,
    `- **Read**: policy=\`${res.read.policy}\`, realms=${res.read.ledgerRealms}, drive=${res.read.driveRealms}, raw=${res.read.seabedRealms}`,
    `- **Write**: ${res.write.allowed}`,
    ...(res.noPulse ? [`- **Pulse**: disabled (\`no_pulse\`)`] : []),
    ...(res.strictAbout || res.requireAbout
      ? [
          `- **About Policy**: ${[
            ...(res.strictAbout ? ["`strict_about`"] : []),
            ...(res.requireAbout ? ["`require_about`"] : []),
          ].join(", ")}`,
        ]
      : []),
    `- **Corpus**: realms=${res.corpus.realms}, objects=${res.corpus.objects}, rules=${res.corpus.rules}, conclusions=${res.corpus.conclusions}, raw=${res.corpus.raw}, files=${res.corpus.files}`,
    ...(res.retrieval
      ? [
          `- **Retrieval**: lexical=\`${res.retrieval.lexical}\`, vector=\`${res.retrieval.vector.state}\`${
            res.retrieval.vector.model
              ? ` (model=\`${res.retrieval.vector.model}\`, dims=${res.retrieval.vector.dimensions}, indexed=${res.retrieval.vector.indexed}/${res.retrieval.vector.eligible}, pending=${res.retrieval.vector.pending})`
              : ` (eligible=${res.retrieval.vector.eligible}, pending=${res.retrieval.vector.pending})`
          }`,
        ]
      : []),
    ...(res.inbox
      ? [
          `- **Inbox**: \`${res.inbox.path}\` (${res.inbox.activeEntries} active pending triage)`,
        ]
      : []),
    `- **Latest Seq**: ${res.latestSeq} (version ${res.version}, schema v${res.schemaVersion})`,
    `- **Store (local-only)**: \`${res.store.path}\``,
    `- **Next**: \`${res.next}\``,
  ].join("\n");
}

function formatShowWindowFooter(ref: string, w: ShowWindow): string | null {
  if (!w.truncated) return null;
  if (w.nextCursor !== null) {
    return `--- chars ${w.start}–${w.end} of ${w.total} · next: meru-mind show ${formatShellSafeArg(ref)} --cursor ${w.nextCursor} · all: --full (${w.total} chars)`;
  }
  return `--- chars ${w.start}–${w.end} of ${w.total} · end of content · all: --full (${w.total} chars)`;
}

function formatEntryHeaderLines(res: CatResult): string[] {
  if (res.kind === "record") {
    const r = res.record;
    const badge = formatBehaviorBadge(res.behaviorClass, r.kind, r.extKind);
    const lines: string[] = [
      `# ${badge} ${r.title}`,
      "",
      `- **ID**: \`${r.id}\``,
      `- **Realm**: \`${res.realmPath}\` (\`${r.realmId}\`)`,
      `- **Status**: \`${r.status}\`${res.orphanSuperseded ? " _(orphan superseded)_" : ""}`,
      `- **Author**: \`${r.authorId}\` (${r.authorKind}, written by human: ${r.confirmedByHuman}${r.originSessionHash ? `, session: \`${r.originSessionHash}\`` : ""})`,
      `- **Occurred**: ${formatDateLabel(r.occurredAt)}`,
      `- **Sensitivity**: \`${r.sensitivity}\``,
    ];
    if (r.externalRef) lines.push(`- **External Ref**: \`${r.externalRef}\``);
    if (r.sourceRef) lines.push(`- **Source Ref**: \`${r.sourceRef}\``);
    if (r.supersedesIds && r.supersedesIds.length > 1) {
      lines.push(
        `- **Supersedes**: ${r.supersedesIds.map((id) => `\`${id}\``).join(", ")}`,
      );
    } else if (r.supersedesId) {
      lines.push(`- **Supersedes**: \`${r.supersedesId}\``);
    }
    if (r.supersededById)
      lines.push(`- **Superseded By**: \`${r.supersededById}\``);
    if (r.retiredById)
      lines.push(`- **Retired By**: \`${r.retiredById}\``);
    if (r.appliesWhen)
      lines.push(`- **Applies When**: ${r.appliesWhen}`);
    if (res.currentHeadId)
      lines.push(`- **Current Head**: \`${res.currentHeadId}\``);
    if (res.objectIds.length > 0)
      lines.push(
        `- **Objects**: ${res.objectIds.map((o) => `\`${o}\``).join(", ")}`,
      );
    else if (r.aboutExplicitNone)
      lines.push(`- **Objects**: none (\`--about none\`)`);
    if (res.resourceTags.length > 0)
      lines.push(
        `- **Tags**: ${res.resourceTags.map((t) => `\`${t}\``).join(", ")}`,
      );
    if (r.refs.length > 0) {
      lines.push(`- **Refs**: ${r.refs.map((ref) => `\`${ref}\``).join(", ")}`);
    } else {
      lines.push("- **Refs**: No visible refs in scope");
    }
    if (res.refStatuses && res.refStatuses.length > 0) {
      lines.push(...formatRefStatusesSectionLines(res.refStatuses));
    }
    if (res.referencedBy && res.referencedBy.length > 0) {
      lines.push(
        ...formatReferencedBySectionLines(
          res.referencedBy,
          res.referencedByTotal,
        ),
      );
    }
    if (res.seabedScopeHint === "descendant_dive_available") {
      lines.push("", DESCENDANT_SEABED_SCOPE_HINT_MD);
    }
    return lines;
  }

  if (res.kind === "seabed") {
    const s = res.seabed;
    const badge = formatBehaviorBadge("raw", s.kind);
    const lines: string[] = [
      `# ${badge} ${s.kind}${s.topicId ? ` (${s.topicId})` : ""}`,
      "",
      `- **ID**: \`${s.id}\``,
      `- **Realm**: \`${res.realmPath}\` (\`${s.realmId}\`)`,
      `- **Author**: \`${s.authorId}\` (${s.authorKind}${s.originSessionHash ? `, session: \`${s.originSessionHash}\`` : ""})`,
      `- **Occurred**: ${formatDateLabel(s.occurredAt)}`,
      `- **Sensitivity**: \`${s.sensitivity}\``,
    ];
    if (s.sourceRef) lines.push(`- **Source Ref**: \`${s.sourceRef}\``);
    if (res.objectIds.length > 0)
      lines.push(
        `- **Objects**: ${res.objectIds.map((o) => `\`${o}\``).join(", ")}`,
      );
    if (res.resourceTags.length > 0)
      lines.push(
        `- **Tags**: ${res.resourceTags.map((t) => `\`${t}\``).join(", ")}`,
      );
    if (res.referencedBy && res.referencedBy.length > 0) {
      lines.push(
        ...formatReferencedBySectionLines(
          res.referencedBy,
          res.referencedByTotal,
        ),
      );
    }
    return lines;
  }

  if (res.kind === "distillation") {
    const d = res.distillation;
    return [
      `# [conclusion/${d.layer}] ${d.periodKey}`,
      "",
      `- **ID**: \`${d.id}\``,
      `- **Realm**: \`${res.realmPath}\` (\`${d.realmId}\`)`,
      `- **Status**: \`${d.status}\``,
      ...(res.freshness
        ? [`- **Freshness**: \`${res.freshness.status}\``]
        : []),
      `- **Created**: ${d.createdAt}`,
      `- **Sources**: ${d.sourceIds.length}`,
    ];
  }

  const f = res.file;
  return [
    `# [raw/drive] ${f.relPath} (v${f.version})`,
    "",
    `- **Realm**: \`${res.realmPath}\` (\`${f.realmId}\`)`,
    `- **Updated**: ${f.updatedAt} by \`${f.updatedBy}\``,
    `- **SHA-256**: \`${f.sha256}\``,
  ];
}

function formatRelativeAge(ageSeconds: number): string {
  if (ageSeconds < 60) return `${ageSeconds}s ago`;
  const mins = Math.floor(ageSeconds / 60);
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
}

function formatActivePeersBlock(activePeers?: ShowResult extends never ? never : Array<{
  sessionId: string;
  actorId: string;
  actorKind: string;
  clientHint: string | null;
  realmPath: string;
  focus: string[];
  keys?: string[];
  matchedKeys?: string[];
  note: string | null;
  activity?: string | null;
  mode?: string;
  state?: string;
  source?: string;
  ageSeconds: number;
  online: boolean;
}>): string[] {
  if (!activePeers || activePeers.length === 0) return [];
  return [
    "",
    `## Active Peers (${activePeers.length})`,
    ...activePeers.map((p) => {
      const handle = `#${p.sessionId.replace(/^ps_/, "").slice(0, 4)}`;
      const clientPart = p.clientHint
        ? `${p.actorKind}, ${p.clientHint} ${handle}`
        : `${p.actorKind} ${handle}`;
      const who = `${p.actorId} (${clientPart})`;
      const status =
        p.state === "turn_ended"
          ? `turn-ended ${formatRelativeAge(p.ageSeconds)}`
          : p.state === "silent"
            ? `silent ${formatRelativeAge(p.ageSeconds)}`
            : p.online
              ? p.mode === "working"
                ? "working"
                : "online"
              : `active ${formatRelativeAge(p.ageSeconds)}`;
      const extraFocus = p.focus.filter((f) => f && f !== p.realmPath);
      const keysLabel =
        p.matchedKeys && p.matchedKeys.length > 0
          ? `keys: ${p.matchedKeys.join(", ")}`
          : p.keys && p.keys.length > 0
            ? `keys: ${p.keys.slice(0, 3).join(", ")}`
            : "";
      const sourceLabel = p.source ? `source=${p.source}` : "";
      const details = [
        sourceLabel,
        keysLabel,
        p.activity ? p.activity : "",
        !keysLabel && extraFocus.length > 0 ? `focus: ${extraFocus.join(", ")}` : "",
        p.note ? `"${p.note}"` : "",
      ].filter(Boolean);
      return `- ${who} · ${status}${details.length > 0 ? ` · ${details.join(" · ")}` : ""}`;
    }),
  ];
}

const CROSS_REALM_EVIDENCE_MD_BUDGET = 400;
const RELATED_MENTIONS_MD_BUDGET = 500;

function truncateInlineMarkdownLabel(text: string, maxCodePoints: number): string {
  const cleaned = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const cps = Array.from(cleaned);
  if (cps.length <= maxCodePoints) return cleaned;
  return `${cps.slice(0, Math.max(1, maxCodePoints - 1)).join("")}…`;
}

function truncateInlineMarkdownByLength(text: string, maxLen: number): string {
  const cleaned = text.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  if (maxLen <= 0) return "";
  if (maxLen === 1) return "…";
  let out = "";
  for (const cp of cleaned) {
    if (out.length + cp.length + 1 > maxLen) break;
    out += cp;
  }
  return `${out}…`;
}

function buildBoundedCrossRealmLine(
  ev: NonNullable<ObjectCard["crossRealmEvidence"]>[number],
  maxLineLen: number,
  maxRealmLen?: number,
): string {
  const prefix = "- `";
  const middle = `\` (${ev.boundCount}): [${ev.latest.kind}] \`${ev.latest.id}\` `;
  const overhead = prefix.length + middle.length;
  const avail = maxLineLen - overhead;
  if (avail >= 8) {
    const cleanRealm = ev.realmPath.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    const cleanTitle = ev.latest.title.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    const preferredTitleCap = Math.min(14, cleanTitle.length);
    const titleCap = Math.max(
      4,
      Math.min(
        preferredTitleCap,
        Math.max(4, avail - Math.min(cleanRealm.length, maxRealmLen ?? cleanRealm.length, Math.max(8, avail - preferredTitleCap))),
      ),
    );
    const title = truncateInlineMarkdownByLength(cleanTitle, titleCap);
    const realmCap = Math.min(maxRealmLen ?? avail, Math.max(4, avail - title.length));
    const realm = truncateInlineMarkdownByLength(cleanRealm, realmCap);
    const candidate = `${prefix}${realm}${middle}${title}`;
    if (candidate.length <= maxLineLen) {
      return candidate;
    }
  }
  const compact = `- \`${ev.realmPath}\` (${ev.boundCount}): [${ev.latest.kind}] \`${ev.latest.id}\` ${ev.latest.title}`;
  return truncateInlineMarkdownByLength(compact, maxLineLen);
}

function formatCrossRealmEvidenceLines(
  evidence: NonNullable<ObjectCard["crossRealmEvidence"]>,
): string[] {
  if (evidence.length === 0) return [];
  const header = `## 跨识界证据 (${evidence.length})`;
  for (const titleCap of [32, 22, 14]) {
    const candidateLines = [header];
    for (const ev of evidence) {
      const title = truncateInlineMarkdownLabel(ev.latest.title, titleCap);
      candidateLines.push(
        `- \`${ev.realmPath}\` (${ev.boundCount}): [${ev.latest.kind}] \`${ev.latest.id}\` ${title} (${formatDateLabel(ev.latest.occurredAt)})`,
      );
    }
    if (candidateLines.join("\n").length <= CROSS_REALM_EVIDENCE_MD_BUDGET) {
      return candidateLines;
    }
  }
  const lines = [header];
  let usedLen = header.length;
  let rendered = 0;
  for (let i = 0; i < evidence.length; i++) {
    const ev = evidence[i]!;
    const remaining = evidence.length - (i + 1);
    const moreLine = remaining > 0 ? `\n... (+${remaining} realms)` : "";
    const available =
      CROSS_REALM_EVIDENCE_MD_BUDGET - usedLen - 1 - moreLine.length;
    if (rendered === 0) {
      const line = buildBoundedCrossRealmLine(ev, Math.max(1, available));
      lines.push(line);
      usedLen += 1 + line.length;
      rendered += 1;
      continue;
    }
    if (available < 12) {
      lines.push(`... (+${evidence.length - rendered} realms)`);
      break;
    }
    const preferred = buildBoundedCrossRealmLine(ev, available, 64);
    const fullCompact = `- \`${ev.realmPath}\` (${ev.boundCount}): [${ev.latest.kind}] \`${ev.latest.id}\` ${truncateInlineMarkdownLabel(ev.latest.title, 14)}`;
    const line =
      fullCompact.length <= available ? fullCompact : preferred;
    if (usedLen + 1 + line.length + moreLine.length > CROSS_REALM_EVIDENCE_MD_BUDGET) {
      lines.push(`... (+${evidence.length - rendered} realms)`);
      break;
    }
    lines.push(line);
    usedLen += 1 + line.length;
    rendered += 1;
  }
  return lines;
}

function buildBoundedMentionLine(
  item: NonNullable<ObjectCard["relatedMentions"]>["items"][number],
  maxLineLen: number,
  maxRealmLen?: number,
): string {
  const hit = truncateInlineMarkdownByLength(item.matchedForm, 28);
  const prefix = `- [${item.kind}] \`${item.id}\` `;
  const middle = " (";
  const suffix = `, hit:\`${hit}\`)`;
  const overhead = prefix.length + middle.length + suffix.length;
  const avail = maxLineLen - overhead;
  if (avail >= 8) {
    const cleanTitle = item.title.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    const cleanRealm = item.realmPath.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    const preferredTitleCap = Math.min(10, cleanTitle.length);
    const titleCap = Math.max(
      4,
      Math.min(
        preferredTitleCap,
        Math.max(4, avail - Math.min(cleanRealm.length, maxRealmLen ?? cleanRealm.length, Math.max(8, avail - preferredTitleCap))),
      ),
    );
    const title = truncateInlineMarkdownByLength(cleanTitle, titleCap);
    const realmCap = Math.min(maxRealmLen ?? avail, Math.max(4, avail - title.length));
    const realm = truncateInlineMarkdownByLength(cleanRealm, realmCap);
    const candidate = `${prefix}${title}${middle}${realm}${suffix}`;
    if (candidate.length <= maxLineLen) {
      return candidate;
    }
  }
  const compact = `- [${item.kind}] \`${item.id}\` ${item.title} (${item.realmPath}, hit:\`${hit}\`)`;
  return truncateInlineMarkdownByLength(compact, maxLineLen);
}

function formatRelatedMentionsLines(
  sec: NonNullable<ObjectCard["relatedMentions"]>,
): string[] {
  if (sec.items.length === 0) return [];
  const totalLabel =
    sec.approximate && sec.totalCount <= sec.items.length
      ? `${sec.totalCount}+`
      : String(sec.totalCount);
  const header = `## 相关提及 (${sec.items.length}/${totalLabel}，非绑定)`;
  const formatItemLine = (
    item: (typeof sec.items)[number],
    titleCap: number,
    includeBound: boolean,
  ): string => {
    const title = truncateInlineMarkdownLabel(item.title, titleCap);
    const hit = truncateInlineMarkdownLabel(item.matchedForm, 28);
    let boundPart = "";
    if (includeBound && item.boundObjectRefs.length > 0) {
      const first = truncateInlineMarkdownLabel(item.boundObjectRefs[0]!, 28);
      const extra =
        item.boundObjectRefs.length > 1
          ? `+${item.boundObjectRefs.length - 1}`
          : "";
      boundPart = ` · ${first}${extra}`;
    }
    return `- [${item.kind}] \`${item.id}\` ${title} (${item.realmPath}, hit:\`${hit}\`${boundPart})`;
  };
  for (const [titleCap, includeBound] of [
    [28, true],
    [18, true],
    [18, false],
    [10, false],
  ] as const) {
    const candidateLines = [header];
    for (const item of sec.items) {
      candidateLines.push(formatItemLine(item, titleCap, includeBound));
    }
    if (candidateLines.join("\n").length <= RELATED_MENTIONS_MD_BUDGET) {
      return candidateLines;
    }
  }
  const lines = [header];
  let usedLen = header.length;
  let rendered = 0;
  for (let i = 0; i < sec.items.length; i++) {
    const item = sec.items[i]!;
    const remaining = sec.items.length - (i + 1);
    const moreLine = remaining > 0 ? `\n... (+${remaining})` : "";
    const available =
      RELATED_MENTIONS_MD_BUDGET - usedLen - 1 - moreLine.length;
    if (rendered === 0) {
      const line = buildBoundedMentionLine(item, Math.max(1, available));
      lines.push(line);
      usedLen += 1 + line.length;
      rendered += 1;
      continue;
    }
    if (available < 12) {
      lines.push(`... (+${sec.items.length - rendered})`);
      break;
    }
    const fullCompact = formatItemLine(item, 10, false);
    const line =
      fullCompact.length <= available
        ? fullCompact
        : buildBoundedMentionLine(item, available, 64);
    if (usedLen + 1 + line.length + moreLine.length > RELATED_MENTIONS_MD_BUDGET) {
      lines.push(`... (+${sec.items.length - rendered})`);
      break;
    }
    lines.push(line);
    usedLen += 1 + line.length;
    rendered += 1;
  }
  return lines;
}

export function formatShowMarkdown(
  res: ShowResult,
  opts?: GuidanceFormatOptions,
): string {
  if (res.refType === "realm") {
    const base = formatBriefMarkdown(res.brief);
    const peerLines = formatActivePeersBlock(res.activePeers);
    if (peerLines.length === 0) return base;
    return `${base}\n${peerLines.join("\n")}`;
  }
  if (res.refType === "object") {
    const c = res.card;
    const breadcrumb = c.realmPath
      ? `${c.realmPath} › ${c.kind} › ${c.name}`
      : `${c.kind} › ${c.name}`;
    let stateBadge = "";
    if (c.object && isObjectInactive(c.object)) {
      const stateParts: string[] = [];
      if (c.object.stateLabel) stateParts.push(c.object.stateLabel);
      if (c.object.stateSince) stateParts.push(`since ${c.object.stateSince}`);
      if (c.object.stateEvidenceId) {
        stateParts.push(`evidence: ${c.object.stateEvidenceId}`);
      }
      const detail =
        stateParts.length > 0 ? `: ${stateParts.join(", ")}` : "";
      stateBadge = ` [${c.object.state}${detail}]`;
    }
    const withBadge =
      c.withRefs && c.withRefs.length > 0
        ? ` (+with: ${c.withRefs.join(", ")})`
        : "";
    const lines: string[] = [
      ...(res.resolvedFrom
        ? [`解析为 ${res.resolvedAs ?? c.ref}（来自 ${res.resolvedFrom}）`]
        : []),
      `# ${c.kind}:${c.name}   ${breadcrumb}${stateBadge}${withBadge}`,
      ...(c.object?.scope ? [`Scope: ${c.object.scope}`] : []),
    ];

    // Section 2: Rules (untruncated, grouped: 墙 / 本对象及上级 / --with; omit if 0 — V5)
    const objShortDigest = formatShortGuidanceDigest(
      c.applicableGuidance?.digest ?? res.applicableGuidance?.digest,
    );
    const objDigestSuffix = objShortDigest ? ` · digest ${objShortDigest}` : "";
    if (c.rules.length > 0) {
      lines.push("", `## 规矩 (${c.rules.length})${objDigestSuffix}`);
      const wallRules = c.rules.filter((r) => r.scopeSource === "realm");
      const objRules = c.rules.filter((r) => r.scopeSource === "object");
      const withRules = c.rules.filter((r) => r.scopeSource === "with");
      if (wallRules.length > 0) {
        lines.push("### 墙");
        for (const r of wallRules) {
          lines.push(`- [rule] \`${r.id}\` ${r.title} (${r.realmPath})`);
        }
      }
      const emitFullRuleGroup = (label: string, items: typeof c.rules) => {
        if (items.length === 0) return;
        lines.push(`### ${label}`);
        for (const r of items) {
          lines.push(
            `- [rule] \`${r.id}\` **${r.title}** (\`${r.sourceRef}\`) — ${r.body}`,
          );
        }
      };
      emitFullRuleGroup("本对象及上级", objRules);
      emitFullRuleGroup("--with", withRules);
    }

    // Section 2b: Methodologies (trigger titles ONLY — NEVER methodology body on object cards!)
    const objMethodologies = c.methodologies ?? [];
    if (objMethodologies.length > 0) {
      lines.push(
        "",
        `## 方法论 (${objMethodologies.length})`,
        `> ${METHODOLOGY_IMPERATIVE_HINT}。`,
      );
      for (const m of objMethodologies) {
        lines.push(
          `- [rule/methodology] \`${m.id}\` **${m.title}** (\`${m.sourceRef}\`) → \`meru-mind show ${m.id}\``,
        );
      }
    }

    // Section 3: Active Decisions (omit if 0 — V5)
    if (c.activeDecisions.totalCount > 0) {
      lines.push(
        "",
        `## 现行决定 (${c.activeDecisions.items.length}/${c.activeDecisions.totalCount})`,
      );
      for (const d of c.activeDecisions.items) {
        lines.push(
          `- [decision] \`${d.id}\` **${d.title}** (${d.realmPath} @ ${formatDateLabel(d.occurredAt)})${formatAttachmentCountBadge(d.attachmentCount)}`,
        );
      }
      if (c.activeDecisions.totalCount > c.activeDecisions.items.length) {
        const extra = c.activeDecisions.totalCount - c.activeDecisions.items.length;
        lines.push(
          `... (+${extra} more; inspect: \`meru-mind ls ${formatShellSafeObjectRef(c.ref, c.object?.id)} --kind decision\`)`,
        );
      }
    }

    // Section 4: Recent Proposals (unified 30-day window; placed AFTER Active Decisions; omit if both recent & older are 0)
    const objPropSec = c.recentProposals ?? c.pendingDecisions;
    const objPropOlderCount = objPropSec.olderCount ?? 0;
    const objPropWindowDays =
      objPropSec.windowDays ?? RECENT_PROPOSAL_WINDOW_DAYS;
    if (objPropSec.totalCount > 0 || objPropOlderCount > 0) {
      const safePropRef = formatShellSafeObjectRef(c.ref, c.object?.id);
      lines.push(
        "",
        objPropSec.totalCount > 0
          ? `## 近期提议 (${objPropSec.items.length}/${objPropSec.totalCount})`
          : "## 近期提议",
      );
      for (const p of objPropSec.items) {
        lines.push(
          `- [proposal] \`${p.id}\` **${p.title}** (${p.realmPath} @ ${formatDateLabel(p.occurredAt)})${formatAttachmentCountBadge(p.attachmentCount)}`,
        );
      }
      if (objPropSec.totalCount > objPropSec.items.length) {
        const extra = objPropSec.totalCount - objPropSec.items.length;
        lines.push(
          `... (+${extra} more; inspect: \`meru-mind ls ${safePropRef} --kind proposal\`)`,
        );
      }
      if (objPropOlderCount > 0) {
        lines.push(
          `另有 ${objPropOlderCount} 条 ${objPropWindowDays} 天前的提议未被取代 · \`meru-mind ls ${safePropRef} --kind proposal\``,
        );
      }
    }

    // Section 5: Recent Findings (omit if 0 — V5)
    if (c.recentFindings.totalCount > 0) {
      lines.push(
        "",
        `## 近期发现 (${c.recentFindings.items.length}/${c.recentFindings.totalCount})`,
      );
      for (const f of c.recentFindings.items) {
        lines.push(
          `- [finding] \`${f.id}\` **${f.title}** (${f.realmPath} @ ${formatDateLabel(f.occurredAt)})${formatAttachmentCountBadge(f.attachmentCount)}`,
        );
      }
    }

    const citedAlertEntries = c.citedStatusAlerts
      ? Object.entries(c.citedStatusAlerts).filter(([, list]) => list.length > 0)
      : [];
    if (citedAlertEntries.length > 0) {
      lines.push("", "### Cited Status Alerts");
      for (const [citingId, statuses] of citedAlertEntries) {
        const rendered = statuses.map(formatRefStatusDetail).join("; ");
        lines.push(`- \`${citingId}\` cites ${rendered}`);
      }
    }

    // Section 5c: Cross-Realm Live Formal Evidence (omit if 0)
    if (c.crossRealmEvidence && c.crossRealmEvidence.length > 0) {
      lines.push("", ...formatCrossRealmEvidenceLines(c.crossRealmEvidence));
    }

    // Section 5d: Read-Time Derived Related Mentions (non-binding; omit if 0)
    if (c.relatedMentions && c.relatedMentions.items.length > 0) {
      lines.push("", ...formatRelatedMentionsLines(c.relatedMentions));
    }

    // Section 6: Children · Co-occurring (omit if both 0 — V5)
    if (c.children.length > 0 || c.coOccurring.length > 0) {
      lines.push(
        "",
        `## 下级 (${c.children.length}) · 同现 (${c.coOccurring.length})`,
      );
      for (const ch of c.children) {
        const chState = isObjectInactive(ch)
          ? ` [${ch.stateLabel || ch.state}]`
          : "";
        lines.push(`- [child] \`${ch.ref}\` (\`${ch.id}\`)${chState}`);
      }
      for (const co of c.coOccurring) {
        const ruleTag = co.ruleCount > 0 ? `, rules=${co.ruleCount}` : "";
        lines.push(
          `- [co] \`${co.ref}\` (shared=${co.sharedCount}${ruleTag}) · \`${co.tryCommand}\``,
        );
      }
    }

    // Section 7: L3 Narrative Card (`card_object`; omit if none — V5)
    if (c.narrativeCard) {
      const nc = c.narrativeCard;
      lines.push("", "## 简介");
      if (nc.freshness.status === "hard_stale") {
        lines.push(
          `- **状态**: \`hard_stale\` — ${nc.freshness.summaryLine ?? "已过时（需重新 settle）"} (\`${nc.id}\`)`,
        );
      } else {
        const realmTag = c.realmPath ? ` · realm \`${c.realmPath}\`` : "";
        const staleTag = nc.freshness.summaryLine
          ? ` · ${nc.freshness.summaryLine}`
          : "";
        lines.push(
          `_Agent 叙事简介（非规矩，不可作为约束依据）_（\`${nc.id}\`${realmTag}${staleTag}）`,
          "",
          nc.safeNarrativeMd ?? "> _(empty)_",
        );
      }
    } else if (c.cardFreshness?.status === "hard_stale") {
      lines.push(
        "",
        "## 简介",
        `- **状态**: \`hard_stale\` — ${c.cardFreshness.summaryLine ?? "已过时（需重新 settle）"}`,
      );
    }

    const peerLines = formatActivePeersBlock(res.activePeers);
    if (peerLines.length > 0) {
      lines.push(...peerLines);
    }

    // Section 8: Footer (Metadata + Next)
    const metaParts: string[] = [`Kind: \`${c.kind}\``];
    if (c.object) metaParts.push(`ID: \`${c.object.id}\``);
    if (c.realmPath) metaParts.push(`Realm: \`${c.realmPath}\``);
    const rawBreakdown =
      c.counts.raw !== undefined && c.counts.raw > 0
        ? `records=${c.counts.records ?? Math.max(0, c.counts.total - c.counts.raw)}, raw=${c.counts.raw}; `
        : "";
    metaParts.push(
      `Entries: total=${c.counts.total} (${rawBreakdown}object=${c.counts.viaObject}, tag=${c.counts.viaTag}, thing=${c.counts.viaThing})`,
    );
    const safeShellRef = formatShellSafeObjectRef(c.ref, c.object?.id);
    if (c.unfiledMentionsCount && c.unfiledMentionsCount > 0) {
      metaParts.push(
        `未归位提及 ${c.unfiledMentionsCount}${c.unfiledMentionsApproximate ? "+" : ""} (ls ${safeShellRef} --mentions)`,
      );
    }
    metaParts.push(`seq=${c.latestSeq}`);
    lines.push(
      "",
      "---",
      metaParts.join(" · "),
      `Next: \`meru-mind changes --since ${c.latestSeq} --about ${safeShellRef}\` · \`${c.try}\``,
    );
    return lines.join("\n");
  }
  if (res.refType === "file") {
    const f = res.file;
    const w = res.window;
    const isContinuation = w.start > 0 && w.around === undefined;
    const footer = formatShowWindowFooter(res.ref, w);
    if (isContinuation) {
      const lines: string[] = [
        `# ${res.ref} (continuation · chars ${w.start}–${w.end} of ${w.total})`,
        "",
        f.content,
      ];
      if (footer) lines.push("", footer);
      return lines.join("\n");
    }
    const lines: string[] = [
      `# [raw/file] \`${res.ref}\` (v${f.version})`,
      "",
      `- **Realm**: \`${res.realmPath}\` (\`${f.realmId}\`)`,
      `- **Updated**: ${f.updatedAt} by \`${f.updatedBy}\``,
      `- **SHA-256**: \`${f.sha256}\``,
    ];
    if (w.around && w.aroundMatched === false) {
      lines.push(
        "",
        `Note: no match for "${w.around}" in content; showing from start.`,
      );
    }
    lines.push("", f.content);
    if (footer) lines.push("", footer);
    return lines.join("\n");
  }
  if (res.refType === "attachment") {
    const a = res.attachment;
    const w = res.window;
    const isContinuation = w.start > 0 && w.around === undefined;
    const footer = formatShowWindowFooter(res.ref, w);
    if (isContinuation) {
      const lines: string[] = [
        `# ${res.ref} (continuation · chars ${w.start}–${w.end} of ${w.total})`,
        "",
        res.content,
      ];
      if (footer) lines.push("", footer);
      return lines.join("\n");
    }
    const lines: string[] = [
      `# [attachment/${a.channel}] \`${a.id}\` — ${formatMarkdownCodeSpan(a.filename)}`,
      "",
      `- **Entry**: \`${a.entryId}\``,
      `- **Realm**: \`${a.realmPath}\` (\`${a.realmId}\`)`,
      `- **MIME**: \`${a.mime}\` (${a.bytes} bytes, preview: \`${a.previewMode}\`)`,
      `- **SHA-256**: \`${a.sha256}\``,
      `- **Created**: ${a.createdAt} by \`${a.createdBy}\``,
      `- **Download**: \`${res.downloadHint}\``,
    ];
    if (w.around && w.aroundMatched === false) {
      lines.push(
        "",
        `Note: no match for "${w.around}" in caption; showing from start.`,
      );
    }
    if (res.content) {
      lines.push("", "## Caption", "", res.content);
    }
    if (footer) lines.push("", footer);
    return lines.join("\n");
  }

  const w = res.window;
  const isContinuation = w.start > 0 && w.around === undefined;
  const footer = formatShowWindowFooter(res.ref, w);
  const guidanceFooter = formatApplicableGuidanceFooter(
    res.applicableGuidance,
    opts,
  );
  const inactiveSuffix = formatInactiveBadgesMarkdown(res.inactive);
  if (isContinuation) {
    const lines: string[] = [
      `# ${res.ref} (continuation · chars ${w.start}–${w.end} of ${w.total})${inactiveSuffix}`,
    ];
    if (res.content) {
      lines.push("", res.content);
    }
    if (footer) lines.push("", footer);
    if (guidanceFooter) lines.push("", guidanceFooter);
    return lines.join("\n");
  }

  const headerLines = formatEntryHeaderLines(res.entry);
  if (inactiveSuffix && headerLines.length > 0) {
    headerLines[0] = `${headerLines[0]!}${inactiveSuffix}`;
  }
  const sections: string[] = [...headerLines];
  const entryAttachments =
    res.attachments && res.attachments.length > 0
      ? res.attachments
      : res.entry.kind === "record" || res.entry.kind === "seabed"
        ? res.entry.attachments
        : undefined;
  if (entryAttachments && entryAttachments.length > 0) {
    sections.push(...formatAttachmentMarkdownLines(entryAttachments));
  }
  if (w.around && w.aroundMatched === false) {
    sections.push(
      "",
      `Note: no match for "${w.around}" in content; showing from start.`,
    );
  }
  if (res.entry.kind === "record") {
    if (res.content) {
      if (res.content.startsWith("## Payload")) {
        sections.push("", res.content);
      } else {
        sections.push("", "## Body", "", res.content);
      }
    }
  } else if (res.entry.kind === "seabed") {
    sections.push("", "## Content", "", res.content);
  } else if (res.content) {
    sections.push("", res.content);
  }

  if (res.history && res.history.nodes.length > 0) {
    sections.push(
      "",
      `## History (${res.history.nodes.length}, head: \`${res.history.currentHeadId ?? "none"}\`)`,
      ...res.history.nodes.map(
        (n) =>
          `- \`${n.id}\` (${n.status}) ${n.title} @ ${formatDateLabel(n.occurredAt)}${formatAttachmentCountBadge(n.attachmentCount)}`,
      ),
    );
  }
  if (res.context) {
    sections.push("", formatReplayMarkdown(res.context));
  }
  if (footer) {
    sections.push("", footer);
  }
  if (guidanceFooter) {
    sections.push("", guidanceFooter);
  }
  return sections.join("\n");
}

const NON_REPRESENTABLE_SHELL_CHAR_RE =
  /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function hasNonRepresentableShellChar(value: string): boolean {
  return NON_REPRESENTABLE_SHELL_CHAR_RE.test(value);
}

function buildSearchNextPageCommand(
  res: SearchResult,
  nextCursor: string,
): string | null {
  const inArg = res.inSelector ?? res.in;
  const aboutArg = res.aboutSelector ?? res.about;
  const dynamicArgs = [
    inArg,
    aboutArg,
    res.kind,
    res.since,
    res.until,
    res.query,
    nextCursor,
  ];
  for (const arg of dynamicArgs) {
    if (arg !== undefined && hasNonRepresentableShellChar(arg)) {
      return null;
    }
  }
  const parts: string[] = ["meru-mind", "search"];
  if (inArg) {
    parts.push("--in", formatLosslessShellArg(inArg));
  }
  if (aboutArg) {
    parts.push("--about", formatLosslessShellArg(aboutArg));
  }
  if (res.kind) {
    parts.push("--kind", formatLosslessShellArg(res.kind));
  }
  if (res.since) {
    parts.push("--since", formatLosslessShellArg(res.since));
  }
  if (res.until) {
    parts.push("--until", formatLosslessShellArg(res.until));
  }
  if (res.sort === "recent") {
    parts.push("--sort", "recent");
  }
  if (res.history) {
    parts.push("--history");
  }
  if (res.includeDescendantSeabed === true) {
    parts.push("--include-descendant-seabed");
  } else if (res.includeDescendantSeabed === false) {
    parts.push("--include-descendant-seabed=false");
  }
  if (res.limit !== undefined) {
    parts.push("--limit", formatLosslessShellArg(String(res.limit)));
  }
  parts.push("--cursor", formatLosslessShellArg(nextCursor));
  parts.push("--", formatLosslessShellArg(res.query));
  return parts.join(" ");
}

function formatCappedSearchFooter(res: SearchResult, fallbackWalkable: number): string {
  const walkable = res.walkableCount ?? fallbackWalkable;
  if (res.sort === "recent") {
    const lastItem =
      res.items.length > 0 ? res.items[res.items.length - 1] : undefined;
    const lastOccurredAt = lastItem?.occurredAt ?? null;
    const narrowHint = lastOccurredAt
      ? `narrow with --until ${formatShellSafeArg(lastOccurredAt)}, --in, --about, or --kind`
      : "narrow with --in, --about, --kind, or --until <iso>";
    const boundPart =
      res.candidateBound === undefined
        ? "additional unverified candidates may exist beyond the recency scan window"
        : (() => {
            const bound = Math.max(walkable, res.candidateBound);
            const unverified = Math.max(0, bound - walkable);
            return unverified > 0
              ? `up to ${unverified} unverified candidate(s) beyond the recency scan window; candidate bound: ${bound}`
              : `candidate bound: ${bound}; recency scan window reached`;
          })();
    return `Results capped on recency scan window at ${walkable} walkable match(es) (${boundPart}; undated entries may lie beyond the scan cap); ${narrowHint}.`;
  }
  if (res.candidateBound === undefined) {
    return `Results capped at ${walkable} walkable match(es) (additional unverified candidates may exist beyond scan cap); narrow with --in, --about, or --kind.`;
  }
  const bound = Math.max(walkable, res.candidateBound);
  const unverified = Math.max(0, bound - walkable);
  if (unverified > 0) {
    return `Results capped at ${walkable} walkable match(es) (up to ${unverified} unverified candidate(s) beyond scan cap; candidate bound: ${bound}); narrow with --in, --about, or --kind.`;
  }
  return `Results capped at ${walkable} walkable match(es) (candidate bound: ${bound}); narrow with --in, --about, or --kind.`;
}

export function formatSearchMarkdown(
  res: SearchResult,
  opts?: GuidanceFormatOptions,
): string {
  const scopeParts: string[] = [];
  if (res.in) scopeParts.push(`in=\`${res.in}\``);
  if (res.about) scopeParts.push(`about=\`${res.about}\``);
  if (res.sort === "recent") scopeParts.push("sort=recent");
  if (res.interpretedDates && res.interpretedDates.length > 0) {
    scopeParts.push(
      `dates=${res.interpretedDates.map((d) => `\`${d}\``).join(",")}`,
    );
  }
  const scopeSuffix = scopeParts.length > 0 ? ` [${scopeParts.join(", ")}]` : "";
  const lines: string[] = [
    `# Search "${res.query}"${scopeSuffix} (${res.items.length}/${res.totalMatched}, omitted: ${res.omittedCount})`,
    "",
  ];
  const headerCallouts: string[] = [];
  const termParts: string[] = [];
  if (res.matchedTerms && res.matchedTerms.length > 0) {
    const omittedSuffix =
      res.matchedTermsOmittedCount && res.matchedTermsOmittedCount > 0
        ? ` (+${res.matchedTermsOmittedCount} more)`
        : "";
    termParts.push(
      `matched ${res.matchedTerms.map((t) => `${formatMarkdownCodeSpan(t.term)} (${t.atLeast ? "≥" : ""}${t.docCount})`).join(", ")}${omittedSuffix}`,
    );
  }
  if (res.absentTerms && res.absentTerms.length > 0) {
    termParts.push(
      `absent in indexed text: ${res.absentTerms.map((t) => formatMarkdownCodeSpan(t)).join(", ")}`,
    );
  }
  if (res.termsTruncated) {
    termParts.push("long CJK query truncated");
  }
  if (termParts.length > 0) {
    headerCallouts.push(`> Terms: ${termParts.join(" · ")}`);
  }
  const resolvedAliases = (res.aliasHints ?? []).filter(
    (h): h is Extract<SearchAliasHint, { ambiguous: false }> => !h.ambiguous,
  );
  const ambiguousAliases = (res.aliasHints ?? []).filter(
    (h): h is Extract<SearchAliasHint, { ambiguous: true }> => h.ambiguous,
  );
  if (resolvedAliases.length > 0) {
    headerCallouts.push(
      `> Alias: ${resolvedAliases.map((h) => `"${h.alias}" → \`${h.objectRef}\` (${h.realmPath})`).join("; ")}`,
    );
  }
  if (ambiguousAliases.length > 0) {
    headerCallouts.push(
      `> Alias ambiguous: ${ambiguousAliases
        .map(
          (h) =>
            `"${h.alias}" matches ${h.candidates.map((c) => `\`${c.objectRef}\` (${c.realmPath})`).join(", ")}`,
        )
        .join("; ")} (not expanded; use exact name or \`--about\`)`,
    );
  }
  const diagParts: string[] = [];
  if (res.fallbackHistoricalCount && res.fallbackHistoricalCount > 0) {
    if (res.items.length === res.fallbackHistoricalCount) {
      diagParts.push(
        `No active matches found — showing ${res.fallbackHistoricalCount} historical/archived fallback lead(s)`,
      );
    } else {
      diagParts.push(
        `Appended ${res.fallbackHistoricalCount} historical/archived fallback lead(s)`,
      );
    }
  }
  if (
    res.sort === "recent" &&
    res.filteredWeakCount &&
    res.filteredWeakCount > 0
  ) {
    if (res.items.length === 0) {
      diagParts.push(
        `0 recent matches (${res.filteredWeakCount} partial match(es) filtered out by --sort recent; re-run without --sort recent to inspect)`,
      );
    } else {
      diagParts.push(
        `${res.filteredWeakCount} partial match(es) excluded by --sort recent`,
      );
    }
  }
  if (res.resultsCapped) {
    diagParts.push("Scan cap reached (results may be incomplete)");
  }
  if (diagParts.length > 0) {
    headerCallouts.push(`> **Notice**: ${diagParts.join(" · ")}`);
  }
  if (headerCallouts.length > 0) {
    lines.push(...headerCallouts, "");
  }
  if (res.scopeSummary && res.items.length > 0) {
    const summaryParts = res.scopeSummary.objects
      .slice(0, 5)
      .map((o) => `\`${o.ref}\`×${o.count}`);
    if (res.scopeSummary.unfiledCount > 0) {
      summaryParts.push(`unfiled×${res.scopeSummary.unfiledCount}`);
    }
    if (summaryParts.length > 0) {
      lines.push(
        `Scope: hits span ${summaryParts.join(", ")} — no single hit is universal; narrow with --about <ref>`,
        "",
      );
    }
  }
  let anyTruncated = false;
  if (res.items.length === 0) {
    lines.push(
      res.totalMatched > 0
        ? "_(no more results at this cursor)_"
        : res.resultsCapped
          ? "_(no verified matches within scan cap)_"
          : "_(no matches)_",
    );
    if (res.message) {
      lines.push("", res.message);
    }
    if (res.resultsCapped && !res.nextCursor) {
      lines.push("", formatCappedSearchFooter(res, 0));
    }
  } else {
    for (let idx = 0; idx < res.items.length; idx += 1) {
      const item = res.items[idx]!;
      const cls: BehaviorClass =
        item.behaviorClass ??
        (item.sourceType === "seabed"
          ? "raw"
          : isRuleAsset(item)
            ? "rule"
            : "conclusion");
      const badge = formatBehaviorBadge(cls, item.kind, item.extKind);
      const headHint = item.orphanSuperseded
        ? " (orphan superseded)"
        : item.currentHeadId !== undefined
          ? ` -> head:\`${item.currentHeadId ?? "none"}\``
          : "";
      const sameAsQueryRealm =
        Boolean(res.in) &&
        Boolean(item.realmPath) &&
        item.realmPath === res.in;
      const realmLabel =
        item.realmPath && !sameAsQueryRealm
          ? ` in \`${item.realmPath}\`${item.realmArchived ? " [archived]" : ""}`
          : item.realmArchived
            ? " [archived]"
            : "";
      let objectLabel = "";
      if (item.objectRefs && item.objectRefs.length > 0) {
        const shown = item.objectRefs
          .slice(0, 2)
          .map((o) => `\`${o.ref}\``)
          .join(", ");
        const extra =
          item.objectRefs.length > 2 ? ` +${item.objectRefs.length - 2}` : "";
        objectLabel = ` about ${shown}${extra}`;
      } else if (isUnfiledSearchHit(item)) {
        objectLabel = " [unfiled]";
      }
      const includeSnippet = idx < 5;
      const truncBadge =
        includeSnippet && item.truncated
          ? ` [${item.shownChars}/${item.contentChars} chars]`
          : "";
      if (includeSnippet && item.truncated) {
        anyTruncated = true;
      }
      const attBadge = formatAttachmentCountBadge(item.attachmentCount);
      const inactiveSuffix = formatInactiveBadgesMarkdown(item.inactive);
      const isMeth =
        isRuleGuidanceKindMethodology(item.guidanceKind) ||
        isMethodologyRule({ kind: item.kind, extKind: item.extKind ?? null });
      const snippetPart = includeSnippet
        ? item.snippet
          ? ` — ${item.snippet}`
          : isMeth
            ? ` → \`meru-mind show ${item.id}\``
            : ""
        : "";
      const historicalFallbackPrefix =
        !res.history &&
        (item.status === "archived" ||
          item.status === "retired" ||
          item.status === "superseded")
          ? `[${item.status}] `
          : "";
      const showStatusInMeta = item.status !== "active" || Boolean(headHint);
      const metaParens = showStatusInMeta
        ? `${item.status}${headHint}, @ ${formatDateLabel(item.occurredAt)}`
        : `@ ${formatDateLabel(item.occurredAt)}`;
      lines.push(
        `${idx + 1}. ${historicalFallbackPrefix}${badge} \`${item.id}\` **${item.title}**${realmLabel}${objectLabel} (${metaParens})${snippetPart}${truncBadge}${attBadge}${inactiveSuffix}`,
      );
      const matchedAttLine = formatMatchedAttachmentsLine(
        item.matchedAttachments,
      );
      if (matchedAttLine) {
        lines.push(matchedAttLine);
      }
    }
    let emittedNextCodeFence = false;
    if (res.omittedCount > 0 && res.nextCursor) {
      const nextCmd = buildSearchNextPageCommand(res, res.nextCursor);
      if (nextCmd === null) {
        lines.push(
          `... and ${res.omittedCount} more (next cursor: \`${res.nextCursor}\`; CLI replay unavailable for NUL or lone-surrogate input; pass cursor via API/MCP; inspect: \`meru-mind show <id>\`)`,
        );
      } else {
        lines.push(
          `... and ${res.omittedCount} more (next page below; inspect: \`meru-mind show <id>\`)`,
          "",
          formatSafeMarkdownCodeFence(nextCmd, "sh"),
        );
        emittedNextCodeFence = true;
      }
    }
    if (res.resultsCapped) {
      if (emittedNextCodeFence) {
        lines.push("");
        emittedNextCodeFence = false;
      }
      lines.push(formatCappedSearchFooter(res, res.items.length));
    }
    if (anyTruncated) {
      if (emittedNextCodeFence) {
        lines.push("");
        emittedNextCodeFence = false;
      }
      lines.push(
        `Hits marked [shown/total chars] are excerpts. Inspect full entry: meru-mind show <id> --around "<query>"`,
      );
    }
  }
  const searchGuidanceFooter = formatApplicableGuidanceFooter(
    res.applicableGuidance,
    opts,
  );
  if (searchGuidanceFooter) {
    lines.push("", searchGuidanceFooter);
  }
  return lines.join("\n");
}

function formatGrepMatchLocation(m: GrepMatchLine): string {
  if (m.source === "title") return "title";
  if (m.source === "applies_when") return "applies_when";
  if (m.source === "attachment") {
    const idPart = m.attachmentId ?? "att";
    const namePart = m.filename ? ` (${m.filename})` : "";
    if (m.attachmentPart === "filename") {
      return `att:${idPart}${namePart} filename`;
    }
    if (m.attachmentPart === "caption") {
      return `att:${idPart}${namePart} caption L${m.line}`;
    }
    return `att:${idPart}${namePart} L${m.line}`;
  }
  return `L${m.line}`;
}

function buildGrepNextPageCommand(
  res: GrepResult,
  nextCursor: string,
): string | null {
  const inArg = res.inSelector ?? res.in;
  const aboutArg = res.aboutSelector ?? res.about;
  const dynamicArgs = [
    inArg,
    aboutArg,
    res.kind,
    res.since,
    res.until,
    res.pattern,
    nextCursor,
  ];
  for (const arg of dynamicArgs) {
    if (arg !== undefined && hasNonRepresentableShellChar(arg)) {
      return null;
    }
  }
  const parts: string[] = ["meru-mind", "grep"];
  if (inArg) {
    parts.push("--in", formatLosslessShellArg(inArg));
  }
  if (aboutArg) {
    parts.push("--about", formatLosslessShellArg(aboutArg));
  }
  if (res.kind) {
    parts.push("--kind", formatLosslessShellArg(res.kind));
  }
  if (res.since) {
    parts.push("--since", formatLosslessShellArg(res.since));
  }
  if (res.until) {
    parts.push("--until", formatLosslessShellArg(res.until));
  }
  if (res.sort === "recent") {
    parts.push("--sort", "recent");
  }
  if (res.literal) {
    parts.push("--literal");
  }
  if (res.caseSensitive) {
    parts.push("--case-sensitive");
  }
  if (res.context > 0) {
    parts.push("-C", String(res.context));
  }
  if (res.history) {
    parts.push("--history");
  }
  if (res.includeDescendantSeabed === true) {
    parts.push("--include-descendant-seabed");
  } else if (res.includeDescendantSeabed === false) {
    parts.push("--include-descendant-seabed=false");
  }
  if (res.limit !== undefined) {
    parts.push("--limit", formatLosslessShellArg(String(res.limit)));
  }
  parts.push("--cursor", formatLosslessShellArg(nextCursor));
  parts.push("--", formatLosslessShellArg(res.pattern));
  return parts.join(" ");
}

export function formatGrepMarkdown(
  res: GrepResult,
  opts?: GuidanceFormatOptions,
): string {
  const scopeParts: string[] = [];
  if (res.in) scopeParts.push(`in=\`${res.in}\``);
  if (res.about) scopeParts.push(`about=\`${res.about}\``);
  if (res.sort === "recent") scopeParts.push("sort=recent");
  scopeParts.push(
    res.dialect === "fixed-v1" || res.literal ? "fixed" : "regex",
  );
  if (res.caseSensitive) scopeParts.push("case-sensitive");
  const scopeSuffix = scopeParts.length > 0 ? ` [${scopeParts.join(", ")}]` : "";

  const kindEntries = Object.entries(res.countsByKind ?? {})
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const kindSummary =
    kindEntries.length > 0
      ? `; ${kindEntries.map(([k, c]) => `${k}=${c}`).join(", ")}`
      : "";

  const incompleteReason = res.scanComplete
    ? null
    : (res.scanIncompleteReason ?? "cap");
  const totalLabel = res.scanComplete
    ? String(res.totalMatched)
    : `at least ${res.totalMatched}`;
  const scanLabel = res.scanComplete
    ? "complete"
    : incompleteReason === "malformed_payload"
      ? "incomplete: malformed payload JSON"
      : incompleteReason === "cap_and_malformed_payload"
        ? "incomplete: scan cap & malformed payload JSON"
        : "scan cap reached";

  const lines: string[] = [
    `# Grep "${res.pattern}"${scopeSuffix} (${res.items.length}/${totalLabel}${kindSummary}, ${res.scannedEntries} scanned, ${scanLabel})`,
    "",
  ];

  const notices: string[] = [];
  const scopeNoticeParts: string[] = [];
  if (res.message) {
    scopeNoticeParts.push(res.message);
  }
  if (
    res.attachmentCoverage &&
    (!res.message || !/attachment|extracted-text-only/i.test(res.message))
  ) {
    scopeNoticeParts.push(
      `Attachments: ${res.attachmentCoverage} (indexed text only; unindexed/binary attachments not scanned).`,
    );
  }
  if (scopeNoticeParts.length > 0) {
    notices.push(`> **Scope**: ${scopeNoticeParts.join(" ")}`);
  }
  if (res.aliasHints && res.aliasHints.length > 0) {
    const resolvedGrepAliases = res.aliasHints.filter(
      (h): h is Extract<SearchAliasHint, { ambiguous: false }> => !h.ambiguous,
    );
    const ambiguousGrepAliases = res.aliasHints.filter(
      (h): h is Extract<SearchAliasHint, { ambiguous: true }> => h.ambiguous,
    );
    if (resolvedGrepAliases.length > 0) {
      const summaryParts: string[] = [];
      const grepTerms: string[] = [];
      const seenLower = new Set<string>();
      const pushTerm = (raw: string) => {
        const clean = raw.trim();
        if (!clean) return;
        const low = clean.toLowerCase();
        if (seenLower.has(low)) return;
        seenLower.add(low);
        grepTerms.push(escapeRegexLiteral(clean));
      };
      for (const h of resolvedGrepAliases) {
        const aliasDisplay = Array.from(
          new Set([...h.otherAliases, h.alias].filter(Boolean)),
        );
        const aliasParen =
          aliasDisplay.length > 0
            ? ` (aliases: ${aliasDisplay.join(", ")})`
            : "";
        summaryParts.push(`"${h.alias}" → \`${h.objectRef}\`${aliasParen}`);
        pushTerm(h.alias);
        pushTerm(h.canonicalName);
        for (const other of h.otherAliases) {
          pushTerm(other);
        }
      }
      const tryPart =
        grepTerms.length > 0
          ? ` — try \`meru-mind grep ${formatShellSafeArg(grepTerms.join("|"))}\` or \`meru-mind search\`.`
          : " — try `meru-mind search`.";
      notices.push(
        `> Alias tip: ${summaryParts.join("; ")}; grep does not auto-expand aliases${tryPart}`,
      );
    }
    if (ambiguousGrepAliases.length > 0) {
      const ambigParts = ambiguousGrepAliases.map(
        (h) =>
          `"${h.alias}" matches ${h.candidates.map((c) => `\`${c.objectRef}\` (${c.realmPath})`).join(", ")}`,
      );
      notices.push(
        `> Alias tip (ambiguous): ${ambigParts.join("; ")}; grep does not auto-expand aliases.`,
      );
    }
  }
  if (!res.scanComplete) {
    if (incompleteReason === "malformed_payload") {
      notices.push(
        "> **Notice**: Scan incomplete because one or more records had malformed stored payload JSON; inspect storage or run meru-mind admin doctor.",
      );
    } else if (incompleteReason === "cap_and_malformed_payload") {
      notices.push(
        "> **Notice**: Scan incomplete because the scan cap was reached and one or more records had malformed stored payload JSON; narrow with --in, --about, or --kind and inspect storage.",
      );
    } else {
      notices.push(
        "> **Notice**: Scan cap reached before scanning all visible entries; results and ranking may be incomplete — narrow with --in, --about, or --kind.",
      );
    }
  }
  if (notices.length > 0) {
    lines.push(...notices, "");
  }

  if (res.items.length === 0) {
    lines.push(
      res.totalMatched > 0
        ? "_(no more results at this cursor)_"
        : !res.scanComplete
          ? incompleteReason === "malformed_payload"
            ? "_(no matches; scan incomplete due to malformed stored payload JSON)_"
            : incompleteReason === "cap_and_malformed_payload"
              ? "_(no matches; scan incomplete due to scan cap and malformed stored payload JSON)_"
              : "_(no matches within scan cap)_"
          : "_(no matches)_",
    );
  } else {
    for (const item of res.items) {
      const badge = formatBehaviorBadge(
        item.behaviorClass,
        item.kind,
        item.extKind,
      );
      const archivedSuffix = item.realmArchived ? " [archived]" : "";
      const dateLabel = formatDateLabel(item.occurredAt);
      lines.push(
        `- ${badge} \`${item.id}\` **${item.title}** in \`${item.realmPath}\`${archivedSuffix} (${item.status}, @ ${dateLabel}) [${item.matchedPatterns.length}/${res.patterns.length}: ${item.matchedPatterns.join(", ")}]`,
      );
      for (const m of item.lines) {
        if (m.contextBefore && m.contextBefore.length > 0) {
          const baseLine = m.line - m.contextBefore.length;
          for (let idx = 0; idx < m.contextBefore.length; idx += 1) {
            const ctxLineNo = baseLine + idx;
            const prefix =
              (m.source === "body" || m.source === "attachment") &&
              ctxLineNo > 0
                ? `L${ctxLineNo}: `
                : "";
            lines.push(`    ${prefix}${m.contextBefore[idx]!}`);
          }
        }
        lines.push(`  - ${formatGrepMatchLocation(m)}: ${m.text}`);
        if (m.contextAfter && m.contextAfter.length > 0) {
          for (let idx = 0; idx < m.contextAfter.length; idx += 1) {
            const ctxLineNo = m.line + 1 + idx;
            const prefix =
              m.source === "body" || m.source === "attachment"
                ? `L${ctxLineNo}: `
                : "";
            lines.push(`    ${prefix}${m.contextAfter[idx]!}`);
          }
        }
      }
      if (item.totalMatchLines > item.lines.length) {
        lines.push(
          `  - _(+${item.totalMatchLines - item.lines.length} more matching line(s); inspect: \`meru-mind show ${item.id}\`)_`,
        );
      }
    }

    if (res.omittedCount > 0 && res.nextCursor) {
      const nextCmd = buildGrepNextPageCommand(res, res.nextCursor);
      if (nextCmd === null) {
        lines.push(
          `... and ${res.omittedCount} more (next cursor: \`${res.nextCursor}\`; CLI replay unavailable for NUL or lone-surrogate input; pass cursor via API/MCP; inspect: \`meru-mind show <id>\`)`,
        );
      } else {
        lines.push(
          `... and ${res.omittedCount} more (next page below; inspect: \`meru-mind show <id>\`)`,
          "",
          formatSafeMarkdownCodeFence(nextCmd, "sh"),
        );
      }
    }
  }

  const grepGuidanceFooter = formatApplicableGuidanceFooter(
    res.applicableGuidance,
    opts,
  );
  if (grepGuidanceFooter) {
    lines.push("", grepGuidanceFooter);
  }
  return lines.join("\n");
}

export function formatImportDryRunMarkdown(res: ImportDryRunResult): string {
  const statusLabel = res.valid
    ? "READY"
    : [
        res.unresolvedRealms.length > 0 ? "UNRESOLVED REALMS" : "",
        res.oversizedFiles.length > 0 ? "OVERSIZED FILES" : "",
      ]
        .filter(Boolean)
        .join(" + ");
  const lines: string[] = [
    `# Import Dry Run (${res.sourceType.toUpperCase()}) — ${statusLabel}`,
    "",
    `- **Total items**: ${res.totalItems}`,
    `- **Planned default realm**: \`${res.plannedDefaultRealm}\` (${res.defaultRealmCount} fallback item(s))`,
    `- **Undated**: ${res.undatedCount} | **Skipped secret**: ${res.skippedSecret} | **Skipped redacted**: ${res.skippedRedacted}`,
    "",
    "## Planned Realm Distribution",
  ];
  const distEntries = Object.entries(res.realmDistribution).sort(
    (a, b) => b[1] - a[1],
  );
  if (distEntries.length === 0) {
    lines.push("_(none)_");
  } else {
    for (const [realmPath, count] of distEntries) {
      lines.push(`- \`${realmPath}\`: ${count}`);
    }
  }
  const unmatchedEntries = Object.entries(res.unmatchedRealmValues).sort(
    (a, b) => b[1] - a[1],
  );
  if (unmatchedEntries.length > 0) {
    lines.push("", "## Unmatched Raw Realm Field Values");
    for (const [val, count] of unmatchedEntries) {
      lines.push(`- \`${val}\`: ${count}`);
    }
  }
  if (res.unresolvedRealms.length > 0) {
    lines.push("", "## Unresolved Realm Targets (Fix Before Importing)");
    for (const u of res.unresolvedRealms) {
      lines.push(
        `- raw \`${u.rawValue}\` -> \`${u.targetRef}\` (${u.count} item(s))`,
      );
    }
  }
  if (res.oversizedFiles.length > 0) {
    lines.push("", "## Oversized Files (Exceed Import Size Limit)");
    for (const f of res.oversizedFiles) {
      const mb = (f.sizeBytes / 1_048_576).toFixed(2);
      const limMb = (f.limitBytes / 1_048_576).toFixed(2);
      lines.push(`- \`${f.path}\` (${mb} MB > ${limMb} MB limit)`);
    }
  }
  return lines.join("\n");
}

export function formatExportMdMarkdown(res: ExportMdResult): string {
  const lines: string[] = [
    `# One-Way Markdown Export${res.dryRun ? " (Dry Run)" : ""}`,
    "",
    `- **Org**: ${res.orgName} (\`${res.orgId}\`)`,
    `- **Output Dir**: \`${res.outDir}\``,
    `- **Exported**: ${res.exportedCount} active record(s)`,
    `- **Skipped**: secret=${res.skippedSecret}, confidential=${res.skippedConfidential}, redacted=${res.skippedRedacted}`,
  ];
  if (res.manifestPath) {
    lines.push(`- **Manifest**: \`${res.manifestPath}\``);
  }
  lines.push(
    "",
    "> One-way projection only: do not edit exported files expecting sync back into SQLite. If committed to Git, `redact` cannot purge historical Git commits.",
  );
  return lines.join("\n");
}

export function formatDoctorMarkdown(report: DoctorReport): string {
  const status = report.healthy ? "HEALTHY" : "NEEDS ATTENTION";
  const lines: string[] = [
    `# Meru Mind Realm Doctor — ${status}`,
    "",
    `- **Org**: ${report.orgName} (\`${report.orgId}\`, policy: \`${report.orgPolicy}\`)`,
    `- **Visible active realms**: ${report.summary.visibleActiveRealms} | **Conclusions**: ${report.summary.totalDirectConclusions} | **Rules**: ${report.summary.totalDirectRules}`,
    `- **Findings**: ${report.summary.warnCount} warn, ${report.summary.infoCount} info`,
  ];
  if (report.governanceInventory && report.governanceInventory.length > 0) {
    lines.push(
      "",
      "## Governance Inventory",
      "",
      "| 范围 | 自有墙 | 继承墙 | 去重生效 | 标题字数 | 方法论 | 过期提案 |",
      "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const row of report.governanceInventory) {
      const inv = row.inventory;
      const warnTag = inv.overBudget ? " (!)" : "";
      lines.push(
        `| \`${row.realmPath}\`${warnTag} | ${inv.ownBindingCount}/${inv.ownLimit} | ${inv.inheritedBindingCount} | ${inv.bindingCount} | ${inv.titleCodePoints}/${inv.titleLimit} | ${inv.methodologyCount} | ${inv.staleProposalsCount} |`,
      );
    }
  }
  if (report.sensing) {
    const s = report.sensing;
    if (s.decisionStaleCitations.length > 0) {
      lines.push(
        "",
        `## Decision Stale Citations (${s.decisionStaleCitations.length})`,
      );
      for (const item of s.decisionStaleCitations.slice(0, 20)) {
        lines.push(
          `- \`${item.decisionId}\` (${item.realmPath}: ${item.decisionTitle}) cites \`${item.citedId}\` (\`${item.citedStatus}\`)`,
        );
      }
    }
    if (s.decisionOnInactiveObject.length > 0) {
      lines.push(
        "",
        `## Decisions on Inactive Objects (${s.decisionOnInactiveObject.length})`,
      );
      for (const item of s.decisionOnInactiveObject.slice(0, 20)) {
        lines.push(
          `- \`${item.decisionId}\` (${item.realmPath}: ${item.decisionTitle}) -> ${item.inactiveObjectRefs.map((ref) => `\`${ref}\``).join(", ")}`,
        );
      }
    }
    if (s.decisionMissingAppliesWhen.length > 0) {
      const totalMissing = s.decisionMissingAppliesWhen.reduce(
        (acc, r) => acc + r.totalCount,
        0,
      );
      lines.push("", `## Decisions Missing Applies-When (${totalMissing})`);
      for (const row of s.decisionMissingAppliesWhen) {
        const topLabel = row.topDecisions
          .map((d) => `\`${d.id}\` (refs:${d.refCount})`)
          .join(", ");
        lines.push(
          `- \`${row.realmPath}\`: ${row.totalCount} missing — top referenced: ${topLabel}`,
        );
      }
    }
    if (
      s.partialSupersedeSuspects &&
      s.partialSupersedeSuspects.totalCount > 0
    ) {
      const ps = s.partialSupersedeSuspects;
      lines.push("", `## Partial Supersede Suspects (${ps.totalCount})`);
      for (const item of ps.items.slice(0, 20)) {
        lines.push(
          `- \`${item.successorId}\` superseded \`${item.supersededId}\` (${item.realmPath}); unlinked active \`${item.suspectId}\`: ${item.suspectTitle} (Δ${item.deltaMinutes}m)`,
        );
      }
      if (ps.totalCount > ps.items.length) {
        lines.push(`- ... and ${ps.totalCount - ps.items.length} more`);
      }
    }
    const gaps = s.indexCoverageGaps;
    lines.push(
      "",
      "## Index Coverage",
      `- **Attachments missing body_text (.md/.txt)**: ${gaps.attachmentsMissingBodyText}`,
      `- **Active records missing FTS**: ${gaps.recordsMissingFts}`,
      `- **Vector index**: ${gaps.vectorIndexed}/${gaps.vectorEligible} indexed, ${gaps.vectorPending} pending, ${gaps.vectorUnindexed} unindexed (embedder configured: ${gaps.embedderConfigured})`,
    );
    if (s.backupFreshness) {
      const bf = s.backupFreshness;
      lines.push(
        "",
        "## Backup Freshness",
        `- **Last Backup**: ${bf.lastBackupAt ? `${bf.lastBackupAt} (${bf.lastBackupAgeHours}h ago)` : "never"} [${bf.backupStale ? "STALE" : "OK"}]`,
        `- **Last Restore Verify**: ${bf.lastRestoreVerifiedAt ? `${bf.lastRestoreVerifiedAt} (${bf.lastRestoreVerifiedAgeDays}d ago)` : "never"} [${bf.restoreVerifyStale ? "STALE" : "OK"}]`,
      );
    }
  }
  if (report.findings.length === 0) {
    lines.push("", "No hygiene issues detected in visible scope.");
    return lines.join("\n");
  }
  lines.push("");
  for (const f of report.findings) {
    const tag = f.severity === "warn" ? "[WARN]" : "[INFO]";
    lines.push(`- ${tag} \`${f.code}\` (\`${f.realmPath}\`): ${f.summary}`);
    lines.push(`  - Next: \`${f.try}\``);
  }
  return lines.join("\n");
}

function formatSafeMarkdownCodeFence(text: string, info = "text"): string {
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) maxRun = m[0].length;
  }
  const fence = "`".repeat(Math.max(3, maxRun + 1));
  return `${fence}${info}\n${text}\n${fence}`;
}

export function formatRuleApproveMarkdown(res: ApproveRuleResult): string {
  if (res.preview) {
    const lines: string[] = [
      `# Rule Approval Preview — \`${res.proposalId}\``,
      "",
      `- **Review SHA**: \`${res.reviewSha}\``,
      `- **Proposal Realm**: \`${res.proposalRealmPath}\` -> **Target Realm**: \`${res.targetRealmPath}\``,
      `- **Subtype**: \`${res.subtype}\` | **Sensitivity**: \`${res.sensitivity}\`${res.reclassify ? " | **Reclassify**: `true`" : ""}`,
      `- **Scope**: ${res.isRealmWall ? "Realm Wall (unbound — applies across realm & descendants)" : `Scoped (${[...res.bindings.objectRefs, ...res.bindings.resourceTags, ...(res.bindings.thingId ? [res.bindings.thingId] : [])].join(", ") || "bound"})`}`,
      `- **Title**: ${res.title}`,
    ];
    if (res.supersedes.length > 0) {
      lines.push(
        `- **Supersedes**: ${res.supersedes.map((s) => `\`${s.id}\` (${s.subtype}: ${s.title})`).join(", ")}`,
      );
    }
    if (res.reviewedAttachments.length > 0) {
      lines.push(
        `- **Reviewed Attachments** (stay on proposal, NOT copied): ${res.reviewedAttachments.map((a) => `\`${a.id}\` (${a.filename})`).join(", ")}`,
      );
    }
    if (res.ruleBudget) {
      const rootPart =
        res.ruleBudget.rootUnboundOwn !== undefined
          ? `, rootUnboundOwn=${res.ruleBudget.rootUnboundOwn}`
          : "";
      lines.push(
        `- **Rule Budget (projected)**: own=${res.ruleBudget.own}/${res.ruleBudget.ownLimit}, effective=${res.ruleBudget.effective}${rootPart}`,
      );
    }
    if (res.budgetWarnings && res.budgetWarnings.length > 0) {
      lines.push("", "## Budget Warnings");
      for (const w of res.budgetWarnings) {
        lines.push(`- [WARN] ${w}`);
      }
    }
    lines.push(
      "",
      "## Verdict Note",
      "",
      formatSafeMarkdownCodeFence(res.verdictBody, "text"),
      "",
      "## Body",
      "",
      formatSafeMarkdownCodeFence(res.body, "markdown"),
      "",
      "## Confirm Command",
      "",
      formatSafeMarkdownCodeFence(res.confirmCommand, "sh"),
    );
    if (res.authHint) {
      lines.push("", `> Note: ${res.authHint}`);
    }
    return lines.join("\n");
  }

  const lines: string[] = [
    `# Rule Approved${res.replayed ? " (Idempotent Replay)" : ""}`,
    "",
    `- **Proposal**: \`${res.proposalId}\` (closed by \`${res.closureId}\`)`,
    `- **Rule**: \`${res.ruleId}\` (\`${res.rule.title}\`)`,
    `- **Review SHA**: \`${res.reviewSha}\``,
  ];
  if (res.ruleBudget) {
    const rootPart =
      res.ruleBudget.rootUnboundOwn !== undefined
        ? `, rootUnboundOwn=${res.ruleBudget.rootUnboundOwn}`
        : "";
    lines.push(
      `- **Rule Budget**: own=${res.ruleBudget.own}/${res.ruleBudget.ownLimit}, effective=${res.ruleBudget.effective}${rootPart}`,
    );
  }
  if (typeof res.closure.payload.body === "string" && res.closure.payload.body) {
    lines.push(
      "",
      "## Verdict Note",
      "",
      formatSafeMarkdownCodeFence(res.closure.payload.body, "text"),
    );
  }
  if (res.budgetWarnings && res.budgetWarnings.length > 0) {
    lines.push("", "## Budget Warnings");
    for (const w of res.budgetWarnings) {
      lines.push(`- [WARN] ${w}`);
    }
  }
  return lines.join("\n");
}

export function formatRuleRejectMarkdown(res: RejectRuleResult): string {
  const lines: string[] = [
    `# Proposal Rejected${res.replayed ? " (Idempotent Replay)" : ""}`,
    "",
    `- **Proposal**: \`${res.proposalId}\``,
    `- **Closing Verdict**: \`${res.closureId}\``,
  ];
  if (typeof res.closure.payload.reason === "string" && res.closure.payload.reason) {
    lines.push(
      "",
      "## Reason",
      "",
      formatSafeMarkdownCodeFence(res.closure.payload.reason, "text"),
    );
  }
  return lines.join("\n");
}
