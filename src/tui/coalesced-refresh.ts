import { createDeferredCore } from "../shared/deferred.js";

type CoalescedRefreshWork = (requestRerun: () => void) => Promise<boolean | void>;

export function createTuiRefreshCoalescer(refresh: CoalescedRefreshWork, afterDrain?: () => void) {
  let active: Promise<void> | undefined;
  let rerunRequested = false;
  const requestRerun = () => {
    rerunRequested = true;
  };

  const drain = async () => {
    try {
      do {
        rerunRequested = false;
        if ((await refresh(requestRerun)) === false) {
          return;
        }
      } while (rerunRequested);
      afterDrain?.();
    } finally {
      active = undefined;
    }
  };

  return {
    isRunning: () => active !== undefined,
    run(): Promise<void> {
      if (active) {
        requestRerun();
        return active;
      }
      const current = createDeferredCore();
      active = current.promise;
      current.resolve(drain());
      return current.promise;
    },
  };
}
