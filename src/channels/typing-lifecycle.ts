type AsyncTick = () => Promise<void> | void;

export function createTypingKeepaliveLoop(params: {
  intervalMs: number;
  onTick: AsyncTick;
  resolveNextDelayMs?: () => number | undefined;
}) {
  let timer: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let activeLoop: object | undefined;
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

  const scheduleNext = (loop: object) => {
    if (activeLoop !== loop || timeout) {
      return;
    }
    const resolved = params.resolveNextDelayMs?.();
    const delayMs =
      resolved !== undefined && Number.isFinite(resolved) && resolved > 0
        ? Math.min(params.intervalMs, Math.max(1, Math.ceil(resolved)))
        : params.intervalMs;
    timeout = setTimeout(() => {
      timeout = undefined;
      tick()
        .catch((err: unknown) => {
          const reason = err instanceof Error ? err.message : String(err);
          console.warn(`[typing] keepalive tick failed: ${reason}`);
        })
        .finally(() => {
          scheduleNext(loop);
        });
    }, delayMs);
    timeout.unref?.();
  };

  const start = () => {
    if (params.intervalMs <= 0 || activeLoop || timer) {
      return;
    }
    if (params.resolveNextDelayMs) {
      const loop = {};
      activeLoop = loop;
      scheduleNext(loop);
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
    activeLoop = undefined;
    clearTimeout(timeout);
    timeout = undefined;
    clearInterval(timer);
    timer = undefined;
  };

  return {
    tick,
    start,
    stop,
    isRunning: () => activeLoop !== undefined || timer !== undefined,
  };
}
