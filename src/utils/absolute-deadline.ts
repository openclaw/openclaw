import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";

export const ABSOLUTE_DEADLINE_EXPIRED = Symbol("absolute deadline expired");

export function scheduleAbsoluteDeadline(
  deadlineAtMs: number,
  onExpired: () => void,
  now: () => number = () => Date.now(),
  { unref = false }: { unref?: boolean } = {},
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const checkDeadline = () => {
    const remainingMs = Math.max(0, deadlineAtMs - now());
    if (remainingMs === 0) {
      onExpired();
      return;
    }
    timer = setTimeout(checkDeadline, Math.min(remainingMs, MAX_TIMER_TIMEOUT_MS));
    if (unref) {
      timer.unref();
    }
  };
  checkDeadline();
  return () => {
    clearTimeout(timer);
  };
}

export async function awaitWithinDeadline<T>(
  operation: () => Promise<T>,
  deadlineAtMs: number | undefined,
  now: () => number = () => Date.now(),
): Promise<T | typeof ABSOLUTE_DEADLINE_EXPIRED> {
  if (deadlineAtMs === undefined) {
    return await operation();
  }
  if (Math.max(0, deadlineAtMs - now()) === 0) {
    return ABSOLUTE_DEADLINE_EXPIRED;
  }

  let cancelDeadline: (() => void) | undefined;
  try {
    const deadline = new Promise<typeof ABSOLUTE_DEADLINE_EXPIRED>((resolve) => {
      cancelDeadline = scheduleAbsoluteDeadline(
        deadlineAtMs,
        () => resolve(ABSOLUTE_DEADLINE_EXPIRED),
        now,
      );
    });
    return await Promise.race([
      deadline,
      operation().then((result) => (now() >= deadlineAtMs ? ABSOLUTE_DEADLINE_EXPIRED : result)),
    ]);
  } finally {
    cancelDeadline?.();
  }
}
