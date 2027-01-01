import { createHash } from "node:crypto";
import type { BigIntStats, Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isHardlinkFallbackError, publishFileExclusive } from "@openclaw/fs-safe/durability";
import {
  probePathSuffixAliasesSync,
  sameFileIdentity,
  sha256File,
} from "openclaw/plugin-sdk/file-access-runtime";
import { hasNodeErrorCode, lstatIfExists } from "openclaw/plugin-sdk/path-existence-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import pLimit from "p-limit";

export const DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS = ["hooks", "git-hooks", ".git"] as const;
const MIRROR_OWNER_DIR = ".openclaw-mirror-owner";
const NESTED_GIT_EXCLUDE_DIRS = [".git"] as const;
const COPY_TREE_FS_CONCURRENCY = 16;
type PreservedEntry = "none" | "other" | "metadata";

export async function isOwnedMirrorStage(directory: string): Promise<boolean> {
  const owner = path.join(directory, MIRROR_OWNER_DIR);
  if (!(await lstatIfExists(owner, "ENOENT"))?.isDirectory()) {
    return false;
  }
  const marker = await lstatIfExists(path.join(owner, ".git"), "ENOENT");
  return marker?.isFile() === true && marker.size === 0;
}

async function lstatBufferIfExists(pathBuffer: Buffer): Promise<Stats | undefined> {
  try {
    return await fs.lstat(pathBuffer);
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
}

async function isOwnedMirrorStageBuffer(directoryPath: Buffer): Promise<boolean> {
  const owner = Buffer.concat([directoryPath, Buffer.from(`${path.sep}${MIRROR_OWNER_DIR}`)]);
  const ownerStats = await lstatBufferIfExists(owner);
  if (!ownerStats?.isDirectory()) {
    return false;
  }
  const marker = await lstatBufferIfExists(Buffer.concat([owner, Buffer.from(`${path.sep}.git`)]));
  return marker?.isFile() === true && marker.size === 0;
}

function normalizeMirrorExcludedName(name: string, literalNames: boolean): string {
  return literalNames ? name.toLowerCase() : normalizeLowercaseStringOrEmpty(name);
}

const MIRROR_ALIAS_FOLD_IGNORED = /[\u200B-\u200D\uFEFF]/gu;

export const MIRROR_ALIAS_LOOKUP_INCONCLUSIVE =
  "OpenShell mirror creation alias lookup was inconclusive; choose a different destination name or use remote mode";

function mirrorAliasFold(name: string): string {
  return name.normalize("NFC").replace(MIRROR_ALIAS_FOLD_IGNORED, "").toUpperCase();
}

function hasKnownMirrorIdentity(
  left: { dev: bigint | number; ino: bigint | number },
  right: { dev: bigint | number; ino: bigint | number },
): boolean {
  return (
    process.platform !== "win32" ||
    (left.dev !== 0n && left.ino !== 0n && right.dev !== 0n && right.ino !== 0n)
  );
}

function createExcludeMatcher(
  hostRoot: string,
  relativeDir: string,
  excludeDirs?: readonly string[],
) {
  const literalNames = excludeDirs === NESTED_GIT_EXCLUDE_DIRS;
  const excluded = new Set((excludeDirs ?? []).map((d) => normalizeLowercaseStringOrEmpty(d)));
  let aliases: Promise<ShadowMatcher> | undefined;
  return async (name: string) => {
    if (excluded.has(normalizeMirrorExcludedName(name, literalNames))) {
      return true;
    }
    if (
      excluded.size === 0 ||
      (process.platform !== "win32" &&
        /^[ -~]+$/u.test(name) &&
        [...excluded].every((entry) => /^[ -~]+$/u.test(entry)))
    ) {
      return false;
    }
    const relative = (entry: string) => (relativeDir ? `${relativeDir}/${entry}` : entry);
    aliases ??= createMirrorShadowMatcher(hostRoot, [...excluded].map(relative));
    return (await aliases)(relative(name));
  };
}

function nestedMirrorExclusions(excludeDirs?: readonly string[]) {
  return excludeDirs?.some((entry) => normalizeLowercaseStringOrEmpty(entry) === ".git")
    ? NESTED_GIT_EXCLUDE_DIRS
    : undefined;
}

type MirrorResolvedEntry = {
  name: string;
  stats: BigIntStats;
};
type MirrorDirectoryNameCacheEntry = {
  names: string[];
  nameSet: Set<string>;
  dev: bigint;
  ino: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

const MIRROR_DIRECTORY_NAME_CACHE_LIMIT = 128;
const mirrorDirectoryNameCache = new Map<string, MirrorDirectoryNameCacheEntry>();

function cacheMirrorDirectoryNames(parentDir: string, entry: MirrorDirectoryNameCacheEntry) {
  mirrorDirectoryNameCache.set(parentDir, entry);
  while (mirrorDirectoryNameCache.size > MIRROR_DIRECTORY_NAME_CACHE_LIMIT) {
    const oldest = mirrorDirectoryNameCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    mirrorDirectoryNameCache.delete(oldest);
  }
}

async function mirrorReadDirectoryNames(
  parentDir: string,
  refresh = false,
): Promise<{ names: string[]; nameSet: Set<string> }> {
  try {
    const stats = await fs.lstat(parentDir, { bigint: true });
    const cached = refresh ? undefined : mirrorDirectoryNameCache.get(parentDir);
    if (
      cached &&
      cached.dev === stats.dev &&
      cached.ino === stats.ino &&
      cached.mtimeNs === stats.mtimeNs &&
      cached.ctimeNs === stats.ctimeNs
    ) {
      return cached;
    }
    const names = await fs.readdir(parentDir);
    cacheMirrorDirectoryNames(parentDir, {
      names,
      nameSet: new Set(names),
      dev: stats.dev,
      ino: stats.ino,
      mtimeNs: stats.mtimeNs,
      ctimeNs: stats.ctimeNs,
    });
    return { names, nameSet: new Set(names) };
  } catch (error) {
    mirrorDirectoryNameCache.delete(parentDir);
    throw error;
  }
}

async function mirrorReadDirectoryNamesStrict(
  parentDir: string,
  directoryRemotePath: string,
  publishedNames?: ReadonlySet<string>,
): Promise<string[]> {
  const bufferNames = await fs.readdir(parentDir, { encoding: "buffer" });
  const names: string[] = [];
  const parentPrefix = parentDir.endsWith(path.sep)
    ? Buffer.from(parentDir)
    : Buffer.from(`${parentDir}${path.sep}`);
  for (const nameBuffer of bufferNames) {
    const name = nameBuffer.toString("utf8");
    if (publishedNames && !publishedNames.has(name)) {
      continue;
    }
    if (Buffer.from(name, "utf8").equals(nameBuffer)) {
      names.push(name);
      continue;
    }
    if (publishedNames) {
      continue;
    }
    const entryPath = Buffer.concat([parentPrefix, nameBuffer]);
    let stats: Stats;
    try {
      stats = await fs.lstat(entryPath);
    } catch (error) {
      if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
        continue;
      }
      throw error;
    }
    if (!stats.isFile() && !stats.isDirectory()) {
      continue;
    }
    if (stats.isDirectory() && (await isOwnedMirrorStageBuffer(entryPath))) {
      continue;
    }
    throw new Error(
      `Sandbox copy listing failed (invalid UTF-8 name): cannot list ${directoryRemotePath}. Remove or rename the entry and retry.`,
    );
  }
  return names;
}

async function mirrorFindEntryByIdentity(
  parentDir: string,
  entries: readonly string[],
  requestedStats: BigIntStats,
): Promise<MirrorResolvedEntry | undefined> {
  for (const entry of entries) {
    let entryStats: BigIntStats;
    try {
      entryStats = await fs.lstat(path.join(parentDir, entry), { bigint: true });
    } catch (error) {
      if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
        continue;
      }
      throw error;
    }
    if (sameFileIdentity(requestedStats, entryStats)) {
      return { name: entry, stats: entryStats };
    }
  }
  return undefined;
}

async function mirrorResolveEntry(
  parentDir: string,
  requestedName: string,
): Promise<MirrorResolvedEntry | undefined> {
  const requestedPath = path.join(parentDir, requestedName);
  let requestedStats: BigIntStats;
  try {
    requestedStats = await fs.lstat(requestedPath, { bigint: true });
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
  let entries: { names: string[]; nameSet: Set<string> };
  try {
    entries = await mirrorReadDirectoryNames(parentDir);
  } catch (error) {
    if (hasNodeErrorCode(error, "EACCES") || hasNodeErrorCode(error, "EPERM")) {
      return { name: requestedName, stats: requestedStats };
    }
    throw error;
  }
  if (entries.nameSet.has(requestedName)) {
    return { name: requestedName, stats: requestedStats };
  }
  const matched = await mirrorFindEntryByIdentity(parentDir, entries.names, requestedStats);
  if (matched) {
    return matched;
  }
  let refreshed: { names: string[]; nameSet: Set<string> };
  try {
    refreshed = await mirrorReadDirectoryNames(parentDir, true);
  } catch (error) {
    if (hasNodeErrorCode(error, "EACCES") || hasNodeErrorCode(error, "EPERM")) {
      return { name: requestedName, stats: requestedStats };
    }
    throw error;
  }
  if (refreshed.nameSet.has(requestedName)) {
    return { name: requestedName, stats: requestedStats };
  }
  return (
    (await mirrorFindEntryByIdentity(parentDir, refreshed.names, requestedStats)) ?? {
      name: requestedName,
      stats: requestedStats,
    }
  );
}

async function mirrorRemovedShadowPrefixes(
  hostRoot: string,
  shadowPaths: readonly string[],
): Promise<string[]> {
  const removed: string[] = [];
  for (const shadow of shadowPaths) {
    const parts = shadow.split("/").filter(Boolean);
    let cursor = hostRoot;
    const actualParts: string[] = [];
    for (const [index, part] of parts.entries()) {
      const entry = await mirrorResolveEntry(cursor, part);
      if (!entry) {
        break;
      }
      actualParts.push(entry.name);
      if (
        index === parts.length - 1 ||
        entry.stats.isSymbolicLink() ||
        !entry.stats.isDirectory()
      ) {
        removed.push(actualParts.join("/"));
        break;
      }
      cursor = path.join(cursor, entry.name);
    }
  }
  return removed;
}

async function mirrorStoredRelativeDir(hostRoot: string, relativeDir: string): Promise<string> {
  const parts = relativeDir.split("/").filter((part) => part && part !== ".");
  if (parts.length === 0) {
    return "";
  }
  let cursor = hostRoot;
  const actualParts: string[] = [];
  for (const part of parts) {
    const entry = await mirrorResolveEntry(cursor, part);
    if (!entry) {
      return relativeDir;
    }
    actualParts.push(entry.name);
    cursor = path.join(cursor, entry.name);
  }
  return actualParts.join("/");
}

export async function statMirrorWorkspaceRoot(root: string): Promise<Stats | undefined> {
  try {
    return await fs.stat(root);
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
}

export async function isMirrorPublishedPath(params: {
  hostRoot: string;
  hostPath: string;
  shadowPaths?: readonly string[];
}): Promise<boolean> {
  const relative = path.relative(params.hostRoot, params.hostPath);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return false;
  }
  const rootStats = await statMirrorWorkspaceRoot(params.hostRoot);
  if (!rootStats?.isDirectory()) {
    return false;
  }
  if (await isOwnedMirrorStage(params.hostRoot)) {
    return false;
  }
  const removedShadowPrefixes = params.shadowPaths
    ? await mirrorRemovedShadowPrefixes(params.hostRoot, params.shadowPaths)
    : [];
  const segments = relative.split(path.sep).filter(Boolean);
  let currentPath = params.hostRoot;
  const actualParts: string[] = [];
  for (const [index, segment] of segments.entries()) {
    const entry = await mirrorResolveEntry(currentPath, segment);
    if (!entry) {
      return false;
    }
    if (await matchesMirrorExcludedComponent(currentPath, entry.name, index)) {
      return false;
    }
    actualParts.push(entry.name);
    const actualRelative = actualParts.join("/");
    if (
      removedShadowPrefixes.some(
        (prefix) => actualRelative === prefix || actualRelative.startsWith(`${prefix}/`),
      )
    ) {
      return false;
    }
    if (entry.stats.isSymbolicLink()) {
      return false;
    }
    const entryPath = path.join(currentPath, entry.name);
    if (index === segments.length - 1) {
      if (entry.stats.isDirectory()) {
        return !(await isOwnedMirrorStage(entryPath));
      }
      return entry.stats.isFile();
    }
    if (!entry.stats.isDirectory() || (await isOwnedMirrorStage(entryPath))) {
      return false;
    }
    currentPath = entryPath;
  }
  return true;
}

export type MirrorAdmittedDirectoryEntry = {
  name: string;
  isDirectory: boolean;
  isFile: boolean;
};

export function mirrorExcludedNames(relativeDir: string) {
  return relativeDir ? NESTED_GIT_EXCLUDE_DIRS : DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS;
}

export function mirrorPublicationExcludes(hostRoot: string, relativeDir: string) {
  const parent = path.resolve(hostRoot, relativeDir);
  return (name: string) => matchesMirrorExcludedComponent(parent, name, relativeDir ? 1 : 0);
}

export async function listMirrorAdmittedDirectory(params: {
  publishedNames?: ReadonlySet<string>;
  hostRoot: string;
  relativeDir: string;
  rootDirectory: boolean;
  directoryPath: string;
  directoryRemotePath: string;
  publishedRoots: readonly string[];
  shadowPaths?: readonly string[];
  hostDirectoryMissing?: boolean;
  mirrorDepthOffset?: number;
}): Promise<MirrorAdmittedDirectoryEntry[]> {
  const entries: MirrorAdmittedDirectoryEntry[] = [];
  if (!params.hostDirectoryMissing) {
    const relativeDirPosix = await mirrorStoredRelativeDir(params.hostRoot, params.relativeDir);
    const depth = (params.mirrorDepthOffset ?? 0) + (relativeDirPosix ? 1 : 0);
    const removedShadowPrefixes = params.shadowPaths
      ? await mirrorRemovedShadowPrefixes(params.hostRoot, params.shadowPaths)
      : [];
    for (const name of (
      await mirrorReadDirectoryNamesStrict(
        params.directoryPath,
        params.directoryRemotePath,
        params.publishedNames,
      )
    ).toSorted()) {
      if (await matchesMirrorExcludedComponent(params.directoryPath, name, depth)) {
        continue;
      }
      const childRelativePosix = relativeDirPosix ? `${relativeDirPosix}/${name}` : name;
      if (
        removedShadowPrefixes.some(
          (prefix) => childRelativePosix === prefix || childRelativePosix.startsWith(`${prefix}/`),
        )
      ) {
        continue;
      }
      const entryPath = path.join(params.directoryPath, name);
      const stats = await lstatIfExists(entryPath, "ENOENT");
      if (!stats) {
        continue;
      }
      if (stats.isDirectory()) {
        if (await isOwnedMirrorStage(entryPath)) {
          continue;
        }
        entries.push({ name, isDirectory: true, isFile: false });
      } else if (stats.isFile()) {
        entries.push({ name, isDirectory: false, isFile: true });
      }
    }
  }
  const nestedNames = new Set<string>();
  for (const root of params.publishedRoots) {
    if (root === params.directoryRemotePath) {
      continue;
    }
    const relative = path.posix.relative(params.directoryRemotePath, root);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith("../") ||
      path.posix.isAbsolute(relative)
    ) {
      continue;
    }
    nestedNames.add(relative.split("/")[0]!);
  }
  for (const name of [...nestedNames].toSorted()) {
    if (params.publishedNames && !params.publishedNames.has(name)) {
      continue;
    }
    const existing = entries.find((entry) => entry.name === name);
    if (existing) {
      if (!existing.isDirectory) {
        existing.isDirectory = true;
        existing.isFile = false;
      }
    } else {
      entries.push({ name, isDirectory: true, isFile: false });
    }
  }
  return entries.toSorted((left, right) => left.name.localeCompare(right.name));
}

export async function isMirrorWorkdir(
  root: string,
  parts: string[],
  checkRoot: boolean,
): Promise<boolean> {
  for (const [index, part] of parts.entries()) {
    if (
      await createExcludeMatcher(
        root,
        parts.slice(0, index).join("/"),
        index === 0 ? DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS : NESTED_GIT_EXCLUDE_DIRS,
      )(part)
    ) {
      return false;
    }
  }
  let local = root;
  for (const part of checkRoot ? ["", ...parts] : parts) {
    local = path.join(local, part);
    if (
      !(await lstatIfExists(local, "ENOENT"))?.isDirectory() ||
      (await isOwnedMirrorStage(local))
    ) {
      return false;
    }
  }
  return true;
}

const DEFAULT_MIRROR_EXCLUDE_SET = new Set(
  DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS.map((entry) => normalizeLowercaseStringOrEmpty(entry)),
);
const NESTED_MIRROR_EXCLUDE_SET = new Set(
  NESTED_GIT_EXCLUDE_DIRS.map((entry) => normalizeLowercaseStringOrEmpty(entry)),
);
export async function isMirrorHostOnlyPath(
  hostRoot: string,
  parts: readonly string[],
  depthOffset = 0,
  refuseAmbiguousAlias = false,
): Promise<boolean> {
  return (await inspectMirrorHostOnlyPath(hostRoot, parts, depthOffset, refuseAmbiguousAlias))
    .hostOnly;
}

export type MirrorPathInspection = {
  hostOnly: boolean;
  directory?: string;
  blockedByNonDirectory?: "file" | "symlink" | "other";
};

export async function inspectMirrorHostOnlyPath(
  hostRoot: string,
  parts: readonly string[],
  depthOffset: number,
  refuseAmbiguousAlias: boolean,
): Promise<MirrorPathInspection> {
  if (parts.some((part) => !part || part === "." || part === "..")) {
    return { hostOnly: true };
  }
  const resolvedRoot = await resolveMirrorInspectionRoot(hostRoot);
  if (!resolvedRoot) {
    return { hostOnly: false };
  }
  let parentDirectory = resolvedRoot;
  if (await isMirrorOwnedRecoveryDirectory(parentDirectory)) {
    return { hostOnly: true };
  }
  if (!(await lstatIfExists(parentDirectory, "ENOENT_OR_ENOTDIR"))?.isDirectory()) {
    return { hostOnly: false };
  }
  for (const [index, part] of parts.entries()) {
    const candidatePath = path.join(parentDirectory, part);
    if (
      await matchesMirrorExcludedComponent(
        parentDirectory,
        part,
        depthOffset + index,
        refuseAmbiguousAlias,
      )
    ) {
      return { hostOnly: true };
    }
    if (await isMirrorOwnedRecoveryDirectory(candidatePath)) {
      return { hostOnly: true };
    }
    const candidateStats = await lstatIfExists(candidatePath, "ENOENT_OR_ENOTDIR");
    if (!candidateStats?.isDirectory()) {
      const isSymlink = candidateStats?.isSymbolicLink() === true;
      if (!isSymlink) {
        for (const [tailIndex, tailPart] of parts.slice(index + 1).entries()) {
          const tailDepth = depthOffset + index + tailIndex + 1;
          if (isLiteralMirrorExcludedName(tailPart, tailDepth)) {
            return { hostOnly: true };
          }
          if (refuseAmbiguousAlias && isAmbiguousMirrorAliasName(tailPart, tailDepth)) {
            throw new Error(MIRROR_ALIAS_LOOKUP_INCONCLUSIVE);
          }
        }
      }
      if (candidateStats && !isSymlink && index + 1 < parts.length) {
        return {
          hostOnly: false,
          blockedByNonDirectory: candidateStats.isFile() ? "file" : "other",
        };
      }
      return { hostOnly: false };
    }
    parentDirectory = candidatePath;
  }
  return { hostOnly: false, directory: parentDirectory };
}

async function resolveMirrorInspectionRoot(hostRoot: string): Promise<string | undefined> {
  try {
    return await fs.realpath(hostRoot);
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
}

export async function containsMirrorHostOnlyPath(
  hostRoot: string,
  parts: readonly string[],
  depthOffset = 0,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const walk = await inspectMirrorHostOnlyPath(hostRoot, parts, depthOffset, false);
  if (walk.hostOnly) {
    return true;
  }
  if (!walk.directory) {
    return false;
  }
  return await directoryContainsMirrorHostOnlyPath(
    walk.directory,
    depthOffset + parts.length,
    signal,
  );
}

async function isMirrorOwnedRecoveryDirectory(directory: string): Promise<boolean> {
  const stats = await lstatIfExists(directory, "ENOENT_OR_ENOTDIR");
  return stats?.isDirectory() === true && (await isOwnedMirrorStage(directory));
}

export async function isMirrorHostOnlyChild(
  parentDirectory: string,
  name: string,
  depth: number,
): Promise<boolean> {
  const candidatePath = path.join(parentDirectory, name);
  if (await isMirrorOwnedRecoveryDirectory(candidatePath)) {
    return true;
  }
  return await matchesMirrorExcludedComponent(parentDirectory, name, depth, false);
}

async function observedMirrorEntry(
  parent: string,
  listed: string[],
  name: string,
  candidate: NonNullable<Awaited<ReturnType<typeof statMirrorEntry>>>,
): Promise<string | undefined> {
  if (listed.includes(name)) {
    return name;
  }
  if (!candidate.isFile() || candidate.nlink < 2n) {
    return undefined;
  }
  // Folding can group distinct files. Only count entries with the lookup's
  // identity, and refuse ambiguity if any candidate cannot be inspected.
  const key = mirrorAliasFold(name);
  let match: string | undefined;
  for (const entry of listed) {
    if (mirrorAliasFold(entry) !== key) {
      continue;
    }
    const stats = await statMirrorEntry(path.join(parent, entry)).catch(() => undefined);
    if (!stats || !hasKnownMirrorIdentity(candidate, stats)) {
      return undefined;
    }
    if (!sameFileIdentity(candidate, stats)) {
      continue;
    }
    if (match !== undefined) {
      return undefined;
    }
    match = entry;
  }
  return match;
}

async function matchesMirrorExcludedComponent(
  parentDirectory: string,
  name: string,
  depth: number,
  refuseAmbiguousAlias = false,
): Promise<boolean> {
  if (isLiteralMirrorExcludedName(name, depth)) {
    return true;
  }
  const candidatePath = path.join(parentDirectory, name);
  const candidateStats = await statMirrorEntry(candidatePath);
  if (!candidateStats) {
    if (refuseAmbiguousAlias && isAmbiguousMirrorAliasName(name, depth)) {
      throw new Error(MIRROR_ALIAS_LOOKUP_INCONCLUSIVE);
    }
    return false;
  }
  const excludeDirs =
    depth === 0 ? DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS : NESTED_GIT_EXCLUDE_DIRS;
  for (const excluded of excludeDirs) {
    const excludedStats = await statMirrorEntry(path.join(parentDirectory, excluded));
    if (!excludedStats || !sameFileIdentity(candidateStats, excludedStats)) {
      continue;
    }
    if (!hasKnownMirrorIdentity(candidateStats, excludedStats)) {
      continue;
    }
    let listed: string[];
    try {
      listed = await fs.readdir(parentDirectory);
    } catch {
      return true;
    }
    const observedName = await observedMirrorEntry(parentDirectory, listed, name, candidateStats);
    if (!observedName) {
      return true;
    }
    let separateEntry = false;
    for (const entry of listed) {
      if (entry === observedName || mirrorAliasFold(entry) !== mirrorAliasFold(excluded)) {
        continue;
      }
      const entryStats = await statMirrorEntry(path.join(parentDirectory, entry)).catch(
        () => undefined,
      );
      if (
        entryStats &&
        sameFileIdentity(candidateStats, entryStats) &&
        hasKnownMirrorIdentity(candidateStats, entryStats)
      ) {
        separateEntry = true;
        break;
      }
    }
    if (separateEntry) {
      continue;
    }
    return true;
  }
  return false;
}

function isLiteralMirrorExcludedName(name: string, depth: number): boolean {
  const excludeSet = depth === 0 ? DEFAULT_MIRROR_EXCLUDE_SET : NESTED_MIRROR_EXCLUDE_SET;
  return excludeSet.has(normalizeMirrorExcludedName(name, depth !== 0));
}

function isAmbiguousMirrorAliasName(name: string, depth: number): boolean {
  const excludeDirs =
    depth === 0 ? DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS : NESTED_GIT_EXCLUDE_DIRS;
  const foldedName = mirrorAliasFold(name);
  return excludeDirs.some((excluded) => mirrorAliasFold(excluded) === foldedName);
}

async function directoryContainsMirrorHostOnlyPath(
  directory: string,
  depth: number,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  let names: Buffer[];
  try {
    names = await fs.readdir(directory, { encoding: "buffer" });
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
  for (const bytes of names) {
    signal?.throwIfAborted();
    const name = bytes.toString("utf8");
    if (!Buffer.from(name, "utf8").equals(bytes)) {
      throw new Error(
        "OpenShell cannot inspect a directory entry with an invalid UTF-8 name. Rename the entry on the host and retry.",
      );
    }
    const candidatePath = path.join(directory, name);
    if (await isMirrorHostOnlyChild(directory, name, depth)) {
      return true;
    }
    const child = await lstatIfExists(candidatePath, "ENOENT");
    if (
      child?.isDirectory() &&
      (await directoryContainsMirrorHostOnlyPath(candidatePath, depth + 1, signal))
    ) {
      return true;
    }
  }
  return false;
}

const runLimitedFs = pLimit(COPY_TREE_FS_CONCURRENCY);

async function regularFileSignature(file: string, mode: number): Promise<string> {
  const { digest } = await sha256File(file);
  return "f:" + (mode & 0o777) + ":" + digest;
}

type ShadowMatcher = (relative: string) => Promise<boolean>;

async function statShadowEntry(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (!hasNodeErrorCode(error, "ENOENT")) {
      throw error;
    }
    return undefined;
  }
}

async function statMirrorEntry(file: string) {
  try {
    return await fs.lstat(file, { bigint: true });
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT") || hasNodeErrorCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
}

export async function createMirrorShadowMatcher(
  root: string,
  shadows: readonly string[],
): Promise<ShadowMatcher> {
  const boundaries: { parts: string[]; parents: string[] }[] = [];
  for (const shadow of shadows) {
    const parts = shadow.split("/");
    const parents = [];
    let local = root;
    for (const part of parts) {
      parents.push(local);
      local = path.join(local, part);
      if (!(await lstatIfExists(local, "ENOENT"))?.isDirectory()) {
        break;
      }
    }
    boundaries.push({ parts, parents });
  }
  return async (relative) => {
    if (shadows.includes(relative)) {
      return true;
    }
    const names = relative.split("/");
    nextShadow: for (const { parts, parents } of boundaries) {
      if (parts.length !== names.length) {
        continue;
      }
      for (const [i, part] of parts.entries()) {
        const name = names[i]!;
        if (name === part) {
          continue;
        }
        if (
          process.platform !== "win32" &&
          /^[ -~]+$/u.test(part + name) &&
          part.toLowerCase() !== name.toLowerCase()
        ) {
          continue nextShadow;
        }
        const parent = parents[i];
        if (parent) {
          const [left, right] = await Promise.all(
            [part, name].map((entry) => runLimitedFs(statShadowEntry, path.join(parent, entry))),
          );
          if (left || right) {
            if (!left || !right || !sameFileIdentity(left, right)) {
              continue nextShadow;
            }
            const knownIdentity = hasKnownMirrorIdentity(left, right);
            if (knownIdentity && (left.isDirectory() || left.nlink === 1n)) {
              continue;
            }
          }
        }
        const aliases = probePathSuffixAliasesSync({
          directory: parent ?? parents.at(-1)!,
          left: part,
          right: name,
        });
        if (aliases === undefined) {
          throw new Error(
            `OpenShell mirror could not determine whether ${JSON.stringify(relative)} refers to the host-owned path ${JSON.stringify(parts.join("/"))}. Check workspace permissions; download any needed sandbox changes with the OpenShell CLI before running another mirrored command.`,
          );
        }
        if (!aliases) {
          continue nextShadow;
        }
      }
      return true;
    }
    return false;
  };
}

export type MirrorBaselineCapture = {
  entries: Map<string, string>;
  isShadow?: ShadowMatcher;
};

async function mirrorSignature(
  file: string,
  relative: string,
  excludeDirs: readonly string[] | undefined,
  options: Partial<MirrorBaselineCapture> & { host?: boolean; hostRoot: string },
): Promise<string | undefined> {
  if (options.isShadow && (await options.isShadow(relative))) {
    return undefined;
  }
  const stat = await runLimitedFs(lstatIfExists, file, "ENOENT");
  let signature: string;
  if (stat?.isFile()) {
    signature = await runLimitedFs(regularFileSignature, file, stat.mode);
  } else if (stat?.isDirectory()) {
    if (options.host && (await runLimitedFs(isOwnedMirrorStage, file))) {
      return undefined;
    }
    const hash = createHash("sha256");
    const excluded = createExcludeMatcher(options.hostRoot, relative, excludeDirs);
    const nested = nestedMirrorExclusions(excludeDirs);
    for (const name of (await runLimitedFs(() => fs.readdir(file))).toSorted()) {
      if (!(await excluded(name))) {
        const child = await mirrorSignature(
          path.join(file, name),
          relative ? relative + "/" + name : name,
          nested,
          options,
        );
        if (child !== undefined) {
          hash.update(JSON.stringify([name, child]));
        }
      }
    }
    signature = "d:" + hash.digest("hex");
  } else {
    return undefined;
  }
  options.entries?.set(relative, signature);
  return signature;
}

export async function captureMirrorBaseline(
  stagedRoot: string,
  capture: MirrorBaselineCapture,
  hostRoot: string,
) {
  await mirrorSignature(stagedRoot, "", DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS, {
    ...capture,
    hostRoot,
  });
}

type MirrorMerge = { baseline: ReadonlyMap<string, string>; recoveryRoot: string };

async function hostFileSignature(file: string): Promise<string | undefined> {
  const stat = await lstatIfExists(file, "ENOENT");
  if (!stat) {
    return undefined;
  }
  return stat.isFile() ? await regularFileSignature(file, stat.mode) : "other";
}

async function publishMirrorEntry(params: {
  source?: string;
  directory?: boolean;
  target: string;
  base: string | undefined;
  remote: string | undefined;
  prepareDirectory?: () => Promise<PreservedEntry | "conflict">;
}): Promise<PreservedEntry | "conflict"> {
  const stage = await runLimitedFs(() =>
    fs.mkdtemp(path.join(path.dirname(params.target), ".openclaw-mirror-")),
  );
  const incoming = path.join(stage, "incoming");
  const ready = path.join(stage, "ready");
  const previous = path.join(stage, "previous");
  let install: (source: string, target: string) => Promise<void> = fs.link;
  const installIfAbsent = async (file: string) => {
    try {
      await install(file, params.target);
      return true;
    } catch (error) {
      if (hasNodeErrorCode(error, "EEXIST") || hasNodeErrorCode(error, "already-exists")) {
        return false;
      }
      throw error;
    }
  };
  let restore = false;
  try {
    await runLimitedFs(fs.writeFile, path.join(stage, ".gitignore"), "*\n", { flag: "wx" });
    const owner = path.join(stage, MIRROR_OWNER_DIR);
    await fs.mkdir(owner);
    await fs.writeFile(path.join(owner, ".git"), "", { flag: "wx" });
    if (params.source) {
      await runLimitedFs(fs.copyFile, params.source, incoming);
    } else {
      await runLimitedFs(fs.writeFile, incoming, "", { flag: "wx" });
    }
    try {
      await install(incoming, ready);
    } catch (error) {
      if (!isHardlinkFallbackError(error)) {
        throw error;
      }
      if (!params.prepareDirectory) {
        const local = await runLimitedFs(hostFileSignature, params.target);
        if (local === params.remote || local !== params.base) {
          return local === params.remote ? "none" : "conflict";
        }
      }
      install = async (sourcePath, targetPath) => {
        await publishFileExclusive({ sourcePath, targetPath, strategy: "rename-noreplace" });
      };
      await install(incoming, ready);
    }
    if (params.prepareDirectory) {
      const kept = await params.prepareDirectory();
      if (kept !== "none") {
        return kept;
      }
    }
    if (params.base !== undefined && (await lstatIfExists(params.target, "ENOENT"))?.isFile()) {
      try {
        await fs.rename(params.target, previous);
        restore = true;
      } catch (error) {
        if (!hasNodeErrorCode(error, "ENOENT")) {
          throw error;
        }
      }
    }
    const local = await runLimitedFs(hostFileSignature, restore ? previous : params.target);
    const keepHost = local !== params.base;
    if (keepHost && !restore) {
      return local === params.remote ? "none" : "conflict";
    }
    if (!keepHost && !params.source) {
      if (params.directory) {
        try {
          await runLimitedFs(() => fs.mkdir(params.target));
        } catch (error) {
          if (!hasNodeErrorCode(error, "EEXIST")) {
            throw error;
          }
          restore = false;
          return "conflict";
        }
      } else if (restore && (await lstatIfExists(params.target, "ENOENT"))) {
        restore = false;
        return "conflict";
      }
      restore = false;
      return "none";
    }
    const installed = await installIfAbsent(keepHost ? previous : ready);
    restore = false;
    if (!installed) {
      return (await runLimitedFs(hostFileSignature, params.target)) === params.remote
        ? "none"
        : "conflict";
    }
    return !keepHost || local === params.remote ? "none" : "conflict";
  } catch (error) {
    if (restore) {
      try {
        await installIfAbsent(previous);
        restore = false;
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          `OpenShell mirror could not finish restoring ${params.target}. Check it and ${previous}`,
          { cause: restoreError },
        );
      }
    }
    throw error;
  } finally {
    if (!restore) {
      for (const file of [incoming, ready, previous]) {
        await runLimitedFs(fs.rm, file, { force: true });
      }
      await fs.rm(stage, { recursive: true, force: true });
    }
  }
}

async function reportMirrorFailure(
  recoveryRoot: string,
  relativePath: string,
  sourceFile: string | undefined,
  sourceDir: string | undefined,
  excludeDirs?: readonly string[],
  failure?: Error,
): Promise<never> {
  let detail = "The sandbox deleted this path.";
  if (sourceDir || sourceFile) {
    const backup = await fs.mkdtemp(path.join(recoveryRoot, "openclaw-openshell-conflict-"));
    const version = path.join(backup, "sandbox-version");
    if (sourceDir) {
      await replaceDirectoryContents({
        sourceDir,
        targetDir: version,
        excludeDirs,
      });
    } else if (sourceFile) {
      await runLimitedFs(fs.copyFile, sourceFile, version);
    }
    detail = "The sandbox version was saved at " + version + ".";
  }
  const problem = failure
    ? `OpenShell mirror could not publish ${JSON.stringify(relativePath)}: ${failure.message}`
    : `OpenShell mirror conflict at ${JSON.stringify(relativePath)}: kept the host version`;
  throw new Error(`${problem}. ${detail}`, { cause: failure });
}

async function reconcileMirrorPath(params: {
  hostRoot: string;
  sourcePath?: string;
  isShadow?: ShadowMatcher;
  merge?: MirrorMerge;
  parentCompared: boolean;
  targetPath: string;
  relativePath: string;
  replace: boolean;
  excludeDirs?: readonly string[];
}): Promise<PreservedEntry> {
  if (params.isShadow && (await params.isShadow(params.relativePath))) {
    return "other";
  }
  const targetStats = await runLimitedFs(lstatIfExists, params.targetPath, "ENOENT");
  const preserveHost = targetStats && !targetStats.isDirectory() && !targetStats.isFile();
  const sourceStats = params.sourcePath ? await runLimitedFs(fs.lstat, params.sourcePath) : null;
  const sourceDir = sourceStats?.isDirectory() ? params.sourcePath : undefined;
  const sourceFile = sourceStats?.isFile() ? params.sourcePath : undefined;
  if (!sourceDir && !sourceFile) {
    if (!params.replace) {
      return "none";
    }
    if (sourceStats && targetStats?.isFile()) {
      throw new Error(
        `OpenShell mirror conflict at ${JSON.stringify(params.relativePath)}: kept the host file. The sandbox entry is a ${sourceStats.isSymbolicLink() ? "symlink" : "special file"} and was not copied.`,
      );
    }
  }
  const hostDir = params.replace ? targetStats?.isDirectory() && params.targetPath : sourceDir;
  if (hostDir && (await runLimitedFs(isOwnedMirrorStage, hostDir))) {
    return "metadata";
  }
  const merge = params.merge;
  const base = merge?.baseline.get(params.relativePath);
  let remote: string | undefined;
  const compareChildren =
    sourceDir && (targetStats?.isDirectory() || (!targetStats && base === undefined));
  if (merge && !compareChildren) {
    remote =
      params.sourcePath &&
      (await mirrorSignature(params.sourcePath, params.relativePath, params.excludeDirs, params));
    if (remote === base) {
      return "other";
    }
    if (preserveHost || (!sourceFile && !params.parentCompared)) {
      const local = preserveHost
        ? "other"
        : await mirrorSignature(params.targetPath, params.relativePath, params.excludeDirs, {
            ...params,
            host: true,
          });
      if (remote === local) {
        return "other";
      }
      if (local !== base) {
        await reportMirrorFailure(
          merge.recoveryRoot,
          params.relativePath,
          sourceFile,
          sourceDir,
          params.excludeDirs,
        );
      }
    }
  }
  if (preserveHost) {
    return "other";
  }
  let prepareDirectory: (() => Promise<PreservedEntry | "conflict">) | undefined;
  const publishEntry = async ({ recoveryRoot }: MirrorMerge): Promise<PreservedEntry> => {
    let failure: Error | undefined;
    try {
      const result = await publishMirrorEntry({
        source: sourceFile,
        directory: sourceDir !== undefined,
        target: params.targetPath,
        base: targetStats?.isDirectory() ? undefined : base,
        remote,
        prepareDirectory,
      });
      if (result !== "conflict") {
        return result;
      }
    } catch (error) {
      failure = error instanceof Error ? error : new Error(String(error));
    }
    return await reportMirrorFailure(
      recoveryRoot,
      params.relativePath,
      sourceFile,
      sourceDir,
      params.excludeDirs,
      failure,
    );
  };
  if (sourceDir || targetStats?.isDirectory()) {
    const reconcileDirectoryEntry = async (): Promise<PreservedEntry> => {
      if (targetStats && !targetStats.isDirectory()) {
        if (merge) {
          await publishEntry(merge);
        } else {
          await runLimitedFs(fs.rm, params.targetPath, { force: true });
        }
      }
      const preservedEntries = await reconcileMirrorDirectory({
        hostRoot: params.hostRoot,
        sourceDir,
        targetDir: params.targetPath,
        merge,
        isShadow: params.isShadow,
        relativePath: params.relativePath,
        replace: params.replace,
        excludeDirs: params.excludeDirs,
      });
      if (sourceFile && preservedEntries === "metadata") {
        throw new Error(
          `OpenShell mirror cannot replace ${JSON.stringify(params.relativePath)}: the host directory contains protected mirror or repository data; download the sandbox file directly with the OpenShell CLI before another mirrored command discards it.`,
        );
      }
      if (sourceDir || preservedEntries !== "none") {
        return preservedEntries;
      }
      await runLimitedFs(fs.rmdir, params.targetPath);
      return "none";
    };
    if (sourceFile && merge) {
      prepareDirectory = async () => {
        const local = await mirrorSignature(
          params.targetPath,
          params.relativePath,
          params.excludeDirs,
          { ...params, host: true },
        );
        if (local === remote) {
          return "other";
        }
        return local === base && (await reconcileDirectoryEntry()) === "none" ? "none" : "conflict";
      };
    } else {
      const kept = await reconcileDirectoryEntry();
      if (sourceDir || kept !== "none") {
        return kept;
      }
    }
  } else if (targetStats && !merge) {
    await runLimitedFs(fs.rm, params.targetPath, { force: true });
  }
  if (merge && (sourceFile || targetStats?.isFile())) {
    return await publishEntry(merge);
  }
  if (sourceFile) {
    await runLimitedFs(fs.copyFile, sourceFile, params.targetPath);
  }
  return "none";
}

async function reconcileMirrorDirectory(params: {
  hostRoot: string;
  isShadow?: ShadowMatcher;
  merge?: MirrorMerge;
  sourceDir?: string;
  targetDir: string;
  relativePath: string;
  replace: boolean;
  excludeDirs?: readonly string[];
}): Promise<PreservedEntry> {
  const { sourceDir } = params;
  const isExcluded = createExcludeMatcher(params.hostRoot, params.relativePath, params.excludeDirs);
  const nestedExcludeDirs = nestedMirrorExclusions(params.excludeDirs);
  await runLimitedFs(fs.mkdir, params.targetDir, { recursive: true });
  const sourceEntries = new Set(sourceDir ? await runLimitedFs(() => fs.readdir(sourceDir)) : []);
  const targetEntries = params.replace
    ? await runLimitedFs(() => fs.readdir(params.targetDir))
    : [];
  const entries = [...new Set([...sourceEntries, ...targetEntries])];
  const excludedEntries = new Set<string>();
  for (const entry of entries) {
    if (await isExcluded(entry)) {
      excludedEntries.add(entry);
    }
  }
  const results = await Promise.allSettled(
    entries
      .filter((entry) => !excludedEntries.has(entry))
      .map((entry) =>
        reconcileMirrorPath({
          hostRoot: params.hostRoot,
          merge: params.merge,
          parentCompared: !sourceDir,
          isShadow: params.isShadow,
          sourcePath:
            sourceDir && sourceEntries.has(entry) ? path.join(sourceDir, entry) : undefined,
          targetPath: path.join(params.targetDir, entry),
          relativePath: params.relativePath ? `${params.relativePath}/${entry}` : entry,
          replace: params.replace,
          excludeDirs: nestedExcludeDirs,
        }),
      ),
  );
  let preservedEntries: PreservedEntry = targetEntries.some((entry) => excludedEntries.has(entry))
    ? "metadata"
    : "none";
  const errors: unknown[] = [];
  for (const result of results) {
    if (result.status === "rejected") {
      errors.push(result.reason);
      continue;
    }
    if (result.value === "metadata" || preservedEntries === "none") {
      preservedEntries = result.value;
    }
  }
  if (errors.length > 1) {
    throw new AggregateError(
      errors,
      errors.map((error) => (error instanceof Error ? error.message : String(error))).join("; "),
    );
  }
  if (errors.length === 1) {
    throw errors[0];
  }
  return preservedEntries;
}

export async function removeDownloadedWorkspacePath(
  tmpDir: string,
  parts: readonly string[],
): Promise<void> {
  if (parts.length === 0) {
    for (const entry of await fs.readdir(tmpDir)) {
      await fs.rm(path.join(tmpDir, entry), { recursive: true, force: true });
    }
    return;
  }
  let cursor = tmpDir;
  for (const [index, part] of parts.entries()) {
    const next = path.join(cursor, part);
    const stats = await lstatIfExists(next, "ENOENT");
    if (!stats) {
      return;
    }
    if (index === parts.length - 1 || stats.isSymbolicLink() || !stats.isDirectory()) {
      await fs.rm(next, { recursive: true, force: true });
      return;
    }
    cursor = next;
  }
}

export async function replaceDirectoryContents(params: {
  isShadow?: ShadowMatcher;
  merge?: MirrorMerge;
  sourceDir: string;
  targetDir: string;
  excludeDirs?: readonly string[];
}): Promise<void> {
  await reconcileMirrorDirectory({
    ...params,
    hostRoot: params.targetDir,
    relativePath: "",
    replace: true,
  });
}

export async function stageDirectoryContents(params: {
  sourceDir: string;
  targetDir: string;
  excludeDirs?: readonly string[];
}): Promise<void> {
  await reconcileMirrorDirectory({
    ...params,
    hostRoot: params.sourceDir,
    relativePath: "",
    replace: false,
  });
}
