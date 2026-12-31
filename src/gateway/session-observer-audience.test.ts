import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createHarness,
  event,
  flushObserver,
  resetSessionObserverEventSequence,
  startAndAddToolNotes,
} from "./session-observer.test-utils.js";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetSessionObserverEventSequence();
});

describe("session observer audience", () => {
  it.each([
    ["I am checking the build.", 0],
    ["OK", 2_000],
  ] as const)("saves the completed preamble for session rows: %s", async (headline, wait) => {
    vi.useFakeTimers();
    const { observer, persistDigest, broadcastToConnIds } = createHarness({
      subscribe: false,
      broadSubscribe: true,
    });
    const send = (phase: string, progressText: string, itemId = "note") =>
      observer.handleEventAsync(
        event({ stream: "item", data: { kind: "preamble", itemId, phase, progressText } }),
      );
    try {
      await startAndAddToolNotes(observer, { count: 0 });
      await send("update", headline.slice(0, 1));
      await flushObserver();
      expect(broadcastToConnIds.mock.calls[0]?.[1].headline).toBe(headline.slice(0, 1));
      await send("update", headline);
      await vi.advanceTimersByTimeAsync(wait);
      expect(persistDigest).not.toHaveBeenCalled();
      await send("end", headline);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(broadcastToConnIds).toHaveBeenCalledTimes(2);
      expect(persistDigest).toHaveBeenCalledTimes(1);
      expect(persistDigest.mock.calls[0]?.[0].digest.headline).toBe(headline);
      await send("update", "The", "next");
      await send("end", "The build passed.", "next");
      await flushObserver();
      expect(persistDigest.mock.calls.map(([input]) => input.digest.headline)).toEqual([
        headline,
        "The build passed.",
      ]);
    } finally {
      await observer.disposeAsync();
    }
  });

  it("reserves utility-model digests for directly watched sessions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const sessionListOnly = createHarness({ subscribe: false, broadSubscribe: true });
    const directlyWatched = createHarness({ broadSubscribe: true });

    await startAndAddToolNotes(sessionListOnly.observer);
    await startAndAddToolNotes(directlyWatched.observer);
    await sessionListOnly.observer.handleEventAsync(
      event({
        stream: "item",
        data: {
          kind: "preamble",
          phase: "update",
          progressText: "Preparing the next session",
        },
      }),
    );

    expect(sessionListOnly.broadcastToConnIds).toHaveBeenCalledWith(
      "session.observer",
      expect.objectContaining({ headline: "Preparing the next session" }),
      new Set(["conn-1"]),
      expect.objectContaining({ dropIfSlow: true }),
    );

    await vi.advanceTimersByTimeAsync(12_000);
    await flushObserver();

    expect(sessionListOnly.prepareModel).not.toHaveBeenCalled();
    expect(sessionListOnly.completeModel).not.toHaveBeenCalled();
    expect(directlyWatched.prepareModel).toHaveBeenCalledOnce();
    expect(directlyWatched.completeModel).toHaveBeenCalledOnce();

    await sessionListOnly.observer.disposeAsync();
    await directlyWatched.observer.disposeAsync();
  });

  it("stops model work when only the broad session-list audience remains", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const harness = createHarness({ broadSubscribe: true });
    await startAndAddToolNotes(harness.observer);

    harness.subscribers.unsubscribe("conn-1", "agent:main:session-1");
    await vi.advanceTimersByTimeAsync(12_000);
    await flushObserver();

    expect(harness.prepareModel).not.toHaveBeenCalled();
    expect(harness.completeModel).not.toHaveBeenCalled();

    await harness.observer.handleEventAsync(
      event({
        stream: "item",
        data: { kind: "preamble", phase: "update", progressText: "Still visible in the list" },
      }),
    );

    expect(harness.broadcastToConnIds).toHaveBeenCalledWith(
      "session.observer",
      expect.objectContaining({ headline: "Still visible in the list" }),
      new Set(["conn-1"]),
      expect.objectContaining({ dropIfSlow: true }),
    );
    await harness.observer.disposeAsync();
  });
});
