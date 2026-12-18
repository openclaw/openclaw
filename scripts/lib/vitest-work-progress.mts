type WorkProgress = { vitestWorkCompleted: number };

export function observeVitestWork(recordActivity: () => void) {
  let lastCount = 0;
  return (message: unknown) => {
    if (
      message &&
      typeof message === "object" &&
      "vitestWorkCompleted" in message &&
      typeof message.vitestWorkCompleted === "number" &&
      Number.isSafeInteger(message.vitestWorkCompleted) &&
      message.vitestWorkCompleted > lastCount
    ) {
      lastCount = message.vitestWorkCompleted;
      recordActivity();
    }
  };
}

export function batchVitestWork(report: (message: WorkProgress) => void, env = process.env) {
  const timeout = Number(env.OPENCLAW_VITEST_NO_OUTPUT_TIMEOUT_MS);
  const interval = timeout > 0 ? Math.min(1_000, timeout / 4) : 1_000;
  let completed = 0;
  let nextReport = 0;
  let pending: NodeJS.Timeout | undefined;
  function flush() {
    clearTimeout(pending);
    pending = undefined;
    nextReport = performance.now() + interval;
    report({ vitestWorkCompleted: completed });
  }
  return {
    record(this: void) {
      completed++;
      const remaining = nextReport - performance.now();
      if (remaining <= 0) {
        flush();
      } else if (!pending) {
        pending = setTimeout(flush, remaining).unref();
      }
    },
    stop() {
      if (pending) {
        flush();
      }
    },
  };
}

export function sendVitestWork(message: WorkProgress) {
  if (process.connected) {
    process.send?.(message, () => {});
  }
}
