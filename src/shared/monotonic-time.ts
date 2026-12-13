export function monotonicNow(): number {
  return performance.now();
}

export function monotonicDeadlineAfter(timeoutMs: number): number {
  return monotonicNow() + timeoutMs;
}

export function remainingMonotonicMs(deadline: number): number {
  return deadline - monotonicNow();
}
