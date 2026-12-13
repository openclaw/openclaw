import { joinOwnedWorkerTasks, type ResourceOwningPool } from "@openclaw/worker-runtime";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { assertOpenClawAgentWriterReleased } from "../state/openclaw-agent-write-admission-state.js";
import { throwIfSettledRejected } from "./error-graph-internal.js";
import { releaseWorkerPoolMemoryBudget } from "./worker-memory-budget.js";
import { workerRequestKind, type WorkerRequestKind } from "./worker-request-kind.js";

const livePools = resolveGlobalSingleton(
  Symbol.for("openclaw.workerTaskPools"),
  () => new Map<WeakRef<ResourceOwningPool>, WorkerRequestKind>(),
);

// Broadcast discovery must not keep an abandoned pool and its module graph alive.
function* reachablePools() {
  for (const [reference, kind] of livePools) {
    const pool = reference.deref();
    if (pool) {
      yield { pool, reference, kind };
    } else {
      livePools.delete(reference);
    }
  }
}

export const liveWorkerTaskPools = {
  register<T extends ResourceOwningPool>(pool: T, url: URL): T {
    for (const entry of reachablePools()) {
      if (entry.pool === pool) {
        return pool;
      }
    }
    livePools.set(new WeakRef(pool), workerRequestKind(url));
    return pool;
  },
  async close(
    pool: ResourceOwningPool,
    closures: readonly Promise<void>[],
    finish: () => Promise<void>,
  ): Promise<void> {
    try {
      await joinOwnedWorkerTasks(closures);
      await finish();
    } finally {
      // A closed pool starts no more workers; running ones remain in measured usage.
      releaseWorkerPoolMemoryBudget(pool);
    }
    for (const entry of reachablePools()) {
      if (entry.pool === pool) {
        livePools.delete(entry.reference);
      }
    }
  },
};

export function sampleWorkerPoolAdmission() {
  const totals = new Map<
    WorkerRequestKind,
    { kind: WorkerRequestKind; tasks: number; inputBytes: number }
  >();
  for (const { pool, kind } of reachablePools()) {
    const snapshot = pool.getAdmissionSnapshot();
    const total = totals.get(kind);
    if (total) {
      total.tasks += snapshot.tasks;
      total.inputBytes += snapshot.inputBytes;
    } else {
      totals.set(kind, { kind, ...snapshot });
    }
  }
  return [...totals.values()];
}

async function closeResources(key: string): Promise<void> {
  const results = await Promise.allSettled(
    [...reachablePools()].map(({ pool }) => pool.startCloseResources(key).result),
  );
  throwIfSettledRejected(results, "Worker resource cleanup failed");
}

/** Ask every live pool's workers to close the retained resources this key names. */
export const closeWorkerTaskPoolResources =
  process.env.NODE_ENV === "test" || process.env.NODE_ENV === "development"
    ? (key: string) => {
        assertOpenClawAgentWriterReleased("close process-wide reader resources");
        return closeResources(key);
      }
    : closeResources;
