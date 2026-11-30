import type { ProcessSession } from "./bash-process-registry.js";

const pollWaiters = new WeakMap<ProcessSession, Set<() => void>>();

export function wakeSessionPolls(session: ProcessSession) {
  const waiters = pollWaiters.get(session);
  if (waiters) {
    for (const wake of waiters) {
      wake();
    }
  }
}

/** Waits for this exact process's output, exit, timeout, or caller cancellation. */
export function waitForSessionPoll(
  session: ProcessSession,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (
    session.exited ||
    session.pendingPollDelivery ||
    session.pendingStdoutChars + session.pendingStderrChars > 0 ||
    session.pendingOutputDropped ||
    signal?.aborted
  ) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const waiters = pollWaiters.get(session) ?? new Set<() => void>();
    const wake = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      waiters.delete(wake);
      if (waiters.size === 0) {
        pollWaiters.delete(session);
      }
      resolve();
    };
    // Retain one timer so a one-shot caller stays alive until the result arrives.
    const timer = setTimeout(wake, timeoutMs);
    waiters.add(wake);
    pollWaiters.set(session, waiters);
    signal?.addEventListener("abort", wake, { once: true });
  });
}
