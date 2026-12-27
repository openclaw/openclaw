import { createHash } from "node:crypto";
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

async function isOwnedMirrorStage(directory: string): Promise<boolean> {
  const owner = path.join(directory, MIRROR_OWNER_DIR);
  if (!(await lstatIfExists(owner, "ENOENT"))?.isDirectory()) {
    return false;
  }
  const marker = await lstatIfExists(path.join(owner, ".git"), "ENOENT");
  return marker?.isFile() === true && marker.size === 0;
}

function normalizeMirrorExcludedName(name: string, literalNames: boolean): string {
  return literalNames ? name.toLowerCase() : normalizeLowercaseStringOrEmpty(name);
}

const MIRROR_ALIAS_FOLD_IGNORED = /[\u200B-\u200D\uFEFF]/gu;

export const MIRROR_ALIAS_LOOKUP_INCONCLUSIVE =
  "OpenShell mirror creation alias lookup was inconclusive; use a destination directory with a case-varying sibling or remote mode";

function mirrorAliasFold(name: string): string {
  return name.normalize("NFC").replace(MIRROR_ALIAS_FOLD_IGNORED, "").toUpperCase();
}

function mirrorCaseVariants(name: string): string[] {
  const lower = name.toLowerCase();
  const upper = name.toUpperCase();
  return [...new Set([lower, upper])].filter((variant) => variant !== name);
}

async function observeMirrorDirectoryCase(directory: string): Promise<boolean | undefined> {
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch {
    return undefined;
  }
  for (const entry of names) {
    const variants = mirrorCaseVariants(entry);
    if (variants.length === 0) {
      continue;
    }
    const originalStats = await statShadowEntry(path.join(directory, entry));
    if (!originalStats) {
      continue;
    }
    for (const variant of variants) {
      let alternateStats: Awaited<ReturnType<typeof statShadowEntry>>;
      try {
        alternateStats = await statShadowEntry(path.join(directory, variant));
      } catch {
        return undefined;
      }
      if (!alternateStats) {
        return false;
      }
      return sameFileIdentity(originalStats, alternateStats);
    }
  }
  return undefined;
}

async function mirrorAliasCaseObservation(existingDirectory: string): Promise<boolean> {
  let current = existingDirectory;
  for (;;) {
    const observed = await observeMirrorDirectoryCase(current);
    if (observed !== undefined) {
      return observed;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      throw new Error(MIRROR_ALIAS_LOOKUP_INCONCLUSIVE);
    }
    let currentStats: Awaited<ReturnType<typeof statShadowEntry>>;
    let parentStats: Awaited<ReturnType<typeof statShadowEntry>>;
    try {
      currentStats = await statShadowEntry(current);
      parentStats = await statShadowEntry(parent);
    } catch {
      throw new Error(MIRROR_ALIAS_LOOKUP_INCONCLUSIVE);
    }
    if (!currentStats || !parentStats || currentStats.dev !== parentStats.dev) {
      throw new Error(MIRROR_ALIAS_LOOKUP_INCONCLUSIVE);
    }
    current = parent;
  }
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
  allowAliasProbe = false,
): Promise<boolean> {
  if (parts.some((part) => !part || part === "." || part === "..")) {
    return true;
  }
  let parentDirectory = hostRoot;
  let existingDirectory = hostRoot;
  if (await isMirrorOwnedRecoveryDirectory(parentDirectory)) {
    return true;
  }
  for (const [index, part] of parts.entries()) {
    const candidatePath = path.join(parentDirectory, part);
    if (await isMirrorOwnedRecoveryDirectory(candidatePath)) {
      return true;
    }
    if (
      await matchesMirrorExcludedComponent(
        parentDirectory,
        part,
        depthOffset + index,
        allowAliasProbe,
        existingDirectory,
      )
    ) {
      return true;
    }
    const candidateStats = await statShadowEntry(candidatePath);
    if (candidateStats?.isDirectory()) {
      existingDirectory = candidatePath;
    }
    parentDirectory = candidatePath;
  }
  return false;
}

export async function containsMirrorHostOnlyPath(
  hostRoot: string,
  parts: readonly string[],
  depthOffset = 0,
): Promise<boolean> {
  if (await isMirrorHostOnlyPath(hostRoot, parts, depthOffset)) {
    return true;
  }
  const targetPath = parts.length === 0 ? hostRoot : path.join(hostRoot, ...parts);
  const stats = await lstatIfExists(targetPath, "ENOENT");
  if (!stats?.isDirectory()) {
    return false;
  }
  return await directoryContainsMirrorHostOnlyPath(targetPath, depthOffset + parts.length);
}

async function isMirrorOwnedRecoveryDirectory(directory: string): Promise<boolean> {
  const stats = await lstatIfExists(directory, "ENOENT");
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
  return await matchesMirrorExcludedComponent(parentDirectory, name, depth, false, parentDirectory);
}

async function matchesMirrorExcludedComponent(
  parentDirectory: string,
  name: string,
  depth: number,
  allowAliasProbe = false,
  existingDirectory = parentDirectory,
): Promise<boolean> {
  const excludeDirs =
    depth === 0 ? DEFAULT_OPEN_SHELL_MIRROR_EXCLUDE_DIRS : NESTED_GIT_EXCLUDE_DIRS;
  const excludeSet = depth === 0 ? DEFAULT_MIRROR_EXCLUDE_SET : NESTED_MIRROR_EXCLUDE_SET;
  if (excludeSet.has(normalizeMirrorExcludedName(name, depth !== 0))) {
    return true;
  }
  const candidatePath = path.join(parentDirectory, name);
  const candidateStats = await statShadowEntry(candidatePath);
  if (!candidateStats) {
    if (!allowAliasProbe) {
      return false;
    }
    const foldedName = mirrorAliasFold(name);
    for (const excluded of excludeDirs) {
      if (mirrorAliasFold(excluded) !== foldedName) {
        continue;
      }
      if (await mirrorAliasCaseObservation(existingDirectory)) {
        throw new Error(MIRROR_ALIAS_LOOKUP_INCONCLUSIVE);
      }
    }
    return false;
  }
  for (const excluded of excludeDirs) {
    const excludedStats = await statShadowEntry(path.join(parentDirectory, excluded));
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
    if (listed.includes(name) && listed.includes(excluded)) {
      continue;
    }
    return true;
  }
  return false;
}

async function directoryContainsMirrorHostOnlyPath(
  directory: string,
  depth: number,
): Promise<boolean> {
  let names: string[];
  try {
    names = await fs.readdir(directory);
  } catch (error) {
    if (hasNodeErrorCode(error, "ENOENT")) {
      return false;
    }
    throw error;
  }
  for (const name of names) {
    const candidatePath = path.join(directory, name);
    if (await isMirrorHostOnlyChild(directory, name, depth)) {
      return true;
    }
    const child = await lstatIfExists(candidatePath, "ENOENT");
    if (
      child?.isDirectory() &&
      (await directoryContainsMirrorHostOnlyPath(candidatePath, depth + 1))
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

async function publishMirrorFile(params: {
  source: string;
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
    await runLimitedFs(fs.copyFile, params.source, incoming);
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
    if (preserveHost || !sourceFile) {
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
  if (sourceDir || targetStats?.isDirectory()) {
    const reconcileDirectoryEntry = async (): Promise<PreservedEntry> => {
      if (targetStats && !targetStats.isDirectory()) {
        await runLimitedFs(fs.rm, params.targetPath, { force: true });
      }
      const preservedEntries = await reconcileMirrorDirectory({
        hostRoot: params.hostRoot,
        sourceDir,
        targetDir: params.targetPath,
        merge: sourceDir ? merge : undefined,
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
  } else if (targetStats && !(merge && sourceFile)) {
    await runLimitedFs(fs.rm, params.targetPath, { force: true });
  }
  if (sourceFile && merge) {
    let failure: Error | undefined;
    try {
      const result = await publishMirrorFile({
        source: sourceFile,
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
    await reportMirrorFailure(
      merge.recoveryRoot,
      params.relativePath,
      sourceFile,
      undefined,
      params.excludeDirs,
      failure,
    );
  } else if (sourceFile) {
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
