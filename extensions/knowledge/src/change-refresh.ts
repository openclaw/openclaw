export function coalesceChanges(
  refresh: () => void,
  presented: () => boolean,
  { quietMs = 750, maxWaitMs = 3000 } = {},
) {
  let timer: ReturnType<typeof setTimeout> | undefined,
    first = 0,
    missed = false;
  const active = () => !document.hidden && presented();
  const run = () => {
    timer = undefined;
    first = 0;
    refresh();
  };
  const resume = () => {
    if (active() && missed) {
      missed = false;
      run();
    }
  };
  document.addEventListener("visibilitychange", resume);
  return {
    active,
    changed: () => {
      if (!active()) {
        clearTimeout(timer);
        timer = undefined;
        first = 0;
        missed = true;
        return;
      }
      const now = Date.now();
      first ||= now;
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          if (active()) {
            run();
          } else {
            timer = undefined;
            first = 0;
            missed = true;
          }
        },
        Math.max(0, Math.min(quietMs, first + maxWaitMs - now)),
      );
    },
    resume,
    dispose() {
      clearTimeout(timer);
      timer = undefined;
      document.removeEventListener("visibilitychange", resume);
    },
  };
}
