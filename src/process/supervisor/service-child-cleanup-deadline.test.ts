import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import {
  createCleanupExpiryError,
  createServiceChildCleanupDeadline,
} from "./service-child-cleanup-deadline.js";

it.each([false, true])(
  "bounds hard retirement to a live shutdown budget (settled=%s)",
  (settled) => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, "now").mockImplementation(Date.now);
    try {
      const events: string[] = [];
      const deadline = createServiceChildCleanupDeadline({
        enabled: () => true,
        force: () => events.push("soft"),
        forceHard: () => events.push("hard"),
        expire: () => events.push("expired"),
      });
      deadline.begin({ deadline: Date.now() + 4_000, warn() {} });
      vi.advanceTimersByTime(2_001);
      expect(events).toEqual(["soft"]);
      if (settled) {
        deadline.clear();
      }
      vi.advanceTimersByTime(1_010);
      expect(events).toEqual(settled ? ["soft"] : ["soft", "hard"]);
      vi.advanceTimersByTime(1_000);
      expect(events).toEqual(settled ? ["soft"] : ["soft", "hard", "expired"]);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
    }
  },
);

it.each([false, true])(
  "retains structured cleanup diagnostics without widening serialized payloads (signal=%s)",
  (failedSignal) => {
    const signalError = failedSignal ? new Error("synthetic signal failure") : undefined;
    const diagnostics = {
      durationMs: 5_000,
      escalationAfterMs: failedSignal ? 4_000 : undefined,
      signalError,
    };
    const owner = {
      generation: "owned-generation",
      relayPid: 1234,
      anchorPid: 3456,
      commandPid: 2345,
      treeOwnership: "process-group",
    };
    const error = createCleanupExpiryError(
      { relayExit: true, lineageEof: false },
      owner,
      diagnostics,
    );
    expect(error.message).toContain('"relayExit":true');
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.cause).toMatchObject(diagnostics);
    if (!(error.cause instanceof Error)) {
      throw new Error("Expected owner-attribution Error");
    }
    expect(error.cause.cause).toBe(signalError);
    expect(error.cause.message).toBe(
      "service child cleanup owner: " +
        JSON.stringify({
          ...owner,
          durationMs: 5_000,
          escalationAfterMs: diagnostics.escalationAfterMs,
        }),
    );
    // The live compatibility fields must not become a new JSON payload surface.
    expect(Object.keys(error.cause)).toEqual([]);
    expect(JSON.stringify(error.cause)).toBe("{}");
  },
);
