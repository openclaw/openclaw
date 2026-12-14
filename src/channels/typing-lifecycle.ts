type AsyncTick = () => Promise<void> | void;

export function createTypingKeepaliveLoop(params: { intervalMs: number; onTick: AsyncTick }) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let tickInFlight = false;

  const tick = async () => {
    if (tickInFlight) {
      return;
    }
    tickInFlight = true;
    try {
      await params.onTick();
    } finally {
      tickInFlight = false;
    }
  };

  const start = () => {
    if (params.intervalMs <= 0 || timer) {
      return;
    }
    timer = setInterval(() => {
      tick().catch((err: unknown) => {
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(`[typing] keepalive tick failed: ${reason}`);
      });
    }, params.intervalMs);
    timer.unref?.();
  };

  const stop = () => {
    clearInterval(timer);
    timer = undefined;
  };

  return {
    tick,
    start,
    stop,
    isRunning: () => timer !== undefined,
  };
}
