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

  const resolveDelayMs = (tickStartedAt?: number): number => {
    let resolved: number | undefined;
    try {
      resolved = params.resolveNextDelayMs?.();
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(`[typing] keepalive delay resolver failed: ${reason}`);
    }
    if (resolved !== undefined && Number.isFinite(resolved) && resolved > 0) {
      return Math.min(params.intervalMs, Math.max(1, Math.ceil(resolved)));
    }
    if (tickStartedAt !== undefined) {
      const remaining = tickStartedAt + params.intervalMs - Date.now();
      return Math.min(params.intervalMs, Math.max(1, Math.ceil(remaining)));
    }
    return params.intervalMs;
  };

  const scheduleNext = (loop: object, tickStartedAt?: number) => {
    if (activeLoop !== loop || timeout) {
      return;
    }
    const delayMs = resolveDelayMs(tickStartedAt);
    timeout = setTimeout(() => {
      timeout = undefined;
      const startedAt = Date.now();
      tick()
        .catch((err: unknown) => {
          const reason = err instanceof Error ? err.message : String(err);
          console.warn(`[typing] keepalive tick failed: ${reason}`);
        })
        .finally(() => {
          scheduleNext(loop, startedAt);
        });
    }, delayMs);
    timeout.unref?.();
  };

  const start = (referenceStartedAt?: number) => {
    if (params.intervalMs <= 0 || activeLoop || timer) {
      return;
    }
    if (params.resolveNextDelayMs) {
      const loop = {};
      activeLoop = loop;
      scheduleNext(loop, referenceStartedAt);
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
