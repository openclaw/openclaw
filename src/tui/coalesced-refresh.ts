type CoalescedRefreshWork = (requestRerun: () => void) => Promise<boolean | void>;

export function createTuiRefreshCoalescer(refresh: CoalescedRefreshWork, afterDrain?: () => void) {
  let active: Promise<void> | undefined;
  let rerunRequested = false;
  const requestRerun = () => {
    rerunRequested = true;
  };

  return {
    isRunning: () => active !== undefined,
    async run(): Promise<void> {
      if (active) {
        requestRerun();
        return active;
      }
      const current = (async () => {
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
      })();
      active = current;
      await current;
    },
  };
}
