type InboundWorkTracker = { pending: number };

export function createInboundWorkDrain() {
  const trackers = new Set<InboundWorkTracker>();
  let idle: { promise: Promise<void>; release: () => void } | undefined;

  function hasPendingWork(): boolean {
    for (const tracker of trackers) {
      if (tracker.pending > 0) {
        return true;
      }
    }
    return false;
  }

  return {
    trackListener() {
      const tracker: InboundWorkTracker = { pending: 0 };
      trackers.add(tracker);
      return (pending: number) => {
        tracker.pending = pending;
        if (idle && !hasPendingWork()) {
          idle.release();
          idle = undefined;
        }
      };
    },
    // Wait for actual completion instead of a polling deadline under worker load.
    // Intentionally held handlers or debounce batches must use intermediate-state waits.
    async waitForDrained() {
      if (trackers.size === 0) {
        throw new Error("waitForDrained requires a tracked inbound listener");
      }
      if (hasPendingWork()) {
        if (!idle) {
          let release!: () => void;
          const promise = new Promise<void>((resolve) => {
            release = resolve;
          });
          idle = { promise, release };
        }
        await idle.promise;
      }
      // Let drained-callback continuations finish delivery bookkeeping.
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    },
    reset() {
      trackers.clear();
      idle = undefined;
    },
  };
}
