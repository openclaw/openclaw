import { createDeferredCore } from "../shared/deferred.js";

type Admission = {
  signal: AbortSignal;
  isHuman: () => boolean;
  kind: "session" | "custody";
  permit: ReturnType<typeof createDeferredCore<() => void>>;
};

export function createRestartAdmissionQueue(concurrency: number) {
  const waiting = new Set<Admission>();
  const batches = new Map<AbortSignal, { pending: Set<Admission>; abort: () => void }>();
  let running = 0;
  let admitted = 0;
  let scheduled = false;

  function nextAdmission(): Admission | undefined {
    const oldest = waiting.values().next().value;
    if ((admitted + 1) % 4 === 0) {
      for (const entry of waiting) {
        if (entry.kind === "session") {
          return entry;
        }
      }
    }
    for (const entry of waiting) {
      if (entry.isHuman()) {
        return entry;
      }
    }
    return oldest;
  }

  function removeAdmission(entry: Admission) {
    waiting.delete(entry);
    const batch = batches.get(entry.signal);
    if (batch && batch.pending.delete(entry) && batch.pending.size === 0) {
      entry.signal.removeEventListener("abort", batch.abort);
      batches.delete(entry.signal);
    }
  }

  function schedule() {
    if (scheduled) {
      return;
    }
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      while (running < concurrency) {
        const next = nextAdmission();
        if (!next) {
          break;
        }
        removeAdmission(next);
        running++;
        if (next.kind === "session") {
          admitted++;
        }
        next.permit.resolve(() => {
          running--;
          schedule();
        });
      }
    });
  }

  return {
    acquire(
      signal: AbortSignal,
      isHuman: () => boolean,
      kind: Admission["kind"] = "session",
    ): Promise<() => void> {
      signal.throwIfAborted();
      const permit = createDeferredCore<() => void>();
      const entry = { signal, isHuman, kind, permit };
      waiting.add(entry);
      const existing = batches.get(signal);
      if (existing) {
        existing.pending.add(entry);
      } else {
        const pending = new Set([entry]);
        const abort = () => {
          for (const request of pending) {
            waiting.delete(request);
            request.permit.reject(signal.reason);
          }
          batches.delete(signal);
        };
        batches.set(signal, { pending, abort });
        signal.addEventListener("abort", abort, { once: true });
      }
      schedule();
      return permit.promise;
    },
  };
}

export type RestartAdmissionQueue = ReturnType<typeof createRestartAdmissionQueue>;
