import { resolveTimerTimeoutMs } from "@openclaw/normalization-core/number-coercion";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../shared/monotonic-time.js";

export async function runAbortableTimeout<T>(
  work: (signal: AbortSignal | undefined, resetTimeout: () => void) => Promise<T>,
  timeoutMs?: number,
  label?: string | (() => string),
  maxTotalMs?: number,
): Promise<T> {
  const resolved = timeoutMs === undefined ? undefined : resolveTimerTimeoutMs(timeoutMs, 1);
  if (!resolved) {
    return await work(undefined, () => {});
  }

  const abortCtrl = new AbortController();
  const deadline = maxTotalMs === undefined ? undefined : monotonicDeadlineAfter(maxTotalMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const resetTimeout = () => {
    const remainingMs = remainingMonotonicMs(deadline ?? Number.POSITIVE_INFINITY);
    if (settled || abortCtrl.signal.aborted || (timer && remainingMs <= 0)) {
      return;
    }
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        const operation = typeof label === "function" ? label() : (label ?? "request");
        abortCtrl.abort(new Error(`${operation} timed out`));
      },
      Math.max(0, Math.min(resolved, remainingMs)),
    );
    timer.unref?.();
  };
  resetTimeout();

  try {
    return await racePromiseWithAbortSignal(
      work(abortCtrl.signal, resetTimeout),
      abortCtrl.signal,
      (signal) => signal.reason,
    );
  } finally {
    settled = true;
    clearTimeout(timer);
  }
}
