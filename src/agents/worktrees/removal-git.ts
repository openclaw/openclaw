import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, lstatSync } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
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
import { canonicalPathKey, retiredCheckoutName } from "./orphan-paths.js";
import { WorktreeBranchMovedError } from "./removal-errors.js";
import type { ExactStateRetirement } from "./snapshot-exact-state-contract.js";
import type { ExactStateSnapshot } from "./snapshot-exact-state.js";
import type { ManagedWorktreeRecord } from "./types.js";

type GitOptions = Parameters<typeof runGit>[2];
const log = createSubsystemLogger("agents/worktrees");
let checkoutDeletion = Promise.resolve();
const deletingCheckouts = new Set<string>();

export function isRetiredCheckoutDeletionPending(directory: string): boolean {
  return deletingCheckouts.has(path.resolve(directory));
}

/** One serialized deletion owner for retired checkouts and orphan recovery. */
export async function deleteRetiredCheckout(
  directory: string,
  onMarkerRemoved?: () => void,
): Promise<void> {
  const retired = path.resolve(directory);
  deletingCheckouts.add(retired);
  try {
    await fs.unlink(path.join(retired, ".git")).catch(missingPathOrThrow);
    onMarkerRemoved?.();
    const argv = [
      process.execPath,
      ...resolveRuntimeWorkerArgv(
        resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.retiredWorktreeCleanup),
      ),
      retired,
    ];
    let complete = false;
    let firstPass = true;
    while (!complete) {
      const pass = checkoutDeletion.then(async () => {
        const args = firstPass ? argv : [...argv, "resume"];
        firstPass = false;
        const deleted = await runOutsideCommandProcessScope(() =>
          withChildProcessOperation("worktree.cleanup", () =>
            runCommandWithTimeout(
              process.platform === "win32" ? args : ["nice", "-n", "10", ...args],
              { timeoutMs: 30 * 60_000, killProcessTree: true },
            ),
          ),
        );
        if (deleted.termination !== "exit" || (deleted.code !== 0 && deleted.code !== 75)) {
          throw new Error(deleted.stderr || "Retired checkout deletion did not complete");
        }
        if (deleted.code === 75) {
          // Keep the whole deletion queue quiet for a commit interval, then let
          // queued siblings run before continuing this tree's remaining files.
          await pause(30_000);
        }
        return deleted.code === 0;
      });
      checkoutDeletion = pass.then(
        () => {},
        () => {},
      );
      complete = await pass;
    }
  } finally {
    deletingCheckouts.delete(retired);
  }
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

/** Keep native branch deletion's ancestry and checked-out-elsewhere checks. */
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
  // branch.merge is multi-valued; appending an upstream cannot replace it.
  // A command-local fetch mapping resolves its first value to our snapshot.
  // No fetch or config write occurs, and args[0] stays "branch" for ref admission.
  const config = [
    `branch.${record.branch}.remote=${remote}`,
    `remote.${remote}.fetch=+${source}:${snapshotRef}`,
    ...(merges.code === 1 ? [`branch.${record.branch}.merge=${source}`] : []),
  ];
  const deletionOptions = {
    ...options,
    env: {
      ...options?.env,
      // Replace inherited parameters: they must not undo hooks/fsmonitor policy.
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

export async function requireWritableCheckoutForLosslessRemoval(
  checkoutPath: string,
  assertCurrent?: () => void,
): Promise<void> {
  const pending: [dir: Buffer, walk: boolean][] = [
    [Buffer.from(path.dirname(checkoutPath)), false],
    [Buffer.from(checkoutPath), true],
  ];
  while (pending.length > 0) {
    const [dir, walk] = pending.pop()!;
    assertCurrent?.();
    try {
      if (!walk) {
        await fs.access(dir, fsConstants.W_OK | fsConstants.X_OK);
        continue;
      }
      const entries = await fs.readdir(dir, { withFileTypes: true, encoding: "buffer" });
      if (entries.length > 0) {
        await fs.access(dir, fsConstants.W_OK | fsConstants.X_OK);
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          pending.push([Buffer.concat([dir, Buffer.from(path.sep), entry.name]), true]);
        }
      }
    } catch (cause) {
      if (isMissingPathError(cause)) {
        continue;
      }
      throw new Error(
        `Checkout directory is not writable: ${dir}; checkout and Git metadata preserved. Restore write access, then retry removal.`,
        { cause },
      );
    }
  }
}

/** Join admitted deletion through its own deadline, independently of caller cancellation. */
export async function removeManagedCheckout(
  record: ManagedWorktreeRecord,
  git: WorktreeGitPolicy,
  requireLossless: boolean | undefined,
  budget: "bounded" | "recovery",
  assertCurrent?: () => void,
  queueSignal?: AbortSignal,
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
        // Non-force removal and explicit recovery rely on Git's final workfile check.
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
          // Git unregisters the original path and owns its metadata/branch checks.
          // Only the large, already-snapshotted file tree leaves the foreground path.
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
        // Serialize deletion to avoid a sweep starting many simultaneous filesystem walks.
        // The original .git marker protects rollback from concurrent orphan cleanup.
        await new Promise<void>((resolve) => {
          void deleteRetiredCheckout(retired, resolve).catch((error: unknown) => {
            log.warn(`Retired checkout cleanup failed at ${retired}: ${String(error)}`);
            resolve();
          });
        });
      }),
    queueSignal,
  );
}

/** Explicit detached retirement never grants ownership of another symbolic branch. */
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

/** Hold Git's own file-ref/index exclusion points through verification and deletion. */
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
      // Packed branches can have no loose-ref parent yet. Git still locks this
      // exact loose-ref path before updating or deleting a packed branch.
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
      // Native checkout deletion may have removed its own administrative files.
      // Never unlink a lock whose incarnation has been replaced by another writer.
      if (current?.dev === lock.dev && current.ino === lock.ino) {
        await fs.unlink(lock.path);
      }
    }
  }
}

/** Archive the original inode tree: Git locks cannot revoke pre-existing workfile writers. */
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
      // A process can still hold a cwd, directory handle, hard link or writable
      // descriptor into this tree. Do not delete it. Native recovery retains the
      // original checkout alongside the immutable snapshot for the retention period.
      retired = true;
      return await params.finalize(destination);
    });
  } catch (error) {
    if (!retired) {
      try {
        // Caller cancellation cannot abandon a complete source at a temporary name.
        // Allocation ownership, not the revoked caller, owns this joined rollback.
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

/** Synchronous admission/finalization fence after asynchronous native checks. */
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

/** Both restore routes verify repository and detached HEAD while retaining native Git locks. */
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

/** Prefer the retained original tree, preserving even writes through old descriptors. */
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
      // Native move never overlays a recreated live path. Once admitted, join it;
      // cancellation must not strand a partially completed filesystem rename.
      if (!alreadyMoved) {
        await requireGit(record.repoRoot, ["worktree", "move", "--", retained, record.path], {
          beforeRun: beforeMove,
          killProcessTree: true,
        });
      }
      assertCurrent();
      assertExactStateSourceIdentity(record.path, metadata);
      // Native writers remain excluded until the registry publishes the restored lifecycle.
      return await params.finalize();
    },
  );
}
