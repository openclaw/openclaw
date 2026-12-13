/**
 * Session tool path normalization helpers.
 *
 * Expands user/file URL inputs and resolves read/write paths against the active cwd with macOS filename variants.
 */
import { basename, isAbsolute, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { expandHomePrefix, resolveOsHomeDir } from "../../../infra/home-dir.js";
import { preserveAtPrefixedRelativePath } from "../../path-policy.js";
import { normalizeFileReferencePrefix } from "../../sandbox-paths.js";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";
function normalizeUnicodeSpaces(str: string): string {
  return str.replace(UNICODE_SPACES, " ");
}

function tryMacOSScreenshotPath(filePath: string): string {
  return filePath.replace(/ (?=(?:AM|PM)(?:\b|\.))/gi, NARROW_NO_BREAK_SPACE);
}

/** Expand OS-home syntax without treating a POSIX backslash as a separator. */
export function expandOsHomePrefix(filePath: string): string {
  const isHomePath =
    filePath === "~" ||
    filePath.startsWith("~/") ||
    (process.platform === "win32" && filePath.startsWith("~\\"));
  if (!isHomePath) {
    return filePath;
  }
  const home = resolveOsHomeDir();
  return home ? expandHomePrefix(filePath, { home }) : filePath;
}

export function expandFileToolPath(filePath: string): string {
  const normalized = normalizeFileReferencePrefix(filePath);
  if (normalized.startsWith("file://")) {
    try {
      return fileURLToPath(normalized);
    } catch {
      return normalized;
    }
  }
  return expandOsHomePrefix(normalized);
}

/**
 * Resolve a path relative to the given cwd.
 * Handles ~ expansion and absolute paths.
 */
export function resolveToCwd(filePath: string, cwd: string): string {
  const expanded = expandFileToolPath(filePath);
  return isAbsolute(expanded) ? expanded : resolvePath(cwd, expanded);
}

/** Expand shell drive aliases before native Windows containment checks or I/O. */
export function normalizeLocalWindowsDrivePath(filePath: string): string {
  if (process.platform !== "win32") {
    return filePath;
  }
  // Preserve dot segments so the existing containment owner can inspect the path.
  return filePath.replace(
    /^(@?)\/(?:(?:cygdrive|mnt)\/)?([a-z])(?:\/|$)(.*)$/i,
    (_match, reference: string, drive: string, suffix: string) =>
      `${reference}${drive.toUpperCase()}:\\${suffix.replaceAll("/", "\\")}`,
  );
}

/** Resolve local file paths using the filesystem that owns literal @ names. */
export function resolveLocalPathToCwd(filePath: string, cwd: string): string {
  const localPath = normalizeLocalWindowsDrivePath(filePath);
  return resolveToCwd(preserveAtPrefixedRelativePath(localPath, cwd), cwd);
}

function collectReadPathVariants(filePath: string, includeNfd: boolean): string[] {
  const variants = new Set<string>();
  const fileName = basename(filePath);
  const parentPrefix = filePath.slice(0, filePath.length - fileName.length);
  // The caller may already have authorized the parent directory. Only vary the
  // basename so a fallback cannot escape that validated boundary.
  const asciiSpace = normalizeUnicodeSpaces(fileName);
  for (const spaced of [asciiSpace, tryMacOSScreenshotPath(asciiSpace)]) {
    const straightQuotes = spaced.replace(/[\u2018\u2019]/g, "'");
    const curlyQuotes = spaced.replace(/['\u2018]/g, "\u2019");
    for (const quoted of [straightQuotes, curlyQuotes]) {
      variants.add(`${parentPrefix}${quoted.normalize("NFC")}`);
      // macOS filesystems resolve NFC/NFD spellings to the same entry; probing both
      // makes one file look ambiguous. Other platforms can store both distinctly.
      if (includeNfd) {
        variants.add(`${parentPrefix}${quoted.normalize("NFD")}`);
      }
    }
  }
  variants.delete(filePath);
  return [...variants];
}

/** Equivalent filename spellings worth probing after an exact read path misses. */
export function getReadPathVariants(filePath: string): string[] {
  return collectReadPathVariants(filePath, process.platform !== "darwin");
}

/** Every spelling an exact read or its fallback probes can accept. */
export function getReadQueuePaths(filePath: string): string[] {
  return [filePath, ...collectReadPathVariants(filePath, true)];
}
