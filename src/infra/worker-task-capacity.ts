import { isMainThread } from "node:worker_threads";
import { createWorkerComputeCapacity } from "@openclaw/worker-runtime";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { resolveWorkerComputeLimit } from "./worker-pool-sizing.js";

type WorkerComputePermit = NonNullable<
  ReturnType<ReturnType<typeof createWorkerComputeCapacity>["acquire"]>
>;

export type WorkerComputeSlotLease = {
  parentPermitCount: number;
  granted: number;
  release: () => Promise<void>;
};

type WorkerComputeSlotAcquirer = (requested: number) => Promise<WorkerComputeSlotLease | undefined>;

const slotAcquirers = resolveGlobalSingleton(
  Symbol.for("openclaw.workerComputeSlotAcquirers"),
  () => new Set<WorkerComputeSlotAcquirer>(),
);

export function registerWorkerComputeSlotAcquirer(acquirer: WorkerComputeSlotAcquirer): void {
  slotAcquirers.add(acquirer);
}

export async function acquireWorkerComputeSlots(
  desiredWorkers: number,
): Promise<WorkerComputeSlotLease> {
  if (desiredWorkers <= 0) {
    return { parentPermitCount: 0, granted: 0, release: async () => {} };
  }
  for (const acquire of slotAcquirers) {
    const lease = await acquire(desiredWorkers);
    if (lease) {
      return lease;
    }
  }
  if (isMainThread) {
    const grant = tryAcquireWorkerComputePermits(desiredWorkers);
    return {
      parentPermitCount: 0,
      granted: grant.count,
      async release() {
        grant.release();
      },
    };
  }
  return { parentPermitCount: 0, granted: 0, release: async () => {} };
}

export {
  DEFAULT_WORKER_PENDING_TASKS,
  DEFAULT_WORKER_PENDING_BYTES,
} from "@openclaw/worker-runtime";

export function getWorkerComputeCapacity() {
  return resolveGlobalSingleton(Symbol.for("openclaw.workerComputeCapacity"), () =>
    createWorkerComputeCapacity(resolveWorkerComputeLimit()),
  );
}

export function tryAcquireWorkerComputePermits(requested: number): {
  count: number;
  release: () => void;
} {
  const limit = Math.max(0, Math.floor(requested));
  const capacity = getWorkerComputeCapacity();
  const permits: WorkerComputePermit[] = [];
  const noopResume = () => {};
  for (let index = 0; index < limit; index++) {
    const snapshot = capacity.getSnapshot();
    if (snapshot.active >= snapshot.limit || snapshot.waitingPools > 0) {
      break;
    }
    const permit = capacity.acquire(noopResume, () => false);
    if (!permit) {
      capacity.remove(noopResume);
      break;
    }
    permits.push(permit);
  }
  let released = false;
  return {
    count: permits.length,
    release() {
      if (released) {
        return;
      }
      released = true;
      for (const permit of permits) {
        capacity.release(permit);
      }
    },
  };
}
