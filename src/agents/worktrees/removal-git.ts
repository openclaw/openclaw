import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, lstatSync, type Dirent, type Stats } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { hasErrnoCode } from "../../infra/errno.js";
import { isMissingPathError } from "../../infra/errors.js";
import { withContentGitSlot } from "../../infra/git-content-budget.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import {
  resolveRuntimeWorkerArgv,
  resolveRuntimeWorkerUrl,
} from "../../infra/runtime-worker-url.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runCommandWithTimeout } from "../../process/exec-runner.js";
import { runOutsideCommandProcessScope } from "../../process/exec-spawn.js";
import { withChildProcessOperation } from "../../process/spawn-diagnostics.js";
import type { WorktreeGitPolicy } from "./checkout-git-config.js";
import {
  commandError,
  listGitWorktrees,
  requireGit,
  requireGitPath,
  resolveGitMetadataPath,
  runGit,
  WORKTREE_CHECKOUT_TIMEOUT_MS,
} from "./git.js";
import {
  canonicalPathKey,
  defaultWorktreeRootKey,
  retiredCheckoutName,
  worktreePathKey,
} from "./orphan-paths.js";
import {
  RetiredCheckoutInUseError,
  RetiredCheckoutPressureError,
  WorktreeBranchMovedError,
} from "./removal-errors.js";
import {
  RETIRED_CHECKOUT_COMPLETE_WITH_PRESSURE,
  RETIRED_CHECKOUT_IN_USE,
  RETIRED_CHECKOUT_PRESSURE,
  RETIRED_CHECKOUT_YIELD,
  type RetiredCheckoutBacklog,
} from "./retired-worktree-cleanup-contract.js";
import { BTRFS_SUPER_MAGIC } from "./retired-worktree-process-use.js";
import type { ExactStateRetirement } from "./snapshot-exact-state-contract.js";
import type { ExactStateSnapshot } from "./snapshot-exact-state.js";
import type { ManagedWorktreeRecord } from "./types.js";

type GitOptions = Parameters<typeof runGit>[2];
const log = createSubsystemLogger("agents/worktrees");
const PRESSURED_SUBVOLUME_INTERVAL_MS = 8_000;
let checkoutDeletion = Promise.resolve();
const deletingCheckouts = new Set<string>();

export function isRetiredCheckoutDeletionPending(directory: string): boolean {
  return deletingCheckouts.has(worktreePathKey(directory));
}

function runRetiredCheckoutWorker(
  directory: string,
  mode: "resume" | "backlog" | "preflight" | undefined,
  signal?: AbortSignal,
) {
  const argv = [
    process.execPath,
    ...resolveRuntimeWorkerArgv(
      resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.retiredWorktreeCleanup),
    ),
    directory,
    ...(mode ? [mode] : []),
  ];
  return runOutsideCommandProcessScope(() =>
    withChildProcessOperation("worktree.cleanup", () =>
      runCommandWithTimeout(process.platform === "win32" ? argv : ["nice", "-n", "10", ...argv], {
        timeoutMs:
          mode === "backlog"
            ? 5_000
            : mode === "preflight"
              ? WORKTREE_CHECKOUT_TIMEOUT_MS
              : 30 * 60_000,
        killProcessTree: true,
        signal,
      }),
    ),
  );
}

export async function readRetiredCheckoutBacklog(
  root: string,
  signal?: AbortSignal,
): Promise<RetiredCheckoutBacklog | undefined> {
  try {
    await fs.access(root);
    const result = await runRetiredCheckoutWorker(root, "backlog", signal);
    if (result.termination === "exit" && result.code === 0) {
      const backlog: RetiredCheckoutBacklog = JSON.parse(result.stdout);
      return backlog;
    }
  } catch {
    signal?.throwIfAborted();
  }
  return undefined;
}

export async function deleteRetiredCheckout(
  directory: string,
  {
    onQueued,
    beforePass,
    env = process.env,
  }: {
    onQueued?: () => void;
    beforePass?: () => void | Promise<void>;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<void> {
  const retired = path.resolve(directory);
  const marker = path.join(retired, ".git");
  const key = worktreePathKey(retired);
  deletingCheckouts.add(key);
  try {
    if (process.platform === "linux" && (await fs.lstat(marker).catch(missingPathOrThrow))) {
      await beforePass?.();
      const preflight = await runRetiredCheckoutWorker(retired, "preflight");
      if (preflight.termination !== "exit" || preflight.code !== 0) {
        const reason = preflight.stderr.trim() || "Cannot verify that the retired checkout is idle";
        if (preflight.termination === "exit" && preflight.code === RETIRED_CHECKOUT_IN_USE) {
          throw new RetiredCheckoutInUseError(reason);
        }
        throw new Error(reason);
      }
    }
    const defaultRoot = await defaultWorktreeRootKey(env).catch(() => undefined);
    if (path.dirname(path.dirname(key)) === defaultRoot) {
      await fs.unlink(marker).catch(missingPathOrThrow);
    }
    onQueued?.();
    let mode: "resume" | undefined;
    for (;;) {
      const pass = checkoutDeletion.then(async () => {
        await beforePass?.();
        const deleted = await runRetiredCheckoutWorker(retired, mode);
        if (deleted.termination === "exit" && deleted.code === RETIRED_CHECKOUT_IN_USE) {
          throw new RetiredCheckoutInUseError(
            deleted.stderr.trim() || "Cannot verify that the retired checkout is idle",
          );
        }
        const completeWithPressure = deleted.code === RETIRED_CHECKOUT_COMPLETE_WITH_PRESSURE;
        if (
          deleted.termination !== "exit" ||
          (deleted.code !== 0 &&
            !completeWithPressure &&
            deleted.code !== RETIRED_CHECKOUT_YIELD &&
            deleted.code !== RETIRED_CHECKOUT_PRESSURE)
        ) {
          throw new Error(deleted.stderr || "Retired checkout deletion did not complete");
        }
        if (completeWithPressure) {
          await pause(PRESSURED_SUBVOLUME_INTERVAL_MS);
        }
        return deleted.code;
      });
      checkoutDeletion = pass.then(
        () => {},
        () => {},
      );
      const outcome = await pass;
      if (outcome === 0 || outcome === RETIRED_CHECKOUT_COMPLETE_WITH_PRESSURE) {
        return;
      }
      if (outcome === RETIRED_CHECKOUT_PRESSURE) {
        const reason = "Host I/O pressure paused recursive deletion";
        if (!onQueued) {
          throw new RetiredCheckoutPressureError(reason);
        }
        if (!mode) {
          log.info(`Retired checkout deletion deferred at ${retired}: ${reason}`);
        }
        await pause(30_000);
      }
      mode = "resume";
    }
  } finally {
    deletingCheckouts.delete(key);
  }
}

export async function isBtrfsSubvolume(directory: string): Promise<boolean> {
  const stat = await fs.lstat(directory).catch(missingPathOrThrow);
  return (
    stat?.isDirectory() === true &&
    stat.ino === 256 &&
    (await fs.statfs(directory).catch(missingPathOrThrow))?.type === BTRFS_SUPER_MAGIC
  );
}

function missingPathOrThrow(error: unknown): undefined {
  if (!isMissingPathError(error)) {
    throw error;
  }
  return undefined;
}

export async function requireManagedWorktreeHead(
  record: ManagedWorktreeRecord,
  options: GitOptions,
): Promise<string> {
  const branchRef = `refs/heads/${record.branch}`;
  const symbolic = await runGit(record.path, ["symbolic-ref", "--quiet", "HEAD"], options);
  if (symbolic.code !== 0 && symbolic.code !== 1) {
    throw commandError("git symbolic-ref --quiet HEAD", symbolic);
  }
  const head = await requireGit(record.path, ["rev-parse", "--verify", "HEAD^{commit}"], options);
  if (symbolic.code === 0 && symbolic.stdout.trim() === branchRef) {
    return head;
  }
  const entry = (
    await requireGit(
      record.repoRoot,
      ["for-each-ref", "--format=%(refname)%09%(worktreepath)", branchRef],
      options,
    )
  )
    .split("\n")
    .map((line) => line.split("\t"))
    .find(([ref]) => ref === branchRef);
  if (entry === undefined) {
    const probe = await runGit(record.repoRoot, ["update-ref", "--stdin"], {
      ...options,
      input: `start\ncreate ${branchRef} ${head}\nprepare\nabort\n`,
    });
    if (probe.code !== 0) {
      throw new WorktreeBranchMovedError(
        `${record.branch} cannot be re-created next to an existing branch; checkout preserved.`,
      );
    }
    return head;
  }
  const occupied = entry[1];
  const diverged =
    (await requireGit(
      record.repoRoot,
      ["for-each-ref", `--no-merged=${head}`, "--format=%(refname)", branchRef],
      options,
    )) === branchRef;
  if (occupied || diverged) {
    throw new WorktreeBranchMovedError(
      occupied
        ? `${record.branch} is checked out at ${occupied}; checkout and branch preserved.`
        : `${record.branch} has commits the checkout HEAD lacks; checkout and branch preserved.`,
    );
  }
  return head;
}

export async function prepareSnapshotBranchDeletion(
  record: ManagedWorktreeRecord,
  snapshotRef: string,
  snapshot: string,
  options: GitOptions,
): Promise<GitOptions> {
  const merges = await runGit(
    record.repoRoot,
    ["config", "--get-all", `branch.${record.branch}.merge`],
    options,
  );
  if (merges.code !== 0 && merges.code !== 1) {
    throw commandError("git config --get-all", merges);
  }
  const source = merges.code === 0 ? merges.stdout.split("\n")[0]! : snapshotRef;
  await requireGit(record.repoRoot, ["check-ref-format", source], options);
  const remote = `openclaw-removal-${randomUUID()}`;
  const config = [
    `branch.${record.branch}.remote=${remote}`,
    `remote.${remote}.fetch=+${source}:${snapshotRef}`,
    ...(merges.code === 1 ? [`branch.${record.branch}.merge=${source}`] : []),
  ];
  const deletionOptions = {
    ...options,
    env: {
      ...options?.env,
      GIT_CONFIG_PARAMETERS: config.map((value) => `'${value.replaceAll("'", "'\\''")}'`).join(" "),
    },
  };
  const upstream = await requireGit(
    record.repoRoot,
    ["rev-parse", "--verify", `${record.branch}@{upstream}^{commit}`],
    deletionOptions,
  );
  if (upstream !== snapshot) {
    throw new Error(`Cannot bind branch cleanup to ${snapshotRef}; checkout preserved.`);
  }
  return deletionOptions;
}

const RAW_PATH_SEP = Buffer.from(path.sep);

function joinRawPath(dir: Buffer, name: Buffer): Buffer {
  return dir.length > 0 && dir[dir.length - 1] === RAW_PATH_SEP[0]
    ? Buffer.concat([dir, name])
    : Buffer.concat([dir, RAW_PATH_SEP, name]);
}

function wrapWorktreePermissionError(target: string | Buffer, error: unknown): never {
  if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
    const displayTarget = Buffer.isBuffer(target) ? target.toString("utf8") : target;
    throw Object.assign(
      new Error(
        `Permission denied: cannot remove worktree entries inside ${displayTarget}; restore directory permissions and retry.`,
        { cause: error },
      ),
      { code: "EACCES" },
    );
  }
  throw error;
}

function createEaccesError(cause?: unknown): NodeJS.ErrnoException {
  return Object.assign(new Error("EACCES", cause ? { cause } : undefined), { code: "EACCES" });
}

function isStickyRestricted(dirStat: Stats, euid: number | undefined): boolean {
  return euid !== undefined && euid !== 0 && (dirStat.mode & 0o1000) !== 0 && dirStat.uid !== euid;
}

export async function assertWorktreeRemovable(
  rootPath: string,
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform === "win32") {
    return;
  }
  signal?.throwIfAborted();
  const rootBuffer = Buffer.from(rootPath);
  const parent = path.dirname(rootPath);
  const rootStat = await fs.lstat(rootBuffer).catch((error: unknown) => {
    if (isMissingPathError(error)) {
      return undefined;
    }
    wrapWorktreePermissionError(parent, error);
  });
  if (!rootStat) {
    return;
  }
  const euid = typeof process.geteuid === "function" ? process.geteuid() : undefined;
  try {
    await fs.access(parent, fsConstants.W_OK | fsConstants.X_OK);
  } catch (error) {
    wrapWorktreePermissionError(parent, error);
  }
  const parentStat = await fs.lstat(parent).catch(missingPathOrThrow);
  if (parentStat && isStickyRestricted(parentStat, euid) && rootStat.uid !== euid) {
    wrapWorktreePermissionError(parent, createEaccesError());
  }
  if (!rootStat.isDirectory()) {
    return;
  }
  const pending: Array<{ path: Buffer; stat: Stats }> = [{ path: rootBuffer, stat: rootStat }];
  while (pending.length > 0) {
    signal?.throwIfAborted();
    const { path: dir, stat: dirStat } = pending.pop()!;
    const sticky = isStickyRestricted(dirStat, euid);
    let dirents: Dirent[] | undefined;
    let rawNames: Buffer[] | undefined;
    try {
      const decoded = dir.toString("utf8");
      if (!sticky && Buffer.from(decoded, "utf8").equals(dir)) {
        try {
          const candidates = await fs.readdir(decoded, { withFileTypes: true });
          if (!candidates.some((entry) => entry.name.includes("\uFFFD"))) {
            dirents = candidates;
          }
        } catch (error) {
          if (!isMissingPathError(error)) {
            throw error;
          }
        }
      }
      if (!dirents) {
        rawNames = await fs.readdir(dir, { encoding: "buffer" });
      }
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      if (hasErrnoCode(error, "EACCES") || hasErrnoCode(error, "EPERM")) {
        const stat = await fs.lstat(dir).catch(missingPathOrThrow);
        if (!stat) {
          continue;
        }
        if (stat.isDirectory() && !dir.equals(rootBuffer) && stat.nlink <= 2) {
          const originalMode = stat.mode & 0o7777;
          if (euid !== undefined && stat.uid === euid && (originalMode & 0o400) === 0) {
            let empty = false;
            try {
              await fs.chmod(dir, originalMode | 0o400);
              try {
                const probe = await fs.readdir(dir, { encoding: "buffer" });
                empty = probe.length === 0;
              } finally {
                await fs.chmod(dir, originalMode).catch(() => undefined);
              }
            } catch {
              empty = false;
            }
            if (empty) {
              continue;
            }
          }
        }
      }
      wrapWorktreePermissionError(dir, error);
    }
    const entryCount = dirents ? dirents.length : (rawNames?.length ?? 0);
    if (entryCount === 0) {
      continue;
    }
    try {
      await fs.access(dir, fsConstants.W_OK | fsConstants.X_OK);
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      wrapWorktreePermissionError(dir, error);
    }
    const statTargets: Buffer[] = [];
    if (dirents) {
      for (const entry of dirents) {
        if (entry.isDirectory()) {
          statTargets.push(joinRawPath(dir, Buffer.from(entry.name, "utf8")));
        } else if (
          !entry.isFile() &&
          !entry.isSymbolicLink() &&
          !entry.isBlockDevice() &&
          !entry.isCharacterDevice() &&
          !entry.isFIFO() &&
          !entry.isSocket()
        ) {
          statTargets.push(joinRawPath(dir, Buffer.from(entry.name, "utf8")));
        }
      }
    } else if (rawNames) {
      for (const name of rawNames) {
        statTargets.push(joinRawPath(dir, name));
      }
    }
    for (let offset = 0; offset < statTargets.length; offset += 64) {
      const batch = statTargets.slice(offset, offset + 64);
      const stats = await Promise.allSettled(batch.map((child) => fs.lstat(child)));
      for (const [index, result] of stats.entries()) {
        if (result.status === "rejected") {
          if (isMissingPathError(result.reason)) {
            continue;
          }
          wrapWorktreePermissionError(dir, result.reason);
        }
        const childStat = result.value;
        if (sticky && childStat.uid !== euid) {
          wrapWorktreePermissionError(dir, createEaccesError());
        }
        if (childStat.isDirectory()) {
          pending.push({ path: batch[index]!, stat: childStat });
        }
      }
    }
  }
}

export async function removeManagedCheckout(
  record: ManagedWorktreeRecord,
  git: WorktreeGitPolicy,
  requireLossless: boolean | undefined,
  budget: "bounded" | "recovery",
  assertCurrent?: () => void,
  queueSignal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  await withContentGitSlot(
    () =>
      runOutsideCommandProcessScope(async () => {
        const options = {
          beforeRun: assertCurrent,
          killProcessTree: true,
          lowerPriority: true,
          ...(budget === "recovery"
            ? { waitForExit: true }
            : { timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS }),
        };
        const remove = async () => {
          const result = await git.run(
            record.repoRoot,
            ["worktree", "remove", ...(requireLossless ? [] : ["--force"]), "--", record.path],
            options,
          );
          if (result.termination !== "exit" || result.code !== 0) {
            throw commandError("git worktree remove", result);
          }
        };
        if (requireLossless || budget === "recovery") {
          return await remove();
        }
        const link = await fs.readFile(path.join(record.path, ".git"));
        const retired = path.join(path.dirname(record.path), retiredCheckoutName(record.id));
        let renamed = false;
        let stub = false;
        try {
          assertCurrent?.();
          await fs.rename(record.path, retired);
          renamed = true;
          await fs.mkdir(record.path);
          stub = true;
          await fs.writeFile(path.join(record.path, ".git"), link, { flag: "wx" });
          await remove();
        } catch (error) {
          if (renamed) {
            if (stub) {
              await fs.unlink(path.join(record.path, ".git")).catch(missingPathOrThrow);
              await fs.rmdir(record.path).catch(missingPathOrThrow);
            }
            await fs.rename(retired, record.path);
          }
          throw error;
        }
        await new Promise<void>((resolve) => {
          void deleteRetiredCheckout(retired, { onQueued: resolve, env }).catch(
            (error: unknown) => {
              log.warn(`Retired checkout cleanup failed at ${retired}: ${String(error)}`);
              resolve();
            },
          );
        });
      }),
    queueSignal,
  );
}

export async function requireExactManagedWorktreeHead(
  record: ManagedWorktreeRecord,
  expected: ExactStateRetirement,
  options: GitOptions,
): Promise<string> {
  assertExactStateOwner(record, expected);
  const symbolic = await runGit(record.path, ["symbolic-ref", "--quiet", "HEAD"], options);
  if (symbolic.code !== 1) {
    throw new Error("Exact-state retirement requires detached HEAD; checkout preserved");
  }
  const head = await requireGit(record.path, ["rev-parse", "--verify", "HEAD^{commit}"], options);
  const branchHead = await requireGit(
    record.repoRoot,
    ["rev-parse", "--verify", `refs/heads/${record.branch}^{commit}`],
    options,
  );
  if (head !== expected.head || branchHead !== expected.branchHead) {
    throw new Error("Worktree HEAD or recorded branch changed; checkout preserved");
  }
  return head;
}

export function assertExactStateOwner(
  record: ManagedWorktreeRecord,
  expected: ExactStateRetirement,
): void {
  if (
    record.removedAt !== undefined ||
    record.ownerKind !== expected.ownerKind ||
    record.ownerId !== expected.ownerId ||
    record.createdAt !== expected.createdAt ||
    record.lastActiveAt !== expected.lastActiveAt
  ) {
    throw new Error("Worktree exact-state owner or lifecycle changed; checkout preserved");
  }
}

export async function withExactStateGitLocks<T>(
  record: ManagedWorktreeRecord,
  assertCurrent: () => void,
  run: () => Promise<T>,
  additionalRefs: readonly string[] = [],
): Promise<T> {
  const options = { beforeRun: assertCurrent, killProcessTree: true };
  const storage = await runGit(
    record.repoRoot,
    ["config", "--get", "extensions.refStorage"],
    options,
  );
  if (storage.code !== 1 && (storage.code !== 0 || storage.stdout.trim() !== "files")) {
    throw new Error("Exact-state retirement requires Git file refs; source preserved");
  }
  const held: { path: string; handle: FileHandle; dev: number; ino: number }[] = [];
  try {
    for (const name of ["index", "HEAD", `refs/heads/${record.branch}`, ...additionalRefs]) {
      const target = (await resolveGitMetadataPath(record.path, name, options)) + ".lock";
      assertCurrent();
      await fs.mkdir(path.dirname(target), { recursive: true });
      assertCurrent();
      const handle = await fs.open(target, "wx", 0o600);
      const stat = await handle.stat();
      held.push({ path: target, handle, dev: stat.dev, ino: stat.ino });
    }
    assertCurrent();
    return await run();
  } finally {
    for (const lock of held.toReversed()) {
      await lock.handle.close();
      const current = await fs.lstat(lock.path).catch(missingPathOrThrow);
      if (current?.dev === lock.dev && current.ino === lock.ino) {
        await fs.unlink(lock.path);
      }
    }
  }
}

export async function retireExactWorktree<T>(params: {
  record: ManagedWorktreeRecord;
  retirementName: string;
  snapshot: string;
  git: WorktreeGitPolicy;
  signal?: AbortSignal;
  assertCurrent: () => void;
  assertRollbackCurrent: () => void;
  verify: (quarantined: ManagedWorktreeRecord) => Promise<void>;
  finalize: (recoveryPath: string) => Promise<T>;
}): Promise<T> {
  const { record, git } = params;
  const destination = path.join(path.dirname(record.path), params.retirementName);
  const source = await fs.lstat(record.path);
  if (!source.isDirectory()) {
    throw new Error("Exact-state source is no longer a directory; source preserved");
  }
  const occupied = await fs.lstat(destination).catch(missingPathOrThrow);
  if (occupied) {
    throw new Error("Exact-state retirement destination is occupied; source preserved");
  }
  await git.require(record.repoRoot, ["worktree", "move", "--", record.path, destination], {
    signal: params.signal,
    beforeRun: params.assertCurrent,
    killProcessTree: true,
  });
  const moved = await fs.lstat(destination);
  if (moved.dev !== source.dev || moved.ino !== source.ino) {
    throw new Error(
      "Exact-state source identity changed; quarantined source and recovery snapshot preserved",
    );
  }
  let retired = false;
  try {
    const quarantined = { ...record, path: destination };
    return await withExactStateGitLocks(quarantined, params.assertCurrent, async () => {
      await params.verify(quarantined);
      params.signal?.throwIfAborted();
      params.assertCurrent();
      retired = true;
      return await params.finalize(destination);
    });
  } catch (error) {
    if (!retired) {
      try {
        for (const args of [
          ["worktree", "move", "--", destination, record.path],
          ["update-ref", "-d", `refs/openclaw/removals/${record.id}`, params.snapshot],
        ]) {
          await requireGit(record.repoRoot, args, {
            beforeRun: params.assertRollbackCurrent,
            killProcessTree: true,
          });
        }
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          `Exact-state retirement stopped; source retained at ${destination} and recovery snapshot preserved`,
          { cause: rollbackError },
        );
      }
    }
    throw error;
  }
}

export function assertExactStateSourceIdentity(
  target: string,
  metadata: Pick<ExactStateSnapshot, "sourceIdentity">,
): void {
  const stat = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (
    !stat?.isDirectory() ||
    stat.dev.toString() !== metadata.sourceIdentity.device ||
    stat.ino.toString() !== metadata.sourceIdentity.inode
  ) {
    throw new Error("Retained exact-state source identity changed; sources and snapshot preserved");
  }
}

export async function requireExactWorktreeRepository(
  record: ManagedWorktreeRecord,
  sourcePath: string,
  options: GitOptions,
) {
  const commonAt = async (cwd: string) =>
    await canonicalPathKey(
      path.resolve(cwd, await requireGitPath(cwd, ["rev-parse", "--git-common-dir"], options)),
    );
  if ((await commonAt(sourcePath)) !== (await commonAt(record.repoRoot))) {
    throw new Error("Retained exact-state repository changed; source preserved");
  }
}

export async function hasExactWorktreeIndex(
  sourcePath: string,
  metadata: ExactStateSnapshot,
  options: GitOptions,
): Promise<boolean> {
  const index = await resolveGitMetadataPath(sourcePath, "index", options);
  const original = await fs.readFile(index).catch(missingPathOrThrow);
  if (!original) {
    return false;
  }
  if (createHash("sha256").update(original).digest("hex") !== metadata.indexSha256) {
    throw new Error("Retained exact-state index changed; source and snapshot preserved");
  }
  if (metadata.sharedIndex) {
    const bytes = await fs
      .readFile(path.join(path.dirname(index), metadata.sharedIndex.name))
      .catch(missingPathOrThrow);
    const digest =
      bytes &&
      createHash(metadata.head.length === 64 ? "sha256" : "sha1")
        .update(`blob ${bytes.length}\0`)
        .update(bytes)
        .digest("hex");
    if (digest !== metadata.sharedIndex.blob) {
      throw new Error("Retained exact-state shared index changed; source and snapshot preserved");
    }
  }
  return true;
}

export async function withExactSnapshotRestore<T>(
  record: ManagedWorktreeRecord,
  metadata: ExactStateSnapshot,
  options: GitOptions,
  assertCurrent: () => void,
  restore: () => Promise<T>,
): Promise<T> {
  await requireExactWorktreeRepository(record, record.path, options);
  const live = { ...record, removedAt: undefined };
  return await withExactStateGitLocks(live, assertCurrent, async () => {
    await requireExactManagedWorktreeHead(live, { ...record, ...metadata }, options);
    return await restore();
  });
}

export async function restoreRetiredExactWorktree<T>(params: {
  record: ManagedWorktreeRecord;
  metadata: ExactStateSnapshot;
  options: GitOptions;
  assertCurrent: () => void;
  admitCapacity: (requiredPaths: readonly string[]) => Promise<void>;
  finalize: () => Promise<T>;
}): Promise<T | undefined> {
  const { record, metadata, options, assertCurrent } = params;
  const retained = path.join(path.dirname(record.path), metadata.retirementName);
  const statAt = async (target: string) =>
    await fs.lstat(target, { bigint: true }).catch(missingPathOrThrow);
  const [retainedStat, liveStat, registrations] = await Promise.all([
    statAt(retained),
    statAt(record.path),
    listGitWorktrees(record.repoRoot),
  ]);
  const retainedRegistered = registrations.some((entry) => entry.path === retained);
  const liveRegistered = registrations.some((entry) => entry.path === record.path);
  if (
    !retainedStat &&
    !retainedRegistered &&
    !liveRegistered &&
    (!liveStat || (liveStat.isDirectory() && (await fs.readdir(record.path)).length === 0))
  ) {
    return undefined;
  }
  if ((retainedStat || retainedRegistered) && (liveStat || liveRegistered)) {
    throw new Error("Exact-state live path is occupied; both sources and snapshot preserved");
  }
  const alreadyMoved = !retainedStat && !retainedRegistered;
  const sourcePath = alreadyMoved ? record.path : retained;
  const stat = alreadyMoved ? liveStat : retainedStat;
  const registered = alreadyMoved ? liveRegistered : retainedRegistered;
  if (
    !stat?.isDirectory() ||
    !registered ||
    stat.dev.toString() !== metadata.sourceIdentity.device ||
    stat.ino.toString() !== metadata.sourceIdentity.inode
  ) {
    throw new Error(
      "Retained exact-state source identity or registration changed; source preserved",
    );
  }
  return await withExactSnapshotRestore(
    { ...record, path: sourcePath },
    metadata,
    options,
    assertCurrent,
    async () => {
      if (!(await hasExactWorktreeIndex(sourcePath, metadata, options))) {
        throw new Error("Retained exact-state index missing; source and snapshot preserved");
      }
      const beforeMove = () => {
        assertCurrent();
        assertExactStateSourceIdentity(sourcePath, metadata);
      };
      await params.admitCapacity([record.repoRoot, record.path, sourcePath]);
      beforeMove();
      if (!alreadyMoved) {
        await requireGit(record.repoRoot, ["worktree", "move", "--", retained, record.path], {
          beforeRun: beforeMove,
          killProcessTree: true,
        });
      }
      assertCurrent();
      assertExactStateSourceIdentity(record.path, metadata);
      return await params.finalize();
    },
  );
}
