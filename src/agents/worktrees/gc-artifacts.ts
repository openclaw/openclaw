import { randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/config.js";
import { materializeErrorStack } from "../../infra/error-graph-internal.js";
import { hasErrnoCode, isMissingPathError } from "../../infra/errors.js";
import { lstatIfExists } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  withWorktreeAllocationLease,
  withWorktreeMutationLease,
  type WorktreeAllocationGuard,
} from "./allocation.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import type { WorktreeGcProgress } from "./gc-progress.js";
import { worktreePathExists } from "./git.js";
import {
  collectOrphanWorktreeBranches,
  hasUnregisteredManagedBranches,
} from "./orphan-branches.js";
import {
  canonicalPathKey,
  defaultWorktreeRootKey,
  hasOrphanPathProtection,
  isUnregisteredRetiredCheckout,
  resolveManagedWorktreePathKeys,
  retiredCheckoutName,
  retiredCheckoutRecordId,
  worktreePathKey,
} from "./orphan-paths.js";
import { readPendingWorktrees } from "./pending-slots.js";
import { captureWorktreeRegistryReadGuard, readRegistryWorktrees } from "./registry-read.js";
import { worktreeGcRevision } from "./registry-read.kernel.js";
import { RetiredCheckoutInUseError } from "./removal-errors.js";
import { deleteRetiredCheckout, isRetiredCheckoutDeletionPending } from "./removal-git.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import { retireExpiredManagedWorktreeSnapshot } from "./snapshot-host.js";
import { resolveManagedWorktreeRoot } from "./storage-root.js";
import { WORKTREE_TEMPLATE_DIRECTORY } from "./template-cache.js";
import type { ManagedWorktreeRecord, WorktreeMutationGuard } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");

export type WorktreeOrphanFailures = Map<string, { dev: number; ino: number; error: unknown }>;

function customRetirementParents(
  records: Iterable<ManagedWorktreeRecord>,
  defaultRoot: string | undefined,
): Set<string> {
  const parents = new Set<string>();
  for (const record of records) {
    if (record.removedAt !== undefined) {
      const parent = worktreePathKey(path.dirname(record.path));
      if (path.dirname(parent) !== defaultRoot) {
        parents.add(parent);
      }
    }
  }
  return parents;
}

async function hasUnregisteredArtifacts(
  root: string,
  entries: readonly Dirent[],
  records: readonly ManagedWorktreeRecord[],
): Promise<boolean> {
  const registered = new Set(records.map((record) => worktreePathKey(record.path)));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === WORKTREE_TEMPLATE_DIRECTORY) {
      continue;
    }
    const directory = path.join(root, entry.name);
    if (registered.has(worktreePathKey(directory))) {
      continue;
    }
    const children = await fs.readdir(directory, { withFileTypes: true }).catch(() => undefined);
    if (
      !children ||
      children.length === 0 ||
      children.some(
        (child) =>
          child.isDirectory() && !registered.has(worktreePathKey(path.join(directory, child.name))),
      )
    ) {
      return true;
    }
  }
  return false;
}

export async function collectRetiredWorktreeArtifacts({
  env,
  getConfig,
  records,
  expiresBefore,
  retryDeferred,
  beforeOrphanRemoval,
  progress,
  orphanFailures,
  guard: callerGuard,
  beforeRemoval = () => {},
  automatic,
}: {
  env: NodeJS.ProcessEnv;
  getConfig?: () => OpenClawConfig;
  records: readonly ManagedWorktreeRecord[];
  expiresBefore: number;
  retryDeferred?: boolean;
  beforeOrphanRemoval?: () => Promise<void>;
  progress: WorktreeGcProgress;
  orphanFailures: WorktreeOrphanFailures;
  guard: WorktreeMutationGuard;
  beforeRemoval?: () => void;
  automatic?: boolean;
}): Promise<{ orphansDeleted: number; snapshotsPruned: number }> {
  const context = captureWorktreeRunEndContext(env);
  let orphansDeleted = 0;
  let snapshotsPruned = 0;
  const pending = await readPendingWorktrees(context.environment);
  const expired = records.filter(
    (record) => record.removedAt !== undefined && record.removedAt < expiresBefore,
  );
  let defaultRoot: string | undefined;
  let entries: Dirent[] | undefined;
  try {
    defaultRoot = await defaultWorktreeRootKey(context.environment);
    entries = defaultRoot ? await fs.readdir(defaultRoot, { withFileTypes: true }) : [];
  } catch (error) {
    progress.error("orphans", error);
  }
  let hasOrphanCandidates =
    entries?.some((entry) => entry.isDirectory() && entry.name !== WORKTREE_TEMPLATE_DIRECTORY) ??
    false;
  if (
    defaultRoot &&
    hasOrphanCandidates &&
    entries &&
    expired.length === 0 &&
    pending.length === 0
  ) {
    hasOrphanCandidates = await hasUnregisteredArtifacts(defaultRoot, entries, records);
  }
  if (!hasOrphanCandidates) {
    for (const parent of customRetirementParents(records, defaultRoot)) {
      try {
        if (!(await lstatIfExists(parent))?.isDirectory()) {
          continue;
        }
        const children = await fs.readdir(parent, { withFileTypes: true });
        if (children.some((entry) => entry.isDirectory() && retiredCheckoutRecordId(entry.name))) {
          hasOrphanCandidates = true;
          break;
        }
      } catch (error) {
        if (!isMissingPathError(error)) {
          hasOrphanCandidates = true;
          break;
        }
      }
    }
  }
  if (entries && !hasOrphanCandidates) {
    orphanFailures.clear();
  }
  const branchOwners = [...records, ...pending.map(({ record }) => record)];
  const retiringRepositories = new Set(expired.map((record) => record.repoRoot));
  for (const record of records) {
    if (record.removedAt === undefined || record.removedAt >= expiresBefore) {
      retiringRepositories.delete(record.repoRoot);
    }
  }
  const repositories = new Set<string>();
  for (const repoRoot of new Set(branchOwners.map((record) => record.repoRoot))) {
    try {
      if (!(await worktreePathExists(repoRoot))) {
        continue;
      }
      if (
        automatic &&
        getConfig &&
        !retiringRepositories.has(repoRoot) &&
        (await isSandboxWritableWorktreeSource({ repoRoot }, getConfig(), env))
      ) {
        continue;
      }
      if (
        await hasUnregisteredManagedBranches(
          repoRoot,
          branchOwners,
          context.admission.assertCurrent,
        )
      ) {
        repositories.add(repoRoot);
      }
    } catch (error) {
      context.admission.assertCurrent();
      progress.error("orphans", error, repoRoot);
    }
  }
  if (hasOrphanCandidates || expired.length > 0 || pending.length > 0 || repositories.size > 0) {
    try {
      await withWorktreeMutationLease({ ...callerGuard, env, id: "artifacts" }, async (guard) => {
        const slots = pending.length
          ? await withWorktreeAllocationLease({ ...guard, env }, () =>
              readPendingWorktrees(context.environment),
            )
          : [];
        for (const { record, state } of slots) {
          if (state !== "recovering") {
            continue;
          }
          progress.result.retiredCheckoutPaths.push(record.path);
          progress.error(
            "orphans",
            new Error(
              `Interrupted worktree creation retained at ${record.path}; inspect its Git registration and native processes before manual recovery`,
            ),
            record.id,
          );
        }
        if (hasOrphanCandidates) {
          try {
            const pendingRecords = slots.map(({ record }) => record);
            const currentRecords = await readRegistryWorktrees(context.environment, {}, context);
            context.admission.assertCurrent();
            guard.signal?.throwIfAborted();
            guard.commitGuard?.();
            orphansDeleted = await reconcileOrphans(
              context.environment,
              getConfig,
              { defaultRoot, entries },
              [...pendingRecords, ...currentRecords],
              pendingRecords.map((record) => record.path),
              guard,
              progress,
              orphanFailures,
              beforeRemoval,
              beforeOrphanRemoval,
            );
          } catch (error) {
            guard.signal?.throwIfAborted();
            guard.commitGuard?.();
            progress.error("orphans", error);
            log.warn(`worktree orphan cleanup deferred: ${String(error)}`);
          }
        }
        for (const repoRoot of repositories) {
          try {
            const cleanup = await collectOrphanWorktreeBranches({ env, repoRoot, ...guard });
            const deleted = cleanup.branches.filter(
              (branch) => branch.outcome === "deleted",
            ).length;
            if (deleted > 0) {
              log.info(`Removed ${deleted} orphaned managed branches in ${repoRoot}.`);
            }
            for (const branch of cleanup.branches) {
              if (branch.outcome === "failed") {
                progress.error("orphans", branch.reason, branch.branch);
              }
            }
          } catch (error) {
            guard.commitGuard();
            progress.error("orphans", error, repoRoot);
          }
        }
        for (const record of expired) {
          beforeRemoval();
          try {
            const outcome = await retireExpiredManagedWorktreeSnapshot({
              env,
              id: record.id,
              expiresBefore,
              retryDeferred,
              guard,
            });
            if (typeof outcome === "string") {
              progress.result.retiredCheckoutPaths.push(record.path);
              progress.record("snapshots", "deferred", outcome, record.id);
              if (record.gcProtection !== outcome) {
                log.warn(
                  `snapshot retention deferred for ${record.id}: ${outcome}; inspect ${record.path}, then run openclaw worktrees gc --retry-deferred`,
                );
              }
            } else if (outcome) {
              snapshotsPruned += 1;
            }
          } catch (error) {
            progress.error("snapshots", error, record.id);
            log.warn(`snapshot retention failed for ${record.id}: ${String(error)}`);
          }
        }
      });
    } catch (error) {
      callerGuard.signal?.throwIfAborted();
      callerGuard.commitGuard?.();
      progress.error("orphans", error);
      log.warn(`worktree cleanup deferred: ${String(error)}`);
    }
  }
  return { orphansDeleted, snapshotsPruned };
}

async function reconcileOrphans(
  env: NodeJS.ProcessEnv,
  getConfig: (() => OpenClawConfig) | undefined,
  { defaultRoot, entries }: { defaultRoot?: string; entries?: Dirent[] },
  records: ManagedWorktreeRecord[],
  pendingPaths: readonly string[],
  guard: WorktreeAllocationGuard,
  progress: WorktreeGcProgress,
  orphanFailures: WorktreeOrphanFailures,
  beforeRemoval: () => void,
  beforeOrphanRemoval: (() => Promise<void>) | undefined,
): Promise<number> {
  const observed = new Map(records.map((record) => [record.id, worktreeGcRevision(record)]));
  const removedRecords = new Map(
    records.filter((record) => record.removedAt !== undefined).map((record) => [record.id, record]),
  );
  const configuredRoot = getConfig?.().worktreeRoot;
  const managedPaths = await resolveManagedWorktreePathKeys(records);
  if (!managedPaths) {
    return 0;
  }
  for (const pendingPath of pendingPaths) {
    managedPaths.add(worktreePathKey(pendingPath));
  }
  const parents = new Set<string>();
  if (defaultRoot && entries) {
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name !== WORKTREE_TEMPLATE_DIRECTORY) {
        parents.add(path.join(defaultRoot, entry.name));
      }
    }
  }
  for (const parent of customRetirementParents(removedRecords.values(), defaultRoot)) {
    parents.add(parent);
  }
  const defaultPath = worktreePathKey(resolveManagedWorktreeRoot(env));
  const customRoots = new Set<string>();
  for (const root of new Set([
    configuredRoot,
    ...records.map((record) => path.dirname(path.dirname(record.path))),
  ])) {
    if (!root || worktreePathKey(root) === defaultPath) {
      continue;
    }
    try {
      const canonical = await canonicalPathKey(root);
      if (canonical !== defaultRoot) {
        customRoots.add(canonical);
      }
    } catch (error) {
      if (!isMissingPathError(error)) {
        throw error;
      }
    }
  }
  const roots = [...customRoots];
  const storageRoots = [...roots, defaultPath];
  if (defaultRoot && defaultRoot !== defaultPath) {
    storageRoots.push(defaultRoot);
  }
  if (configuredRoot) {
    storageRoots.push(worktreePathKey(configuredRoot));
  }
  let deleted = 0;
  const candidates = new Set<string>();
  const assertCurrent = () => {
    guard.signal?.throwIfAborted();
    guard.commitGuard?.();
  };
  for (const fingerprintPath of parents) {
    const root = path.dirname(fingerprintPath);
    const custom = root !== defaultRoot;
    if (custom && !customRoots.has(root)) {
      continue;
    }
    let names: Dirent[];
    try {
      if (
        isRetiredCheckoutDeletionPending(fingerprintPath) ||
        !(await lstatIfExists(fingerprintPath))?.isDirectory() ||
        (await hasOrphanPathProtection(fingerprintPath, managedPaths, custom ? [] : roots)) ||
        (await worktreePathExists(path.join(fingerprintPath, ".git")))
      ) {
        continue;
      }
      names = await fs.readdir(fingerprintPath, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      progress.error("orphans", error, fingerprintPath);
      for (const candidate of orphanFailures.keys()) {
        if (isPathInside(fingerprintPath, candidate)) {
          candidates.add(candidate);
        }
      }
      continue;
    }
    const protectedRoots = custom
      ? storageRoots.filter((other) => !isPathInside(other, fingerprintPath))
      : roots;
    for (const name of names) {
      if (!name.isDirectory()) {
        continue;
      }
      let candidate = path.join(fingerprintPath, name.name);
      const recordId = retiredCheckoutRecordId(name.name);
      const retirement = recordId === undefined ? undefined : removedRecords.get(recordId);
      if (
        (custom &&
          (!retirement || worktreePathKey(path.dirname(retirement.path)) !== fingerprintPath)) ||
        isRetiredCheckoutDeletionPending(candidate)
      ) {
        continue;
      }
      let source: Stats;
      try {
        if (
          (await hasOrphanPathProtection(candidate, managedPaths, protectedRoots)) ||
          (!retirement && (await worktreePathExists(path.join(candidate, ".git"))))
        ) {
          continue;
        }
        source = await fs.lstat(candidate);
      } catch (error) {
        if (!isMissingPathError(error)) {
          candidates.add(candidate);
          progress.error("orphans", error, candidate);
        }
        continue;
      }
      candidates.add(candidate);
      const previous = orphanFailures.get(candidate);
      if (previous) {
        if (source.dev === previous.dev && source.ino === previous.ino) {
          progress.error("orphans", previous.error, candidate);
          continue;
        }
        orphanFailures.delete(candidate);
      }
      beforeRemoval();
      let removalAttempted = false;
      try {
        const original = candidate;
        const target = await withWorktreeAllocationLease({ ...guard, env }, async (allocation) => {
          const context = captureWorktreeRunEndContext(env);
          const accept = captureWorktreeRegistryReadGuard(context, "record");
          const slots = await readPendingWorktrees(env);
          const current = [
            ...slots.map(({ record }) => record),
            ...(await readRegistryWorktrees(env)),
          ];
          const assertRegistryCurrent = accept(undefined);
          if (
            getConfig?.().worktreeRoot !== configuredRoot ||
            current.length !== observed.size ||
            current.some((record) => observed.get(record.id) !== worktreeGcRevision(record))
          ) {
            return undefined;
          }
          const stat = await fs.lstat(original);
          if (!stat.isDirectory() || stat.dev !== source.dev || stat.ino !== source.ino) {
            throw new Error("Orphan removal root changed during planning; directory preserved");
          }
          if (
            (custom || (await worktreePathExists(path.join(original, ".git")))) &&
            (!retirement ||
              !(await isUnregisteredRetiredCheckout(original, retirement, {
                signal: allocation.signal,
                beforeRun: allocation.commitGuard,
                lowerPriority: true,
              })))
          ) {
            return null;
          }
          allocation.commitGuard();
          assertRegistryCurrent();
          const retired = path.join(
            fingerprintPath,
            retirement ? retiredCheckoutName(retirement.id) : `.openclaw-retired-${randomUUID()}`,
          );
          removalAttempted = true;
          await fs.rename(original, retired);
          return retired;
        });
        if (target === null) {
          continue;
        }
        if (target === undefined) {
          assertCurrent();
          progress.error(
            "orphans",
            "Worktree inventory changed during orphan planning; directories preserved",
            candidate,
          );
          return deleted;
        }
        candidate = target;
        candidates.add(candidate);
        await beforeOrphanRemoval?.();
        assertCurrent();
        await deleteRetiredCheckout(candidate, undefined, env);
        orphanFailures.delete(candidate);
        deleted += 1;
      } catch (error) {
        assertCurrent();
        if (error instanceof RetiredCheckoutInUseError) {
          progress.record("orphans", "deferred", error.message, candidate);
          continue;
        }
        progress.error("orphans", error, candidate);
        if (hasErrnoCode(error, "ERR_SPAWN_BROKER_UNAVAILABLE")) {
          log.warn(
            "worktree orphan cleanup paused: spawn broker unavailable; the next sweep will retry",
          );
          return deleted;
        }
        if (!removalAttempted) {
          continue;
        }
        const stat = await fs.lstat(candidate).catch(() => undefined);
        if (stat?.dev === source.dev && stat.ino === source.ino) {
          materializeErrorStack(error);
          orphanFailures.set(candidate, { dev: stat.dev, ino: stat.ino, error });
        }
        log.warn(
          `worktree orphan cleanup deferred for ${candidate}; repair access and run openclaw worktrees gc --retry-deferred: ${String(error)}`,
        );
      }
    }
    if (!pendingPaths.some((pendingPath) => isPathInside(fingerprintPath, pendingPath))) {
      guard.commitGuard?.();
    }
  }
  for (const candidate of orphanFailures.keys()) {
    if (entries && !candidates.has(candidate)) {
      orphanFailures.delete(candidate);
    }
  }
  return deleted;
}
