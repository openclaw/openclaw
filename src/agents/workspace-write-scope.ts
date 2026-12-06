import fs from "node:fs";
import asyncFs from "node:fs/promises";
import path from "node:path";
import { resolvePathPrefix, resolvePathPrefixSync } from "@openclaw/fs-safe/advanced";
import { hasErrnoCode } from "../infra/errno.js";
import { isPathInside } from "../infra/path-guards.js";

type WorkspaceReads<T> = Generator<() => Promise<void>, T>;

function* read<T>(
  synchronous: boolean,
  readSync: () => T,
  readAsync: () => Promise<T>,
): WorkspaceReads<T> {
  if (synchronous) {
    return readSync();
  }
  let result!: T;
  yield async () => {
    result = await readAsync();
  };
  return result;
}

function* canonicalPath(filePath: string, synchronous: boolean): WorkspaceReads<string> {
  const { existingPath, unresolvedSegments } = yield* read(
    synchronous,
    () => resolvePathPrefixSync(filePath),
    () => resolvePathPrefix(filePath),
  );
  return path.resolve(existingPath, ...unresolvedSegments);
}

function* realpath(filePath: string, synchronous: boolean): WorkspaceReads<string> {
  return yield* read(
    synchronous,
    () => fs.realpathSync(filePath),
    () => asyncFs.realpath(filePath),
  );
}

function* readGitFile(filePath: string, synchronous: boolean): WorkspaceReads<string> {
  return yield* read(
    synchronous,
    () => fs.readFileSync(filePath, "utf8"),
    () => asyncFs.readFile(filePath, "utf8"),
  );
}

type Repository = {
  directory: string;
  gitFile: string;
  gitDir: string;
  commonDir: string;
  linked: boolean;
};

function* findRepository(
  start: string,
  synchronous: boolean,
): WorkspaceReads<Repository | undefined> {
  for (let directory = start; ; directory = path.dirname(directory)) {
    const gitFile = path.join(directory, ".git");
    let stat: fs.Stats | undefined;
    try {
      stat = yield* read(
        synchronous,
        () => fs.lstatSync(gitFile),
        () => asyncFs.lstat(gitFile),
      );
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
        return undefined;
      }
    }
    if (!stat) {
      if (path.dirname(directory) === directory) {
        return undefined;
      }
      continue;
    }
    try {
      if (stat.isDirectory()) {
        const commonDir = yield* realpath(gitFile, synchronous);
        return { directory, gitFile, gitDir: commonDir, commonDir, linked: false };
      }
      if (!stat.isFile()) {
        return undefined;
      }
      const gitContents = yield* readGitFile(gitFile, synchronous);
      const pointer = /^gitdir: (.+)$/.exec(gitContents.trim())?.[1];
      if (!pointer) {
        return undefined;
      }
      const gitDirPath = path.resolve(directory, pointer);
      const gitDir = yield* realpath(gitDirPath, synchronous);
      const commonFile = path.join(gitDir, "commondir");
      const commonContents = yield* readGitFile(commonFile, synchronous);
      const commonPath = path.resolve(gitDir, commonContents.trim());
      const commonDir = yield* realpath(commonPath, synchronous);
      return { directory, gitFile, gitDir, commonDir, linked: true };
    } catch {
      return undefined;
    }
  }
}

function* isRegisteredWorktree(
  repository: Repository,
  synchronous: boolean,
): WorkspaceReads<boolean> {
  if (path.dirname(repository.gitDir) !== path.join(repository.commonDir, "worktrees")) {
    return false;
  }
  try {
    const backpointer = path.join(repository.gitDir, "gitdir");
    const contents = yield* readGitFile(backpointer, synchronous);
    const registeredPath = path.resolve(repository.gitDir, contents.trim());
    const registeredGitFile = yield* realpath(registeredPath, synchronous);
    const gitFile = yield* realpath(repository.gitFile, synchronous);
    return registeredGitFile === gitFile;
  } catch {
    // Missing, stale, or forged registration never expands the admitted root.
    return false;
  }
}

function* selectHostWorkspaceRoot(
  root: string,
  absolutePath: string,
  strictWorkspaceRoot: boolean,
  synchronous: boolean,
): WorkspaceReads<string> {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(absolutePath);
  // Resolve parents without following the final entry: unlink may remove a symlink.
  const canonicalParent = yield* canonicalPath(path.dirname(target), synchronous);
  const canonicalTarget = path.join(canonicalParent, path.basename(target));
  const canonicalRoot = yield* canonicalPath(resolvedRoot, synchronous);
  const repository = yield* findRepository(canonicalRoot, synchronous);
  if (
    [target, canonicalTarget].some((entry) =>
      entry.split(path.sep).some((segment) => segment.toLowerCase() === ".git"),
    ) ||
    (repository &&
      (isPathInside(repository.commonDir, canonicalTarget) ||
        isPathInside(repository.gitDir, canonicalTarget)))
  ) {
    throw new Error(`Git metadata is outside the writable workspace: ${absolutePath}`);
  }
  if (
    strictWorkspaceRoot ||
    isPathInside(resolvedRoot, target) ||
    !repository ||
    (repository.linked && !(yield* isRegisteredWorktree(repository, synchronous)))
  ) {
    return resolvedRoot;
  }
  const candidate = yield* findRepository(canonicalTarget, synchronous);
  if (
    !candidate?.linked ||
    candidate.commonDir !== repository.commonDir ||
    !(yield* isRegisteredWorktree(candidate, synchronous))
  ) {
    return resolvedRoot;
  }
  return candidate.directory;
}

/** Mutation effects require current registration inside fs-safe's synchronous guard. */
export function resolveHostWorkspaceRoot(
  root: string,
  absolutePath: string,
  strictWorkspaceRoot = false,
): string {
  const result = selectHostWorkspaceRoot(root, absolutePath, strictWorkspaceRoot, true).next();
  if (!result.done) {
    throw new Error("Synchronous workspace root selection yielded filesystem work");
  }
  return result.value;
}

export async function resolveHostRootAsync(
  root: string,
  absolutePath: string,
  strictWorkspaceRoot = false,
): Promise<string> {
  const reads = selectHostWorkspaceRoot(root, absolutePath, strictWorkspaceRoot, false);
  let step = reads.next();
  while (!step.done) {
    try {
      await step.value();
    } catch (error) {
      step = reads.throw(error);
      continue;
    }
    step = reads.next();
  }
  return step.value;
}
