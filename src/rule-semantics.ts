import { Lexer, Tokenizer, type Links, type Token, type Tokens } from "marked";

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

export type MethodologySectionId =
  | "when_to_use"
  | "steps"
  | "dod"
  | "controlled_entry";

export interface MethodologyStructureAnalysis {
  hasAllFourSections: boolean;
  missingSections: MethodologySectionId[];
  isEmptySkeleton: boolean;
  titleTriggerable: boolean;
  suggestedSubtype: RuleGuidanceKind;
}

export type HiddenRuleContentCode =
  | "invisible_format_chars"
  | "unicode_tag_chars"
  | "markdown_reference_definition"
  | "html_comment";

export interface HiddenRuleContentWarning {
  code: HiddenRuleContentCode;
  message: string;
  field: "title" | "body";
  count: number;
}

export interface RuleLimits {
  titleSoft: number;
  titleHard: number;
  bodySoft: number;
  bodyHard: number;
}

export function getRuleLimits(subtype: RuleGuidanceKind): RuleLimits {
  if (isRuleGuidanceKindMethodology(subtype)) {
    return {
      titleSoft: METHODOLOGY_TITLE_ADVISORY_CHARS,
      titleHard: METHODOLOGY_TITLE_MAX_CHARS,
      bodySoft: METHODOLOGY_BODY_ADVISORY_CHARS,
      bodyHard: METHODOLOGY_BODY_MAX_CHARS,
    };
  }
  return {
    titleSoft: BINDING_RULE_TITLE_ADVISORY_CHARS,
    titleHard: BINDING_RULE_TITLE_MAX_CHARS,
    bodySoft: BINDING_RULE_BODY_ADVISORY_CHARS,
    bodyHard: BINDING_RULE_BODY_MAX_CHARS,
  };
}

interface RequiredMethodologySection {
  id: MethodologySectionId;
  label: string;
  pattern: RegExp;
}

const REQUIRED_METHODOLOGY_SECTIONS: readonly RequiredMethodologySection[] = [
  {
    id: "when_to_use",
    label: "## 何时用 / ## When to use",
    pattern: /^(?:何时用|when\s+to\s+use)(?:\s|$|[:：(（])/i,
  },
  {
    id: "steps",
    label: "## 步骤 / ## Steps",
    pattern: /^(?:步骤|steps)(?:\s|$|[:：(（])/i,
  },
  {
    id: "dod",
    label: "## 完成定义 / ## Definition of Done",
    pattern: /^(?:完成定义|definition\s+of\s+done|dod)(?:\s|$|[:：(（])/i,
  },
  {
    id: "controlled_entry",
    label: "## 受控入口 / ## 受控引用 / ## Controlled Entry",
    pattern:
      /^(?:受控入口|受控引用|controlled\s+entr(?:y|ies)|controlled\s+references?)(?:\s|$|[:：(（])/i,
  },
];

interface ExtractedLevel2Section {
  heading: string;
  content: string;
}

function extractLevel2Sections(body: string): ExtractedLevel2Section[] {
  const sections: Array<{ heading: string; contentLines: string[] }> = [];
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
      if (sections.length > 0) {
        sections[sections.length - 1]!.contentLines.push(line);
      }
      continue;
    }
    if (!inFence) {
      const hMatch = /^##[ \t]+(.+?)\s*$/.exec(line);
      if (hMatch) {
        sections.push({ heading: hMatch[1]!.trim(), contentLines: [] });
        continue;
      }
    }
    if (sections.length > 0) {
      sections[sections.length - 1]!.contentLines.push(line);
    }
  }
  return sections.map((sec) => ({
    heading: sec.heading,
    content: sec.contentLines.join("\n"),
  }));
}

function extractLevel2Headings(body: string): string[] {
  return extractLevel2Sections(body).map((sec) => sec.heading);
}

/**
 * Pure structural analysis of a rule's methodology readiness using the single canonical
 * 4-section / code-fence-aware parser (zero duplicated regexes across UI and server).
 */
export function analyzeMethodologyStructure(
  rawTitle: string,
  rawBody: string,
): MethodologyStructureAnalysis {
  const title = normalizeRuleText(rawTitle);
  const body = normalizeRuleText(rawBody);
  const sections = extractLevel2Sections(body);
  const missingSections: MethodologySectionId[] = [];
  let allFourSectionsEmpty = true;

  for (const req of REQUIRED_METHODOLOGY_SECTIONS) {
    const matching = sections.filter((sec) => req.pattern.test(sec.heading));
    if (matching.length === 0) {
      missingSections.push(req.id);
      allFourSectionsEmpty = false;
      continue;
    }
    const hasBodyText = matching.some(
      (sec) => sec.content.replace(/<!--[\s\S]*?-->/g, "").trim().length > 0,
    );
    if (hasBodyText) {
      allFourSectionsEmpty = false;
    }
  }

  const hasAllFourSections = missingSections.length === 0;
  return {
    hasAllFourSections,
    missingSections,
    isEmptySkeleton: hasAllFourSections && allFourSectionsEmpty,
    titleTriggerable: isMethodologyTitleTriggerable(title),
    suggestedSubtype: hasAllFourSections ? RULE_SUBTYPE_METHODOLOGY : "binding",
  };
}

const INVISIBLE_FORMAT_CHARS_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u00AD\u061C]/g;
const UNICODE_TAG_CHARS_RE = /[\u{E0000}-\u{E007F}]/gu;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

interface MarkdownHiddenConstructAnalysis {
  htmlCommentCount: number;
  hiddenRefDefCount: number;
}

/**
 * Analyzes Markdown using the exact same pinned `marked` Lexer/Tokenizer configuration
 * (`{ gfm: true, breaks: false }`) used by Studio's renderer so block containers
 * (nested lists, blockquotes, continuations, fenced/indented code), inline tokenization
 * (codespans, escapes, inline links, GFM task checkboxes, tables), and duplicate
 * reference-definition shadowing have 100% parity with rendered HTML.
 */
function analyzeMarkdownHiddenConstructs(
  rawText: string,
): MarkdownHiddenConstructAnalysis {
  if (!rawText) {
    return { htmlCommentCount: 0, hiddenRefDefCount: 0 };
  }

  const defs: Tokens.Def[] = [];
  const usedTags = new Set<string>();

  class RuleLintTokenizer extends Tokenizer {
    override reflink(
      src: string,
      links: Links,
    ): Tokens.Link | Tokens.Image | Tokens.Text | undefined {
      let accessedTag: string | null = null;
      const trackedLinks = new Proxy(links, {
        get(target, prop, receiver) {
          if (
            typeof prop === "string" &&
            Object.prototype.hasOwnProperty.call(target, prop)
          ) {
            accessedTag = prop;
          }
          return Reflect.get(target, prop, receiver);
        },
      });
      const tok = super.reflink(src, trackedLinks);
      if (
        tok &&
        (tok.type === "link" || tok.type === "image") &&
        accessedTag !== null
      ) {
        usedTags.add(accessedTag);
      }
      return tok;
    }
  }

  const lexer = new Lexer({
    gfm: true,
    breaks: false,
    tokenizer: new RuleLintTokenizer(),
  });
  const tokens = lexer.lex(rawText);

  let htmlCommentCount = 0;
  const walkFinalTokens = (list: readonly Token[] | undefined): void => {
    if (!Array.isArray(list)) return;
    for (const tok of list) {
      if (!tok) continue;
      if (tok.type === "def") {
        defs.push(tok as Tokens.Def);
      }
      if (tok.type === "html") {
        const matches = String(tok.raw ?? tok.text ?? "").match(HTML_COMMENT_RE);
        if (matches) {
          htmlCommentCount += matches.length;
        }
      }
      if ("tokens" in tok && Array.isArray(tok.tokens)) {
        walkFinalTokens(tok.tokens);
      }
      if (tok.type === "list" && Array.isArray(tok.items)) {
        for (const item of tok.items) {
          walkFinalTokens(item.tokens);
        }
      }
      if (tok.type === "table") {
        if (Array.isArray(tok.header)) {
          for (const cell of tok.header) {
            walkFinalTokens(cell.tokens);
          }
        }
        if (Array.isArray(tok.rows)) {
          for (const row of tok.rows) {
            for (const cell of row) {
              walkFinalTokens(cell.tokens);
            }
          }
        }
      }
    }
  };
  walkFinalTokens(tokens);

  const seenTags = new Set<string>();
  let hiddenRefDefCount = 0;
  for (const def of defs) {
    const isDuplicate = seenTags.has(def.tag);
    seenTags.add(def.tag);
    const trimmedHref = (def.href ?? "").trim();
    const isCommentStyle =
      def.tag === "//" ||
      trimmedHref.length === 0 ||
      trimmedHref.startsWith("#");
    const isUnused = !usedTags.has(def.tag);
    if (isDuplicate || isCommentStyle || isUnused) {
      hiddenRefDefCount += 1;
    }
  }

  return { htmlCommentCount, hiddenRefDefCount };
}

/**
 * Scans raw rule title and body for invisible/deceptive constructs that can cause
 * rendered Markdown seen by humans to diverge from raw text read by agents.
 */
export function detectHiddenRuleContent(
  rawTitle: string,
  rawBody: string,
): HiddenRuleContentWarning[] {
  const warnings: HiddenRuleContentWarning[] = [];

  const scanInvisibleChars = (text: string, field: "title" | "body") => {
    const invisibleMatches = text.match(INVISIBLE_FORMAT_CHARS_RE);
    if (invisibleMatches && invisibleMatches.length > 0) {
      warnings.push({
        code: "invisible_format_chars",
        field,
        count: invisibleMatches.length,
        message: `Rule ${field} contains ${invisibleMatches.length} invisible/bidi format character(s) (zero-width, bidi control, BOM, or soft hyphen) that may hide or reorder text.`,
      });
    }
    const tagMatches = text.match(UNICODE_TAG_CHARS_RE);
    if (tagMatches && tagMatches.length > 0) {
      warnings.push({
        code: "unicode_tag_chars",
        field,
        count: tagMatches.length,
        message: `Rule ${field} contains ${tagMatches.length} invisible Unicode Tag character(s) (U+E0000-U+E007F).`,
      });
    }
  };

  scanInvisibleChars(rawTitle, "title");
  scanInvisibleChars(rawBody, "body");

  // Run Markdown reference/HTML-comment lint on the normalized text that preview signs
  // and delivers (e.g. trimming leading 4 spaces before `[docs]: ...` turns what looked like
  // raw indented code into an active hidden Markdown reference definition), while invisible
  // character scanning above continues to inspect the unmodified raw input.
  const normalizedTitle = normalizeRuleText(rawTitle);
  const normalizedBody = normalizeRuleText(rawBody);

  const titleMd = analyzeMarkdownHiddenConstructs(normalizedTitle);
  if (titleMd.htmlCommentCount > 0) {
    warnings.push({
      code: "html_comment",
      field: "title",
      count: titleMd.htmlCommentCount,
      message: `Rule title contains ${titleMd.htmlCommentCount} HTML comment(s) hidden in rendered Markdown but visible in raw text.`,
    });
  }
  if (titleMd.hiddenRefDefCount > 0) {
    warnings.push({
      code: "markdown_reference_definition",
      field: "title",
      count: titleMd.hiddenRefDefCount,
      message: `Rule title contains ${titleMd.hiddenRefDefCount} hidden Markdown reference-comment, duplicate, or unused link-reference definition(s).`,
    });
  }

  const bodyMd = analyzeMarkdownHiddenConstructs(normalizedBody);
  if (bodyMd.htmlCommentCount > 0) {
    warnings.push({
      code: "html_comment",
      field: "body",
      count: bodyMd.htmlCommentCount,
      message: `Rule body contains ${bodyMd.htmlCommentCount} HTML comment(s) hidden in rendered Markdown but visible to agents reading raw text.`,
    });
  }
  if (bodyMd.hiddenRefDefCount > 0) {
    warnings.push({
      code: "markdown_reference_definition",
      field: "body",
      count: bodyMd.hiddenRefDefCount,
      message: `Rule body contains ${bodyMd.hiddenRefDefCount} hidden Markdown reference-comment, duplicate, or unused link-reference definition(s) outside code blocks.`,
    });
  }

  return warnings;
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
