import path from "node:path";
import { getRuntimeConfig, type OpenClawConfig } from "../../config/config.js";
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
import { worktreeRunLeaseScope } from "./run-lease-owner.js";
import type { ManagedWorktreeRecord } from "./types.js";

type WorktreeCapacityGuard = Pick<
  ManagedWorktreeGcParams,
  "signal" | "commitGuard" | "retryDeferred"
>;
type RepositoryInventory =
  GitWorktreeOperations["worktree.eviction-repositories"]["output"][number];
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

  async function makeRoom(guard: WorktreeCapacityGuard): Promise<void> {
    const maxCount = configuredMaxCount();
    // A pending creator can publish during planning; retain its wait/retry target.
    const pending = (await readPendingWorktrees(env ?? process.env)).find(
      ({ state }) => state === "pending",
    );
    const progress = new WorktreeGcProgress();
    // Create-time eviction runs inside the creator's source custody and session
    // lifecycle: oldest idle first, no Git ranking (gc keeps it), and another
    // pass only after one freed a slot, so refused candidates cannot hold it.
    let removed: string[];
    do {
      ({ removed } = await enforce(maxCount - 1, progress, guard, new Map(), new Map()));
    } while (progress.result.limitsSatisfied !== true && removed.length > 0);
    if (progress.result.limitsSatisfied !== true) {
      // A concurrent creator that evicted our candidate now holds that slot pending:
      // wait for it and retry instead of reporting the cap as exhausted.
      const contended =
        pending ??
        (await readPendingWorktrees(env ?? process.env)).find(({ state }) => state === "pending");
      if (contended) {
        throw new WorktreePendingContentionError(contended.record.id, configuredMaxCount);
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
    maxCount: number,
    progress: WorktreeGcProgress,
    guard: WorktreeCapacityGuard,
    ranked: Map<string, WorktreeEvictionCandidate>,
    repositories: Map<string, RepositoryInventory>,
  ): Promise<{ removed: string[]; attempted: number; more: boolean }> {
    const started = performance.now();
    let attempted = 0;
    let yielded = false;
    const { leases } = await readWorktreeCleanupState(env ?? process.env);
    const live = new Set(leases.liveScopes);
    const cached =
      <T>(
        cache: Map<string, T>,
        prepare: (records: ManagedWorktreeRecord[]) => Promise<Map<string, T>>,
      ) =>
      async (records: ManagedWorktreeRecord[]) => {
        const missing = records.filter(
          (record) => !cache.has(record.id + worktreeGcRevision(record)),
        );
        for (const [key, value] of await prepare(missing)) {
          cache.set(key, value);
        }
        return records.map((record) => cache.get(record.id + worktreeGcRevision(record))!);
      };
    const records = await readRegistryWorktrees(env ?? process.env, { liveOnly: true });
    const refresh = async () => {
      const liveIds = new Set(await readLiveRegistryWorktreeIds(env ?? process.env));
      return { liveIds, exceeded: (await readWorktreeSlotCount(env ?? process.env)) > maxCount };
    };
    let state = await refresh();
    if (!state.exceeded) {
      progress.result.limitsSatisfied = true;
      return { removed: [], attempted, more: false };
    }
    const idle: ManagedWorktreeRecord[] = [];
    const leased = new Set<string>();
    for (const record of records) {
      const protection = worktreeCleanupProtection(record, Date.now(), guard.retryDeferred);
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
    const commonDirs = new Map(
      (idle.length
        ? await cached(repositories, (missing) => prepareRepositories(missing, guard))(records)
        : []
      ).map(({ repoRoot, commonDir }) => [repoRoot, commonDir]),
    );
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
      idle.map((record) => [record.id, ranked.get(record.id + worktreeGcRevision(record))?.reason]),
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
        !state.exceeded ||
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
                retryDeferred: guard.retryDeferred,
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
    progress.result.limitsSatisfied = !state.exceeded;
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
    checkpoint?: () => Promise<void>,
  ): Promise<Map<string, RepositoryInventory>> {
    const roots = [...new Set(records.map((record) => record.repoRoot))];
    const directories = new Map<string, RepositoryInventory>();
    for (let offset = 0; offset < roots.length; offset += 8) {
      const repoRoots = roots.slice(offset, offset + 8);
      const results = await runGitWorkerOperation(
        { type: "worktree.eviction-repositories", input: { repoRoots } },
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
    if ((await readWorktreeSlotCount(env ?? process.env)) <= maxCount) {
      result.limitsSatisfied = true;
      return;
    }
    // Rank off the allocation lane; foreground creates may proceed between batches.
    const repositories = await prepareRepositories(
      records.filter((record) => record.removedAt === undefined),
      guard,
      checkpoint,
    );
    const ranked = await classify(
      records.filter((record) => record.removedAt === undefined && !params.hasLiveLease(record.id)),
      guard,
      repositories,
      checkpoint,
    );
    do {
      const batch = await enforce(maxCount, progress, guard, ranked, repositories);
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
