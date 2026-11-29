import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MindError } from "../types.js";
import { isRoundTrippableObjectRef, parseRefSyntax } from "./refs.js";

export const WORKSPACE_REALM_MARKER_FILE = ".meru-mind-realm";
export const WORKSPACE_ABOUT_MARKER_FILE = ".meru-mind-about";
export const MAX_DEFAULT_ABOUT_REFS = 3;
const MAX_MARKER_BYTES = 512;
const MARKER_REF_RE =
  /^(?:realm_[A-Za-z0-9_-]+|\/|\/[a-z0-9_-]+(?:\/[a-z0-9_-]+)*)$/i;
const DEFAULT_ABOUT_REALM_PATH_RE =
  /^\/(?:[a-z0-9_-]+(?:\/[a-z0-9_-]+)*)?$/i;

export interface WorkspaceRealmMarker {
  ref: string;
  filePath: string;
}

export interface WorkspaceAboutMarker {
  refs: string[];
  filePath: string;
}

export type DefaultAboutSource = "env" | "workspace_marker";

export interface DefaultAboutHint {
  source: DefaultAboutSource;
  refs: string[];
}

function isInsideOrEqual(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readAndValidateMarker(filePath: string): WorkspaceRealmMarker {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    throw new MindError(
      "INVALID_INPUT",
      `Failed to inspect ${WORKSPACE_REALM_MARKER_FILE} marker file`,
    );
  }
  // Security hardening (P1-15): reject symlinks, directories, FIFOs, and oversized files;
  // NEVER echo file contents in error messages.
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid ${WORKSPACE_REALM_MARKER_FILE} marker: symlinks and non-regular files are forbidden`,
    );
  }
  if (st.size > MAX_MARKER_BYTES) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid ${WORKSPACE_REALM_MARKER_FILE} marker: exceeds maximum size of ${MAX_MARKER_BYTES} bytes`,
    );
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const nonEmptyLines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (nonEmptyLines.length !== 1) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid ${WORKSPACE_REALM_MARKER_FILE} marker: must contain exactly one realm ID or /path`,
    );
  }
  const ref = nonEmptyLines[0]!;
  if (!MARKER_REF_RE.test(ref)) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid ${WORKSPACE_REALM_MARKER_FILE} marker syntax: expected realm_<id> or /realm/path`,
    );
  }
  return { ref, filePath };
}

/**
 * Discovers and validates a `.meru-mind-realm` workspace marker starting at `cwd`.
 * MUST ONLY be called at process entrypoints (`cli.ts main()` and `mcp.ts runStdio()`),
 * NEVER inside library APIs (`createMindEngine` / `createMindMcpServer`) so host cwd
 * never leaks into unit tests or embedded library callers.
 *
 * Security boundaries:
 * - Only walks upward when `cwd` lies inside `homeDir`, stopping at the nearest `.git` root
 *   or `homeDir` (whichever comes first).
 * - When `cwd` is outside `homeDir` (e.g. `/tmp/...`), inspects ONLY `cwd` itself.
 * - Rejects symlinks, non-regular files, files > 512 bytes, and invalid syntax without echoing content.
 */
function markerPathExists(filePath: string): boolean {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch {
    return false;
  }
}

export function discoverWorkspaceRealmMarker(
  cwd: string,
  homeDir: string = os.homedir(),
): WorkspaceRealmMarker | null {
  const startDir = path.resolve(cwd);
  const resolvedHome = path.resolve(homeDir);
  const allowWalkUp = isInsideOrEqual(startDir, resolvedHome);

  let current = startDir;
  while (true) {
    const candidate = path.join(current, WORKSPACE_REALM_MARKER_FILE);
    if (markerPathExists(candidate)) {
      return readAndValidateMarker(candidate);
    }
    if (!allowWalkUp) {
      return null;
    }
    if (current === resolvedHome) {
      return null;
    }
    // Stop walking upward once we reach a git repository root
    if (fs.existsSync(path.join(current, ".git"))) {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current || !isInsideOrEqual(parent, resolvedHome)) {
      return null;
    }
    current = parent;
  }
}

/**
 * Validates that a default-about reference is strictly `<kind>:<name>` or `/<realm>/<kind>:<name>`.
 * Rejects `obj_` IDs, `@mounted/`, `file:`, `realm_`, whitespace, and control characters.
 */
export function isValidDefaultAboutRef(raw: string): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw) return false;
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (
    trimmed.startsWith("obj_") ||
    trimmed.startsWith("file:") ||
    trimmed.startsWith("@mounted/") ||
    trimmed.startsWith("realm_")
  ) {
    return false;
  }
  try {
    const parsed = parseRefSyntax(trimmed);
    if (parsed.kind !== "object") return false;
    if (parsed.objectId) return false;
    if (!parsed.objectKind || !parsed.objectName) return false;
    if (parsed.realmRef !== undefined) {
      if (!DEFAULT_ABOUT_REALM_PATH_RE.test(parsed.realmRef)) return false;
    }
    return isRoundTrippableObjectRef(parsed.objectKind, parsed.objectName);
  } catch {
    return false;
  }
}

/**
 * Parses `MERU_MIND_DEFAULT_ABOUT` (comma- or newline-separated, 1..3 refs).
 * Returns `null` when unset/blank; throws `INVALID_INPUT` naming the env var on invalid syntax.
 */
export function parseDefaultAboutEnv(
  raw: string | undefined,
): string[] | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const parts = trimmed
    .split(/[,\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;
  const deduped = Array.from(new Set(parts));
  if (deduped.length > MAX_DEFAULT_ABOUT_REFS) {
    throw new MindError(
      "INVALID_INPUT",
      `MERU_MIND_DEFAULT_ABOUT accepts at most ${MAX_DEFAULT_ABOUT_REFS} object references (got ${deduped.length})`,
    );
  }
  for (const ref of deduped) {
    if (!isValidDefaultAboutRef(ref)) {
      throw new MindError(
        "INVALID_INPUT",
        "Invalid object reference in MERU_MIND_DEFAULT_ABOUT: expected <kind>:<name> or /<realm>/<kind>:<name> (obj_ IDs are not allowed)",
      );
    }
  }
  return deduped;
}

function readAndValidateAboutMarkerQuietly(
  filePath: string,
): WorkspaceAboutMarker | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return null;
  }
  // Security hardening (T1 #14): reject symlinks, non-regular files, and files > 512 bytes
  // WITHOUT reading or echoing any content.
  if (st.isSymbolicLink() || !st.isFile()) {
    return null;
  }
  if (st.size > MAX_MARKER_BYTES) {
    return null;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
  if (Buffer.byteLength(raw, "utf8") > MAX_MARKER_BYTES) {
    return null;
  }
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length === 0 || lines.length > MAX_DEFAULT_ABOUT_REFS) {
    return null;
  }
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!isValidDefaultAboutRef(line)) {
      return null;
    }
    if (!seen.has(line)) {
      seen.add(line);
      refs.push(line);
    }
  }
  return refs.length > 0 ? { refs, filePath } : null;
}

/**
 * Discovers and validates an independent `.meru-mind-about` workspace marker starting at `cwd`.
 * MUST ONLY be called at CLI / stdio MCP process entrypoints — NEVER inside `LocalMindSurface`
 * or `meru-mind serve` (`S6`). Invalid/symlink/oversized markers are ignored quietly without
 * echoing any file content (`T1 #14`).
 */
export function discoverWorkspaceAboutMarker(
  cwd: string,
  homeDir: string = os.homedir(),
): WorkspaceAboutMarker | null {
  const startDir = path.resolve(cwd);
  const resolvedHome = path.resolve(homeDir);
  const allowWalkUp = isInsideOrEqual(startDir, resolvedHome);

  let current = startDir;
  while (true) {
    const candidate = path.join(current, WORKSPACE_ABOUT_MARKER_FILE);
    if (markerPathExists(candidate)) {
      return readAndValidateAboutMarkerQuietly(candidate);
    }
    if (!allowWalkUp) {
      return null;
    }
    if (current === resolvedHome) {
      return null;
    }
    if (fs.existsSync(path.join(current, ".git"))) {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current || !isInsideOrEqual(parent, resolvedHome)) {
      return null;
    }
    current = parent;
  }
}

/**
 * Discovers the process-level default `about` hint with strict precedence:
 * `MERU_MIND_DEFAULT_ABOUT` > `.meru-mind-about`.
 * Syntax errors in `MERU_MIND_DEFAULT_ABOUT` are deferred into `envError` so explicit
 * `--about` / `--about none` and read commands are unaffected.
 */
export function discoverProcessDefaultAbout(
  cwd: string,
  envValue: string | undefined = process.env.MERU_MIND_DEFAULT_ABOUT,
  homeDir: string = os.homedir(),
): { hint: DefaultAboutHint | null; envError: unknown } {
  if (envValue !== undefined && envValue.trim() !== "") {
    try {
      const refs = parseDefaultAboutEnv(envValue);
      if (refs && refs.length > 0) {
        return { hint: { source: "env", refs }, envError: null };
      }
    } catch (err) {
      return { hint: null, envError: err };
    }
  }
  const marker = discoverWorkspaceAboutMarker(cwd, homeDir);
  if (marker && marker.refs.length > 0) {
    return {
      hint: { source: "workspace_marker", refs: marker.refs },
      envError: null,
    };
  }
  return { hint: null, envError: null };
}
