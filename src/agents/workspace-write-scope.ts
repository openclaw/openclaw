import { isUtf8 } from "node:buffer";
import fs from "node:fs";
import asyncFs from "node:fs/promises";
import path from "node:path";
import {
  readFileHandleBounded,
  resolvePathPrefix,
  resolvePathPrefixSync,
} from "@openclaw/fs-safe/advanced";
import { resolveExecutableFromPathEnvAsync } from "../infra/executable-path.js";
import { readGitMetadataFile } from "../infra/git-root.js";
import {
  hasNodeErrorCode,
  isNotFoundPathError,
  isPathInside,
  isPathStrictlyInside,
} from "../infra/path-guards.js";
import {
  matchRestrictedShellWrite,
  readRestrictedShellWrites,
  reconcileRestrictedShellWrites,
} from "../state/restricted-shell-write.js";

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

function* statPath(
  filePath: string,
  synchronous: boolean,
  method: "stat" | "lstat" = "stat",
): WorkspaceReads<fs.Stats | undefined> {
  try {
    return yield* read(
      synchronous,
      () => (method === "lstat" ? fs.lstatSync(filePath) : fs.statSync(filePath)),
      () => asyncFs[method](filePath),
    );
  } catch (error) {
    if (isNotFoundPathError(error) || (method === "stat" && hasNodeErrorCode(error, "ELOOP"))) {
      return undefined;
    }
    throw error;
  }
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

function* readGitText(filePath: string, synchronous: boolean): WorkspaceReads<string | undefined> {
  try {
    const bytes = yield* read(
      synchronous,
      () => readGitMetadataFile(filePath, MAX_GIT_METADATA_BYTES),
      () => readGitMetadataFileAsync(filePath),
    );
    return isUtf8(bytes) && !bytes.includes(0) ? bytes.toString("utf8") : undefined;
  } catch {
    return undefined;
  }
}

function* readGitPath(
  filePath: string,
  synchronous: boolean,
  kind: "gitfile" | "commondir" | "backlink",
): WorkspaceReads<string | undefined> {
  const contents = yield* readGitText(filePath, synchronous);
  const prefix = kind === "gitfile" ? "gitdir: " : "";
  if (!contents?.startsWith(prefix)) {
    return undefined;
  }
  const suffix = kind === "backlink" ? /[\t-\r ]+$/u : /[\r\n]+$/u;
  const target = contents.slice(prefix.length).replace(suffix, "");
  if (!target) {
    return undefined;
  }
  try {
    const absolute = path.isAbsolute(target)
      ? target
      : `${path.dirname(filePath)}${path.sep}${target}`;
    if (kind === "backlink") {
      return absolute;
    }
    const resolved = yield* realpath(absolute, synchronous);
    return (yield* statPath(resolved, synchronous))?.isDirectory() ? resolved : undefined;
  } catch {
    return undefined;
  }
}

function* hasGitStorage(directory: string, synchronous: boolean): WorkspaceReads<boolean> {
  function* mayHave(name: string, type: "isDirectory" | "isFile"): WorkspaceReads<boolean> {
    try {
      const entry = yield* statPath(path.join(directory, name), synchronous);
      return entry?.[type]() ?? false;
    } catch {
      return true;
    }
  }
  if (
    ((yield* mayHave("objects", "isDirectory")) && (yield* mayHave("refs", "isDirectory"))) ||
    ((yield* mayHave("commondir", "isFile")) && (yield* mayHave("gitdir", "isFile")))
  ) {
    return true;
  }
  const head = yield* readGitText(path.join(directory, "HEAD"), synchronous);
  return (
    head !== undefined &&
    /^(?:ref:[ \t]*refs\/\S+|[0-9a-f]{40}(?:[0-9a-f]{24})?)$/iu.test(head.trimEnd())
  );
}

type Repository = {
  directory: string;
  gitFile: string;
  gitDir: string;
  commonDir: string;
  kind: "primary" | "linked" | "metadata";
};

type WorktreeAccess = "contained" | "sibling";

function* hasDirectoryEntry(
  directory: string,
  synchronous: boolean,
  physicalTarget?: string,
): WorkspaceReads<boolean> {
  const entries = yield* read(
    synchronous,
    () => fs.opendirSync(directory),
    () => asyncFs.opendir(directory),
  );
  try {
    for (;;) {
      const entry = yield* read(
        synchronous,
        () => entries.readSync(),
        () => entries.read(),
      );
      if (!entry) {
        return false;
      }
      if (!physicalTarget) {
        return true;
      }
      if (!entry.isSymbolicLink() && entry.name !== path.basename(physicalTarget)) {
        continue;
      }
      try {
        if ((yield* realpath(path.join(directory, entry.name), synchronous)) === physicalTarget) {
          return true;
        }
      } catch {
        continue;
      }
    }
  } finally {
    yield* read(
      synchronous,
      () => entries.closeSync(),
      () => entries.close(),
    );
  }
}

function* findRepository(
  start: string,
  synchronous: boolean,
  access: WorktreeAccess | "workspace" = "workspace",
): WorkspaceReads<Repository | undefined> {
  for (let directory = start; ; directory = path.dirname(directory)) {
    const gitFile = path.join(directory, ".git");
    try {
      const stat = yield* statPath(gitFile, synchronous, "lstat");
      const symlink = stat?.isSymbolicLink();
      const marker = symlink ? yield* realpath(gitFile, synchronous) : gitFile;
      const entry = symlink ? yield* statPath(marker, synchronous) : stat;
      if (
        !stat ||
        (access === "contained" &&
          entry?.isDirectory() &&
          !(yield* hasDirectoryEntry(marker, synchronous)))
      ) {
        if (path.dirname(directory) === directory) {
          return undefined;
        }
        continue;
      }
      if (stat.isDirectory()) {
        const gitDir = yield* realpath(gitFile, synchronous);
        return { directory, gitFile, gitDir, commonDir: gitDir, kind: "primary" };
      }
      const gitDir = entry?.isFile()
        ? yield* readGitPath(gitFile, synchronous, "gitfile")
        : entry?.isDirectory()
          ? marker
          : undefined;
      if (!gitDir) {
        return undefined;
      }
      const commonPath = yield* readGitPath(
        path.join(gitDir, "commondir"),
        synchronous,
        "commondir",
      );
      const commonDir =
        commonPath && (yield* hasGitStorage(commonPath, synchronous)) ? commonPath : undefined;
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
  access: WorktreeAccess,
): WorkspaceReads<boolean> {
  const registrations = path.join(repository.commonDir, "worktrees");
  const relocated = path.dirname(repository.gitDir) !== registrations;
  if (relocated && (access !== "contained" || repository.gitDir === repository.commonDir)) {
    return false;
  }
  try {
    const backpointer = path.join(repository.gitDir, "gitdir");
    const backlink = yield* readGitPath(backpointer, synchronous, "backlink");
    if (!backlink) {
      return false;
    }
    if (
      repository.kind === "metadata" &&
      (yield* realpath(path.dirname(backlink), synchronous)) !== repository.directory
    ) {
      return false;
    }
    const registeredGitFile = yield* realpath(backlink, synchronous);
    const gitFile = yield* realpath(repository.gitFile, synchronous);
    return (
      registeredGitFile === gitFile &&
      (!relocated || (yield* hasDirectoryEntry(registrations, synchronous, repository.gitDir)))
    );
  } catch {
    return false;
  }
}

function* findRegisteredWorktree(
  target: string,
  commonDir: string,
  synchronous: boolean,
  access: WorktreeAccess,
): WorkspaceReads<Repository | undefined> {
  const candidate = yield* findRepository(target, synchronous, access);
  if (
    candidate?.commonDir === commonDir &&
    (yield* isRegisteredWorktree(candidate, synchronous, access))
  ) {
    return candidate;
  }
  return undefined;
}

function* isGitMetadata(
  repository: Repository,
  target: string,
  workspace: string,
  synchronous: boolean,
): WorkspaceReads<boolean> {
  const { directory, gitFile, gitDir, commonDir } = repository;
  function inStorage(root: string, checkout: string): boolean {
    return (
      isPathInside(root, target) &&
      !(isPathStrictlyInside(root, checkout) && isPathInside(checkout, target))
    );
  }
  if (target === gitFile) {
    return true;
  }
  const inPrivate = gitDir !== commonDir && inStorage(gitDir, directory);
  const inCommon = inStorage(commonDir, directory);
  if (!inPrivate && !inCommon) {
    return false;
  }
  if (!isPathInside(workspace, target)) {
    return true;
  }
  const entry = yield* statPath(target, synchronous, "lstat");
  const nested = yield* findRegisteredWorktree(
    entry?.isDirectory() ? target : path.dirname(target),
    commonDir,
    synchronous,
    "contained",
  );
  return (
    !nested ||
    (inPrivate && !isPathStrictlyInside(gitDir, nested.directory)) ||
    (inCommon && !isPathStrictlyInside(commonDir, nested.directory)) ||
    target === nested.gitFile ||
    inStorage(nested.gitDir, nested.directory)
  );
}

function gitMetadataError(absolutePath: string): Error {
  return new Error(`Git metadata is outside the writable workspace: ${absolutePath}`);
}

export function assertNoGitPathSegment(target: string, requestedPath = target): void {
  if (target.split(path.sep).some((segment) => segment.toLowerCase() === ".git")) {
    throw gitMetadataError(requestedPath);
  }
}

function* selectHostWorkspaceRoot(
  root: string,
  absolutePath: string,
  strictWorkspaceRoot: boolean,
  synchronous: boolean,
  expectedWritePath?: string,
): WorkspaceReads<string> {
  const resolvedRoot = path.resolve(root);
  const target = path.resolve(absolutePath);
  const canonicalParent = yield* canonicalPath(path.dirname(target), synchronous);
  const canonicalTarget = path.join(canonicalParent, path.basename(target));
  if (expectedWritePath && path.relative(expectedWritePath, canonicalTarget) !== "") {
    throw new Error("Workspace write destination changed. Check the path and retry.");
  }
  const canonicalRoot = yield* canonicalPath(resolvedRoot, synchronous);
  const repository = yield* findRepository(canonicalRoot, synchronous);
  const inConfiguredRoot = isPathInside(resolvedRoot, target);
  assertNoGitPathSegment(target, absolutePath);
  if (canonicalTarget !== target) {
    assertNoGitPathSegment(canonicalTarget, absolutePath);
  }
  if (
    repository &&
    (yield* isGitMetadata(repository, canonicalTarget, canonicalRoot, synchronous))
  ) {
    throw gitMetadataError(absolutePath);
  }
  if (
    strictWorkspaceRoot ||
    inConfiguredRoot ||
    !repository ||
    repository.kind === "metadata" ||
    (repository.kind === "linked" &&
      !(yield* isRegisteredWorktree(repository, synchronous, "sibling")))
  ) {
    return resolvedRoot;
  }
  const candidate = yield* findRegisteredWorktree(
    canonicalTarget,
    repository.commonDir,
    synchronous,
    "sibling",
  );
  return candidate?.kind === "linked" ? candidate.directory : resolvedRoot;
}

export function resolveHostWorkspaceRoot(
  root: string,
  absolutePath: string,
  strictWorkspaceRoot = false,
  expectedWritePath?: string,
): string {
  const result = selectHostWorkspaceRoot(
    root,
    absolutePath,
    strictWorkspaceRoot,
    true,
    expectedWritePath,
  ).next();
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
  return runWorkspaceReads(selectHostWorkspaceRoot(root, absolutePath, strictWorkspaceRoot, false));
}

async function runWorkspaceReads<T>(reads: WorkspaceReads<T>) {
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

type WorkspaceWriter = {
  signal?: AbortSignal;
  root: string;
  strict?: boolean;
  bridge?: object;
  workspaceOnly: boolean;
};

const mountedWriters = new WeakMap<object, (realPath: string, workspaceOnly: boolean) => boolean>();
const workspaceWriters = new Set<WeakRef<WorkspaceWriter>>();
const operationWriters = new WeakMap<object, WorkspaceWriter>();
const retiredWriters = new FinalizationRegistry<WeakRef<WorkspaceWriter>>((ref) => {
  workspaceWriters.delete(ref);
});

export function bindMountedWriter(
  bridge: object,
  canReplace: (realPath: string, workspaceOnly: boolean) => boolean,
) {
  mountedWriters.set(bridge, canReplace);
}

export function forwardMountedWriter(bridge: object, owner: () => object) {
  bindMountedWriter(
    bridge,
    (file, workspaceOnly) => mountedWriters.get(owner())?.(file, workspaceOnly) ?? false,
  );
}

export function observeWorkspaceWriter(writer: WorkspaceWriter, operation: object) {
  if (writer.signal?.aborted || process.platform === "win32") {
    return;
  }
  operationWriters.set(operation, writer);
  const ref = new WeakRef(writer);
  workspaceWriters.add(ref);
  retiredWriters.register(writer, ref);
}

function hasWorkspaceAccess(file: string, mode: number) {
  try {
    fs.accessSync(file, mode);
    return true;
  } catch {
    return false;
  }
}

export class GatewayShellError extends Error {
  static unverified() {
    return new GatewayShellError(
      "Cannot verify the Gateway shell. Check its path and executable permissions, then retry.",
    );
  }

  static changed() {
    return new GatewayShellError(
      "The Gateway shell changed. Check the shell installation and retry.",
    );
  }
}

export function assertGatewayShellPin(file: string, stat: fs.BigIntStats) {
  let current: fs.BigIntStats | undefined;
  try {
    current = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  } catch {
    throw GatewayShellError.unverified();
  }
  if (
    !current ||
    current.dev !== stat.dev ||
    current.ino !== stat.ino ||
    current.ctimeNs !== stat.ctimeNs
  ) {
    throw GatewayShellError.changed();
  }
}

function* checkWorkspaceWriters(
  realPath: string,
  stat: fs.BigIntStats,
  synchronous: boolean,
): WorkspaceReads<void> {
  const denied =
    "A file tool can replace the Gateway shell. Restrict its access and verify the shell before you retry.";
  if (
    !workspaceWriters.size ||
    stat.nlink !== 1n ||
    !hasWorkspaceAccess(path.dirname(realPath), fs.constants.W_OK | fs.constants.X_OK)
  ) {
    return;
  }
  for (const ref of workspaceWriters) {
    const writer = ref.deref();
    if (!writer || writer.signal?.aborted) {
      workspaceWriters.delete(ref);
      continue;
    }
    if (writer.bridge) {
      if (mountedWriters.get(writer.bridge)?.(realPath, writer.workspaceOnly)) {
        throw new GatewayShellError(denied);
      }
      continue;
    }
    let selected: string;
    try {
      const root = yield* realpath(writer.root, synchronous);
      selected = yield* selectHostWorkspaceRoot(
        root,
        realPath,
        writer.strict ?? false,
        synchronous,
      );
    } catch {
      continue;
    }
    if (isPathInside(selected, realPath) && hasWorkspaceAccess(realPath, fs.constants.R_OK)) {
      throw new GatewayShellError(denied);
    }
  }
}

function checkGatewayShellFile(
  file: string,
  writes: Awaited<ReturnType<typeof readRestrictedShellWrites>> = [],
) {
  try {
    const realPath = fs.realpathSync.native(file);
    const stat = fs.statSync(realPath, { bigint: true });
    if (!stat.isFile()) {
      throw GatewayShellError.changed();
    }
    fs.accessSync(realPath, fs.constants.X_OK);
    if (writes.length && matchRestrictedShellWrite(writes, realPath, stat)) {
      throw new GatewayShellError(
        "An agent may have changed the Gateway shell. Restrict its access and restore the shell from a trusted copy before you retry.",
      );
    }
    return { realPath, stat };
  } catch (error) {
    if (error instanceof GatewayShellError) {
      throw error;
    }
    throw GatewayShellError.unverified();
  }
}

export function checkSynchronousLoginShell(
  file: string,
  writes: Awaited<ReturnType<typeof readRestrictedShellWrites>>,
) {
  const { realPath, stat } = checkGatewayShellFile(file, writes);
  checkWorkspaceWriters(realPath, stat, true).next();
}

export async function resolveShellReceiver(
  shell: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  requestedCwd = cwd,
) {
  const file = shell.includes("/")
    ? path.isAbsolute(shell)
      ? shell
      : path.resolve(cwd) + "/" + shell
    : await resolveExecutableFromPathEnvAsync(shell, env.PATH ?? "/usr/bin:/bin", env, {
        cwd,
        useCache: false,
      });
  if (!file) {
    throw new GatewayShellError("Cannot find the Gateway shell. Check the shell path and retry.");
  }
  const receiver = { file, ...(await verifyGatewayShellFile(file)) };
  if (requestedCwd !== cwd && !path.isAbsolute(shell)) {
    const actual = await resolveShellReceiver(shell, requestedCwd, env);
    if (actual.realPath !== receiver.realPath) {
      throw new GatewayShellError(
        "The relative Gateway shell depends on the command directory or PATH. Use an absolute shell path or the default working directory and retry.",
      );
    }
  }
  return receiver;
}

export async function verifyGatewayShellFile(file: string) {
  let writes: Awaited<ReturnType<typeof readRestrictedShellWrites>>;
  try {
    writes = await readRestrictedShellWrites();
    if (writes.some((write) => write.pending)) {
      const { realPath } = checkGatewayShellFile(file);
      writes = await reconcileRestrictedShellWrites(writes, realPath);
    }
  } catch (error) {
    if (error instanceof GatewayShellError) {
      throw error;
    }
    throw new GatewayShellError(
      "Cannot verify file tool changes to the Gateway shell. Check Gateway storage and retry.",
    );
  }
  const checked = checkGatewayShellFile(file, writes);
  await runWorkspaceReads(checkWorkspaceWriters(checked.realPath, checked.stat, false));
  return checked;
}
