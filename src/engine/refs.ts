import { normalizeSafeRelPath } from "../adapters/local-drive.js";
import {
  formatInactiveBadge,
  normalizeAlias,
  PATH_ALIAS_RE,
} from "../format/inactive-badges.js";
import type { ChangeLogAboutFilter, DbPort } from "../ports.js";
import {
  EVERYDAY_WRITABLE_RECORD_KINDS_SET,
  isObjectInactive,
  MindError,
  type AccessScope,
  type MindObject,
  type ObjectAlias,
  type Realm,
  type Sensitivity,
} from "../types.js";
import {
  getDescendantObjectIds,
  normalizeResourceTag,
  OPAQUE_OBJECT_NOT_FOUND,
  resolveVisibleRealm,
} from "./objects.js";
import {
  parseDriveSourceRef,
  sanitizeRealmsForScope,
  type ParsedDriveSourceRef,
  type VisibilityHelpers,
} from "./visibility.js";

export const OPAQUE_FILE_NOT_FOUND = "File not found in visible scope";

const ENTRY_ID_RE = /^(rec|sea|dist)_[A-Za-z0-9_-]+$/;
const ATTACHMENT_ID_RE = /^att_[A-Za-z0-9_-]+$/;
const OBJECT_ID_RE = /^obj_[A-Za-z0-9_-]+$/;

export function isStandardObjectIdRef(value: string): boolean {
  return OBJECT_ID_RE.test(value);
}

/**
 * Formats an immutable object-ID reference for copy-and-run CLI hints.
 * Canonical `obj_*` IDs stay bare (`obj_...`); pre-v0.8.14 legacy non-`obj_` IDs
 * use percent-encoded `@obj/<encoded-id>` immutable ID syntax so ANY valid UTF-8
 * legacy ID (including spaces, `/`, `%`, control chars) round-trips bijectively
 * and stays pinned to the exact object ID across mount changes or custom realm IDs.
 */
export function formatImmutableObjectIdRef(objectId: string): string | null {
  if (OBJECT_ID_RE.test(objectId)) {
    return objectId;
  }
  try {
    return `@obj/${encodeURIComponent(objectId)}`;
  } catch {
    return null;
  }
}

const REALM_ID_RE = /^realm_[A-Za-z0-9_-]+$/;
const OBJECT_TAG_RE = /^([a-z][a-z0-9_-]*):([^\s]+)$/i;
const OBJECT_KIND_RE = /^[a-z][a-z0-9_-]*$/;
// Explicit C0/C1 control, bidi override/isolate, and invisible separator classes
// (intentionally preserves ZWJ U+200D, Persian ZWNJ U+200C, and VS16 U+FE0F).
const SHELL_CTRL_STRIP_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
const CONTROL_CHAR_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;
const CONTROL_CHAR_GLOBAL_RE =
  /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

function escapeControlCharsForError(value: string): string {
  return value.replace(
    CONTROL_CHAR_GLOBAL_RE,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * Strict allowlist for bare object references embedded in copy-and-run CLI hints.
 * Preserves legitimate round-trippable refs (`service:api`, `/ops/service:api`,
 * `@mounted/alias/service:api`, `repo:org/name`, `host:redis:6379`, `person:a@b.com`, CJK)
 * while rejecting whitespace, quotes, backticks, `$`, `;`, `|`, `&`, `<`, `>`, `(`, `)`,
 * `*`, `?`, `[`, `]`, `{`, `}`, `~`, `!`, `#`, `=`, `%`, `^`, `\`, and control chars.
 */
export const SAFE_SHELL_OBJECT_REF_RE =
  /^((?:@mounted\/[a-zA-Z0-9._-]+|\/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)*)\/|\/)?[a-z][a-z0-9_-]*:[\p{L}\p{N}._:/@-]+$/u;

const SAFE_SHELL_ARG_RE = /^[\p{L}\p{N}._:/@][\p{L}\p{N}._:/@-]*$/u;

/**
 * Formats an object reference for copy-and-run CLI command hints.
 * Clean safe refs stay readable (`service:billing-api`, `/ops/service:billing-api`);
 * any ref containing shell metacharacters falls back to the opaque `obj_...` ID
 * (or POSIX single-quoting when no `objectId` exists).
 */
export function formatShellSafeObjectRef(
  canonicalRef: string,
  objectId?: string | null,
): string {
  if (SAFE_SHELL_OBJECT_REF_RE.test(canonicalRef)) {
    return canonicalRef;
  }
  if (objectId && OBJECT_ID_RE.test(objectId)) {
    return objectId;
  }
  return formatShellSafeArg(canonicalRef);
}

/**
 * Formats a CLI argument for copy-and-run shell hints.
 * Flattens line/tab separators to spaces and strips C0/C1/bidi/invisible control chars
 * (preserving ZWJ/ZWNJ/VS16) BEFORE testing `SAFE_SHELL_ARG_RE`, matching Studio `posixShellQuote`.
 */
export function formatShellSafeArg(value: string): string {
  const cleaned = value
    .replace(/[\t\n\r\u2028\u2029]+/g, " ")
    .replace(SHELL_CTRL_STRIP_RE, "");
  if (SAFE_SHELL_ARG_RE.test(cleaned)) {
    return cleaned;
  }
  return `'${cleaned.replace(/'/g, "'\\''")}'`;
}

/**
 * Formats a caller-supplied opaque value (such as an explicit `--idempotency-key`) for
 * copy-and-run CLI hints without silently altering newlines, tabs, or control characters:
 * - Clean safe tokens stay bare (`my-key-1`).
 * - Printable strings with spaces/punctuation use standard POSIX single quotes (`'k --as-human v'`).
 * - Strings containing tabs/newlines/control chars use ANSI-C quoting (`$'key\nline2'`) so only
 *   printable ASCII is printed while bash/zsh (ANSI-C quoting shells; not legacy dash `/bin/sh`)
 *   and MCP hint parsing round-trip the exact string.
 */
export function formatLosslessShellArg(value: string): string {
  if (SAFE_SHELL_ARG_RE.test(value)) {
    return value;
  }
  if (!CONTROL_CHAR_RE.test(value) && !/[\t\n\r]/.test(value)) {
    return `'${value.replace(/'/g, "'\\''")}'`;
  }
  let escaped = "";
  for (const ch of value) {
    if (ch === "\\") {
      escaped += "\\\\";
    } else if (ch === "'") {
      escaped += "\\'";
    } else if (ch === "\n") {
      escaped += "\\n";
    } else if (ch === "\r") {
      escaped += "\\r";
    } else if (ch === "\t") {
      escaped += "\\t";
    } else if (CONTROL_CHAR_RE.test(ch)) {
      for (const byte of Buffer.from(ch, "utf8")) {
        escaped += `\\x${byte.toString(16).padStart(2, "0")}`;
      }
    } else {
      escaped += ch;
    }
  }
  return `$'${escaped}'`;
}

/**
 * Returns true iff `<kind>:<name>` (and `/<realm>/<kind>:<name>`) cleanly round-trips
 * through `parseRefSyntax` without whitespace, control characters, slash collapsing,
 * or reserved prefix collision (`file:`, `drive://`).
 * Allows valid real-world names such as `repo:org/name`, `host:redis:6379`, `person:a@b.com`,
 * `service:api/v2`, `release:v1.2`, and Unicode/CJK names without whitespace.
 */
export function isRoundTrippableObjectRef(kind: string, name: string): boolean {
  if (!OBJECT_KIND_RE.test(kind) || kind === "file") {
    return false;
  }
  if (
    !name ||
    /\s/.test(name) ||
    CONTROL_CHAR_RE.test(name) ||
    name.includes("//") ||
    name.endsWith("/")
  ) {
    return false;
  }
  try {
    const bare = parseRefSyntax(`${kind}:${name}`);
    if (
      bare.kind !== "object" ||
      bare.objectKind !== kind ||
      bare.objectName !== name
    ) {
      return false;
    }
    const qualified = parseRefSyntax(`/r/${kind}:${name}`);
    if (
      qualified.kind !== "object" ||
      qualified.objectKind !== kind ||
      qualified.objectName !== name
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function formatCreateObjectHint(
  kind: string,
  name: string,
  options?: {
    parentObjectId?: string | null;
    ifNotExists?: boolean;
    aliases?: string[];
  },
): string {
  const formatFlag = (flag: string, value: string): string => {
    const quoted = formatShellSafeArg(value);
    return value.startsWith("-") ? `${flag}=${quoted}` : `${flag} ${quoted}`;
  };
  let cmd = `meru-mind object create --in <realm> ${formatFlag("--kind", kind)} ${formatFlag("--name", name)}`;
  const parent = options?.parentObjectId?.trim();
  if (parent) {
    cmd +=
      parent === "<parentObjRef>"
        ? " --parent <parentObjRef>"
        : ` ${formatFlag("--parent", parent)}`;
  }
  if (options?.aliases && options.aliases.length > 0) {
    for (const alias of options.aliases) {
      const trimmed = alias.trim();
      if (!trimmed) continue;
      cmd += ` ${formatFlag("--alias", trimmed)}`;
    }
  }
  if (options?.ifNotExists) {
    cmd += " --if-not-exists";
  }
  return cmd;
}

/**
 * Actionable `try:` hint when `--about <raw>` does not resolve to an existing visible object:
 * guides the caller to check existing objects and add an alias BEFORE creating a new object.
 * Strictly depends only on caller input + caller's visible scope (zero hidden-object oracle).
 */
export function formatUnknownAboutTryHint(params: {
  realmHintArg?: string;
  kind?: string;
  name?: string;
  rawInput?: string;
  opaque?: boolean;
}): string {
  const realmArg = params.realmHintArg?.trim() || "<realm>";
  if (params.opaque || !params.kind || !params.name) {
    return (
      `meru-mind ls ${realmArg} --only objects — ` +
      `if an existing object matches, add an alias: meru-mind object alias <existing-object> --add <alias> ; ` +
      `otherwise create: meru-mind object create --in <realm> --kind <kind> --name <name> --alias "<common-name>"`
    );
  }
  const rawAlias = (params.rawInput?.trim() || params.name.trim()).trim();
  const aliasArg = formatShellSafeArg(rawAlias);
  const createCmd = formatCreateObjectHint(params.kind, params.name);
  return (
    `meru-mind ls ${realmArg} --only objects — ` +
    `if an existing object matches, add an alias: meru-mind object alias <existing-object> --add ${aliasArg} ; ` +
    `otherwise create: ${createCmd} --alias "<common-name>"`
  );
}

export function assertValidObjectRefParts(kind: string, name: string): void {
  if (!OBJECT_KIND_RE.test(kind) || kind === "file") {
    const safeKind = escapeControlCharsForError(kind);
    throw new MindError(
      "INVALID_INPUT",
      `Invalid object kind "${safeKind}". Kind must match /^[a-z][a-z0-9_-]*$/ and cannot be reserved "file".`,
      {
        try: formatCreateObjectHint("service", "api-gateway"),
      },
    );
  }
  if (!isRoundTrippableObjectRef(kind, name)) {
    const safeName = escapeControlCharsForError(name);
    throw new MindError(
      "INVALID_INPUT",
      `Invalid object name "${safeName}" for kind "${kind}". Names cannot contain whitespace, control characters, "//", trailing "/", or collide with reserved ref prefixes.`,
      {
        try: formatCreateObjectHint(kind, "example-name"),
      },
    );
  }
}

export type ParsedRef =
  | {
      kind: "realm";
      raw: string;
      realmRef: string;
    }
  | {
      kind: "object";
      raw: string;
      objectId?: string;
      realmRef?: string;
      objectKind?: string;
      objectName?: string;
      normalizedTag?: string;
    }
  | {
      kind: "entry";
      raw: string;
      entryId: string;
    }
  | {
      kind: "attachment";
      raw: string;
      attachmentId: string;
    }
  | {
      kind: "file";
      raw: string;
      fileTarget: string;
      legacyDrive?: ParsedDriveSourceRef;
    };

function assertSafeFileTarget(target: string): void {
  if (target.includes("\0")) {
    throw new MindError(
      "INVALID_INPUT",
      "Invalid file reference: null byte is not allowed",
    );
  }
  if (target.includes("\\")) {
    throw new MindError(
      "INVALID_INPUT",
      `Invalid file reference "${target}": backslashes are not allowed`,
    );
  }
  const segments = target.split("/");
  for (const seg of segments) {
    if (seg === ".." || seg === ".") {
      throw new MindError(
        "INVALID_INPUT",
        `Invalid file reference "${target}": path traversal segment "${seg}" is not allowed`,
      );
    }
  }
}

export function parseRefSyntax(rawInput: string): ParsedRef {
  const raw = rawInput.trim();
  if (!raw || /\s/.test(raw)) {
    throw new MindError(
      "INVALID_REF",
      `Invalid reference "${rawInput}". Expected /realm, @mounted/<alias>, <kind>:<name>, rec_.../sea_.../att_..., or file:/<realm>/<path>.`,
      { try: "meru-mind tree /" },
    );
  }

  // Legacy stored drive:// URI
  const legacyDrive = parseDriveSourceRef(raw);
  if (legacyDrive) {
    assertSafeFileTarget(legacyDrive.rawRelPath);
    if (!legacyDrive.invalidVersion) {
      assertSafeFileTarget(legacyDrive.relPath);
    }
    return {
      kind: "file",
      raw,
      fileTarget: legacyDrive.invalidVersion
        ? legacyDrive.rawRelPath
        : legacyDrive.relPath,
      legacyDrive,
    };
  }

  // Canonical file: reference
  if (/^file:/i.test(raw)) {
    const rest = raw.slice(5);
    if (!rest) {
      throw new MindError(
        "INVALID_REF",
        `Invalid file reference "${raw}". Expected file:/<realm-path>/<rel-path> or file:@mounted/<alias>/<rel-path>.`,
        { try: "meru-mind ls --only files" },
      );
    }
    assertSafeFileTarget(rest);
    if (!rest.startsWith("/") && !/^@mounted\//i.test(rest)) {
      throw new MindError(
        "INVALID_REF",
        `Invalid file reference "${raw}". File ref must start with file:/ or file:@mounted/<alias>/.`,
        { try: "meru-mind show file:/readme.md" },
      );
    }
    return {
      kind: "file",
      raw,
      fileTarget: rest,
    };
  }

  // Exact entry IDs
  if (ENTRY_ID_RE.test(raw)) {
    return { kind: "entry", raw, entryId: raw };
  }

  // Exact attachment IDs (`att_...`)
  if (ATTACHMENT_ID_RE.test(raw)) {
    return { kind: "attachment", raw, attachmentId: raw };
  }

  // Exact object IDs (`obj_...`) and explicit immutable legacy object IDs (`@obj/<id>`)
  if (OBJECT_ID_RE.test(raw)) {
    return { kind: "object", raw, objectId: raw };
  }
  if (/^@obj\//i.test(raw)) {
    const encodedId = raw.slice(5);
    if (encodedId.includes("/") || CONTROL_CHAR_RE.test(encodedId)) {
      throw new MindError(
        "INVALID_REF",
        `Invalid object reference "${raw}". Expected obj_... or @obj/<id>.`,
        { try: "meru-mind ls --only objects" },
      );
    }
    let legacyId: string;
    try {
      legacyId = decodeURIComponent(encodedId);
    } catch {
      throw new MindError(
        "INVALID_REF",
        `Invalid percent-encoding in object reference "${raw}".`,
        { try: "meru-mind ls --only objects" },
      );
    }
    return { kind: "object", raw, objectId: legacyId };
  }

  // Exact realm IDs
  if (REALM_ID_RE.test(raw)) {
    return { kind: "realm", raw, realmRef: raw };
  }

  // @mounted/<alias> or @mounted/<alias>/<kind>:<name>
  if (/^@mounted\//i.test(raw)) {
    const parts = raw.split("/");
    if (parts.length < 2 || !parts[1]) {
      throw new MindError(
        "INVALID_REF",
        `Invalid mounted realm reference "${raw}". Expected @mounted/<alias>.`,
        { try: "meru-mind tree" },
      );
    }
    if (parts.length === 2) {
      if (parts[1]!.includes(":")) {
        throw new MindError(
          "INVALID_REF",
          `Invalid mounted realm reference "${raw}". Expected @mounted/<alias> or @mounted/<alias>/<kind>:<name>.`,
          { try: "meru-mind tree" },
        );
      }
      return { kind: "realm", raw, realmRef: raw };
    }
    const afterAlias = parts.slice(2).join("/");
    if (afterAlias.includes(":")) {
      const m = OBJECT_TAG_RE.exec(afterAlias);
      if (!m) {
        throw new MindError(
          "INVALID_REF",
          `Invalid realm-qualified object reference "${raw}". Expected @mounted/<alias>/<kind>:<name>.`,
          { try: "meru-mind tree" },
        );
      }
      const objectKind = m[1]!.toLowerCase();
      if (objectKind === "file") {
        throw new MindError(
          "INVALID_INPUT",
          'Prefix "file:" is reserved for file:<path> references; use file:@mounted/<alias>/<rel-path>',
          { try: `meru-mind show file:${parts[0]}/${parts[1]}/${m[2]}` },
        );
      }
      const objectName = m[2]!;
      return {
        kind: "object",
        raw,
        realmRef: `${parts[0]}/${parts[1]}`,
        objectKind,
        objectName,
        normalizedTag: `${objectKind}:${objectName}`,
      };
    }
    return { kind: "realm", raw, realmRef: raw };
  }

  // Slash path: either /realm/path OR realm-qualified /<realmPath>/<kind>:<name>
  if (raw.startsWith("/")) {
    const collapsed = raw.replace(/\/+/g, "/");
    if (collapsed === "/") {
      return { kind: "realm", raw, realmRef: "/" };
    }
    const stripped = collapsed.replace(/\/+$/, "");
    const segments = stripped.slice(1).split("/");
    const colonIdx = segments.findIndex((seg) => seg.includes(":"));
    if (colonIdx !== -1) {
      const realmRef =
        colonIdx === 0 ? "/" : `/${segments.slice(0, colonIdx).join("/")}`;
      const objPart = segments.slice(colonIdx).join("/");
      const m = OBJECT_TAG_RE.exec(objPart);
      if (!m) {
        throw new MindError(
          "INVALID_REF",
          `Invalid realm-qualified object reference "${raw}". Expected /<realmPath>/<kind>:<name>.`,
          { try: "meru-mind tree /" },
        );
      }
      const objectKind = m[1]!.toLowerCase();
      if (objectKind === "file") {
        throw new MindError(
          "INVALID_INPUT",
          'Prefix "file:" is reserved for file:<path> references; use file:/<realm>/<rel-path>',
          { try: `meru-mind show file:${realmRef === "/" ? "" : realmRef}/${m[2]}` },
        );
      }
      const objectName = m[2]!;
      return {
        kind: "object",
        raw,
        realmRef,
        objectKind,
        objectName,
        normalizedTag: `${objectKind}:${objectName}`,
      };
    }
    return { kind: "realm", raw, realmRef: stripped };
  }

  // Unqualified unified object <kind>:<name>
  const tagMatch = OBJECT_TAG_RE.exec(raw);
  if (tagMatch) {
    const objectKind = tagMatch[1]!.toLowerCase();
    const objectName = tagMatch[2]!;
    return {
      kind: "object",
      raw,
      objectKind,
      objectName,
      normalizedTag: `${objectKind}:${objectName}`,
    };
  }

  throw new MindError(
    "INVALID_REF",
    `Invalid reference "${raw}". Expected /realm, @mounted/<alias>, <kind>:<name>, rec_.../sea_.../att_..., or file:/<realm>/<path>.`,
    { try: "meru-mind tree /" },
  );
}

export function formatCanonicalFileRef(
  sanitizedRealmPath: string,
  relPath: string,
): string {
  const cleanRel = relPath.replace(/^\/+/, "");
  if (sanitizedRealmPath === "/") {
    return `file:/${cleanRel}`;
  }
  return `file:${sanitizedRealmPath}/${cleanRel}`;
}

export function formatStoredSourceRef(
  sourceRef: string | null,
  getSanitizedRealmPath: (realmId: string) => string,
): string | null {
  if (!sourceRef) return null;
  const parsed = parseDriveSourceRef(sourceRef);
  if (!parsed) return sourceRef;
  return formatCanonicalFileRef(
    getSanitizedRealmPath(parsed.realmId),
    parsed.invalidVersion ? parsed.rawRelPath : parsed.relPath,
  );
}

export function formatRealmQualifiedObjectRef(
  sanitizedRealmPath: string,
  kind: string,
  name: string,
): string {
  const prefix = sanitizedRealmPath === "/" ? "" : sanitizedRealmPath;
  return `${prefix}/${kind}:${name}`;
}

export function computeDuplicateObjectKeys(objects: MindObject[]): Set<string> {
  const counts = new Map<string, Set<string>>();
  for (const obj of objects) {
    const key = `${obj.kind.normalize("NFC").toLowerCase()}:${obj.name.normalize("NFC").toLowerCase()}`;
    const realms = counts.get(key) ?? new Set<string>();
    realms.add(obj.realmId);
    counts.set(key, realms);
  }
  const dups = new Set<string>();
  for (const [key, realms] of counts.entries()) {
    if (realms.size >= 2) {
      dups.add(key);
    }
  }
  return dups;
}

export function formatCanonicalObjectRef(
  obj: MindObject,
  sanitizedRealmPath: string,
  duplicateKeys: Set<string>,
): string {
  const normalizedKind = obj.kind.toLowerCase();
  if (!isRoundTrippableObjectRef(normalizedKind, obj.name)) {
    return obj.id;
  }
  const key = `${normalizedKind}:${obj.name.toLowerCase()}`;
  if (duplicateKeys.has(key)) {
    return formatRealmQualifiedObjectRef(sanitizedRealmPath, obj.kind, obj.name);
  }
  return `${obj.kind}:${obj.name}`;
}

/**
 * Resolves a canonical `file:/<realm-path>/<rel-path>` or `file:@mounted/<alias>/<rel-path>`
 * reference using longest matching visible realm prefix in `scope.readableDriveIds`.
 * Traversal segments (`..`, `.`) and null bytes throw `INVALID_INPUT`; hidden or missing
 * realms return opaque `NOT_FOUND`.
 */
export function resolveFileRef(params: {
  realms: Realm[];
  orgId: string;
  ref: string;
  scope: AccessScope;
  db?: {
    getDriveFileMeta(
      realmId: string,
      relPath: string,
    ): { relPath: string } | null;
  };
}): { realm: Realm; relPath: string; canonicalRef: string; version?: number } {
  const parsed = parseRefSyntax(params.ref);
  if (parsed.kind !== "file") {
    throw new MindError(
      "INVALID_REF",
      `Expected file reference (file:/<realm>/<rel-path>), got "${params.ref}"`,
      { try: "meru-mind show file:/readme.md" },
    );
  }

  const orgRealms = params.realms.filter((r) => r.orgId === params.orgId);
  const sanitizedMap = sanitizeRealmsForScope(orgRealms, params.scope);
  const readableDriveSet = new Set(params.scope.readableDriveIds);

  if (parsed.legacyDrive) {
    const clean = sanitizedMap.get(parsed.legacyDrive.realmId);
    if (!clean || !readableDriveSet.has(clean.id)) {
      throw new MindError("NOT_FOUND", OPAQUE_FILE_NOT_FOUND);
    }
    const rawSafe = normalizeSafeRelPath(parsed.legacyDrive.rawRelPath);
    // Literal filename match wins first (e.g. `runbook@variant.md`) before treating `@v...` as a revision pin.
    const literalMeta = params.db?.getDriveFileMeta(clean.id, rawSafe) ?? null;
    if (literalMeta) {
      const storedRel = normalizeSafeRelPath(literalMeta.relPath);
      return {
        realm: clean,
        relPath: storedRel,
        canonicalRef: formatCanonicalFileRef(
          clean.path,
          storedRel.normalize("NFC"),
        ),
      };
    }
    if (parsed.legacyDrive.invalidVersion) {
      throw new MindError(
        "INVALID_REF",
        `Invalid drive revision in reference "${params.ref}". Expected positive integer @v<N>.`,
        { try: "meru-mind ls --only files" },
      );
    }
    const relPath = normalizeSafeRelPath(parsed.legacyDrive.relPath);
    const baseMeta = params.db?.getDriveFileMeta(clean.id, relPath) ?? null;
    const storedRel = baseMeta
      ? normalizeSafeRelPath(baseMeta.relPath)
      : relPath;
    return {
      realm: clean,
      relPath: storedRel,
      canonicalRef: formatCanonicalFileRef(
        clean.path,
        storedRel.normalize("NFC"),
      ),
      ...(parsed.legacyDrive.version !== undefined
        ? { version: parsed.legacyDrive.version }
        : {}),
    };
  }

  const target = parsed.fileTarget;
  assertSafeFileTarget(target);

  if (/^@mounted\//i.test(target)) {
    const parts = target.split("/");
    if (parts.length < 3 || !parts[1] || !parts.slice(2).join("/")) {
      throw new MindError(
        "INVALID_REF",
        `Invalid mounted file reference "${params.ref}". Expected file:@mounted/<alias>/<rel-path>.`,
        { try: "meru-mind tree" },
      );
    }
    const mountPrefix = `${parts[0]}/${parts[1]}`.toLowerCase();
    const rawRel = parts.slice(2).join("/");
    let matched: Realm | null = null;
    for (const clean of sanitizedMap.values()) {
      if (!readableDriveSet.has(clean.id)) continue;
      if (clean.path.toLowerCase() === mountPrefix) {
        matched = clean;
        break;
      }
    }
    if (!matched) {
      throw new MindError("NOT_FOUND", OPAQUE_FILE_NOT_FOUND);
    }
    const relPath = normalizeSafeRelPath(rawRel);
    const matchedMeta = params.db?.getDriveFileMeta(matched.id, relPath) ?? null;
    const storedRel = matchedMeta
      ? normalizeSafeRelPath(matchedMeta.relPath)
      : relPath;
    return {
      realm: matched,
      relPath: storedRel,
      canonicalRef: formatCanonicalFileRef(
        matched.path,
        storedRel.normalize("NFC"),
      ),
    };
  }

  // Slash path: match LONGEST visible sanitized realm path prefix within readableDriveIds
  if (!target.startsWith("/") || target.endsWith("/")) {
    throw new MindError(
      "INVALID_REF",
      `Invalid file reference "${params.ref}". Expected file:/<realm-path>/<rel-path>.`,
      { try: "meru-mind show file:/readme.md" },
    );
  }
  const collapsed = target.replace(/\/+/g, "/");
  const lowerCollapsed = collapsed.toLowerCase();

  let bestRealm: Realm | null = null;
  let bestPrefixLen = -1;
  let bestRel = "";

  for (const clean of sanitizedMap.values()) {
    if (!readableDriveSet.has(clean.id)) continue;
    if (!clean.path.startsWith("/")) continue; // @mounted/* cannot be matched by real slash path
    if (clean.path === "/") {
      const rel = collapsed.slice(1);
      if (rel && 1 > bestPrefixLen) {
        bestPrefixLen = 1;
        bestRealm = clean;
        bestRel = rel;
      }
    } else {
      const prefixWithSlash = `${clean.path.toLowerCase()}/`;
      if (lowerCollapsed.startsWith(prefixWithSlash)) {
        const rel = collapsed.slice(clean.path.length + 1);
        if (rel && clean.path.length > bestPrefixLen) {
          bestPrefixLen = clean.path.length;
          bestRealm = clean;
          bestRel = rel;
        }
      }
    }
  }

  if (!bestRealm || !bestRel) {
    throw new MindError("NOT_FOUND", OPAQUE_FILE_NOT_FOUND);
  }

  const relPath = normalizeSafeRelPath(bestRel);
  const bestMeta = params.db?.getDriveFileMeta(bestRealm.id, relPath) ?? null;
  const storedRel = bestMeta ? normalizeSafeRelPath(bestMeta.relPath) : relPath;
  return {
    realm: bestRealm,
    relPath: storedRel,
    canonicalRef: formatCanonicalFileRef(
      bestRealm.path,
      storedRel.normalize("NFC"),
    ),
  };
}

export interface UnifiedObjectResolution {
  canonicalRef: string;
  objectKind: string;
  objectName: string;
  object: MindObject | null;
  realmPath: string | null;
  scopedRealmId: string | null;
  ledgerRealmIds: string[];
  seabedRealmIds: string[];
  entryIds: string[];
  /** Request-eligible entry IDs filtered by `includeSuperseded` (used by `search --about` so empty searches short-circuit identically to unused tags). */
  eligibleEntryIds: string[];
  /** Card-only visible, history-aware entry ID set (matches unified `entryIds` on `verb === "show"`). */
  cardEntryIds?: string[];
  thingEntryIds?: string[];
  countsBySource: {
    viaObject: number;
    viaTag: number;
    viaThing: number;
    records: number;
    raw: number;
  };
}

/**
 * Resolves a unified object reference (`<kind>:<name>`, `/<realm>/<kind>:<name>`, or `obj_...`)
 * for reads (`show`, `ls`, `search --about`).
 *
 * - Strictly enforces `scope.readableLedgerIds` / `scope.readableSeabedIds`
 * - Hidden objects NEVER trigger `AMBIGUOUS_REF` and NEVER appear in `candidates`
 * - Realm-qualified reads scope strictly to the target realm's object + physically stored tags/things
 */
export function resolveUnifiedObjectRead(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  parsed: Extract<ParsedRef, { kind: "object" }>;
  scope: AccessScope;
  vis: VisibilityHelpers;
  verb: "show" | "ls" | "search";
  allowEmpty?: boolean;
  includeSuperseded?: boolean;
  excludeSensitivities?: Sensitivity[];
}): UnifiedObjectResolution {
  const { db, realms, orgId, parsed, scope, vis, verb } = params;
  const readableLedgerSet = new Set(scope.readableLedgerIds);
  const readableSeabedSet = new Set(scope.readableSeabedIds);
  const includeSupersededForCounts = Boolean(params.includeSuperseded);
  const excludedSensitivities: Sensitivity[] = Array.from(
    new Set<Sensitivity>(["secret", ...(params.excludeSensitivities ?? [])]),
  );
  const excludedSensitivitySet = new Set(excludedSensitivities);

  const allVisibleObjects = vis.sanitizeObjects(
    db.listObjects({
      orgId,
      realmIds: scope.readableLedgerIds,
    }),
  );

  const filterVisibleEntries = (
    rawIds: string[],
    restrictRealmId: string | null,
  ): {
    entryIds: string[];
    countedRecordIds: Set<string>;
    countedSeabedIds: Set<string>;
  } => {
    const unique = Array.from(new Set(rawIds));
    if (unique.length === 0) {
      return {
        entryIds: [],
        countedRecordIds: new Set<string>(),
        countedSeabedIds: new Set<string>(),
      };
    }
    const CHUNK_SIZE = 100;
    const recs: ReturnType<DbPort["getRecordVisibilityMetaByIds"]> = [];
    for (let i = 0; i < unique.length; i += CHUNK_SIZE) {
      recs.push(
        ...db.getRecordVisibilityMetaByIds(unique.slice(i, i + CHUNK_SIZE)),
      );
    }
    const foundRecIds = new Set(recs.map((r) => r.id));
    const remainingForSea = unique.filter((id) => !foundRecIds.has(id));
    const seas: ReturnType<DbPort["getSeabedVisibilityMetaByIds"]> = [];
    for (let i = 0; i < remainingForSea.length; i += CHUNK_SIZE) {
      seas.push(
        ...db.getSeabedVisibilityMetaByIds(
          remainingForSea.slice(i, i + CHUNK_SIZE),
        ),
      );
    }

    const visible = new Set<string>();
    const countedRecordIds = new Set<string>();
    const countedSeabedIds = new Set<string>();
    for (const r of recs) {
      if (
        r.orgId === orgId &&
        (!restrictRealmId || r.realmId === restrictRealmId) &&
        readableLedgerSet.has(r.realmId) &&
        !excludedSensitivitySet.has(r.sensitivity) &&
        r.redactedAt === null &&
        r.status !== "retracted" &&
        vis.canSeeRecord(r)
      ) {
        visible.add(r.id);
        if (includeSupersededForCounts || r.status === "active") {
          countedRecordIds.add(r.id);
        }
      }
    }
    for (const s of seas) {
      if (
        s.orgId === orgId &&
        (!restrictRealmId || s.realmId === restrictRealmId) &&
        readableSeabedSet.has(s.realmId) &&
        !excludedSensitivitySet.has(s.sensitivity) &&
        s.redactedAt === null &&
        vis.canSeeSeabed(s)
      ) {
        visible.add(s.id);
        countedSeabedIds.add(s.id);
      }
    }
    return {
      entryIds: Array.from(visible),
      countedRecordIds,
      countedSeabedIds,
    };
  };

  // Case 1: Exact obj_... or @obj/<encoded-id> ID
  if (parsed.objectId !== undefined) {
    const obj = allVisibleObjects.find((o) => o.id === parsed.objectId) ?? null;
    if (!obj) {
      throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
    }
    const objIds = [obj.id, ...getDescendantObjectIds(allVisibleObjects, obj.id)];
    const visibleObjectEntries = filterVisibleEntries(
      db.listEntryIdsForObjects(orgId, objIds),
      null,
    );
    const dupKeys = computeDuplicateObjectKeys(allVisibleObjects);
    const rPath = vis.getSanitizedRealmPath(obj.realmId);
    const canonicalRef = formatCanonicalObjectRef(obj, rPath, dupKeys);
    return {
      canonicalRef,
      objectKind: obj.kind,
      objectName: obj.name,
      object: obj,
      realmPath: rPath,
      scopedRealmId: null,
      ledgerRealmIds: scope.readableLedgerIds,
      seabedRealmIds: scope.readableSeabedIds,
      entryIds: visibleObjectEntries.entryIds,
      eligibleEntryIds: Array.from(
        new Set([
          ...visibleObjectEntries.countedRecordIds,
          ...visibleObjectEntries.countedSeabedIds,
        ]),
      ),
      countsBySource: {
        viaObject:
          visibleObjectEntries.countedRecordIds.size +
          visibleObjectEntries.countedSeabedIds.size,
        viaTag: 0,
        viaThing: 0,
        records: visibleObjectEntries.countedRecordIds.size,
        raw: visibleObjectEntries.countedSeabedIds.size,
      },
    };
  }

  const objectKind = parsed.objectKind!;
  const objectName = parsed.objectName!;
  const normalizedTag = normalizeResourceTag(`${objectKind}:${objectName}`);

  let scopedRealm: Realm | null = null;
  if (parsed.realmRef) {
    scopedRealm = resolveVisibleRealm({
      realms,
      orgId,
      ref: parsed.realmRef,
      scope,
    });
  }

  const targetKindNorm = objectKind.normalize("NFC").toLowerCase();
  const targetNameNorm = objectName.normalize("NFC").toLowerCase();
  const matchingObjects = allVisibleObjects.filter((o) => {
    if (scopedRealm && o.realmId !== scopedRealm.id) return false;
    return (
      o.kind.normalize("NFC").toLowerCase() === targetKindNorm &&
      o.name.normalize("NFC").toLowerCase() === targetNameNorm
    );
  });

  // Unqualified ambiguity check strictly over visible objects in distinct realms
  if (!scopedRealm && matchingObjects.length >= 2) {
    const distinctRealmIds = new Set(matchingObjects.map((o) => o.realmId));
    if (distinctRealmIds.size >= 2) {
      const candidatePairs = matchingObjects
        .map((o) => ({
          ref: formatRealmQualifiedObjectRef(
            vis.getSanitizedRealmPath(o.realmId),
            o.kind,
            o.name,
          ),
          id: o.id,
        }))
        .sort((a, b) => a.ref.localeCompare(b.ref));
      const candidates = candidatePairs.map((c) => c.ref);
      const firstCandSafe = formatShellSafeObjectRef(
        candidatePairs[0]!.ref,
        candidatePairs[0]!.id,
      );
      const tryCmd =
        verb === "search"
          ? `meru-mind search "<query>" --about ${firstCandSafe}`
          : `meru-mind ${verb} ${firstCandSafe}`;
      throw new MindError(
        "AMBIGUOUS_REF",
        `Object "${objectKind}:${objectName}" exists in ${candidates.length} visible realms`,
        {
          candidates,
          try: tryCmd,
        },
      );
    }
  }

  // Prefer exact-case match when SQLite ASCII-only lower() allowed Unicode case variants (e.g. `ä` vs `Ä`)
  const exactCaseMatch = matchingObjects.find((o) => o.name === objectName);
  const matchedObject = exactCaseMatch ?? matchingObjects[0] ?? null;

  // 1. Entries via entry_objects (visible object + visible descendants), filtered strictly to caller's visible scope
  const objectEntries = matchedObject
    ? filterVisibleEntries(
        db.listEntryIdsForObjects(orgId, [
          matchedObject.id,
          ...getDescendantObjectIds(allVisibleObjects, matchedObject.id),
        ]),
        null,
      )
    : {
        entryIds: [],
        countedRecordIds: new Set<string>(),
        countedSeabedIds: new Set<string>(),
      };

  // 2. Entries via resource_tags, filtered strictly to caller's visible scope (and scopedRealm when qualified)
  const rawTagEntryIds = db.listEntryIdsByResourceTag(orgId, normalizedTag);
  const tagEntries = filterVisibleEntries(
    rawTagEntryIds,
    scopedRealm ? scopedRealm.id : null,
  );

  // 3. Entries via records WHERE kind='thing' matching external_ref (metadata-only: zero full payload hydration)
  //    Uncapped and history-aware via `params.includeSuperseded` across `show`, `ls`, and `search`
  //    (strictly active-only when `includeSuperseded` is false/omitted).
  const thingLedgerRealmIds = scopedRealm
    ? readableLedgerSet.has(scopedRealm.id)
      ? [scopedRealm.id]
      : []
    : scope.readableLedgerIds;

  const thingCandidates = [
    ...db.listRecordVisibilityMetaByExternalRef(
      orgId,
      normalizedTag,
      thingLedgerRealmIds,
      excludedSensitivities,
      includeSupersededForCounts ? { includeSuperseded: true } : undefined,
    ),
    ...(objectKind === "thing"
      ? db.listRecordVisibilityMetaByExternalRef(
          orgId,
          objectName,
          thingLedgerRealmIds,
          excludedSensitivities,
          includeSupersededForCounts ? { includeSuperseded: true } : undefined,
        )
      : []),
  ].filter(
    (r) =>
      r.orgId === orgId &&
      r.kind === "thing" &&
      r.redactedAt === null &&
      r.status !== "retracted" &&
      (includeSupersededForCounts || r.status === "active") &&
      !excludedSensitivitySet.has(r.sensitivity) &&
      readableLedgerSet.has(r.realmId) &&
      vis.canSeeRecord(r),
  );

  const thingEntryIdSet = new Set<string>();
  const seenThingIds = new Set<string>();
  for (const t of thingCandidates) {
    thingEntryIdSet.add(t.id);
    seenThingIds.add(t.thingId ?? t.id);
  }
  if (seenThingIds.size > 0 && thingLedgerRealmIds.length > 0) {
    const linkedMeta = db.listRecordVisibilityMetaByThingIds({
      orgId,
      realmIds: thingLedgerRealmIds,
      thingIds: Array.from(seenThingIds),
      includeSuperseded: includeSupersededForCounts,
      excludeSensitivities: excludedSensitivities,
    });
    for (const r of linkedMeta) {
      if (
        r.orgId === orgId &&
        !excludedSensitivitySet.has(r.sensitivity) &&
        r.redactedAt === null &&
        r.status !== "retracted" &&
        (includeSupersededForCounts || r.status === "active") &&
        readableLedgerSet.has(r.realmId) &&
        vis.canSeeRecord(r)
      ) {
        thingEntryIdSet.add(r.id);
      }
    }
  }

  const combinedEntryIds = Array.from(
    new Set([
      ...objectEntries.entryIds,
      ...tagEntries.entryIds,
      ...thingEntryIdSet,
    ]),
  );
  const cardEntryIds = verb === "show" ? combinedEntryIds : undefined;
  const countedRecordUnion = new Set<string>([
    ...objectEntries.countedRecordIds,
    ...tagEntries.countedRecordIds,
    ...thingEntryIdSet,
  ]);
  const countedSeabedUnion = new Set<string>([
    ...objectEntries.countedSeabedIds,
    ...tagEntries.countedSeabedIds,
  ]);

  // Verify at least one visible non-secret non-redacted entry exists if there is no object row.
  // Skip completely when `allowEmpty` is true so empty searches/filters never probe omitted history.
  if (!matchedObject && !params.allowEmpty) {
    let visibleCount = 0;
    const visibilityCheckIds = cardEntryIds ?? combinedEntryIds;
    if (visibilityCheckIds.length > 0) {
      const check = db.lsEntriesByIdsUnified({
        orgId,
        entryIds: visibilityCheckIds,
        ledgerRealmIds: scope.readableLedgerIds,
        seabedRealmIds: scope.readableSeabedIds,
        includeSuperseded: true,
        excludeSensitivities: excludedSensitivities,
        limit: 1,
        offset: 0,
      });
      visibleCount = check.total;
    }
    if (visibleCount === 0) {
      throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND, {
        try: formatUnknownAboutTryHint({
          realmHintArg: scopedRealm
            ? formatShellSafeArg(scopedRealm.path)
            : "<realm>",
          opaque: true,
        }),
      });
    }
  }

  const realmPath = scopedRealm
    ? scopedRealm.path
    : matchedObject
      ? vis.getSanitizedRealmPath(matchedObject.realmId)
      : null;

  const canonicalRef = scopedRealm
    ? formatRealmQualifiedObjectRef(
        scopedRealm.path,
        matchedObject?.kind ?? objectKind,
        matchedObject?.name ?? objectName,
      )
    : matchedObject
      ? `${matchedObject.kind}:${matchedObject.name}`
      : normalizedTag;

  return {
    canonicalRef,
    objectKind: matchedObject?.kind ?? objectKind,
    objectName: matchedObject?.name ?? objectName,
    object: matchedObject,
    realmPath,
    scopedRealmId: scopedRealm?.id ?? null,
    ledgerRealmIds: scope.readableLedgerIds,
    seabedRealmIds: scope.readableSeabedIds,
    entryIds: combinedEntryIds,
    eligibleEntryIds: Array.from(
      new Set([...countedRecordUnion, ...countedSeabedUnion]),
    ),
    ...(cardEntryIds ? { cardEntryIds } : {}),
    thingEntryIds: Array.from(thingEntryIdSet),
    countsBySource: {
      viaObject:
        objectEntries.countedRecordIds.size +
        objectEntries.countedSeabedIds.size,
      viaTag:
        tagEntries.countedRecordIds.size + tagEntries.countedSeabedIds.size,
      viaThing: thingEntryIdSet.size,
      records: countedRecordUnion.size,
      raw: countedSeabedUnion.size,
    },
  };
}

export interface AboutAliasResolutionItem {
  /** Original --about input supplied by the caller */
  input: string;
  /** Canonical visible object reference bound */
  canonicalRef: string;
  /** Bound visible object ID */
  objectId: string;
  /** Whether matched via an explicit non-path alias or normalized own object name */
  matchedBy: "alias" | "normalized_name";
  /** Explicit alias text matched (present when matchedBy === "alias") */
  matchedAlias?: string;
  /** Present and true when the bound canonical object is inactive */
  inactive?: boolean;
  /** Human-readable inactive warning notice when inactive === true */
  inactiveBadge?: string;
}

export interface ExplicitInRealm {
  id: string;
  path: string;
}

export interface AboutAmbiguousAliasCandidate {
  id: string;
  ref: string;
  kind: string;
  name: string;
  realmId: string;
}

export function compareAmbiguousObjectCandidates(
  a: { id: string; ref: string; realmId: string; inactive: boolean },
  b: { id: string; ref: string; realmId: string; inactive: boolean },
  explicitInRealmId?: string | null,
): number {
  if (explicitInRealmId) {
    const aMatch = a.realmId === explicitInRealmId;
    const bMatch = b.realmId === explicitInRealmId;
    if (aMatch !== bMatch) return aMatch ? -1 : 1;
  }
  if (a.inactive !== b.inactive) return a.inactive ? 1 : -1;
  return a.ref.localeCompare(b.ref) || a.id.localeCompare(b.id);
}

export interface AboutAmbiguousAliasItem {
  input: string;
  objectKind: string;
  objectName: string;
  candidates: AboutAmbiguousAliasCandidate[];
}

export interface AboutUnresolvedRefItem {
  input: string;
  objectKind: string;
  objectName: string;
  normalizedTag: string;
  scopedRealmId: string | null;
}

export interface ResolveAboutRefsForWriteResult {
  objectIds: string[];
  resourceTags: string[];
  thingId?: string;
  resolvedViaAlias: AboutAliasResolutionItem[];
  ambiguousAliases: AboutAmbiguousAliasItem[];
  unresolvedRefs: AboutUnresolvedRefItem[];
  /** Exact trimmed `--about` inputs that resolved cleanly (object, thing, or unique alias). */
  resolvedRawInputs?: Set<string>;
  /** Map from exact trimmed `--about` input to bound visible `MindObject.id`. */
  resolvedObjectIdsByRaw?: Map<string, string>;
}

/**
 * Resolves repeatable `--about <objRef>` / `about[]` arguments on write paths:
 * 1. Unique visible `object` (exact kind+name) -> `objectIds`
 * 2. Ambiguous exact kind+name across >= 2 visible realms -> `AMBIGUOUS_REF` with visible `candidates` + `try`
 * 3. Matching visible active `thing` -> `thingId` + `<kind>:<name>` resource tag
 * 4. Same-kind unique visible explicit non-path alias OR normalized object name (when `allowAliasResolution !== false`):
 *    - Strictly counts visible objects ONLY (including `inactive`; hidden objects NEVER enter or cause ambiguity)
 *    - V8 `/`-prefixed path aliases NEVER match `--about`
 *    - Exactly 1 match -> binds `objectIds` (0 `resource_tag` written) and records `resolvedViaAlias` (with `inactive` warning if inactive)
 *    - >= 2 visible matches -> records `ambiguousAliases` and falls back to `resourceTags` (backward-compatible in non-strict mode)
 * 5. Valid `<type>:<name>` with no object row -> `resourceTags` + `unresolvedRefs`
 * 6. `file:` prefix -> `INVALID_INPUT`; invalid format -> `INVALID_REF`
 */
export type AboutWriteCommand = "write" | "rule" | "raw";

export interface LocalActorRetryFlags {
  asHuman?: boolean;
  actorId?: string;
  actorKind?: "agent" | "system";
  actorFamily?: string;
  /** Local CLI explicit `--org <orgId>`; never set on remote HTTP/MCP. */
  orgId?: string;
  /** Local CLI explicit `--home <dir>`; never set on remote HTTP/MCP. */
  home?: string;
}

export interface WriteRetryContext {
  command?: AboutWriteCommand;
  kind?: string;
  sensitivity?: string;
  supersedes?: string[];
  retires?: string[];
  appliesWhen?: string | null;
  because?: string[];
  occurredAt?: string | null;
  /** Optional raw seabed `--topic` preserved on `raw add` repair retries. */
  topicId?: string;
  /** Optional raw seabed `--source-ref` preserved on `raw add` repair retries. */
  sourceRef?: string;
  /** Caller-supplied explicit idempotency key (NEVER auto-generated keys). */
  idempotencyKey?: string;
  /** Caller `--strict-about` setting (`true` -> `--strict-about`, explicit `false` -> `--strict-about=false`, `undefined` -> omit). */
  strictAbout?: boolean;
  /** Local CLI explicit actor/scope flags (`--home`, `--org`, `--as-human`, `--actor`, `--actor-kind`, `--family`); never set on remote HTTP/MCP. */
  localActor?: LocalActorRetryFlags;
  /** Caller's original `--about` list so repairing one ref keeps all other refs intact. */
  about?: string[];
}

export function formatLocalRetryFlagParts(
  localActor: LocalActorRetryFlags | undefined,
  command: AboutWriteCommand,
): string[] {
  const parts: string[] = [];
  if (localActor?.home) {
    parts.push(`--home ${formatLosslessShellArg(localActor.home)}`);
  }
  if (localActor?.orgId) {
    parts.push(`--org ${formatLosslessShellArg(localActor.orgId)}`);
  }
  if (localActor?.actorId) {
    parts.push(`--actor ${formatLosslessShellArg(localActor.actorId)}`);
  }
  if (localActor?.actorFamily) {
    parts.push(`--family ${formatLosslessShellArg(localActor.actorFamily)}`);
  }
  if (command === "rule" || localActor?.asHuman === true) {
    parts.push("--as-human");
  } else if (localActor?.actorKind) {
    parts.push(`--actor-kind ${localActor.actorKind}`);
  }
  return parts;
}

const VALID_RETRY_WRITE_KINDS = EVERYDAY_WRITABLE_RECORD_KINDS_SET;
const VALID_RETRY_RAW_KINDS = new Set([
  "message",
  "artifact",
  "evidence",
  "signal",
]);
const VALID_NON_DEFAULT_SENSITIVITIES = new Set([
  "public",
  "confidential",
  "secret",
]);

/**
 * Replaces ONLY the failing/ambiguous reference(s) in `originalAbout` with `replacementSafeArg`
 * (already shell-formatted or raw placeholder like `<candidate>`), preserving all valid unrelated
 * caller-supplied `--about` arguments losslessly (including case-distinct `thing:` tags and
 * invisible Unicode characters) and avoiding duplicate emissions when the replacement target is
 * already present in `originalAbout`.
 */
export function buildRepairedAboutArgs(params: {
  originalAbout?: string[];
  failedInput?: string;
  /** Exact trimmed inputs confirmed failed by the resolver (never includes resolved siblings). */
  failedInputs?: Set<string>;
  /** Exact trimmed inputs confirmed resolved by the resolver. */
  resolvedRawInputs?: Set<string>;
  /** Exact trimmed inputs mapped to their resolved visible `MindObject.id`. */
  resolvedObjectIdsByRaw?: Map<string, string>;
  /** Raw canonical ref string for `replacementSafeArg` (omitted for placeholders like `<candidate>`). */
  replacementRawRef?: string;
  /** Target `MindObject.id` for `replacementSafeArg` (omitted for placeholders like `<candidate>`). */
  replacementObjectId?: string;
  replacementSafeArg: string;
}): string[] {
  const orig = (params.originalAbout ?? []).map((a) => a.trim()).filter(Boolean);
  if (orig.length === 0 || !params.failedInput) {
    return [params.replacementSafeArg];
  }
  const failedLower = params.failedInput.trim().toLowerCase();
  const replacementRaw = params.replacementRawRef?.trim();
  const replacementRawLower = replacementRaw?.toLowerCase();
  const replacementObjId = params.replacementObjectId;
  let emittedReplacement = false;
  const out: string[] = [];
  for (const item of orig) {
    const isFailed = params.failedInputs
      ? params.failedInputs.has(item)
      : !params.resolvedRawInputs?.has(item) &&
        item.toLowerCase() === failedLower;
    const isExistingReplacement =
      !isFailed &&
      ((replacementRaw !== undefined && item === replacementRaw) ||
        (replacementObjId !== undefined &&
          (params.resolvedObjectIdsByRaw?.get(item) === replacementObjId ||
            item === replacementObjId ||
            (!params.failedInputs &&
              replacementRawLower !== undefined &&
              item.toLowerCase() === replacementRawLower))));
    if (isFailed || isExistingReplacement) {
      if (!emittedReplacement) {
        out.push(params.replacementSafeArg);
        emittedReplacement = true;
      }
    } else {
      out.push(formatLosslessShellArg(item));
    }
  }
  if (!emittedReplacement) {
    out.push(params.replacementSafeArg);
  }
  return out;
}

/**
 * Canonical builder for copy-and-run CLI retry hints on `write`, `rule add`, and `raw add`.
 * Preserves caller intent (`--kind`, `--sensitivity`, `--supersedes`, `--because`, `--occurred-at`,
 * and all `--about` refs) so retrying a hint never silently alters record kind, switches operation type,
 * downgrades sensitivity, or drops predecessors/links.
 */
export function formatAboutCommandTryHint(
  command: AboutWriteCommand,
  inArg: string,
  aboutArgs: string | string[],
  retryContext?: WriteRetryContext,
): string {
  const effectiveCmd: AboutWriteCommand = retryContext?.command ?? command;
  const parts: string[] =
    effectiveCmd === "rule"
      ? ["meru-mind rule add", `--in ${inArg}`]
      : effectiveCmd === "raw"
        ? ["meru-mind raw add", `--in ${inArg}`]
        : ["meru-mind write", `--in ${inArg}`];

  if (effectiveCmd === "write") {
    const rawKind = (retryContext?.kind ?? "").trim().toLowerCase();
    if (VALID_RETRY_WRITE_KINDS.has(rawKind) && rawKind !== "finding") {
      parts.push(`--kind ${rawKind}`);
    }
  } else if (effectiveCmd === "raw") {
    const rawKind = (retryContext?.kind ?? "").trim().toLowerCase();
    parts.push(
      `--kind ${VALID_RETRY_RAW_KINDS.has(rawKind) ? rawKind : "message"}`,
    );
    const topicId = retryContext?.topicId?.trim();
    if (topicId) {
      parts.push(`--topic ${formatShellSafeArg(topicId)}`);
    }
    const sourceRef = retryContext?.sourceRef?.trim();
    if (sourceRef) {
      parts.push(`--source-ref ${formatShellSafeArg(sourceRef)}`);
    }
  }

  const rawSens = (retryContext?.sensitivity ?? "").trim().toLowerCase();
  if (VALID_NON_DEFAULT_SENSITIVITIES.has(rawSens)) {
    parts.push(`--sensitivity ${rawSens}`);
  }

  if (effectiveCmd !== "raw") {
    const supIds = Array.from(
      new Set((retryContext?.supersedes ?? []).map((s) => s.trim()).filter(Boolean)),
    );
    for (const supId of supIds) {
      parts.push(`--supersedes ${formatShellSafeArg(supId)}`);
    }

    const retireIds = Array.from(
      new Set((retryContext?.retires ?? []).map((s) => s.trim()).filter(Boolean)),
    );
    for (const retId of retireIds) {
      parts.push(`--retires ${formatShellSafeArg(retId)}`);
    }

    if (
      effectiveCmd === "write" &&
      typeof retryContext?.appliesWhen === "string" &&
      retryContext.appliesWhen.trim()
    ) {
      parts.push(
        `--when ${formatLosslessShellArg(retryContext.appliesWhen.trim())}`,
      );
    }

    const becauseIds = Array.from(
      new Set((retryContext?.because ?? []).map((s) => s.trim()).filter(Boolean)),
    );
    for (const refId of becauseIds) {
      parts.push(`--because ${formatShellSafeArg(refId)}`);
    }
  }

  if (retryContext?.occurredAt === null) {
    parts.push("--occurred-at none");
  } else if (
    typeof retryContext?.occurredAt === "string" &&
    retryContext.occurredAt.trim()
  ) {
    parts.push(`--occurred-at ${formatShellSafeArg(retryContext.occurredAt.trim())}`);
  }

  const idemKey = retryContext?.idempotencyKey?.trim();
  if (idemKey) {
    parts.push(`--idempotency-key ${formatLosslessShellArg(idemKey)}`);
  }

  if (effectiveCmd === "raw") {
    parts.push('--text "<text>"');
  } else {
    parts.push('--title "<title>"', '--body "<body>"');
  }

  const aboutList = Array.isArray(aboutArgs) ? aboutArgs : [aboutArgs];
  for (const a of aboutList) {
    if (!a) continue;
    parts.push(`--about ${a}`);
  }

  if (retryContext?.strictAbout === true) {
    parts.push("--strict-about");
  } else if (retryContext?.strictAbout === false) {
    parts.push("--strict-about=false");
  }

  parts.push(...formatLocalRetryFlagParts(retryContext?.localActor, effectiveCmd));

  return parts.join(" ");
}

export function resolveAboutRefsForWrite(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  about: string[];
  scope: AccessScope;
  vis: VisibilityHelpers;
  /** Default true. Must be false for long-lived default-about configs (.meru-mind-about / MERU_MIND_DEFAULT_ABOUT). */
  allowAliasResolution?: boolean;
  /** Optional explicit `--in <realm>` resolved by the caller (NEVER populated from bound/fallback realm). */
  explicitInRealm?: ExplicitInRealm | null;
  /** Originating write surface command (`"write"`, `"rule"`, or `"raw"`); keeps retry hints on the right operation. */
  command?: AboutWriteCommand;
  /** Full write request intent preserved in repair retry hints (`kind`, `sensitivity`, `supersedes`, `because`, `occurredAt`, `about`). */
  retryContext?: WriteRetryContext;
}): ResolveAboutRefsForWriteResult {
  const { db, realms, orgId, about, scope, vis, explicitInRealm } = params;
  const allowAliasResolution = params.allowAliasResolution !== false;
  const command: AboutWriteCommand =
    params.retryContext?.command ?? params.command ?? "write";
  const retryContext: WriteRetryContext = {
    ...params.retryContext,
    command,
    about: params.retryContext?.about ?? about,
  };
  const objectIds: string[] = [];
  const resourceTags: string[] = [];
  const resolvedViaAlias: AboutAliasResolutionItem[] = [];
  const seenAliasEcho = new Set<string>();
  const ambiguousAliases: AboutAmbiguousAliasItem[] = [];
  const unresolvedRefs: AboutUnresolvedRefItem[] = [];
  const resolvedRawInputs = new Set<string>();
  const resolvedObjectIdsByRaw = new Map<string, string>();
  let thingId: string | undefined;

  if (about.length === 0) {
    return {
      objectIds,
      resourceTags,
      resolvedViaAlias,
      ambiguousAliases,
      unresolvedRefs,
      resolvedRawInputs,
      resolvedObjectIdsByRaw,
    };
  }

  const allVisibleObjects = vis.sanitizeObjects(
    db.listObjects({
      orgId,
      realmIds: scope.readableLedgerIds,
    }),
  );

  let cachedDupKeys: Set<string> | null = null;
  const getDupKeys = (): Set<string> => {
    if (!cachedDupKeys) {
      cachedDupKeys = computeDuplicateObjectKeys(allVisibleObjects);
    }
    return cachedDupKeys;
  };

  let cachedAliasesByObject: Map<string, ObjectAlias[]> | null = null;
  const getAliasesByObject = (): Map<string, ObjectAlias[]> => {
    if (!cachedAliasesByObject) {
      cachedAliasesByObject = new Map<string, ObjectAlias[]>();
      if (allVisibleObjects.length > 0) {
        const rows = db.listObjectAliases(allVisibleObjects.map((o) => o.id));
        for (const row of rows) {
          const list = cachedAliasesByObject.get(row.objectId);
          if (list) list.push(row);
          else cachedAliasesByObject.set(row.objectId, [row]);
        }
      }
    }
    return cachedAliasesByObject;
  };

  let firstExactAmbiguous: {
    trimmed: string;
    objectKind: string;
    objectName: string;
    candidates: string[];
    inArg: string;
    aboutArg: string;
    replacementRawRef?: string;
    replacementObjectId?: string;
  } | null = null;
  const exactAmbiguousInputs = new Set<string>();

  for (const raw of about) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    try {
      const parsed = parseRefSyntax(trimmed);
      if (parsed.kind === "file") {
        throw new MindError(
          "INVALID_INPUT",
          'Prefix "file:" is reserved for files and cannot be used with --about',
          { try: formatAboutCommandTryHint(command, "/ops", "service:api") },
        );
      }
      if (parsed.kind !== "object") {
        throw new MindError(
          "INVALID_REF",
          `Invalid --about reference "${raw}": expected "<kind>:<name>", "/<realm>/<kind>:<name>", or "obj_..."`,
          { try: formatAboutCommandTryHint(command, "/ops", "service:api") },
        );
      }

      if (parsed.objectId) {
        const obj = allVisibleObjects.find((o) => o.id === parsed.objectId);
        if (!obj) {
          throw new MindError("NOT_FOUND", OPAQUE_OBJECT_NOT_FOUND);
        }
        objectIds.push(obj.id);
        resolvedRawInputs.add(trimmed);
        resolvedObjectIdsByRaw.set(trimmed, obj.id);
        continue;
      }

      const objectKind = parsed.objectKind!;
      const objectName = parsed.objectName!;
      const normalizedTag = normalizeResourceTag(`${objectKind}:${objectName}`);

      let scopedRealm: Realm | null = null;
      if (parsed.realmRef) {
        scopedRealm = resolveVisibleRealm({
          realms,
          orgId,
          ref: parsed.realmRef,
          scope,
        });
      }

      const matches = allVisibleObjects.filter((o) => {
        if (scopedRealm && o.realmId !== scopedRealm.id) return false;
        return (
          o.kind.toLowerCase() === objectKind &&
          o.name.toLowerCase() === objectName.toLowerCase()
        );
      });

      if (!scopedRealm && matches.length >= 2) {
        const distinctRealms = new Set(matches.map((m) => m.realmId));
        if (distinctRealms.size >= 2) {
          if (!firstExactAmbiguous) {
            const candidatePairs = matches
              .map((m) => ({
                ref: formatRealmQualifiedObjectRef(
                  vis.getSanitizedRealmPath(m.realmId),
                  m.kind,
                  m.name,
                ),
                id: m.id,
                realmId: m.realmId,
                inactive: isObjectInactive(m),
              }))
              .sort((a, b) =>
                compareAmbiguousObjectCandidates(a, b, explicitInRealm?.id),
              );
            const candidates = candidatePairs.map((c) => c.ref);
            const explicitMatches = explicitInRealm
              ? candidatePairs.filter((c) => c.realmId === explicitInRealm.id)
              : [];
            const hasUniqueExplicitMatch = explicitMatches.length === 1;
            const inArg = explicitInRealm
              ? formatShellSafeArg(explicitInRealm.path)
              : "<realm>";
            const aboutArg = hasUniqueExplicitMatch
              ? formatShellSafeObjectRef(
                  explicitMatches[0]!.ref,
                  explicitMatches[0]!.id,
                )
              : "<candidate>";
            firstExactAmbiguous = {
              trimmed,
              objectKind,
              objectName,
              candidates,
              inArg,
              aboutArg,
              replacementRawRef: hasUniqueExplicitMatch
                ? explicitMatches[0]!.ref
                : undefined,
              replacementObjectId: hasUniqueExplicitMatch
                ? explicitMatches[0]!.id
                : undefined,
            };
            exactAmbiguousInputs.add(trimmed);
          } else if (
            trimmed.toLowerCase() === firstExactAmbiguous.trimmed.toLowerCase()
          ) {
            exactAmbiguousInputs.add(trimmed);
          }
          continue;
        }
      }

    if (matches.length >= 1) {
      objectIds.push(matches[0]!.id);
      resolvedRawInputs.add(trimmed);
      resolvedObjectIdsByRaw.set(trimmed, matches[0]!.id);
      continue;
    }

    // Check matching visible active thing record (strictly within readableLedgerIds)
    const thingRealms = scopedRealm
      ? scope.readableLedgerIds.includes(scopedRealm.id)
        ? [scopedRealm.id]
        : []
      : scope.readableLedgerIds;
    const thingMatches =
      thingRealms.length === 0
        ? []
        : [
            ...db.findRecordsByExternalRef(
              orgId,
              normalizedTag,
              thingRealms,
              ["secret"],
            ),
            ...(objectKind === "thing"
              ? db.findRecordsByExternalRef(
                  orgId,
                  objectName,
                  thingRealms,
                  ["secret"],
                )
              : []),
          ].filter(
            (r) =>
              r.kind === "thing" &&
              r.status === "active" &&
              r.redactedAt === null &&
              r.sensitivity !== "secret" &&
              vis.canSeeRecord(r),
          );

    if (thingMatches.length > 0) {
      if (!thingId) {
        thingId = thingMatches[0]!.thingId ?? thingMatches[0]!.id;
      }
      resourceTags.push(normalizedTag);
      resolvedRawInputs.add(trimmed);
      continue;
    }

    // Same-kind unique visible explicit non-path alias OR normalized own object name resolution
    // Strictly skips `/`-prefixed inputs and `/`-prefixed V8 path aliases, and NEVER inspects hidden objects.
    if (allowAliasResolution && !objectName.startsWith("/")) {
      const normTarget = normalizeAlias(objectName);
      if (normTarget.length > 0) {
        const sameKindObjects = allVisibleObjects.filter((o) => {
          if (scopedRealm && o.realmId !== scopedRealm.id) return false;
          return o.kind.toLowerCase() === objectKind;
        });

        if (sameKindObjects.length > 0) {
          const aliasesByObj = getAliasesByObject();
          const aliasMatches: Array<{
            obj: MindObject;
            matchedBy: "alias" | "normalized_name";
            matchedAlias?: string;
          }> = [];

          for (const obj of sameKindObjects) {
            const ownNameNorm = normalizeAlias(obj.name);
            const normalizedNameHit =
              !obj.name.startsWith("/") && ownNameNorm === normTarget;

            const explicitAliasRow = (aliasesByObj.get(obj.id) ?? []).find(
              (a) =>
                a.isExplicit &&
                !a.alias.trim().startsWith("/") &&
                !a.aliasNorm.startsWith("/") &&
                a.aliasNorm === normTarget,
            );

            if (normalizedNameHit) {
              aliasMatches.push({
                obj,
                matchedBy: "normalized_name",
              });
            } else if (explicitAliasRow) {
              aliasMatches.push({
                obj,
                matchedBy: "alias",
                matchedAlias: explicitAliasRow.alias,
              });
            }
          }

          if (aliasMatches.length === 1) {
            const hit = aliasMatches[0]!;
            const canonicalRef = formatCanonicalObjectRef(
              hit.obj,
              vis.getSanitizedRealmPath(hit.obj.realmId),
              getDupKeys(),
            );
            objectIds.push(hit.obj.id);
            resolvedRawInputs.add(trimmed);
            resolvedObjectIdsByRaw.set(trimmed, hit.obj.id);
            const echoKey = `${trimmed}\0${hit.obj.id}`;
            if (!seenAliasEcho.has(echoKey)) {
              seenAliasEcho.add(echoKey);
              const isInactive = isObjectInactive(hit.obj);
              resolvedViaAlias.push({
                input: trimmed,
                canonicalRef,
                objectId: hit.obj.id,
                matchedBy: hit.matchedBy,
                ...(hit.matchedBy === "alias" && hit.matchedAlias
                  ? { matchedAlias: hit.matchedAlias }
                  : {}),
                ...(isInactive
                  ? {
                      inactive: true,
                      inactiveBadge: formatInactiveBadge(hit.obj),
                    }
                  : {}),
              });
            }
            continue;
          }

          if (aliasMatches.length >= 2) {
            const dupKeys = getDupKeys();
            const candidates = aliasMatches
              .map((m) => ({
                id: m.obj.id,
                ref: formatCanonicalObjectRef(
                  m.obj,
                  vis.getSanitizedRealmPath(m.obj.realmId),
                  dupKeys,
                ),
                kind: m.obj.kind,
                name: m.obj.name,
                realmId: m.obj.realmId,
                inactive: isObjectInactive(m.obj),
              }))
              .sort((a, b) =>
                compareAmbiguousObjectCandidates(a, b, explicitInRealm?.id),
              )
              .map(({ id, ref, kind, name, realmId }) => ({
                id,
                ref,
                kind,
                name,
                realmId,
              }));
            ambiguousAliases.push({
              input: trimmed,
              objectKind,
              objectName,
              candidates,
            });
            resourceTags.push(normalizedTag);
            continue;
          }
        }
      }
    }

      // Otherwise attach valid <type>:<name> resource tag and record unresolved ref for suggestions / strict mode
      unresolvedRefs.push({
        input: trimmed,
        objectKind,
        objectName,
        normalizedTag,
        scopedRealmId: scopedRealm?.id ?? null,
      });
      resourceTags.push(normalizedTag);
    } catch (err) {
      if (firstExactAmbiguous) {
        // Preserve exact-ambiguity error precedence for the first ambiguous ref;
        // ignore syntax/not-found errors on later tokens while gathering resolved siblings.
        continue;
      }
      throw err;
    }
  }

  if (firstExactAmbiguous) {
    const repairedAboutArgs = buildRepairedAboutArgs({
      originalAbout: retryContext.about,
      failedInput: firstExactAmbiguous.trimmed,
      failedInputs: exactAmbiguousInputs,
      resolvedRawInputs,
      resolvedObjectIdsByRaw,
      replacementRawRef: firstExactAmbiguous.replacementRawRef,
      replacementObjectId: firstExactAmbiguous.replacementObjectId,
      replacementSafeArg: firstExactAmbiguous.aboutArg,
    });
    throw new MindError(
      "AMBIGUOUS_REF",
      `Object "${firstExactAmbiguous.objectKind}:${firstExactAmbiguous.objectName}" exists in ${firstExactAmbiguous.candidates.length} visible realms`,
      {
        candidates: firstExactAmbiguous.candidates,
        try: formatAboutCommandTryHint(
          command,
          firstExactAmbiguous.inArg,
          repairedAboutArgs,
          retryContext,
        ),
      },
    );
  }

  return {
    objectIds: Array.from(new Set(objectIds)).sort(),
    resourceTags: Array.from(new Set(resourceTags)).sort(),
    ...(thingId ? { thingId } : {}),
    resolvedViaAlias,
    ambiguousAliases,
    unresolvedRefs,
    resolvedRawInputs,
    resolvedObjectIdsByRaw,
  };
}

/**
 * Resolves `changes --about <objRef>` into a SQL-pushable `ChangeLogAboutFilter`.
 * Uses the exact same visibility-checked resolver as `show`/`ls`/`search` so hidden vs
 * nonexistent objects return byte-identical opaque `NOT_FOUND` errors (`V9` / `L3`).
 */
export function resolveChangeAboutFilter(params: {
  db: DbPort;
  realms: Realm[];
  orgId: string;
  aboutRef: string;
  scope: AccessScope;
  vis: VisibilityHelpers;
}): ChangeLogAboutFilter {
  const trimmed = params.aboutRef.trim();
  const parsed = parseRefSyntax(trimmed);
  if (parsed.kind !== "object") {
    throw new MindError(
      "INVALID_REF",
      `Invalid --about reference "${params.aboutRef}": expected <kind>:<name>, /<realm>/<kind>:<name>, or obj_...`,
      { try: "meru-mind changes --since 0 --about service:api" },
    );
  }
  const resolved = resolveUnifiedObjectRead({
    db: params.db,
    realms: params.realms,
    orgId: params.orgId,
    parsed,
    scope: params.scope,
    vis: params.vis,
    verb: "show",
    allowEmpty: false,
  });

  let objectIds: string[] = [];
  if (resolved.object) {
    const allVisibleObjects = params.vis.sanitizeObjects(
      params.db.listObjects({
        orgId: params.orgId,
        realmIds: params.scope.readableLedgerIds,
      }),
    );
    objectIds = [
      resolved.object.id,
      ...getDescendantObjectIds(allVisibleObjects, resolved.object.id),
    ];
  }

  let resourceTag: string | null = null;
  try {
    resourceTag = normalizeResourceTag(
      `${resolved.objectKind}:${resolved.objectName}`,
    );
  } catch {
    resourceTag = null;
  }

  return {
    objectIds,
    resourceTag,
    scopedRealmId: resolved.scopedRealmId,
    thingEntryIds: resolved.thingEntryIds ?? [],
  };
}

export interface ReadOnlyPathAliasFallbackResult {
  object: MindObject;
  canonicalRef: string;
  resolvedFrom: string;
}

/**
 * V8 read-only path-alias fallback (S7, S8, S9, T1 #18-#21).
 *
 * MUST ONLY be called from `SeaEngine.show` and `SeaEngine.ls` for positional `/path` refs
 * AFTER `resolveVisibleRealm` throws its opaque `NOT_FOUND` error. NEVER call from
 * `resolveVisibleRealm` or any write path, `--in`, `@mounted/`, `file:`, or `realm_...`.
 *
 * - 0 visible matches: rethrows the EXACT `originalError` untouched (byte-identical to v0.7.0).
 * - >= 2 visible matches: throws `AMBIGUOUS_REF` listing strictly visible canonical candidates.
 * - 1 unique visible match: returns `{ object, canonicalRef, resolvedFrom }`.
 */
export function resolveReadOnlyPathAliasFallback(params: {
  db: DbPort;
  orgId: string;
  rawRef: string;
  scope: AccessScope;
  vis: VisibilityHelpers;
  verb: "show" | "ls";
  originalError: unknown;
}): ReadOnlyPathAliasFallbackResult {
  const { db, orgId, rawRef, scope, vis, verb, originalError } = params;
  if (!(originalError instanceof MindError) || originalError.code !== "NOT_FOUND") {
    throw originalError;
  }
  const trimmed = rawRef.trim();
  // Strictly `/<segment>(/<segment>)*` (excludes `/`, `@mounted/...`, `file:...`, `realm_...`, and `:`)
  if (!trimmed.startsWith("/") || !PATH_ALIAS_RE.test(trimmed)) {
    throw originalError;
  }

  const rawMatches = db.findObjectsByExactPathAlias({
    orgId,
    pathAliasNorm: trimmed.toLowerCase(),
    visibleRealmIds: scope.readableLedgerIds,
  });
  if (rawMatches.length === 0) {
    throw originalError;
  }

  const allVisibleObjects = vis.sanitizeObjects(
    db.listObjects({
      orgId,
      realmIds: scope.readableLedgerIds,
    }),
  );
  const dupKeys = computeDuplicateObjectKeys(allVisibleObjects);
  const visibleMatches = vis.sanitizeObjects(rawMatches);

  if (visibleMatches.length === 0) {
    throw originalError;
  }

  if (visibleMatches.length >= 2) {
    const candidatePairs = visibleMatches
      .map((o) => ({
        ref: formatCanonicalObjectRef(
          o,
          vis.getSanitizedRealmPath(o.realmId),
          dupKeys,
        ),
        id: o.id,
      }))
      .sort((a, b) => a.ref.localeCompare(b.ref));
    const candidates = candidatePairs.map((c) => c.ref);
    const firstSafe = formatShellSafeObjectRef(
      candidatePairs[0]!.ref,
      candidatePairs[0]!.id,
    );
    throw new MindError(
      "AMBIGUOUS_REF",
      `Path alias "${trimmed}" matched ${candidates.length} visible objects`,
      {
        candidates,
        try: `meru-mind ${verb} ${firstSafe}`,
      },
    );
  }

  const obj = visibleMatches[0]!;
  const canonicalRef = formatCanonicalObjectRef(
    obj,
    vis.getSanitizedRealmPath(obj.realmId),
    dupKeys,
  );
  return {
    object: obj,
    canonicalRef,
    resolvedFrom: trimmed,
  };
}
