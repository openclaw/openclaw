const MAX_TIMER_MS = 2_147_483_647;

export function createOwnerExpiryTimer(params: { onExpired: () => Promise<void> }) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  return {
    arm(atSeconds: number | undefined): void {
      stop();
      if (atSeconds === undefined) {
        return;
      }
      const delay = Math.min(MAX_TIMER_MS, Math.max(0, atSeconds * 1000 - Date.now()));
      timer = setTimeout(() => {
        timer = undefined;
        void params.onExpired();
      }, delay);
      timer.unref?.();
    },
    stop,
  };
}
