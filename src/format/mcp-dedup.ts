import { isDeepStrictEqual } from "node:util";

export interface McpDedupStub {
  id: string;
  title: string;
  kind: string;
}

/**
 * Honest projection type for MCP `mind_show` payloads after duplicate
 * presentation items are collapsed to {@link McpDedupStub} entries.
 */
export type McpDedupShowResult<T = unknown> = T extends {
  refType: "realm" | "object";
}
  ? Record<string, unknown>
  : T;

export const REALM_UPPER_LEDGER_SECTION_ORDER = [
  "activeDecisions",
  "recentFindings",
  "recentProposals",
  "pendingQuestions",
  "activeThings",
] as const;

export const OBJECT_CARD_SECTION_ORDER = [
  "activeDecisions",
  "recentFindings",
  "recentProposals",
  "pendingDecisions",
] as const;

const OBJECT_CARD_CANONICAL_SET: ReadonlySet<string> = new Set(
  OBJECT_CARD_SECTION_ORDER,
);

function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function setOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneWithReplacedField(
  record: Record<string, unknown>,
  field: string,
  value: unknown,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    setOwnProperty(out, key, key === field ? value : record[key]);
  }
  if (!hasOwn(out, field)) {
    setOwnProperty(out, field, value);
  }
  return out;
}

function isCollapsibleItem(
  item: unknown,
): item is Record<string, unknown> & McpDedupStub {
  if (!isPlainRecord(item)) {
    return false;
  }
  if (
    !Object.prototype.propertyIsEnumerable.call(item, "id") ||
    !Object.prototype.propertyIsEnumerable.call(item, "title") ||
    !Object.prototype.propertyIsEnumerable.call(item, "kind")
  ) {
    return false;
  }
  if (
    typeof item.id !== "string" ||
    item.id.length === 0 ||
    typeof item.title !== "string" ||
    typeof item.kind !== "string"
  ) {
    return false;
  }
  // Reserve strict 3-key `{ id, title, kind }` objects exclusively for stubs;
  // every SeaEngine BriefLedgerRecord and ObjectBriefEntrySummary carries >= 10 keys.
  return Object.keys(item).length > 3;
}

function dedupSection(section: unknown, seen: Map<string, unknown>): unknown {
  if (
    !isPlainRecord(section) ||
    !hasOwn(section, "items") ||
    !Array.isArray(section.items)
  ) {
    return section;
  }
  let changed = false;
  const nextItems = section.items.map((item) => {
    if (!isCollapsibleItem(item)) {
      return item;
    }
    if (seen.has(item.id)) {
      if (isDeepStrictEqual(seen.get(item.id), item)) {
        changed = true;
        const stub: McpDedupStub = {
          id: item.id,
          title: item.title,
          kind: item.kind,
        };
        return stub;
      }
      return item;
    }
    seen.set(item.id, item);
    return item;
  });
  if (!changed) {
    return section;
  }
  return cloneWithReplacedField(section, "items", nextItems);
}

function hasOwnDuplicateGuidance(
  parent: Record<string, unknown>,
  topGuidance: unknown,
): boolean {
  if (topGuidance === undefined || !hasOwn(parent, "applicableGuidance")) {
    return false;
  }
  const nestedGuidance = parent.applicableGuidance;
  if (
    (topGuidance !== null &&
      typeof topGuidance === "object" &&
      !isPlainRecord(topGuidance)) ||
    (nestedGuidance !== null &&
      typeof nestedGuidance === "object" &&
      !isPlainRecord(nestedGuidance))
  ) {
    return false;
  }
  return isDeepStrictEqual(nestedGuidance, topGuidance);
}

function deduplicateRealmShowResult(result: Record<string, unknown>): unknown {
  if (!hasOwn(result, "brief") || !isPlainRecord(result.brief)) {
    return result;
  }
  const brief = result.brief;
  const seen = new Map<string, unknown>();
  const topApplicableGuidance = hasOwn(result, "applicableGuidance")
    ? result.applicableGuidance
    : undefined;

  const briefKeys = Object.keys(brief);
  const briefKeySet = new Set(briefKeys);
  const hasUpperLedger = briefKeySet.has("upperLedger");
  const hasRecentConclusions = briefKeySet.has("recentConclusions");

  let projectedUpperLedger: unknown = hasUpperLedger
    ? brief.upperLedger
    : undefined;
  if (hasUpperLedger && isPlainRecord(brief.upperLedger)) {
    const upperLedger = brief.upperLedger;
    const upperKeys = Object.keys(upperLedger);
    const upperKeySet = new Set(upperKeys);
    const emittedUpperKeys = new Set<string>();
    const nextUpperLedger: Record<string, unknown> = {};

    for (const key of REALM_UPPER_LEDGER_SECTION_ORDER) {
      if (upperKeySet.has(key)) {
        setOwnProperty(
          nextUpperLedger,
          key,
          dedupSection(upperLedger[key], seen),
        );
        emittedUpperKeys.add(key);
      }
    }
    for (const key of upperKeys) {
      if (!emittedUpperKeys.has(key)) {
        setOwnProperty(nextUpperLedger, key, upperLedger[key]);
      }
    }
    projectedUpperLedger = nextUpperLedger;
  }

  let projectedRecentConclusions: unknown = hasRecentConclusions
    ? brief.recentConclusions
    : undefined;
  if (hasRecentConclusions && isPlainRecord(brief.recentConclusions)) {
    projectedRecentConclusions = dedupSection(brief.recentConclusions, seen);
  }

  const dropGuidance = hasOwnDuplicateGuidance(brief, topApplicableGuidance);
  const projectedBrief: Record<string, unknown> = {};
  for (const key of briefKeys) {
    if (key === "applicableGuidance" && dropGuidance) {
      continue;
    }
    if (key === "recentConclusions" && hasUpperLedger) {
      // Deferred so upperLedger always precedes recentConclusions in serialized JSON.
      continue;
    }
    if (key === "upperLedger") {
      setOwnProperty(projectedBrief, "upperLedger", projectedUpperLedger);
      if (hasRecentConclusions) {
        setOwnProperty(
          projectedBrief,
          "recentConclusions",
          projectedRecentConclusions,
        );
      }
      continue;
    }
    if (key === "recentConclusions") {
      setOwnProperty(
        projectedBrief,
        "recentConclusions",
        projectedRecentConclusions,
      );
      continue;
    }
    setOwnProperty(projectedBrief, key, brief[key]);
  }

  return cloneWithReplacedField(result, "brief", projectedBrief);
}

function deduplicateObjectShowResult(result: Record<string, unknown>): unknown {
  if (!hasOwn(result, "card") || !isPlainRecord(result.card)) {
    return result;
  }
  const card = result.card;
  const seen = new Map<string, unknown>();
  const topApplicableGuidance = hasOwn(result, "applicableGuidance")
    ? result.applicableGuidance
    : undefined;

  const cardKeys = Object.keys(card);
  const cardKeySet = new Set(cardKeys);
  const dedupedSections = new Map<string, unknown>();
  for (const key of OBJECT_CARD_SECTION_ORDER) {
    if (cardKeySet.has(key)) {
      dedupedSections.set(key, dedupSection(card[key], seen));
    }
  }

  const dropGuidance = hasOwnDuplicateGuidance(card, topApplicableGuidance);
  const projectedCard: Record<string, unknown> = {};
  let emittedCanonical = false;
  for (const key of cardKeys) {
    if (key === "applicableGuidance" && dropGuidance) {
      continue;
    }
    if (OBJECT_CARD_CANONICAL_SET.has(key)) {
      if (!emittedCanonical) {
        for (const canonicalKey of OBJECT_CARD_SECTION_ORDER) {
          if (dedupedSections.has(canonicalKey)) {
            setOwnProperty(
              projectedCard,
              canonicalKey,
              dedupedSections.get(canonicalKey),
            );
          }
        }
        emittedCanonical = true;
      }
      continue;
    }
    setOwnProperty(projectedCard, key, card[key]);
  }

  return cloneWithReplacedField(result, "card", projectedCard);
}

/**
 * Pure, fail-open presentation-layer deduplication for MCP `mind_show`
 * responses. Collapses later deep-strict-equal items within canonical realm brief
 * or object card sections to strict 3-key `{ id, title, kind }` stubs while
 * guaranteeing the first occurrence precedes every stub in serialized JSON order.
 *
 * Domain & lossless round-trip precondition:
 * - Strict 3-key `{ id, title, kind }` objects are reserved as collapsed stubs.
 * - On all `SeaEngine` `ShowResult` payloads — where every `BriefLedgerRecord`
 *   and `ObjectBriefEntrySummary` carries additional required fields beyond
 *   `{ id, title, kind }` (`Object.keys(item).length > 3`), and where any
 *   top-level `applicableGuidance` on a `realm` or `object` response mirrors
 *   the nested `brief.applicableGuidance` / `card.applicableGuidance` — this
 *   transform is strictly injective, lossless (invertible by expanding 3-key
 *   stubs from earlier occurrences and restoring the nested guidance), and
 *   idempotent.
 * - Synthetic inputs that mix a `> 3`-key item and a literal 3-key stub under
 *   the same `id` (or omit nested `applicableGuidance` while setting top-level
 *   `applicableGuidance`) lie outside that injective domain; custom-prototype
 *   envelopes and malformed entries fail open and are preserved untouched.
 */
export function deduplicateMcpShowResult(result: unknown): unknown {
  try {
    if (!isPlainRecord(result) || !hasOwn(result, "refType")) {
      return result;
    }
    if (result.refType === "realm") {
      return deduplicateRealmShowResult(result);
    }
    if (result.refType === "object") {
      return deduplicateObjectShowResult(result);
    }
    return result;
  } catch {
    return result;
  }
}
