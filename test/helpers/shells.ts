import fs from "node:fs";
import path from "node:path";

const BASH_PATH = "/bin/bash";
const ZSH_PATH = "/bin/zsh";

const HARDCODED_SHELL_PATH_RE =
  /(?:^|[^A-Za-z0-9_])\/+(?:\.\/+)*(?:usr\/+(?:\.\/+)*(?:local\/+(?:\.\/+)*)?)?bin\/+(?:\.\/+)*(?:zsh|bash|sh)\b/;

/**
 * Resolves the shells used for copy-and-run ANSI-C (`$'...'`) CLI hint replay tests.
 * - `bash` is always required.
 * - `zsh` is included whenever installed on the host (e.g. macOS and zsh-equipped Linux CI).
 * - Setting `MERU_REQUIRE_ZSH=1` (used in GitHub Actions workflows after installing `zsh`)
 *   turns a missing `zsh` binary into an explicit test failure so bash+zsh parity is never
 *   silently lost in CI.
 */
export function resolveReplayShells(options?: {
  existsSync?: (p: string) => boolean;
  env?: NodeJS.ProcessEnv;
}): { bash: string; replayShells: readonly string[] } {
  const exists = options?.existsSync ?? fs.existsSync;
  const env = options?.env ?? process.env;
  if (!exists(BASH_PATH)) {
    throw new Error(`Required shell "${BASH_PATH}" not found on this host.`);
  }
  const hasZsh = exists(ZSH_PATH);
  if (env.MERU_REQUIRE_ZSH === "1" && !hasZsh) {
    throw new Error(
      `MERU_REQUIRE_ZSH=1 is set, but "${ZSH_PATH}" is not installed on this host.`,
    );
  }
  return {
    bash: BASH_PATH,
    replayShells: hasZsh ? [BASH_PATH, ZSH_PATH] : [BASH_PATH],
  };
}

function decodeUtf16Be(buf: Buffer): string {
  const evenLen = buf.length - (buf.length % 2);
  const swapped = Buffer.allocUnsafe(evenLen);
  for (let i = 0; i < evenLen; i += 2) {
    swapped[i] = buf[i + 1]!;
    swapped[i + 1] = buf[i]!;
  }
  return swapped.toString("utf16le");
}

function bufferContainsHardcodedShellPath(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  // Always check UTF-8/ASCII (even when the buffer also contains embedded NUL bytes).
  if (HARDCODED_SHELL_PATH_RE.test(buf.toString("utf8"))) {
    return true;
  }
  // When NUL bytes are present, also scan UTF-16LE and UTF-16BE across full buffer
  // at both even and odd byte alignments (handles BOM-marked, BOM-less, odd-length,
  // and CJK-heavy UTF-16 files without sampling heuristics).
  if (buf.includes(0) && buf.length >= 2) {
    const startOffsets = buf.length % 2 === 0 ? [0] : [0, 1];
    for (const offset of startOffsets) {
      const slice = offset === 0 ? buf : buf.subarray(offset);
      const evenLen = slice.length - (slice.length % 2);
      if (evenLen < 2) continue;
      const aligned = slice.subarray(0, evenLen);
      if (HARDCODED_SHELL_PATH_RE.test(aligned.toString("utf16le"))) return true;
      if (HARDCODED_SHELL_PATH_RE.test(decodeUtf16Be(aligned))) return true;
    }
  }
  return false;
}

/**
 * Scans `rootDir` recursively across ALL regular and symlinked files/directories
 * (UTF-8 and UTF-16LE/BE with or without BOM, exempting ONLY the non-symlink
 * `allowedHelperPath`) for hardcoded absolute shell paths
 * (`/bin/*`, `/usr/bin/*`, `/usr/local/bin/*` for sh/bash/zsh), while permitting
 * portable `#!/usr/bin/env bash` shebangs.
 */
export function findHardcodedShellPathViolations(
  rootDir: string,
  allowedHelperPath: string = path.resolve("test/helpers/shells.ts"),
): string[] {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedAllowed = path.resolve(allowedHelperPath);
  let resolvedRootReal: string | null = null;
  try {
    resolvedRootReal = fs.realpathSync(resolvedRoot);
  } catch {
    resolvedRootReal = null;
  }
  let resolvedAllowedReal: string | null = null;
  try {
    resolvedAllowedReal = fs.realpathSync(resolvedAllowed);
  } catch {
    resolvedAllowedReal = null;
  }

  let allowedRel: string | null = null;
  const directRel = path.relative(resolvedRoot, resolvedAllowed);
  if (directRel && !directRel.startsWith("..") && !path.isAbsolute(directRel)) {
    allowedRel = directRel;
  } else if (resolvedRootReal && resolvedAllowedReal) {
    const realRel = path.relative(resolvedRootReal, resolvedAllowedReal);
    if (realRel && !realRel.startsWith("..") && !path.isAbsolute(realRel)) {
      allowedRel = realRel;
    }
  }

  const offenders: string[] = [];
  const initialAncestors = new Set<string>();
  if (resolvedRootReal) {
    initialAncestors.add(resolvedRootReal);
  }

  const walk = (
    dir: string,
    viaSymlink: boolean,
    ancestors: ReadonlySet<string>,
  ) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const isLink = entry.isSymbolicLink();
      if (isLink) {
        try {
          const linkTarget = fs.readlinkSync(full);
          if (HARDCODED_SHELL_PATH_RE.test(linkTarget)) {
            offenders.push(path.relative(resolvedRoot, full));
            continue;
          }
        } catch {
          // ignore unreadable symlink target
        }
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        // Broken symlink (whose target did not hardcode a shell path) or transient unreadable entry.
        continue;
      }
      if (stat.isDirectory()) {
        let realDir: string;
        try {
          realDir = fs.realpathSync(full);
        } catch {
          continue;
        }
        // Break ancestor cycles without recursing infinitely, while still flagging any cyclic
        // symlink (e.g. `ln -s . test/.cycle`) that re-exposes the exempt helper outside its direct path.
        if (ancestors.has(realDir)) {
          if (resolvedAllowedReal) {
            const relFromTarget = path.relative(realDir, resolvedAllowedReal);
            if (
              relFromTarget &&
              !relFromTarget.startsWith("..") &&
              !path.isAbsolute(relFromTarget)
            ) {
              try {
                const buf = fs.readFileSync(resolvedAllowedReal);
                if (bufferContainsHardcodedShellPath(buf)) {
                  offenders.push(
                    path.relative(resolvedRoot, path.join(full, relFromTarget)),
                  );
                }
              } catch {
                // ignore unreadable helper
              }
            }
          }
          continue;
        }
        const nextAncestors = new Set(ancestors);
        nextAncestors.add(realDir);
        walk(full, viaSymlink || isLink, nextAncestors);
      } else if (stat.isFile()) {
        const rel = path.relative(resolvedRoot, full);
        if (!viaSymlink && !isLink && allowedRel !== null && rel === allowedRel) {
          continue;
        }
        const buf = fs.readFileSync(full);
        if (bufferContainsHardcodedShellPath(buf)) {
          offenders.push(rel);
        }
      }
    }
  };

  walk(resolvedRoot, false, initialAncestors);
  return offenders.sort((a, b) => a.localeCompare(b));
}

const resolved = resolveReplayShells();
export const BASH_SHELL: string = resolved.bash;
export const REPLAY_SHELLS: readonly string[] = resolved.replayShells;
