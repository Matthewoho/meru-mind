import { MindError } from "../types.js";
import { assertNoAccidentalSecret } from "./secret-guard.js";

export const MAX_SCOPE_CHARS = 280;

/**
 * Disallowed characters in single-line scope strings (both realm scope and object scope):
 * - All ASCII control characters (U+0000..U+001F, U+007F) including \r, \n, \t, NUL
 * - C1 NEL (U+0085) and Unicode line/paragraph separators (U+2028, U+2029)
 * - Unicode bidirectional control characters (LRM/RLM/ALM/LRE..RLO/LRI..PDI)
 */
const DISALLOWED_SCOPE_CHARS_RE =
  /[\x00-\x1f\x7f\u0085\u2028\u2029\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/;

export interface NormalizeScopeTextOptions {
  label: string;
  allowEmpty?: boolean;
  surfaceHint?: string;
}

/**
 * Shared single-line scope validator/normalizer used by both `realm set --scope`
 * (`LedgerEngine`) and `object set --scope` (`ObjectEngine`).
 */
export function normalizeScopeText(
  raw: string,
  options: NormalizeScopeTextOptions,
): string | null {
  if (typeof raw !== "string") {
    throw new MindError("INVALID_INPUT", `${options.label} must be a string`);
  }
  const nfc = raw.normalize("NFC");
  if (DISALLOWED_SCOPE_CHARS_RE.test(nfc)) {
    throw new MindError(
      "INVALID_INPUT",
      `${options.label} must be a single line without control, line-separator, or bidirectional control characters`,
    );
  }
  const trimmed = nfc.trim();
  if (!trimmed) {
    if (options.allowEmpty) {
      return null;
    }
    throw new MindError("INVALID_INPUT", `${options.label} cannot be empty`);
  }
  if (trimmed.length > MAX_SCOPE_CHARS) {
    throw new MindError(
      "INVALID_INPUT",
      `${options.label} must be <= ${MAX_SCOPE_CHARS} characters (got ${trimmed.length})`,
    );
  }
  assertNoAccidentalSecret({
    texts: [trimmed],
    surfaceHint: options.surfaceHint,
  });
  return trimmed;
}
