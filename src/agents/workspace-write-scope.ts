import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import asyncFs from "node:fs/promises";
import path from "node:path";
import {
  readFileHandleBounded,
  resolvePathPrefix,
  resolvePathPrefixSync,
} from "@openclaw/fs-safe/advanced";
import { hasErrnoCode } from "../infra/errno.js";
import { readGitMetadataFile } from "../infra/git-root.js";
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
    () => fs.realpathSync.native(filePath),
    () => asyncFs.realpath(filePath),
  );
}

function* statPath(filePath: string, synchronous: boolean): WorkspaceReads<fs.Stats> {
  return yield* read(
    synchronous,
    () => fs.statSync(filePath),
    () => asyncFs.stat(filePath),
  );
}

const MAX_GIT_METADATA_BYTES = 1024 * 1024;

async function readGitMetadataFileAsync(filePath: string): Promise<Buffer> {
  await using handle = await asyncFs.open(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
  );
  const stat = await handle.stat();
  if (!stat.isFile() || stat.size > MAX_GIT_METADATA_BYTES) {
    throw new Error("Git metadata is not a bounded regular file");
  }
  const bytes = await readFileHandleBounded(handle, stat.size);
  if (bytes.length !== stat.size) {
    throw new Error("Git metadata changed during its read");
  }
  return bytes;
}

function* readGitPath(
  filePath: string,
  synchronous: boolean,
  kind: "gitfile" | "commondir" | "backlink",
): WorkspaceReads<string | undefined> {
  try {
    const bytes = yield* read(
      synchronous,
      () => readGitMetadataFile(filePath, MAX_GIT_METADATA_BYTES),
      () => readGitMetadataFileAsync(filePath),
    );
    const contents = bytes.toString("utf8");
    const prefix = kind === "gitfile" ? "gitdir: " : "";
    const suffix = kind === "backlink" ? /[\t-\r ]+$/u : /[\r\n]+$/u;
    const target = contents.slice(prefix.length).replace(suffix, "");
    if (
      !isUtf8(bytes) ||
      !contents.startsWith(prefix) ||
      !target ||
      target.includes("\0") ||
      /[\r\n]/u.test(target)
    ) {
      return undefined;
    }
    const absolute = path.isAbsolute(target)
      ? target
      : `${path.dirname(filePath)}${path.sep}${target}`;
    const resolved = yield* realpath(absolute, synchronous);
    return kind === "backlink" || (yield* statPath(resolved, synchronous)).isDirectory()
      ? resolved
      : undefined;
  } catch {
    return undefined;
  }
}

function* hasGitStorage(directory: string, synchronous: boolean): WorkspaceReads<boolean> {
  for (const name of ["HEAD", "objects", "refs", "worktrees", "commondir", "gitdir"]) {
    try {
      const entry = yield* statPath(path.join(directory, name), synchronous);
      const file = name === "HEAD" || name === "commondir" || name === "gitdir";
      if (file ? entry.isFile() : entry.isDirectory()) {
        return true;
      }
    } catch (error) {
      if (!hasErrnoCode(error, "ENOENT") && !hasErrnoCode(error, "ENOTDIR")) {
        return true;
      }
    }
  }
  return false;
}

type Repository = {
  directory: string;
  gitFile: string;
  gitDir: string;
  commonDir: string;
  kind: "primary" | "linked" | "metadata";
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
        const gitDir = yield* realpath(gitFile, synchronous);
        return { directory, gitFile, gitDir, commonDir: gitDir, kind: "primary" };
      }
      const symlink = stat.isSymbolicLink();
      const marker = symlink ? yield* realpath(gitFile, synchronous) : gitFile;
      const entry = symlink ? yield* statPath(marker, synchronous) : stat;
      const gitDir = entry.isFile()
        ? yield* readGitPath(gitFile, synchronous, "gitfile")
        : entry.isDirectory()
          ? marker
          : undefined;
      if (!gitDir) {
        return undefined;
      }
      const commonDir = yield* readGitPath(
        path.join(gitDir, "commondir"),
        synchronous,
        "commondir",
      );
      if (!commonDir && !(yield* hasGitStorage(gitDir, synchronous))) {
        return undefined;
      }
      return {
        directory,
        gitFile: marker,
        gitDir,
        commonDir: commonDir ?? gitDir,
        kind: commonDir && !symlink ? "linked" : "metadata",
      };
    } catch {
      return undefined;
    }
  }
}

function* isRegisteredWorktree(
  repository: Repository,
  synchronous: boolean,
): WorkspaceReads<boolean> {
  if (
    repository.kind !== "linked" ||
    path.dirname(repository.gitDir) !== path.join(repository.commonDir, "worktrees")
  ) {
    return false;
  }
  try {
    const backpointer = path.join(repository.gitDir, "gitdir");
    const registeredGitFile = yield* readGitPath(backpointer, synchronous, "backlink");
    const gitFile = yield* realpath(repository.gitFile, synchronous);
    return registeredGitFile === gitFile;
  } catch {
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
  const canonicalParent = yield* canonicalPath(path.dirname(target), synchronous);
  const canonicalTarget = path.join(canonicalParent, path.basename(target));
  const canonicalRoot = yield* canonicalPath(resolvedRoot, synchronous);
  const repository = yield* findRepository(canonicalRoot, synchronous);
  if (
    [target, canonicalTarget].some((entry) =>
      entry.split(path.sep).some((segment) => segment.toLowerCase() === ".git"),
    ) ||
    (repository &&
      (repository.gitFile === canonicalTarget ||
        isPathInside(repository.commonDir, canonicalTarget) ||
        isPathInside(repository.gitDir, canonicalTarget)))
  ) {
    throw new Error(`Git metadata is outside the writable workspace: ${absolutePath}`);
  }
  if (
    strictWorkspaceRoot ||
    isPathInside(resolvedRoot, target) ||
    !repository ||
    (repository.kind !== "primary" && !(yield* isRegisteredWorktree(repository, synchronous)))
  ) {
    return resolvedRoot;
  }
  const candidate = yield* findRepository(canonicalTarget, synchronous);
  if (
    !candidate ||
    candidate.commonDir !== repository.commonDir ||
    !(yield* isRegisteredWorktree(candidate, synchronous))
  ) {
    return resolvedRoot;
  }
  return candidate.directory;
}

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
