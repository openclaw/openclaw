import type { Slot, WorkerTaskPoolOwnerOptions } from "./worker-task-pool.types.js";

export function createWorkerTaskPoolStall<Input, Output>({
  slots,
  policy,
  runInContext,
  dispatch,
}: {
  slots: Set<Slot<Input, Output>>;
  policy: WorkerTaskPoolOwnerOptions["stalledTasks"];
  runInContext: <T>(operation: () => T) => T;
  dispatch: () => void;
}) {
  let timer: NodeJS.Timeout | undefined;
  const occupiedSince = (slot: Slot<Input, Output>) =>
    slot.task || slot.retiring ? slot.occupiedSince : undefined;
  return {
    extraWorkers(this: void): number {
      if (!policy) {
        return 0;
      }
      const stalledBefore = performance.now() - policy.afterMs;
      let stalled = 0;
      for (const slot of slots) {
        const since = occupiedSince(slot);
        if (since !== undefined && since <= stalledBefore) {
          stalled++;
        }
      }
      return Math.min(stalled, policy.extraWorkers);
    },
    watch(this: void): void {
      if (!policy || timer) {
        return;
      }
      const now = performance.now();
      let next = Infinity;
      for (const slot of slots) {
        const since = occupiedSince(slot);
        if (since !== undefined && since > now - policy.afterMs) {
          next = Math.min(next, since);
        }
      }
      if (next === Infinity) {
        return;
      }
      timer = runInContext(() =>
        setTimeout(
          () => {
            timer = undefined;
            dispatch();
          },
          Math.ceil(next + policy.afterMs - now),
        ).unref(),
      );
    },
    stop(this: void): void {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
