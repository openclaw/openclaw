import { basename, isAbsolute, resolve as resolvePath } from "node:path";
import { fileURLToPath } from "node:url";
import { hasErrnoCode } from "../../../infra/errors.js";
import { expandHomePrefix, resolveOsHomeDir } from "../../../infra/home-dir.js";
import {
  preserveAtPrefixedRelativePath,
  preserveLocalAtPrefixedRelativePath,
} from "../../path-policy.js";
import { normalizeFileReferencePrefix } from "../../sandbox-paths.js";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const NARROW_NO_BREAK_SPACE = "\u202F";
function normalizeUnicodeSpaces(str: string): string {
  return str.replace(UNICODE_SPACES, " ");
}

function tryMacOSScreenshotPath(filePath: string): string {
  return filePath.replace(/ (?=(?:AM|PM)(?:\b|\.))/gi, NARROW_NO_BREAK_SPACE);
}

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

export function resolveToCwd(filePath: string, cwd: string): string {
  const expanded = expandFileToolPath(filePath);
  return isAbsolute(expanded) ? expanded : resolvePath(cwd, expanded);
}

export function normalizeLocalWindowsDrivePath(filePath: string): string {
  if (process.platform !== "win32") {
    return filePath;
  }
  return filePath.replace(
    /^(@?)\/(?:(?:cygdrive|mnt)\/)?([a-z])(?:\/|$)(.*)$/i,
    (_match, reference: string, drive: string, suffix: string) =>
      `${reference}${drive.toUpperCase()}:\\${suffix.replaceAll("/", "\\")}`,
  );
}

export function resolveLocalPathToCwd(filePath: string, cwd: string): string {
  const localPath = normalizeLocalWindowsDrivePath(filePath);
  return resolveToCwd(preserveAtPrefixedRelativePath(localPath, cwd), cwd);
}

export async function resolveLocalPathToCwdAsync(
  filePath: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  const localPath = normalizeLocalWindowsDrivePath(filePath);
  return resolveToCwd(await preserveLocalAtPrefixedRelativePath(localPath, cwd, signal), cwd);
}

function collectReadPathVariants(filePath: string, includeNfd: boolean): string[] {
  const variants = new Set<string>();
  const fileName = basename(filePath);
  const parentPrefix = filePath.slice(0, filePath.length - fileName.length);
  const asciiSpace = normalizeUnicodeSpaces(fileName);
  for (const spaced of [asciiSpace, tryMacOSScreenshotPath(asciiSpace)]) {
    const straightQuotes = spaced.replace(/[\u2018\u2019]/g, "'");
    const curlyQuotes = spaced.replace(/['\u2018]/g, "\u2019");
    for (const quoted of [straightQuotes, curlyQuotes]) {
      variants.add(`${parentPrefix}${quoted.normalize("NFC")}`);
      if (includeNfd) {
        variants.add(`${parentPrefix}${quoted.normalize("NFD")}`);
      }
    }
  }
  variants.delete(filePath);
  return [...variants];
}

function getReadPathVariants(filePath: string): string[] {
  return collectReadPathVariants(filePath, process.platform !== "darwin");
}

export type ReadPathSelection =
  | { kind: "exact"; absolutePath: string }
  | { kind: "variant"; absolutePath: string }
  | { kind: "ambiguous"; matches: string[]; error: unknown }
  | { kind: "missing"; error: unknown };

export async function selectReadPath(
  absolutePath: string,
  access: (candidate: string, signal?: AbortSignal) => Promise<unknown>,
  signal?: AbortSignal,
): Promise<ReadPathSelection> {
  try {
    await access(absolutePath, signal);
    return { kind: "exact", absolutePath };
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
      throw error;
    }
    const matches: string[] = [];
    for (const candidate of getReadPathVariants(absolutePath)) {
      try {
        await access(candidate, signal);
        matches.push(candidate);
      } catch (candidateError) {
        if (!hasErrnoCode(candidateError, "ENOENT") && !hasErrnoCode(candidateError, "ENOTDIR")) {
          throw candidateError;
        }
      }
    }
    if (matches.length > 1) {
      return { kind: "ambiguous", matches, error };
    }
    const match = matches[0];
    return match === undefined
      ? { kind: "missing", error }
      : { kind: "variant", absolutePath: match };
  }
}

export function getReadQueuePaths(filePath: string): string[] {
  return [filePath, ...collectReadPathVariants(filePath, true)];
}
