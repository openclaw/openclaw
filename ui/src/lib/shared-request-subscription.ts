import { racePromiseWithAbortSignal } from "@openclaw/retry";

/** Subscriber identity and producer cancellation remain owned by the caller. */
export async function subscribeToSharedRequest<T, Subscriber extends object>(
  pending: {
    controller?: AbortController;
    promise: Promise<T>;
    subscribers: Set<Subscriber>;
  },
  subscriber: Subscriber,
  signal?: AbortSignal,
  onRelease?: () => void,
): Promise<T> {
  pending.subscribers.add(subscriber);
  try {
    return await racePromiseWithAbortSignal(pending.promise, signal, (aborted) => {
      pending.subscribers.delete(subscriber);
      if (!pending.subscribers.size) {
        pending.controller?.abort(aborted.reason);
      }
      return aborted.reason;
    });
  } finally {
    pending.subscribers.delete(subscriber);
    onRelease?.();
  }
}
