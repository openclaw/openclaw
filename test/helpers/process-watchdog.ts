import { vi } from "vitest";
import { createDeferred } from "./promise.js";

export function startProcessWatchdogFixture<T>(start: () => Promise<T>) {
  const ready = createDeferred();
  const schedule = globalThis.setTimeout;
  const timeoutSpy = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementationOnce((callback, ms, ...args) =>
      schedule(() => {
        void ready.promise.then(() => callback(...args));
      }, ms),
    );
  try {
    const completion = start();
    return function releaseAndWait() {
      ready.resolve();
      return completion;
    };
  } finally {
    timeoutSpy.mockRestore();
  }
}
