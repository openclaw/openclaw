import { vi } from "vitest";
import * as backoff from "../../src/infra/backoff.js";

const realSleep = backoff.sleepWithAbort;
const scaleMs = (ms: number) => (ms > 0 ? Math.min(100, Math.max(10, Math.round(ms / 16))) : ms);

export function spyOnScaledBackoffSleep() {
  const spy = vi
    .spyOn(backoff, "sleepWithAbort")
    .mockImplementation((ms, signal, options) => realSleep(scaleMs(ms), signal, options));
  return {
    restore: () => spy.mockRestore(),
    waitBeforeNextRetry: (pending: readonly Promise<unknown>[]) =>
      spy.mockImplementationOnce(async (ms, signal, options) => {
        await Promise.all(pending);
        return realSleep(scaleMs(ms), signal, options);
      }),
  };
}
