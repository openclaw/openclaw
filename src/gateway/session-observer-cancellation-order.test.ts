import { expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createSessionObserverTerminalPublisher } from "./session-observer-terminal.js";
import { event } from "./session-observer.test-utils.js";

it.for(["committed", "rejected", "superseded", "other-event"] as const)(
  "orders derived terminal reads behind only their own retained cancellation: %s",
  async (mode) => {
    const done = createDeferred();
    const current = { value: true };
    const terminal = event({
      stream: "lifecycle",
      data: { phase: "end", aborted: true, endedAt: 30_000 },
    });
    const observed = mode === "other-event" ? { ...terminal } : terminal;
    const readSession = vi.fn(() => undefined);
    const onError = vi.fn();
    const broadcast = vi.fn();
    const persistDigest = vi.fn(async () => false);
    const publish = createSessionObserverTerminalPublisher({
      observedCancellationSave: (e) => (e === observed ? done.promise : undefined),
      dormantRuns: new Map(),
      readSession,
      persistDigest,
      broadcast,
      onError,
      runStillCurrent: () => () => current.value,
      work: {
        closing: false,
        resetting: new Map(),
        withCurrent: async (_reader, _key, _agent, consume) => consume(undefined),
      },
    });
    const work = publish({ event: terminal });
    if (mode === "other-event") {
      await work;
      expect(readSession).toHaveBeenCalledOnce();
      done.resolve();
      return;
    }
    expect(readSession).not.toHaveBeenCalled();
    if (mode === "rejected") {
      done.reject(new Error("unconfirmed terminal save"));
    } else {
      if (mode === "superseded") {
        current.value = false;
      }
      done.resolve();
    }
    await work;
    expect(readSession).toHaveBeenCalledTimes(mode === "committed" ? 1 : 0);
    expect(onError).toHaveBeenCalledTimes(mode === "rejected" ? 1 : 0);
    expect(persistDigest).not.toHaveBeenCalled();
    expect(broadcast).not.toHaveBeenCalled();
  },
);
