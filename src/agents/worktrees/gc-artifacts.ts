import { randomUUID } from "node:crypto";
import type { Dirent, Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "../../config/config.js";
import { materializeErrorStack } from "../../infra/error-graph-internal.js";
import { formatErrorMessage, hasErrnoCode, isMissingPathError } from "../../infra/errors.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { lstatIfExists } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  withWorktreeAllocationLease,
  withWorktreeMutationLease,
  type WorktreeAllocationGuard,
} from "./allocation.js";
import { hasMissingManagedWorktreeGitdir } from "./checkout-inspection.js";
import { isSandboxWritableWorktreeSource } from "./checkout-policy.js";
import type { WorktreeGcProgress } from "./gc-progress.js";
import { worktreePathExists } from "./git.js";
import {
  collectOrphanWorktreeBranches,
  hasUnregisteredManagedBranches,
} from "./orphan-branches.js";
import {
  createOrphanPathProtection,
  isOwnedScratchRepository,
  resolveWorktreeGcRoots,
  retiredCheckoutName,
  retiredCheckoutProtectionReason,
  retiredCheckoutRecordId,
  worktreePathKey,
} from "./orphan-paths.js";
import { readPendingWorktrees } from "./pending-slots.js";
import { captureWorktreeRegistryReadGuard, readRegistryWorktrees } from "./registry-read.js";
import { worktreeGcRevision } from "./registry-read.kernel.js";
import {
  isWorktreePermissionError,
  RetiredCheckoutInUseError,
  RetiredCheckoutPressureError,
} from "./removal-errors.js";
import { deleteRetiredCheckout, isRetiredCheckoutDeletionPending } from "./removal-git.js";
import {
  isRetiredCheckoutName,
  isWorktreeRepositoryFingerprint,
  retiredCheckoutInventoryKey,
} from "./retired-worktree-cleanup-contract.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import { retireExpiredManagedWorktreeSnapshot } from "./snapshot-host.js";
import { resolveManagedWorktreeRoot } from "./storage-root.js";
import { WORKTREE_TEMPLATE_DIRECTORY } from "./template-cache.js";
import type { ManagedWorktreeRecord, WorktreeMutationGuard } from "./types.js";

const log = createSubsystemLogger("agents/worktrees");

const ARTIFACT_RETRY_DELAY_MS = 30 * 60_000;
const MAX_SNAPSHOT_RETRY_DELAY_MS = 24 * 60 * 60_000;
export type WorktreeOrphanCleanup = {
  failures: Map<string, { dev: number; ino: number; error: unknown; retryAt: number }>;
  nextRetirement?: string;
  nextSnapshotId?: string;
  failedSnapshots?: Map<
    string,
    Pick<ManagedWorktreeRecord, "removedAt" | "snapshotRef"> & { retryAt: number; delay: number }
  >;
};

function retirementParents(
  records: Iterable<ManagedWorktreeRecord>,
  defaultRoot: string | undefined,
  listed: readonly string[],
): Set<string> {
  const parents = new Set(listed);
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
  parents: readonly string[],
  records: readonly ManagedWorktreeRecord[],
): Promise<boolean> {
  const registered = new Set(records.map((record) => worktreePathKey(record.path)));
  for (const directory of parents) {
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
  admitOrphanRemoval,
  progress,
  orphanCleanup,
  reserveForSnapshots,
  guard: callerGuard,
  beforeRemoval = () => {},
  automatic,
}: {
  env: NodeJS.ProcessEnv;
  getConfig?: () => OpenClawConfig;
  records: readonly ManagedWorktreeRecord[];
  expiresBefore: number;
  retryDeferred?: boolean;
  beforeOrphanRemoval?: (alreadyRetired?: boolean) => Promise<void>;
  admitOrphanRemoval?: (alreadyRetired: boolean) => boolean | Promise<boolean>;
  progress: WorktreeGcProgress;
  orphanCleanup: WorktreeOrphanCleanup;
  reserveForSnapshots: boolean;
  guard: WorktreeMutationGuard;
  beforeRemoval?: () => void;
  automatic?: boolean;
}): Promise<{ orphansDeleted: number; snapshotsPruned: number }> {
  const context = captureWorktreeRunEndContext(env);
  let orphansDeleted = 0;
  let snapshotsPruned = 0;
  const inspectionPaths = new Map<string, string | undefined>();
  const pending = await readPendingWorktrees(context.environment);
  const expired = records.filter(
    (record) => record.removedAt !== undefined && record.removedAt < expiresBefore,
  );
  const { defaultRoot, customRoot, reportOnly, errors } = await resolveWorktreeGcRoots(
    resolveManagedWorktreeRoot(context.environment),
    getConfig?.().worktreeRoot,
  );
  async function listParents(root: string | undefined): Promise<string[]> {
    if (!root) {
      return [];
    }
    try {
      const entries = await fs.readdir(root, { withFileTypes: true });
      return entries
        .filter(
          (entry) =>
            entry.isDirectory() &&
            (root === defaultRoot
              ? entry.name !== WORKTREE_TEMPLATE_DIRECTORY
              : isWorktreeRepositoryFingerprint(entry.name)),
        )
        .map((entry) => path.join(root, entry.name));
    } catch (error) {
      errors.set(root, error);
      return [];
    }
  }
  const defaultParents = await listParents(defaultRoot);
  const customParents = await listParents(customRoot);
  for (const error of errors.values()) {
    progress.error("orphans", error);
  }
  let hasOrphanCandidates = defaultParents.length > 0;
  if (hasOrphanCandidates && expired.length === 0 && pending.length === 0) {
    hasOrphanCandidates = await hasUnregisteredArtifacts(defaultParents, records);
  }
  if (!hasOrphanCandidates) {
    for (const parent of retirementParents(records, defaultRoot, customParents)) {
      try {
        if (!(await lstatIfExists(parent))?.isDirectory()) {
          continue;
        }
        const children = await fs.readdir(parent, { withFileTypes: true });
        if (children.some((entry) => entry.isDirectory() && isRetiredCheckoutName(entry.name))) {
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
  if (!errors.size && !hasOrphanCandidates) {
    orphanCleanup.failures.clear();
    orphanCleanup.nextRetirement = undefined;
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
    if (isOwnedScratchRepository(repoRoot)) {
      continue;
    }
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
      const { deleteExpiredReplacedWorkspaceResults } =
        await import("../../gateway/worker-environments/workspace-result-staging.js");
      await deleteExpiredReplacedWorkspaceResults({
        root: repoRoot,
        expiresBefore,
        assertCurrent: () => {
          context.admission.assertCurrent();
          callerGuard.signal?.throwIfAborted();
          callerGuard.commitGuard?.();
        },
      });
    } catch (error) {
      context.admission.assertCurrent();
      log.warn(`managed ref cleanup skipped for ${repoRoot}: ${formatErrorMessage(error)}`);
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
            "retained-creation",
          );
        }
        const recoveredOnFormerStorage = new Set<string>();
        if (hasOrphanCandidates && (!reserveForSnapshots || expired.length === 0)) {
          try {
            const pendingRecords = slots.map(({ record }) => record);
            const currentRecords = await readRegistryWorktrees(context.environment, {}, context);
            context.admission.assertCurrent();
            guard.signal?.throwIfAborted();
            guard.commitGuard?.();
            orphansDeleted = await reconcileOrphans(
              context.environment,
              getConfig,
              {
                defaultRoot,
                customRoot,
                inspectionPaths,
                recoveredOnFormerStorage,
                listed: [...defaultParents, ...customParents],
                complete: !errors.size,
                reportOnly,
                retryDeferred,
              },
              currentRecords,
              pendingRecords,
              guard,
              progress,
              orphanCleanup,
              beforeRemoval,
              beforeOrphanRemoval,
              admitOrphanRemoval,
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
                log.warn(`managed branch cleanup skipped for ${branch.branch}: ${branch.reason}`);
              }
            }
          } catch (error) {
            guard.commitGuard();
            log.warn(
              `managed branch cleanup skipped for ${repoRoot}: ${formatErrorMessage(error)}`,
            );
          }
        }
        const recoveryPaths = new Set(progress.result.retiredCheckoutPaths);
        const remaining = new Map<string, Map<string, string[]>>();
        const delayFailures = automatic && admitOrphanRemoval && !retryDeferred;
        const nextSnapshotId = admitOrphanRemoval && orphanCleanup.nextSnapshotId;
        const start = nextSnapshotId
          ? Math.max(
              0,
              expired.findIndex((record) => record.id === nextSnapshotId),
            )
          : 0;
        if (admitOrphanRemoval) {
          orphanCleanup.nextSnapshotId = undefined;
        }
        for (let offset = 0; offset < expired.length; offset++) {
          const record = expired[(start + offset) % expired.length]!;
          if (admitOrphanRemoval && !(await admitOrphanRemoval(true))) {
            orphanCleanup.nextSnapshotId = record.id;
            progress.record(
              "snapshots",
              "deferred",
              "Snapshot expiry reached the sweep time budget",
              record.id,
            );
            break;
          }
          const failure = orphanCleanup.failedSnapshots?.get(record.id);
          const previousFailure =
            delayFailures &&
            failure?.removedAt === record.removedAt &&
            failure?.snapshotRef === record.snapshotRef
              ? failure
              : undefined;
          if (previousFailure && performance.now() < previousFailure.retryAt) {
            progress.record(
              "snapshots",
              "deferred",
              "Waiting to retry failed snapshot expiry",
              record.id,
            );
            continue;
          }
          beforeRemoval();
          if (delayFailures) {
            orphanCleanup.failedSnapshots?.delete(record.id);
          }
          try {
            const parent = worktreePathKey(path.dirname(record.path));
            if (!record.snapshotRef?.startsWith("refs/openclaw/snapshots/exact-")) {
              const custom = path.dirname(parent) !== defaultRoot;
              let siblings = remaining.get(parent);
              if (!siblings) {
                if (custom && (await lstatIfExists(parent))?.isSymbolicLink()) {
                  throw new Error("Retired checkout parent is a symbolic link; recovery preserved");
                }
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
                    const paths = siblings.get(id) ?? [];
                    paths.push(path.join(parent, entry.name));
                    siblings.set(id, paths);
                  }
                }
                remaining.set(parent, siblings);
              }
              let leftover: string | undefined;
              for (const candidate of siblings.get(record.id) ?? []) {
                if (
                  !custom ||
                  recoveryPaths.has(candidate) ||
                  isRetiredCheckoutDeletionPending(candidate) ||
                  (await hasMissingManagedWorktreeGitdir(record, candidate))
                ) {
                  leftover = candidate;
                  break;
                }
              }
              if (leftover) {
                const alreadyReported =
                  recoveryPaths.has(leftover) || inspectionPaths.has(leftover);
                if (!alreadyReported) {
                  progress.result.retiredCheckoutPaths.push(leftover);
                }
                if (record.gcProtection) {
                  progress.result.retiredCheckoutPaths.push(record.path);
                  progress.record("snapshots", "deferred", record.gcProtection, record.id);
                } else if (!alreadyReported) {
                  progress.record(
                    "snapshots",
                    "deferred",
                    "Retired checkout still present; retrying expiry after cleanup",
                    record.id,
                  );
                }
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
              if (recoveredOnFormerStorage.has(record.id)) {
                for (const sibling of remaining.get(parent)?.get(record.id) ?? []) {
                  const visiblePath = inspectionPaths.get(sibling);
                  inspectionPaths.delete(sibling);
                  if (visiblePath) {
                    inspectionPaths.set(visiblePath, visiblePath);
                  }
                }
              }
            }
          } catch (error) {
            const outcome = progress.error("snapshots", error, record.id);
            if (delayFailures && outcome === "failed") {
              const delay = previousFailure
                ? Math.min(2 * previousFailure.delay, MAX_SNAPSHOT_RETRY_DELAY_MS)
                : ARTIFACT_RETRY_DELAY_MS;
              orphanCleanup.failedSnapshots ??= new Map();
              orphanCleanup.failedSnapshots.set(record.id, {
                removedAt: record.removedAt,
                snapshotRef: record.snapshotRef,
                retryAt: performance.now() + delay,
                delay,
              });
              pruneMapToMaxSize(orphanCleanup.failedSnapshots, 4096);
            }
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
  for (const directory of progress.result.retiredCheckoutPaths) {
    inspectionPaths.delete(directory);
  }
  for (const directory of inspectionPaths.keys()) {
    progress.result.retiredCheckoutPaths.push(directory);
  }
  return { orphansDeleted, snapshotsPruned };
}

async function reconcileOrphans(
  env: NodeJS.ProcessEnv,
  getConfig: (() => OpenClawConfig) | undefined,
  {
    defaultRoot,
    customRoot,
    inspectionPaths,
    recoveredOnFormerStorage,
    listed,
    complete,
    reportOnly: unresolvedRoot,
    retryDeferred,
  }: {
    defaultRoot?: string;
    customRoot?: string;
    inspectionPaths: Map<string, string | undefined>;
    recoveredOnFormerStorage: Set<string>;
    listed: readonly string[];
    complete: boolean;
    reportOnly: boolean;
    retryDeferred?: boolean;
  },
  records: ManagedWorktreeRecord[],
  pendingRecords: readonly ManagedWorktreeRecord[],
  guard: WorktreeAllocationGuard,
  progress: WorktreeGcProgress,
  orphanCleanup: WorktreeOrphanCleanup,
  beforeRemoval: () => void,
  beforeOrphanRemoval: ((alreadyRetired?: boolean) => Promise<void>) | undefined,
  admitOrphanRemoval: ((alreadyRetired: boolean) => boolean | Promise<boolean>) | undefined,
): Promise<number> {
  const orphanFailures = orphanCleanup.failures;
  const configuredRoot = getConfig?.().worktreeRoot;
  const protection = createOrphanPathProtection(
    env,
    defaultRoot,
    unresolvedRoot ? undefined : configuredRoot,
  );
  const { byId, unreadable } = await protection.refresh(records, pendingRecords);
  const reportOnly = unresolvedRoot || unreadable !== undefined;
  if (unreadable) {
    if (!progress.result.issues.some((issue) => issue.id === unreadable.id)) {
      progress.record(
        "orphans",
        "deferred",
        `Cannot resolve registered worktree path ${unreadable.path}; check access before retrying orphan cleanup`,
        unreadable.id,
      );
    }
  }
  const parents = retirementParents(byId.values(), defaultRoot, listed);
  let deleted = 0;
  const remaining = new Map<
    string,
    {
      visiblePath?: string;
      notice?: { directory: string; reason: string; recordedId?: string };
    }
  >();
  const candidates = new Set<string>();
  type Candidate = { path: string; customParent?: string; inventoryKey?: string };
  const retiredCheckouts: Candidate[] = [];
  const otherOrphans: Candidate[] = [];
  const skipped = new Map<string, string>();
  const deadlineReached = new Error("Retired checkout sweep time budget reached");
  let inventoryComplete = complete && !unreadable;
  const assertCurrent = () => {
    guard.signal?.throwIfAborted();
    guard.commitGuard?.();
  };
  for (const fingerprintPath of parents) {
    const root = path.dirname(fingerprintPath);
    const custom = root !== defaultRoot;
    const customParent = custom ? fingerprintPath : undefined;
    if (custom && !protection.customRoots.has(root)) {
      continue;
    }
    let names: Dirent[];
    try {
      if (!(await lstatIfExists(fingerprintPath))?.isDirectory()) {
        continue;
      }
      if (
        isRetiredCheckoutDeletionPending(fingerprintPath) ||
        (await protection.protects(fingerprintPath, customParent)) ||
        (await worktreePathExists(path.join(fingerprintPath, ".git")))
      ) {
        skipped.set(fingerprintPath, "parent path protected");
        inventoryComplete = false;
        continue;
      }
      names = await fs.readdir(fingerprintPath, { withFileTypes: true });
    } catch (error) {
      if (isMissingPathError(error) || (unreadable && isWorktreePermissionError(error))) {
        continue;
      }
      progress.error("orphans", error, fingerprintPath);
      skipped.set(fingerprintPath, "parent inspection failed");
      inventoryComplete = false;
      for (const candidate of orphanFailures.keys()) {
        if (isPathInside(fingerprintPath, candidate)) {
          candidates.add(candidate);
        }
      }
      continue;
    }
    for (const entry of names) {
      if (!entry.isDirectory()) {
        continue;
      }
      const candidate = { path: path.join(fingerprintPath, entry.name), customParent };
      if (isRetiredCheckoutName(entry.name)) {
        assertCurrent();
        try {
          const stat = await fs.lstat(candidate.path, { bigint: true });
          if (stat.isDirectory()) {
            const inventoryKey = retiredCheckoutInventoryKey(candidate.path, stat);
            const item = remaining.get(inventoryKey) ?? {};
            if (!custom || root === customRoot) {
              item.visiblePath ??= candidate.path;
            }
            remaining.set(inventoryKey, item);
            retiredCheckouts.push({ ...candidate, inventoryKey });
          }
        } catch (error) {
          if (!isMissingPathError(error)) {
            inventoryComplete = false;
            progress.error("orphans", error, candidate.path);
          }
        }
      } else if (!custom) {
        otherOrphans.push(candidate);
      }
    }
  }
  retiredCheckouts.sort((left, right) => left.path.localeCompare(right.path));
  const nextRetirement = orphanCleanup.nextRetirement;
  const start = nextRetirement
    ? retiredCheckouts.findIndex((candidate) => candidate.path.localeCompare(nextRetirement) >= 0)
    : -1;
  const retirements =
    start > 0
      ? [...retiredCheckouts.slice(start), ...retiredCheckouts.slice(0, start)]
      : retiredCheckouts;
  let batchDeleted = 0;
  let nextReportAt = performance.now() + 30_000;
  const report = () => {
    if (batchDeleted > 0 || skipped.size > 0) {
      const counts = new Map<string, number>();
      for (const reason of skipped.values()) {
        counts.set(reason, (counts.get(reason) ?? 0) + 1);
      }
      const reasons = [...counts].map(([reason, count]) => `${reason} (${count})`).join(", ");
      log.info(
        `Retired checkout deletion batch deleted=${batchDeleted} remaining=${inventoryComplete ? remaining.size : `at least ${remaining.size}`}${reasons ? ` skipped=${reasons}` : ""}`,
      );
      skipped.clear();
      batchDeleted = 0;
      nextReportAt = performance.now() + 30_000;
    }
  };
  try {
    for (const entry of [...retirements, ...otherOrphans]) {
      assertCurrent();
      let candidate = entry.path;
      const { customParent } = entry;
      const fingerprintPath = path.dirname(candidate);
      const custom = customParent !== undefined;
      const name = path.basename(candidate);
      const alreadyRetired = entry.inventoryKey !== undefined;
      let key = entry.inventoryKey ?? entry.path;
      const skip = (reason: string) => {
        const item = remaining.get(key);
        if (item) {
          const { notice } = item;
          skipped.set(key, notice?.recordedId ? notice.reason : reason);
        }
      };
      const preserve = (reason: string, recordedId?: string) => {
        const item = remaining.get(key);
        if (item && (!item.notice || (!item.notice.recordedId && (recordedId || !custom)))) {
          item.notice = { directory: entry.path, reason, recordedId };
        }
      };
      const forget = () => {
        remaining.delete(key);
        skipped.delete(key);
      };
      if (!alreadyRetired) {
        orphanCleanup.nextRetirement = undefined;
      }
      if (!alreadyRetired || batchDeleted >= 8 || performance.now() >= nextReportAt) {
        report();
      }
      if (alreadyRetired && admitOrphanRemoval && !(await admitOrphanRemoval(true))) {
        orphanCleanup.nextRetirement = entry.path;
        skip("sweep time budget reached");
        return deleted;
      }
      const recordId = retiredCheckoutRecordId(name);
      const retirement = recordId === undefined ? undefined : byId.get(recordId);
      if (isRetiredCheckoutDeletionPending(candidate)) {
        if (alreadyRetired) {
          skip("deletion pending");
        }
        continue;
      }
      const recordedParent =
        retirement && worktreePathKey(path.dirname(retirement.path)) === fingerprintPath;
      const wrongParent = custom && retirement && !recordedParent;
      if (wrongParent || ((custom || recordId !== undefined) && !retirement)) {
        skip(wrongParent ? "recorded parent differs" : "missing registry record");
        preserve(
          wrongParent
            ? "Retired checkout is outside its recorded parent; inspect the preserved directory"
            : "Retired checkout has no matching worktree record; inspect the preserved directory",
        );
        continue;
      }
      if (reportOnly) {
        if (alreadyRetired) {
          preserve(
            unreadable
              ? "A registered worktree path is unreadable; restore access before retrying orphan cleanup"
              : "Cannot resolve the worktree root; check storage before retrying orphan cleanup",
            recordedParent ? recordId : undefined,
          );
          skip(unreadable ? "unreadable registered path" : "unresolved worktree root");
        }
        continue;
      }
      if (
        recordId !== undefined &&
        (retirement?.removedAt === undefined || (retirement.gcProtection && !retryDeferred))
      ) {
        if (alreadyRetired) {
          skip("registry protection");
        }
        continue;
      }
      let source: Stats;
      try {
        if (
          (await protection.protects(candidate, customParent)) ||
          (!retirement && (await worktreePathExists(path.join(candidate, ".git"))))
        ) {
          if (alreadyRetired) {
            skip("protected path or Git marker");
          }
          continue;
        }
        source = await fs.lstat(candidate);
      } catch (error) {
        if (!isMissingPathError(error)) {
          candidates.add(candidate);
          progress.error("orphans", error, candidate);
        }
        if (alreadyRetired) {
          if (isMissingPathError(error)) {
            forget();
          } else {
            skip("path inspection failed");
          }
        }
        continue;
      }
      candidates.add(candidate);
      const previous = orphanFailures.get(candidate);
      if (previous) {
        if (
          !retryDeferred &&
          source.dev === previous.dev &&
          source.ino === previous.ino &&
          performance.now() < previous.retryAt
        ) {
          progress.error("orphans", previous.error, candidate);
          if (alreadyRetired) {
            skip("waiting to retry previous error");
          }
          continue;
        }
        orphanFailures.delete(candidate);
      }
      beforeRemoval();
      if (!alreadyRetired && admitOrphanRemoval && !(await admitOrphanRemoval(false))) {
        progress.record("orphans", "deferred", "Ordinary orphan removal is paced for host I/O");
        return deleted;
      }
      let removalAttempted = false;
      let protectionReason = "registry, path or Git protection";
      try {
        const original = candidate;
        const target = await withWorktreeAllocationLease({ ...guard, env }, async (allocation) => {
          const context = captureWorktreeRunEndContext(env);
          const acceptPaths = captureWorktreeRegistryReadGuard(context, "lifecycle");
          const acceptRecord =
            retirement && captureWorktreeRegistryReadGuard(context, "record", retirement);
          const slots = await readPendingWorktrees(env);
          const current = await readRegistryWorktrees(env, { unordered: true });
          const assertPathsCurrent = acceptPaths(undefined);
          const assertRecordCurrent = acceptRecord?.(retirement);
          const owners = await protection.refresh(
            current,
            slots.map(({ record }) => record),
          );
          if (owners.unreadable) {
            return undefined;
          }
          if (retirement) {
            const latest = owners.byId.get(retirement.id);
            if (
              !latest ||
              latest.gcProtection !== retirement.gcProtection ||
              worktreeGcRevision(latest) !== worktreeGcRevision(retirement)
            ) {
              return null;
            }
          }
          if (
            isRetiredCheckoutDeletionPending(original) ||
            (await protection.protects(fingerprintPath, customParent)) ||
            (await protection.protects(original, customParent))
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
          if (retirement) {
            const reason = await retiredCheckoutProtectionReason(original, retirement, custom, {
              signal: allocation.signal,
              beforeRun: allocation.commitGuard,
              lowerPriority: true,
            });
            if (reason) {
              protectionReason = reason;
              preserve(reason, recordedParent ? retirement.id : undefined);
              return null;
            }
          } else if (await worktreePathExists(path.join(original, ".git"))) {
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
          if (alreadyRetired) {
            skip(protectionReason);
          }
          continue;
        }
        if (target === undefined) {
          assertCurrent();
          if (alreadyRetired) {
            skip("worktree inventory changed");
          }
          progress.error(
            "orphans",
            "Worktree inventory changed during orphan planning; directories preserved",
            candidate,
          );
          return deleted;
        }
        candidate = target;
        if (alreadyRetired) {
          forget();
          key = target;
          remaining.set(key, {});
        }
        candidates.add(candidate);
        await beforeOrphanRemoval?.(alreadyRetired);
        const claimed = await lstatIfExists(candidate, "ENOENT");
        if (!claimed) {
          if (alreadyRetired) {
            forget();
          }
          continue;
        }
        if (!claimed.isDirectory() || claimed.dev !== source.dev || claimed.ino !== source.ino) {
          throw new Error(
            "Retired checkout changed while waiting for deletion; replacement preserved",
          );
        }
        assertCurrent();
        await deleteRetiredCheckout(candidate, {
          env,
          beforePass: async () => {
            if (admitOrphanRemoval && !(await admitOrphanRemoval(true))) {
              throw deadlineReached;
            }
            assertCurrent();
          },
        });
        orphanFailures.delete(candidate);
        deleted += 1;
        if (alreadyRetired) {
          if (retirement && custom && path.dirname(fingerprintPath) !== customRoot) {
            recoveredOnFormerStorage.add(retirement.id);
          }
          batchDeleted += 1;
          forget();
        }
      } catch (error) {
        assertCurrent();
        if (error === deadlineReached) {
          orphanCleanup.nextRetirement = alreadyRetired ? entry.path : candidate;
          if (!alreadyRetired) {
            remaining.set(key, {});
          }
          skip("sweep time budget reached");
          progress.result.retiredCheckoutPaths.push(candidate);
          return deleted;
        }
        if (
          error instanceof RetiredCheckoutInUseError ||
          error instanceof RetiredCheckoutPressureError
        ) {
          if (alreadyRetired) {
            inspectionPaths.set(candidate, candidate);
            skip(
              error instanceof RetiredCheckoutPressureError
                ? "host I/O pressure"
                : "checkout in use",
            );
          }
          progress.record("orphans", "deferred", error.message, candidate);
          continue;
        }
        if (alreadyRetired) {
          skip(
            hasErrnoCode(error, "ERR_SPAWN_BROKER_UNAVAILABLE")
              ? "spawn broker unavailable"
              : "deletion failed",
          );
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
            retryAt: performance.now() + ARTIFACT_RETRY_DELAY_MS,
          });
        }
        log.warn(
          `worktree orphan cleanup deferred for ${candidate}; a later sweep will retry automatically; for an immediate retry after repair, run openclaw worktrees gc --retry-deferred: ${String(error)}`,
        );
      }
    }
    orphanCleanup.nextRetirement = undefined;
  } finally {
    report();
    for (const { visiblePath, notice } of remaining.values()) {
      if (notice) {
        inspectionPaths.set(notice.directory, visiblePath);
        progress.record("orphans", "deferred", notice.reason, notice.directory);
      }
    }
  }
  for (const candidate of orphanFailures.keys()) {
    if (complete && !unreadable && !candidates.has(candidate)) {
      orphanFailures.delete(candidate);
    }
  }
  return deleted;
}
