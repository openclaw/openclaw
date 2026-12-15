import { randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveStateDir } from "../../config/paths.js";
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
  createOrphanPathProtection,
  isUnregisteredRetiredCheckout,
  retiredCheckoutName,
  retiredCheckoutRecordId,
} from "./orphan-paths.js";
import { readPendingWorktrees } from "./pending-slots.js";
import { captureWorktreeRegistryReadGuard, readRegistryWorktrees } from "./registry-read.js";
import { worktreeGcRevision } from "./registry-read.kernel.js";
import { RetiredCheckoutInUseError } from "./removal-errors.js";
import { deleteRetiredCheckout, isRetiredCheckoutDeletionPending } from "./removal-git.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import { retireExpiredManagedWorktreeSnapshot } from "./snapshot-host.js";
import { WORKTREE_TEMPLATE_DIRECTORY } from "./template-cache.js";
import type { ManagedWorktreeRecord, WorktreeMutationGuard } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");

const ORPHAN_RETRY_DELAY_MS = 30 * 60_000;
export type WorktreeOrphanFailures = Map<
  string,
  { dev: number; ino: number; error: unknown; retryAt: number }
>;

async function hasUnregisteredArtifacts(
  root: string,
  entries: readonly Dirent[],
  records: readonly ManagedWorktreeRecord[],
): Promise<boolean> {
  const key = (target: string) => {
    const resolved = path.resolve(target);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const registered = new Set(records.map((record) => key(record.path)));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === WORKTREE_TEMPLATE_DIRECTORY) {
      continue;
    }
    const directory = path.join(root, entry.name);
    if (registered.has(key(directory))) {
      continue;
    }
    const children = await fs.readdir(directory, { withFileTypes: true }).catch(() => undefined);
    if (
      !children ||
      children.length === 0 ||
      children.some(
        (child) => child.isDirectory() && !registered.has(key(path.join(directory, child.name))),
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
  const worktreesRoot = path.join(resolveStateDir(context.environment), "worktrees");
  const entries = await fs
    .readdir(worktreesRoot, {
      withFileTypes: true,
    })
    .catch((error: unknown) => {
      if (isMissingPathError(error)) {
        return [];
      }
      progress.error("orphans", error);
      return undefined;
    });
  let hasOrphanCandidates =
    entries?.some((entry) => entry.isDirectory() && entry.name !== WORKTREE_TEMPLATE_DIRECTORY) ??
    false;
  if (hasOrphanCandidates && entries && expired.length === 0 && pending.length === 0) {
    hasOrphanCandidates = await hasUnregisteredArtifacts(worktreesRoot, entries, records);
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
              currentRecords,
              pendingRecords,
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
        const remaining = new Map<string, Map<string, string>>();
        for (const record of expired) {
          beforeRemoval();
          try {
            const parent = path.dirname(record.path);
            if (
              path.dirname(parent) === worktreesRoot &&
              !record.snapshotRef?.startsWith("refs/openclaw/snapshots/exact-")
            ) {
              let siblings = remaining.get(parent);
              if (!siblings) {
                siblings = new Map();
                const children = await fs
                  .readdir(parent, { withFileTypes: true })
                  .catch((error: unknown) => {
                    if (isMissingPathError(error)) {
                      return [];
                    }
                    throw error;
                  });
                for (const entry of children) {
                  const id = retiredCheckoutRecordId(entry.name);
                  if (id && entry.isDirectory()) {
                    siblings.set(id, path.join(parent, entry.name));
                  }
                }
                remaining.set(parent, siblings);
              }
              const leftover = siblings.get(record.id);
              if (leftover) {
                progress.result.retiredCheckoutPaths.push(leftover);
                progress.record(
                  "snapshots",
                  "deferred",
                  "Retired checkout still present; retrying expiry after cleanup",
                  record.id,
                );
                continue;
              }
            }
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
  records: ManagedWorktreeRecord[],
  pendingRecords: readonly ManagedWorktreeRecord[],
  guard: WorktreeAllocationGuard,
  progress: WorktreeGcProgress,
  orphanFailures: WorktreeOrphanFailures,
  beforeRemoval: () => void,
  beforeOrphanRemoval: (() => Promise<void>) | undefined,
): Promise<number> {
  const configuredRoot = getConfig?.().worktreeRoot;
  const worktreesRoot = path.join(resolveStateDir(env), "worktrees");
  const fingerprints = await fs.readdir(worktreesRoot, { withFileTypes: true });
  if (fingerprints.length === 0) {
    return 0;
  }
  const defaultRoot = await canonicalPathKey(worktreesRoot);
  const protection = createOrphanPathProtection(defaultRoot, configuredRoot);
  const byId = await protection.refresh(records, pendingRecords);
  if (!byId) {
    return 0;
  }
  let deleted = 0;
  const candidates = new Set<string>();
  const assertCurrent = () => {
    guard.signal?.throwIfAborted();
    guard.commitGuard?.();
  };
  for (const fingerprint of fingerprints) {
    if (!fingerprint.isDirectory() || fingerprint.name === WORKTREE_TEMPLATE_DIRECTORY) {
      continue;
    }
    const fingerprintPath = path.join(defaultRoot, fingerprint.name);
    if (
      isRetiredCheckoutDeletionPending(fingerprintPath) ||
      (await protection.protects(fingerprintPath)) ||
      (await worktreePathExists(path.join(fingerprintPath, ".git")))
    ) {
      continue;
    }
    const names = await fs
      .readdir(fingerprintPath, { withFileTypes: true })
      .catch((error: unknown) => {
        if (isMissingPathError(error)) {
          return [];
        }
        progress.error("orphans", error, fingerprintPath);
        return undefined;
      });
    if (!names) {
      for (const candidate of orphanFailures.keys()) {
        if (isPathInside(fingerprintPath, candidate)) {
          candidates.add(candidate);
        }
      }
      continue;
    }
    for (const name of names) {
      if (!name.isDirectory()) {
        continue;
      }
      let candidate = path.join(fingerprintPath, name.name);
      const recordId = retiredCheckoutRecordId(name.name);
      const retirement = recordId === undefined ? undefined : byId.get(recordId);
      if (
        (recordId !== undefined &&
          (retirement?.removedAt === undefined || retirement.gcProtection)) ||
        isRetiredCheckoutDeletionPending(candidate) ||
        (await protection.protects(candidate)) ||
        (!retirement && (await worktreePathExists(path.join(candidate, ".git"))))
      ) {
        continue;
      }
      const source = await lstatIfExists(candidate, "ENOENT");
      if (!source) {
        continue;
      }
      candidates.add(candidate);
      const previous = orphanFailures.get(candidate);
      if (previous) {
        if (
          source.dev === previous.dev &&
          source.ino === previous.ino &&
          performance.now() < previous.retryAt
        ) {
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
          const acceptPaths = captureWorktreeRegistryReadGuard(context, "lifecycle");
          const acceptRecord =
            retirement && captureWorktreeRegistryReadGuard(context, "record", retirement);
          const slots = await readPendingWorktrees(env);
          const current = await readRegistryWorktrees(env);
          const assertPathsCurrent = acceptPaths(undefined);
          const assertRecordCurrent = acceptRecord?.(retirement);
          const owners = await protection.refresh(
            current,
            slots.map(({ record }) => record),
          );
          if (!owners) {
            return undefined;
          }
          if (retirement) {
            const latest = owners.get(retirement.id);
            if (
              !latest ||
              latest.gcProtection ||
              worktreeGcRevision(latest) !== worktreeGcRevision(retirement)
            ) {
              return null;
            }
          }
          if (
            isRetiredCheckoutDeletionPending(original) ||
            (await protection.protects(fingerprintPath)) ||
            (await protection.protects(original))
          ) {
            return null;
          }
          const stat = await lstatIfExists(original, "ENOENT");
          if (!stat) {
            return null;
          }
          if (!stat.isDirectory() || stat.dev !== source.dev || stat.ino !== source.ino) {
            throw new Error("Orphan removal root changed during planning; directory preserved");
          }
          if (
            retirement
              ? !(await isUnregisteredRetiredCheckout(original, retirement, {
                  signal: allocation.signal,
                  beforeRun: allocation.commitGuard,
                  lowerPriority: true,
                }))
              : await worktreePathExists(path.join(original, ".git"))
          ) {
            return null;
          }
          if (getConfig?.().worktreeRoot !== configuredRoot) {
            return undefined;
          }
          allocation.commitGuard();
          assertPathsCurrent();
          assertRecordCurrent?.();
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
        const claimed = await lstatIfExists(candidate, "ENOENT");
        if (!claimed) {
          continue;
        }
        if (!claimed.isDirectory() || claimed.dev !== source.dev || claimed.ino !== source.ino) {
          throw new Error(
            "Retired checkout changed while waiting for deletion; replacement preserved",
          );
        }
        assertCurrent();
        await deleteRetiredCheckout(candidate);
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
          orphanFailures.set(candidate, {
            dev: stat.dev,
            ino: stat.ino,
            error,
            retryAt: performance.now() + ORPHAN_RETRY_DELAY_MS,
          });
        }
        log.warn(
          `worktree orphan cleanup deferred for ${candidate}; a later sweep will retry automatically; for an immediate retry after repair, run openclaw worktrees gc --retry-deferred: ${String(error)}`,
        );
      }
    }
    if (!pendingRecords.some((record) => isPathInside(fingerprintPath, record.path))) {
      guard.commitGuard?.();
    }
  }
  for (const candidate of orphanFailures.keys()) {
    if (!candidates.has(candidate)) {
      orphanFailures.delete(candidate);
    }
  }
  return deleted;
}
