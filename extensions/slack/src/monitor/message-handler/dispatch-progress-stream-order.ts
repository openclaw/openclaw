export function createSlackNativeStreamOrder() {
  let tail: Promise<unknown> = Promise.resolve();
  let depth = 0;
  let flushesPending = 0;
  let flushesSettled: Promise<void> = Promise.resolve();
  let settleFlushes: (() => void) | undefined;
  let loopSendInFlight = false;
  const run = <T>(task: () => Promise<T>): Promise<T> => {
    const ordered = async () => {
      depth += 1;
      try {
        return await task();
      } finally {
        depth -= 1;
      }
    };
    const next = tail.then(ordered, ordered);
    tail = next.catch(() => undefined);
    return next;
  };
  return {
    run,
    runLoopSend: <T>(task: () => Promise<T>): Promise<T> =>
      run(async () => {
        loopSendInFlight = true;
        try {
          return await task();
        } finally {
          loopSendInFlight = false;
        }
      }),
    get inTask() {
      return depth > 0;
    },
    async trackFlush(flush: () => Promise<unknown>): Promise<void> {
      flushesPending += 1;
      if (flushesPending === 1) {
        flushesSettled = new Promise<void>((resolve) => {
          settleFlushes = resolve;
        });
      }
      try {
        await flush();
      } finally {
        flushesPending -= 1;
        if (flushesPending === 0) {
          settleFlushes?.();
          settleFlushes = undefined;
        }
      }
    },
    async waitForFlushes(): Promise<boolean> {
      if (flushesPending > 0) {
        if (loopSendInFlight) {
          return false;
        }
        await flushesSettled;
      }
      return true;
    },
  };
}
