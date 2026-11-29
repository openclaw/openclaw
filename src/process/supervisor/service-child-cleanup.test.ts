import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockProcessPlatform } from "../../test-utils/vitest-spies.js";
import {
  awaitSettledWithinGrace,
  createStallTolerantGrace,
  GRACEFUL_CANCEL_TIMEOUT_MS,
} from "./cancellation-policy.js";
import { createServiceChildCleanupDeadline } from "./service-child-cleanup-deadline.js";
import { relayDefaults, relayPeer } from "./service-child-relay-host.fixture.test-support.js";
import { createServiceChildRelayAdapter } from "./service-child-relay-host.js";
import { createWritableRelayChild } from "./service-child-relay-host.test-support.js";
import type { ProcessExtinctionResult } from "./types.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn(), delay: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }));
vi.mock("../../utils/sleep.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/sleep.js")>()),
  sleep: mocks.delay,
}));
afterEach(() => vi.restoreAllMocks());

describe("stall-tolerant grace budget", () => {
  // Red against the unbounded grace: every late fire rewrote the deadline, so
  // an idle peer plus a repeatedly blocked event loop (here: a scripted clock
  // that overshoots the armed timer by 300ms each round) kept the handshake
  // running forever. The cumulative budget makes it expire deterministically.
  it("caps the total stall credit so repeated stalls cannot extend the window forever", async () => {
    vi.useFakeTimers();
    // Scripted clock: fake timers fire on their due instants, so the lateness
    // (the blocked loop) is injected by advancing this clock past the armed
    // timer before that timer is allowed to fire. Each round overshoots by
    // 300 ms >= STALL_TOLERANT_MIN_OVERSHOOT_MS, i.e. a repeated stall.
    let scriptedClock = 0;
    const grace = createStallTolerantGrace({
      graceMs: GRACEFUL_CANCEL_TIMEOUT_MS,
      now: () => scriptedClock,
    });
    let result: boolean | undefined;
    // A peer that never produces its receipt: the join must still terminate.
    void awaitSettledWithinGrace(grace, new Promise<boolean>(() => {})).then((value) => {
      result = value;
    });
    try {
      let credited = false;
      for (let round = 0; round < 80; round += 1) {
        const waitMs = grace.remaining();
        scriptedClock += waitMs + 300;
        const deadlineBefore = grace.deadline;
        await vi.advanceTimersByTimeAsync(waitMs);
        credited ||= grace.deadline !== deadlineBefore;
        if (result !== undefined) {
          break;
        }
      }
      expect(result, "the grace must expire once the stall budget is spent").toBe(false);
      expect(credited, "late fires must be credited before the budget is spent").toBe(true);
      expect(grace.remaining()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.skipIf(process.platform === "win32")(
    "credits the host-side cleanup deadline across a real event-loop stall",
    async () => {
      // Prüfpunkt 3: the Gateway (host) path must survive its own stall. The
      // expiry timer is armed against `performance.now`; blocking this loop
      // past the window makes it fire late, which the deadline credits back so
      // the host neither expires without a receipt nor spends the window
      // inside a stall nobody could observe.
      const expired = vi.fn();
      const deadline = createServiceChildCleanupDeadline({
        enabled: () => true,
        expire: expired,
        force: () => {},
      });
      deadline.begin();
      const armedDeadline = deadline.at!;
      try {
        // Block this (host) thread past the window; the anchor lives elsewhere.
        Atomics.wait(
          new Int32Array(new SharedArrayBuffer(4)),
          0,
          0,
          GRACEFUL_CANCEL_TIMEOUT_MS + 1_200,
        );
        // Let the overdue expiry timer fire and be credited.
        await new Promise<void>((resolve) => {
          setImmediate(() => resolve());
        });
        await new Promise<void>((resolve) => {
          setImmediate(() => resolve());
        });
        expect(expired, "the host must not expire during its own stall").not.toHaveBeenCalled();
        expect(deadline.at!, "the stalled window must be credited, not consumed").toBeGreaterThan(
          armedDeadline,
        );
      } finally {
        deadline.clear();
      }
    },
  );

  it("does not credit a silently stalled peer when the local loop is healthy", async () => {
    // Prüfpunkt 3, mirror case: this loop is NOT stalled (the timer fires on
    // time), so creditTimer grants nothing and the grace runs out at the
    // original deadline. A peer that never sends its receipt still loses the
    // join after one window - the anchor-side residual gap for a peer-only
    // stall. The host-side deadline test above is its complement.
    vi.useFakeTimers();
    const grace = createStallTolerantGrace({ graceMs: GRACEFUL_CANCEL_TIMEOUT_MS });
    const deadline = grace.deadline;
    let result: boolean | undefined;
    void awaitSettledWithinGrace(grace, new Promise<boolean>(() => {})).then((value) => {
      result = value;
    });
    try {
      await vi.advanceTimersByTimeAsync(GRACEFUL_CANCEL_TIMEOUT_MS - 1);
      expect(result, "the join stays pending inside the window").toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(result, "a healthy local loop grants no credit for a stalled peer").toBe(false);
      expect(grace.deadline, "the deadline must not move without local lateness").toBe(deadline);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops crediting once the cumulative lateness reaches the budget", () => {
    let clock = 0;
    const grace = createStallTolerantGrace({
      graceMs: GRACEFUL_CANCEL_TIMEOUT_MS,
      now: () => clock,
    });
    const latenessMs = 300;
    const budgetInRounds = Math.floor((3 * GRACEFUL_CANCEL_TIMEOUT_MS) / latenessMs);
    for (let round = 0; round < budgetInRounds; round += 1) {
      const armedAt = clock;
      clock += GRACEFUL_CANCEL_TIMEOUT_MS + latenessMs;
      expect(grace.creditTimer(armedAt, GRACEFUL_CANCEL_TIMEOUT_MS)).toBe(true);
    }
    const deadlineAtBudget = grace.deadline;
    const armedAt = clock;
    clock += GRACEFUL_CANCEL_TIMEOUT_MS + latenessMs;
    // The next round would exceed the budget: no further credit, deadline frozen.
    expect(grace.creditTimer(armedAt, GRACEFUL_CANCEL_TIMEOUT_MS)).toBe(false);
    expect(grace.deadline).toBe(deadlineAtBudget);
  });
});

it.skipIf(process.platform === "win32").each([
  { rootObserved: false, fault: "close" },
  { rootObserved: true, fault: "close" },
  { rootObserved: false, fault: "cancel" },
  { rootObserved: false, fault: "poll" },
])(
  "joins a failed authority close without an unhandled rejection ($fault, root observed=$rootObserved)",
  async ({ rootObserved, fault }) => {
    mockProcessPlatform("darwin");
    let failWrite = false;
    const stub = createWritableRelayChild((_chunk, _encoding, callback) => {
      callback(failWrite ? new Error("synthetic control delivery failed") : undefined);
    });
    const { control, lineage } = stub;
    mocks.spawn.mockReturnValue(stub.child);
    let cleanup: Promise<ProcessExtinctionResult> | undefined;
    const starting = createServiceChildRelayAdapter({
      ...relayDefaults,
      command: "synthetic-child",
      stdinMode: "pipe-open",
      onSpawnCleanup: (promise) => {
        cleanup = promise;
      },
    });
    const { emit } = relayPeer(stub);
    emit({ type: "ready", commandPid: 1234, anchorPid: 1235 });
    const { adapter, ready } = await starting;
    await ready;
    if (rootObserved) {
      emit({ type: "root-result", code: 0, signal: null });
    }
    const failure = new Error("synthetic cleanup observer failed");
    adapter.onError(() => {
      throw failure;
    });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      if (fault === "poll") {
        vi.spyOn(process, "kill").mockReturnValue(true);
        mocks.delay.mockRejectedValueOnce(failure);
        emit({ type: "closing", reason: "cancel" });
        lineage.end();
        stub.emitExit(0);
      }
      if (fault === "cancel") {
        failWrite = true;
        adapter.kill("SIGTERM");
      } else {
        control.destroy();
      }
      await nextTurn();
      await nextTurn();
      expect(unhandled).not.toHaveBeenCalled();
      await expect(Promise.allSettled([cleanup, adapter.waitForExtinction()])).resolves.toEqual([
        { status: "rejected", reason: failure },
        { status: "rejected", reason: failure },
      ]);
      stub.child.stdout?.emit("end");
      stub.child.stderr?.emit("end");
      if (rootObserved) {
        await expect(adapter.wait()).resolves.toEqual({ code: 0, signal: null });
      } else {
        await expect(adapter.wait()).rejects.toBe(failure);
      }
    } finally {
      process.off("unhandledRejection", unhandled);
      adapter.dispose();
      control.destroy();
      lineage.destroy();
      stub.emitExit(0);
    }
  },
);
