export const RULE_SUBTYPE_METHODOLOGY = "methodology" as const;
export type RuleSubtype = typeof RULE_SUBTYPE_METHODOLOGY;
export type RuleGuidanceKind = "binding" | "methodology";

export const BINDING_RULE_TITLE_ADVISORY_CHARS = 64;
export const BINDING_RULE_TITLE_MAX_CHARS = 120;
export const BINDING_RULE_BODY_ADVISORY_CHARS = 400;
export const BINDING_RULE_BODY_MAX_CHARS = 1200;

export const METHODOLOGY_TITLE_ADVISORY_CHARS = 96;
export const METHODOLOGY_TITLE_MAX_CHARS = 160;
export const METHODOLOGY_BODY_ADVISORY_CHARS = 6000;
export const METHODOLOGY_BODY_MAX_CHARS = 8000;

export const ROOT_UNBOUND_RULE_ADVISORY_LIMIT = 4;
export const RULE_REALM_OWN_LIMIT = 7;
export const RULE_EFFECTIVE_BUDGET_LIMIT = 8;
export const RULE_TITLE_CODE_POINTS_LIMIT = 480;
export const MAX_GUIDANCE_BINDING_RULES = 20;

export type RuleKindCarrier = { kind: string } | null | undefined;
export type RuleSubtypeCarrier =
  | { kind: string; extKind: string | null }
  | null
  | undefined;

/** Asset-level ownership/ACL predicate: true for ALL rule assets (binding rules AND methodologies). */
export function isRuleAsset(rec: RuleKindCarrier): boolean {
  return rec?.kind === "rule";
}

/** Enforcement-level predicate: fail-closed (unknown extKind still treated as binding; ONLY explicit "methodology" excluded). Requires caller to supply extKind (exposes incomplete SQL projections at compile time). */
export function isBindingRule(rec: RuleSubtypeCarrier): boolean {
  return isRuleAsset(rec) && rec?.extKind !== RULE_SUBTYPE_METHODOLOGY;
}

/** Methodology subtype predicate: strict dual check (finding + extKind="methodology" MUST return false). */
export function isMethodologyRule(rec: RuleSubtypeCarrier): boolean {
  return isRuleAsset(rec) && rec?.extKind === RULE_SUBTYPE_METHODOLOGY;
}

export function getRuleGuidanceKind(
  rec: RuleSubtypeCarrier,
): RuleGuidanceKind | null {
  if (!isRuleAsset(rec)) return null;
  return isMethodologyRule(rec) ? "methodology" : "binding";
}

export function parseRuleSubtypeValue(
  raw: unknown,
): { ok: true; subtype: RuleSubtype | undefined } | { ok: false; message: string } {
  if (raw === undefined) {
    return { ok: true, subtype: undefined };
  }
  if (typeof raw === "string" && raw === RULE_SUBTYPE_METHODOLOGY) {
    return { ok: true, subtype: RULE_SUBTYPE_METHODOLOGY };
  }
  return {
    ok: false,
    message:
      'Field "subtype" must be "methodology" when provided (omit for a binding rule)',
  };
}

export function ruleSubtypeToExtKind(subtype?: RuleSubtype): string | null {
  return subtype === RULE_SUBTYPE_METHODOLOGY ? RULE_SUBTYPE_METHODOLOGY : null;
}

export function extKindToRuleSubtype(
  extKind: string | null | undefined,
): RuleSubtype | undefined {
  return extKind === RULE_SUBTYPE_METHODOLOGY
    ? RULE_SUBTYPE_METHODOLOGY
    : undefined;
}

export function ruleSubtypeToGuidanceKind(
  subtype?: RuleSubtype,
): RuleGuidanceKind {
  return subtype === RULE_SUBTYPE_METHODOLOGY ? "methodology" : "binding";
}

export function isRuleSubtypeMethodology(
  subtype?: RuleSubtype | null,
): boolean {
  return subtype === RULE_SUBTYPE_METHODOLOGY;
}

export function isRuleGuidanceKindMethodology(
  guidanceKind?: RuleGuidanceKind | null,
): boolean {
  return guidanceKind === RULE_SUBTYPE_METHODOLOGY;
}

/**
 * Checks whether a methodology title follows recognizable trigger morphology:
 * either an explicit trigger arrow (`→` or `->` separating non-empty condition and action)
 * or a conditional prefix (`当...` / `When ...`).
 */
export function isMethodologyTitleTriggerable(rawTitle: string): boolean {
  const title = normalizeRuleText(rawTitle);
  if (!title) return false;
  if (/\S\s*(?:→|->)\s*\S/.test(title)) return true;
  if (/^当\S+/.test(title)) return true;
  if (/^when\s+\S+/i.test(title)) return true;
  return false;
}

export function normalizeRuleText(raw: string): string {
  return raw.trim().replace(/\r\n?/g, "\n");
}

export function countUnicodeCodePoints(str: string): number {
  return Array.from(str).length;
}

interface RequiredMethodologySection {
  label: string;
  pattern: RegExp;
}

const REQUIRED_METHODOLOGY_SECTIONS: readonly RequiredMethodologySection[] = [
  {
    label: "## 何时用 / ## When to use",
    pattern: /^(?:何时用|when\s+to\s+use)(?:\s|$|[:：(（])/i,
  },
  {
    label: "## 步骤 / ## Steps",
    pattern: /^(?:步骤|steps)(?:\s|$|[:：(（])/i,
  },
  {
    label: "## 完成定义 / ## Definition of Done",
    pattern: /^(?:完成定义|definition\s+of\s+done|dod)(?:\s|$|[:：(（])/i,
  },
  {
    label: "## 受控入口 / ## 受控引用 / ## Controlled Entry",
    pattern:
      /^(?:受控入口|受控引用|controlled\s+entr(?:y|ies)|controlled\s+references?)(?:\s|$|[:：(（])/i,
  },
];

function extractLevel2Headings(body: string): string[] {
  const headings: string[] = [];
  const lines = body.split("\n");
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const ch = marker[0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = marker.length;
      } else if (
        ch === fenceChar &&
        marker.length >= fenceLen &&
        new RegExp(`^ {0,3}${ch}{${fenceLen},}\\s*$`).test(line)
      ) {
        inFence = false;
      }
      continue;
    }
    if (inFence) continue;
    const hMatch = /^##[ \t]+(.+?)\s*$/.exec(line);
    if (hMatch) {
      headings.push(hMatch[1]!.trim());
    }
  }
  return headings;
}

export type RuleWriteContentValidationResult =
  | {
      ok: true;
      title: string;
      body: string;
      titleCodePoints: number;
      bodyCodePoints: number;
      warnings: string[];
    }
  | {
      ok: false;
      message: string;
      reason: string;
      tryHint?: string;
    };

export function validateRuleWriteContentPure(params: {
  title: string;
  body: string;
  subtype?: RuleSubtype;
  sensitivity?: string;
}): RuleWriteContentValidationResult {
  if (params.sensitivity === "secret") {
    return {
      ok: false,
      reason: "rule_secret_disallowed",
      message:
        'New rules cannot use sensitivity "secret" (secret entries are excluded from rule delivery)',
      tryHint:
        'Use "--sensitivity internal" or "--sensitivity confidential" instead of "secret"',
    };
  }

  const title = normalizeRuleText(params.title);
  const body = normalizeRuleText(params.body);

  if (!title) {
    return {
      ok: false,
      reason: "rule_title_empty",
      message: "Rule title cannot be empty",
    };
  }
  if (title.includes("\n")) {
    return {
      ok: false,
      reason: "rule_title_multiline",
      message: "Rule title must be a single line (no line breaks)",
    };
  }
  if (!body) {
    return {
      ok: false,
      reason: "rule_body_empty",
      message: "Rule body cannot be empty",
    };
  }

  const titleCodePoints = countUnicodeCodePoints(title);
  const bodyCodePoints = countUnicodeCodePoints(body);
  const warnings: string[] = [];

  if (params.subtype === RULE_SUBTYPE_METHODOLOGY) {
    if (titleCodePoints > METHODOLOGY_TITLE_MAX_CHARS) {
      return {
        ok: false,
        reason: "methodology_title_too_long",
        message: `Methodology title exceeds hard cap of ${METHODOLOGY_TITLE_MAX_CHARS} Unicode code points (got ${titleCodePoints})`,
      };
    }
    if (titleCodePoints > METHODOLOGY_TITLE_ADVISORY_CHARS) {
      warnings.push(
        `Methodology title is ${titleCodePoints} chars (advisory <= ${METHODOLOGY_TITLE_ADVISORY_CHARS}).`,
      );
    }
    if (bodyCodePoints > METHODOLOGY_BODY_MAX_CHARS) {
      return {
        ok: false,
        reason: "methodology_body_too_long",
        message: `Methodology body exceeds hard cap of ${METHODOLOGY_BODY_MAX_CHARS} Unicode code points (got ${bodyCodePoints})`,
      };
    }
    if (bodyCodePoints > METHODOLOGY_BODY_ADVISORY_CHARS) {
      warnings.push(
        `Methodology body is ${bodyCodePoints} chars (advisory <= ${METHODOLOGY_BODY_ADVISORY_CHARS}).`,
      );
    }

    const headings = extractLevel2Headings(body);
    const missing = REQUIRED_METHODOLOGY_SECTIONS.filter(
      (sec) => !headings.some((h) => sec.pattern.test(h)),
    ).map((sec) => sec.label);
    if (missing.length > 0) {
      return {
        ok: false,
        reason: "methodology_missing_sections",
        message: `Methodology body is missing required ## section heading(s): ${missing.join(", ")}`,
        tryHint:
          'Include all 4 headings: "## 何时用" (or "## When to use"), "## 步骤" (or "## Steps"), "## 完成定义" (or "## Definition of Done"), and "## 受控入口" / "## 受控引用" (or "## Controlled Entry" / "## Controlled References")',
      };
    }
  } else {
    if (titleCodePoints > BINDING_RULE_TITLE_MAX_CHARS) {
      return {
        ok: false,
        reason: "binding_rule_title_too_long",
        message: `Binding rule title exceeds hard cap of ${BINDING_RULE_TITLE_MAX_CHARS} Unicode code points (got ${titleCodePoints})`,
      };
    }
    if (titleCodePoints > BINDING_RULE_TITLE_ADVISORY_CHARS) {
      warnings.push(
        `Binding rule title is ${titleCodePoints} chars (advisory <= ${BINDING_RULE_TITLE_ADVISORY_CHARS}).`,
      );
    }
    if (bodyCodePoints > BINDING_RULE_BODY_MAX_CHARS) {
      return {
        ok: false,
        reason: "binding_rule_body_too_long",
        message: `Binding rule body exceeds hard cap of ${BINDING_RULE_BODY_MAX_CHARS} Unicode code points (got ${bodyCodePoints})`,
      };
    }
    if (bodyCodePoints > BINDING_RULE_BODY_ADVISORY_CHARS) {
      warnings.push(
        `Binding rule body is ${bodyCodePoints} chars (advisory <= ${BINDING_RULE_BODY_ADVISORY_CHARS}).`,
      );
    }
  }

  return {
    ok: true,
    title,
    body,
    titleCodePoints,
    bodyCodePoints,
    warnings,
  };
}
