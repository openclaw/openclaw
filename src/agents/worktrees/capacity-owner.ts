import path from "node:path";
import { getRuntimeConfig, type OpenClawConfig } from "../../config/config.js";
import { racePromiseWithAbortSignal } from "../../infra/abort-signal.js";
import { runGitWorkerOperation } from "../../infra/git-worker.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  withWorktreeAllocationLease,
  withWorktreeMutationLease,
  type WorktreeAllocationGuard,
} from "./allocation.js";
import { WorktreePendingContentionError } from "./errors.js";
import { evictManagedWorktree } from "./eviction.js";
import { indexWorktreeEvictionDependencies } from "./gc-dependencies.js";
import { WorktreeGcProgress } from "./gc-progress.js";
import type { ManagedWorktreeGcParams } from "./gc-removal.js";
import type {
  GitWorktreeOperations,
  WorktreeEvictionCandidate,
} from "./git-worktree-operations.js";
import { readPendingWorktrees, readWorktreeSlotCount } from "./pending-slots.js";
import {
  readLiveRegistryWorktreeIds,
  readRegistryWorktrees,
  readWorktreeCleanupState,
} from "./registry-read.js";
import { worktreeGcRevision } from "./registry-read.kernel.js";
import { worktreeCleanupProtection } from "./registry-retirement.js";
import { captureWorktreeRunEndContext } from "./run-end-lifecycle.js";
import { worktreeRunLeaseScope } from "./run-lease-owner.js";
import type { ManagedWorktreeRecord } from "./types.js";

type WorktreeCapacityGuard = Pick<
  ManagedWorktreeGcParams,
  "signal" | "commitGuard" | "retryDeferred"
>;
type RepositoryInventory =
  GitWorktreeOperations["worktree.eviction-repositories"]["output"][number];
type ForegroundDemand = { signal?: AbortSignal; maxCount: number };
type ForegroundSweep = { waiting: Set<ForegroundDemand>; settled?: Promise<void> };
// Gateway session requests can construct different service instances over one registry.
const foregroundSweeps = new Map<string, ForegroundSweep>();
const DEFAULT_WORKTREE_MAX_COUNT = 4096;
const log = createSubsystemLogger("agents/worktrees");
class WorktreeCountContention extends Error {}

/** Admission serializes count changes; eviction retains only the selected checkout. */
export function createWorktreeCapacityOwner({
  env,
  getConfig = getRuntimeConfig,
}: {
  env?: NodeJS.ProcessEnv;
  getConfig?: () => OpenClawConfig;
}) {
  const configuredMaxCount = () => getConfig().worktreeMaxCount ?? DEFAULT_WORKTREE_MAX_COUNT;
  // The creation/restore owner retains source custody through native settlement.
  async function admit(guard: WorktreeAllocationGuard): Promise<void> {
    const occupied = await readWorktreeSlotCount(env ?? process.env);
    guard.commitGuard();
    const maxCount = configuredMaxCount();
    if (occupied < maxCount) {
      return;
    }
    throw new WorktreeCountContention();
  }

  async function withAllocation<T>(
    params: Parameters<typeof withWorktreeAllocationLease>[0],
    commit: (guard: WorktreeAllocationGuard) => Promise<T>,
  ): Promise<T> {
    for (;;) {
      try {
        return await withWorktreeAllocationLease(params, commit);
      } catch (error) {
        if (!(error instanceof WorktreeCountContention)) {
          throw error;
        }
      }
      await makeRoom(params);
      // Re-enter the complete decision, including authoritative count and identity checks.
    }
  }

  async function makeRoom(
    guard: WorktreeCapacityGuard & { env: NodeJS.ProcessEnv },
  ): Promise<void> {
    const key = captureWorktreeRunEndContext(guard.env).admission.coordinationKey;
    const request = { signal: guard.signal, maxCount: configuredMaxCount() };
    const sweep: ForegroundSweep = foregroundSweeps.get(key) ?? { waiting: new Set() };
    foregroundSweeps.set(key, sweep);
    sweep.waiting.add(request);
    try {
      for (;;) {
        guard.signal?.throwIfAborted();
        guard.commitGuard?.();
        if (sweep.settled) {
          // Join settlement, not another caller's authority or result. A canceled
          // or refused leader leaves the others free to retry with their own guard.
          await racePromiseWithAbortSignal(sweep.settled, guard.signal, (signal) => signal.reason);
          if ((await readWorktreeSlotCount(env ?? process.env)) < configuredMaxCount()) {
            return;
          }
          continue;
        }
        const settled = Promise.withResolvers<void>();
        sweep.settled = settled.promise;
        try {
          await evictForAllocation(guard, () => {
            const maxCount = configuredMaxCount();
            // Pending checkouts already count in the registry. Another cap is
            // not demand under this policy; those callers re-enter on settlement.
            const demand = [...sweep.waiting].filter(
              (waiter) =>
                !waiter.signal?.aborted && (waiter === request || waiter.maxCount === maxCount),
            ).length;
            return Math.max(0, maxCount - demand);
          });
          return;
        } finally {
          sweep.settled = undefined;
          settled.resolve();
        }
      }
    } finally {
      sweep.waiting.delete(request);
      if (sweep.waiting.size === 0) {
        foregroundSweeps.delete(key);
      }
    }
  }

  async function evictForAllocation(
    guard: WorktreeCapacityGuard,
    target: () => number,
  ): Promise<void> {
    // A pending creator can publish during planning; retain its wait/retry target.
    const pending = (await readPendingWorktrees(env ?? process.env)).find(
      ({ state }) => state === "pending",
    );
    const progress = new WorktreeGcProgress();
    const repositories = new Map<string, RepositoryInventory>();
    let removed: string[];
    do {
      ({ removed } = await enforce(target, progress, guard, repositories));
    } while (progress.result.limitsSatisfied !== true && removed.length > 0);
    const maxCount = configuredMaxCount();
    if (
      progress.result.limitsSatisfied !== true &&
      (await readWorktreeSlotCount(env ?? process.env)) >= maxCount
    ) {
      // A concurrent creator that evicted our candidate now holds that slot pending:
      // wait for it and retry instead of reporting the cap as exhausted.
      const contended =
        pending ??
        (await readPendingWorktrees(env ?? process.env)).find(({ state }) => state === "pending");
      if (contended) {
        throw new WorktreePendingContentionError(contended.record.id);
      }
      const { records: remainingRecords, leases } = await readWorktreeCleanupState(
        env ?? process.env,
      );
      const live = new Set(leases.liveScopes);
      const owners = remainingRecords
        .filter(
          (record) => record.removedAt === undefined && live.has(worktreeRunLeaseScope(record.id)),
        )
        .map((record) => `${record.ownerKind}:${record.ownerId ?? record.id}`)
        .join(", ");
      const nextStep = owners
        ? "Wait for active runs to finish or raise worktreeMaxCount in the Gateway configuration."
        : "Run openclaw worktrees gc to continue cleanup or raise worktreeMaxCount in the Gateway configuration.";
      throw new Error(
        `Managed worktree cap ${maxCount} reached${owners ? `; live owners: ${owners}` : ""}. ${nextStep}`,
      );
    }
  }

  async function enforce(
    targetCount: () => number,
    progress: WorktreeGcProgress,
    guard: WorktreeCapacityGuard,
    repositories: Map<string, RepositoryInventory>,
    ranked?: ReadonlyMap<string, WorktreeEvictionCandidate>,
  ): Promise<{ removed: string[]; attempted: number; more: boolean }> {
    const started = performance.now();
    const foregroundEviction = ranked === undefined;
    const retryDeferred = foregroundEviction ? undefined : guard.retryDeferred;
    let attempted = 0;
    let yielded = false;
    const { leases } = await readWorktreeCleanupState(env ?? process.env);
    const live = new Set(leases.liveScopes);
    const records = await readRegistryWorktrees(env ?? process.env, { liveOnly: true });
    const refresh = async () => {
      const liveIds = new Set(await readLiveRegistryWorktreeIds(env ?? process.env));
      const occupied = await readWorktreeSlotCount(env ?? process.env);
      return { liveIds, occupied };
    };
    let state = await refresh();
    if (state.occupied <= targetCount()) {
      progress.result.limitsSatisfied = true;
      return { removed: [], attempted, more: false };
    }
    const idle: ManagedWorktreeRecord[] = [];
    const leased = new Set<string>();
    for (const record of records) {
      const protection = worktreeCleanupProtection(record, Date.now(), retryDeferred);
      if (live.has(worktreeRunLeaseScope(record.id))) {
        leased.add(record.id);
        if (progress.start(record.id)) {
          const owner = `${record.ownerKind}:${record.ownerId ?? record.id}`;
          progress.protect("limits", record.id, "live-refused", `${owner} has an active run lease`);
          log.info(`Worktree eviction live-refused: ${record.id}; owner ${owner}`);
        }
      } else if (protection) {
        progress.protect("limits", record.id, protection);
      } else {
        idle.push(record);
      }
    }
    const commonDirs = new Map<string, string | undefined>();
    if (idle.length > 0) {
      const missing = records.filter(
        (record) => !repositories.has(record.id + worktreeGcRevision(record)),
      );
      for (const [key, value] of await prepareRepositories(missing, guard, Boolean(ranked?.size))) {
        repositories.set(key, value);
      }
      for (const record of records) {
        commonDirs.set(
          record.repoRoot,
          repositories.get(record.id + worktreeGcRevision(record))?.commonDir,
        );
      }
    }
    const { dependents, sourceContainers, unresolved } = indexWorktreeEvictionDependencies(
      records,
      commonDirs,
    );
    const unknownLive = [...unresolved.keys()].some((id) => leased.has(id));
    const blocked = (id: string) => {
      if (unknownLive) {
        return true;
      }
      for (const child of dependents.get(id) ?? []) {
        if (state.liveIds.has(child)) {
          return true;
        }
      }
      return false;
    };
    const reasons = new Map(
      idle.map((record) => [
        record.id,
        ranked?.get(record.id + worktreeGcRevision(record))?.reason,
      ]),
    );
    const rank = (record: ManagedWorktreeRecord) => {
      const reason = reasons.get(record.id);
      return reason === "merged" ? 0 : reason === "squashed" ? 1 : 2;
    };
    idle.sort(
      (a, b) => rank(a) - rank(b) || a.lastActiveAt - b.lastActiveAt || a.id.localeCompare(b.id),
    );
    const removed: string[] = [];
    for (const record of idle) {
      if (
        state.occupied <= targetCount() ||
        (yielded = attempted > 0 && (attempted >= 8 || performance.now() - started >= 5_000))
      ) {
        break;
      }
      // Allocation owns checkout and repository dependencies. An external checkout
      // may keep its source or shared Git metadata inside this candidate.
      // This is a dependency, not a failed attempt: revisit after a child retires.
      if (blocked(record.id)) {
        continue;
      }
      if (state.liveIds.has(record.id) && progress.start(record.id)) {
        try {
          // Selection is advisory. The host claims removal atomically against run
          // admission, then revalidates its claim immediately before worker writes.
          progress.result.eligibleCount += 1;
          attempted += 1;
          const disposition = await withWorktreeMutationLease(
            { ...guard, env: env ?? process.env, id: record.id },
            (checkout) =>
              evictManagedWorktree({
                env: env ?? process.env,
                record,
                reason: reasons.get(record.id) ?? "idle-age",
                foregroundEviction,
                retryDeferred,
                guard: checkout,
                getConfig,
              }),
          );
          const counts = (progress.result.evictions ??= {});
          counts[disposition] = (counts[disposition] ?? 0) + 1;
          removed.push(record.id);
          const containers = [...(sourceContainers.get(record.id) ?? [])].filter((id) =>
            state.liveIds.has(id),
          );
          if (containers.length > 0) {
            log.warn(
              `Worktree ${record.id} recovery remains inside managed checkout(s) ${containers.join(", ")}; evicting them can also remove its recovery snapshot`,
            );
          }
        } catch (error) {
          guard.commitGuard?.();
          progress.error("limits", error, record.id);
        }
      }
      state = await refresh();
    }
    progress.result.limitsSatisfied = state.occupied <= targetCount();
    return { removed, attempted, more: yielded || removed.length > 0 };
  }

  async function classify(
    records: ManagedWorktreeRecord[],
    guard: WorktreeCapacityGuard,
    repositories: ReadonlyMap<string, RepositoryInventory>,
    checkpoint?: () => Promise<void>,
  ): Promise<Map<string, WorktreeEvictionCandidate>> {
    const ranked = new Map<string, WorktreeEvictionCandidate>();
    if (records.length === 0) {
      return ranked;
    }
    const { readKnownWorktreeMergedHeads } = await import("../../gateway/worktree-merged-heads.js");
    const config = getConfig();
    for (let offset = 0; offset < records.length; offset += 8) {
      const batch = records.slice(offset, offset + 8);
      const candidates = [];
      for (const record of batch) {
        const repository = repositories.get(record.id + worktreeGcRevision(record));
        candidates.push({
          id: record.id,
          repoRoot: record.repoRoot,
          branch: record.branch,
          head: repository?.heads[path.resolve(record.path)],
          defaultHead: repository?.defaultHead,
          mergedHeads: await readKnownWorktreeMergedHeads(record, config),
        });
      }
      const results = await runGitWorkerOperation(
        { type: "worktree.eviction-classify", input: { records: candidates } },
        {
          signal: guard.signal,
          assertCurrent: guard.commitGuard,
          onEffect: () => guard.commitGuard?.(),
        },
      );
      for (const [index, candidate] of results.entries()) {
        ranked.set(candidate.id + worktreeGcRevision(batch[index]!), candidate);
        await checkpoint?.();
      }
    }
    return ranked;
  }

  async function prepareRepositories(
    records: ManagedWorktreeRecord[],
    guard: WorktreeCapacityGuard,
    includeHeads: boolean,
    checkpoint?: () => Promise<void>,
  ): Promise<Map<string, RepositoryInventory>> {
    const roots = [...new Set(records.map((record) => record.repoRoot))];
    const directories = new Map<string, RepositoryInventory>();
    for (let offset = 0; offset < roots.length; offset += 8) {
      const repoRoots = roots.slice(offset, offset + 8);
      const results = await runGitWorkerOperation(
        { type: "worktree.eviction-repositories", input: { repoRoots, includeHeads } },
        {
          signal: guard.signal,
          assertCurrent: guard.commitGuard,
          onEffect: () => guard.commitGuard?.(),
        },
      );
      for (const directory of results) {
        directories.set(directory.repoRoot, directory);
        await checkpoint?.();
      }
    }
    return new Map(
      records.map((record) => [
        record.id + worktreeGcRevision(record),
        directories.get(record.repoRoot)!,
      ]),
    );
  }

  async function cleanup(params: {
    records: ManagedWorktreeRecord[];
    hasLiveLease: (id: string) => boolean;
    progress: WorktreeGcProgress;
    guard: WorktreeCapacityGuard;
    checkpoint: () => Promise<void>;
  }): Promise<void> {
    const { records, progress, guard, checkpoint } = params;
    const result = progress.result;
    const maxCount = configuredMaxCount();
    // Start at the cap; keep draining to the lower target across bounded batches.
    const target =
      maxCount < 32
        ? maxCount
        : maxCount - Math.min(256, Math.max(16, Math.floor(maxCount * 0.05)));
    const occupied = await readWorktreeSlotCount(env ?? process.env);
    if (occupied < maxCount || occupied <= target) {
      result.limitsSatisfied = true;
      return;
    }
    // Rank off the allocation lane; foreground creates may proceed between batches.
    const repositories = await prepareRepositories(
      records.filter((record) => record.removedAt === undefined),
      guard,
      true,
      checkpoint,
    );
    const ranked = await classify(
      records.filter((record) => record.removedAt === undefined && !params.hasLiveLease(record.id)),
      guard,
      repositories,
      checkpoint,
    );
    do {
      const batch = await enforce(() => target, progress, guard, repositories, ranked);
      result.removed.push(...batch.removed);
      for (let count = 0; count < Math.max(1, batch.attempted); count += 1) {
        await checkpoint();
      }
      if (!batch.more) {
        break;
      }
    } while (result.limitsSatisfied === false);
  }

  return { admit, withAllocation, cleanup };
}
