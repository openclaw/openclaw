import { addAbortListener } from "node:events";

type PendingUnregister = {
  cancel: () => void;
  unregister: () => void;
};

const pending = new Set<PendingUnregister>();
const closing = new Set<Promise<void>>();

export const nativeHookRelayUnregisterQueue = {
  schedule(
    relay: { childRouteSignal: AbortSignal; unregister(): void; drain(): Promise<void> },
    delayMs: number,
  ): void {
    if (relay.childRouteSignal.aborted) {
      nativeHookRelayUnregisterQueue.track(relay.drain());
      return;
    }
    const cancel = () => {
      pending.delete(entry);
      clearTimeout(timeout);
      listener[Symbol.dispose]();
    };
    const unregister = () => {
      cancel();
      relay.unregister();
      nativeHookRelayUnregisterQueue.track(relay.drain());
    };
    const entry = { cancel, unregister };
    const timeout = setTimeout(unregister, delayMs);
    const listener = addAbortListener(relay.childRouteSignal, () => {
      cancel();
      nativeHookRelayUnregisterQueue.track(relay.drain());
    });
    pending.add(entry);
    timeout.unref();
  },
  track(operation: Promise<void>): void {
    closing.add(operation);
    void operation.then(
      () => closing.delete(operation),
      () => closing.delete(operation),
    );
  },
  async flush(): Promise<void> {
    for (const entry of pending) {
      entry.unregister();
    }
    await nativeHookRelayUnregisterQueue.clear();
  },
  async clear(): Promise<void> {
    for (const entry of pending) {
      entry.cancel();
    }
    while (closing.size > 0) {
      await Promise.allSettled(closing);
    }
  },
};
