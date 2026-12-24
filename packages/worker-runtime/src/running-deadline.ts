const SAMPLE_INTERVAL_MS = 1_000;
const FROZEN_GAP_MS = 2 * SAMPLE_INTERVAL_MS;

export type RunningDeadline = {
  remainingMs(): number;
  expired(): boolean;
  refresh(): void;
  clear(): void;
};

export function startRunningDeadline(
  budgetMs: number,
  onExpire: () => void,
  options: { unref?: true } = {},
): RunningDeadline {
  let remaining = budgetMs;
  let sampledAt = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const sample = () => {
    const now = performance.now();
    const gap = Math.max(0, now - sampledAt);
    remaining -= gap > FROZEN_GAP_MS ? SAMPLE_INTERVAL_MS : gap;
    sampledAt = now;
    return remaining;
  };
  const schedule = () => {
    timer = setTimeout(
      () => {
        timer = undefined;
        if (sample() > 0) {
          schedule();
        } else {
          onExpire();
        }
      },
      Math.min(Math.max(0, remaining), SAMPLE_INTERVAL_MS),
    );
    if (options.unref) {
      timer.unref();
    }
  };
  schedule();
  return {
    remainingMs: () => Math.max(0, sample()),
    expired: () => sample() <= 0,
    refresh() {
      if (!timer) {
        return;
      }
      clearTimeout(timer);
      remaining = budgetMs;
      sampledAt = performance.now();
      schedule();
    },
    clear() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
