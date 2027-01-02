import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionControllerWatchdog } from "./session-controller.watchdog.js";

const quietMs = 15 * 60_000;
const hourMs = 60 * 60_000;
const owners: ReturnType<typeof createSessionControllerWatchdog>[] = [];
let monotonicOffset = 0;

function setup() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  vi.setSystemTime(hourMs * 2);
  monotonicOffset = 0;
  vi.spyOn(performance, "now").mockImplementation(() => Date.now() + monotonicOffset);
  const stop = vi.fn<Parameters<typeof createSessionControllerWatchdog>[0]["requestStop"]>(
    () => "settled",
  );
  const isCurrent = vi.fn(() => true);
  const watchdog = createSessionControllerWatchdog({
    startedAtMs: Date.now(),
    isCurrent,
    readPhase: () => "active",
    requestStop: stop,
    expireCleanup: () => "settled",
  });
  owners.push(watchdog);
  watchdog.start();
  const attempt = watchdog.attachAttempt({ assertCurrent() {} });
  return { watchdog, attempt, stop, isCurrent };
}

function suspendBoth(ms: number) {
  vi.setSystemTime(Date.now() + ms);
}

function stepWall(ms: number) {
  monotonicOffset -= ms;
  vi.setSystemTime(Date.now() + ms);
}

afterEach(() => {
  for (const owner of owners.splice(0)) {
    owner.close();
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("quiet tools across watchdog scheduling gaps", () => {
  it.each([hourMs, -hourMs])(
    "keeps the deadline usable before the first tick after a wall step of %i",
    (step) => {
      const { watchdog, attempt } = setup();
      attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
      stepWall(step);
      expect(watchdog.decide().action).toBe("observe");
      expect(watchdog.snapshot().tools[0]?.deadlineAtMs).toBeGreaterThan(Date.now());
    },
  );

  it.each([quietMs - 1_000, quietMs + 5_000])(
    "does not count a %i ms suspension as awake tool silence",
    async (gap) => {
      const { watchdog, attempt, stop } = setup();
      attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
      suspendBoth(gap);
      expect(watchdog.decide().action).toBe("observe");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(stop).not.toHaveBeenCalled();
    },
  );

  it("still stops a genuinely quiet tool after the allowance of awake callbacks", async () => {
    const { attempt, stop } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    await vi.advanceTimersByTimeAsync(quietMs - 1_000);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(stop).toHaveBeenCalledOnce();
    expect(stop.mock.calls[0]?.[0]).toMatchObject({ reason: "semantic_stall" });
  });

  it("keeps progress arriving just after wake for a full new quiet window", async () => {
    const { attempt, stop } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    suspendBoth(hourMs);
    expect(attempt.progressTool("tool", ["probe"])).toBe(true);
    await vi.advanceTimersByTimeAsync(quietMs - 1_000);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("projects the quiet-tool allowance after a backwards wall step", async () => {
    const { watchdog, attempt, stop } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    stepWall(-hourMs);
    await vi.advanceTimersByTimeAsync(quietMs + 1_000);
    expect(watchdog.snapshot().tools[0]?.deadlineAtMs).toBeLessThanOrEqual(Date.now());
    expect(stop).not.toHaveBeenCalled();
  });

  it("keeps separate progress for two tools through a gap", async () => {
    const { watchdog, attempt, stop } = setup();
    attempt.beginTool({ toolName: "first", toolCallId: "one" });
    const second = attempt.beginTool({ toolName: "second", toolCallId: "two" });
    await vi.advanceTimersByTimeAsync(quietMs / 2);
    expect(attempt.progressTool("two", ["second"])).toBe(true);
    suspendBoth(hourMs - 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(quietMs / 2);
    expect(stop).not.toHaveBeenCalled();
    second();
    expect(watchdog.decide().action).toBe("stop");
  });

  it("preserves an explicit execution deadline through callback starvation", () => {
    const { watchdog, attempt } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    attempt.setExecutionDeadline(Date.now() + 2_000);
    suspendBoth(20_000);
    expect(watchdog.decide()).toMatchObject({ action: "stop", reason: "execution_deadline" });
  });

  it("preserves an explicit tool deadline across the same gap", () => {
    const { watchdog, attempt } = setup();
    const deadlineAtMs = Date.now() + hourMs * 2;
    attempt.beginTool({ toolName: "probe", toolCallId: "tool", deadlineAtMs });
    suspendBoth(hourMs);
    expect(watchdog.snapshot().tools[0]).toMatchObject({
      explicitDeadlineAtMs: deadlineAtMs,
      deadlineAtMs: deadlineAtMs + quietMs,
    });
    expect(watchdog.decide().action).toBe("observe");
  });
});

describe("classified suspension gaps", () => {
  it.each(
    [1, 1_000, 2_000, 5_000].flatMap((remaining) =>
      (["getter", "timer"] as const).map((position) => ({ remaining, position })),
    ),
  )("retains $remaining ms at the first resumed $position", async ({ remaining, position }) => {
    const { watchdog, attempt, stop } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    await vi.advanceTimersByTimeAsync(quietMs - remaining);
    if (position === "getter") {
      suspendBoth(hourMs);
    } else {
      suspendBoth(hourMs - 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(watchdog.decide().action).toBe("observe");
    expect(stop).not.toHaveBeenCalled();
  });

  it("keeps the remaining quiet time when the date moves back during a check", async () => {
    const { watchdog, attempt, stop, isCurrent } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    await vi.advanceTimersByTimeAsync(quietMs - 20_000);
    isCurrent.mockImplementationOnce(() => {
      stepWall(-30_000);
      return true;
    });
    expect((await watchdog.tick()).action).toBe("observe");
    expect(stop).not.toHaveBeenCalled();
    expect(watchdog.snapshot().tools[0]!.deadlineAtMs - Date.now()).toBe(20_000);
  });

  it("does not spend the quiet window twice after restoring the date", async () => {
    const { watchdog, attempt, stop } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    await vi.advanceTimersByTimeAsync(quietMs - 20_000);
    stepWall(-30_000);
    expect(watchdog.snapshot().tools[0]!.deadlineAtMs - Date.now()).toBe(20_000);
    stepWall(30_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(watchdog.snapshot().tools[0]!.deadlineAtMs - Date.now()).toBe(19_000);
    expect(stop).not.toHaveBeenCalled();
  });

  it("charges 59 seconds of elapsed time across a simultaneous date step", () => {
    const { watchdog, attempt } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    stepWall(hourMs);
    suspendBoth(59_000);
    expect(watchdog.snapshot().tools[0]!.deadlineAtMs - Date.now()).toBe(quietMs - 59_000);
  });

  it("charges a short pause even though the owners could not run", () => {
    const { watchdog, attempt } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    suspendBoth(59_000);
    expect(watchdog.snapshot().tools[0]?.deadlineAtMs).toBe(hourMs * 2 + quietMs);
  });

  it.each([6_000, 59_000, 60_000, 61_000])(
    "accounts repeated %i ms callback delays",
    async (gapMs) => {
      const { attempt, stop } = setup();
      attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
      const count = gapMs > 60_000 ? 20 : Math.ceil(quietMs / gapMs);
      for (let i = 0; i < count; i += 1) {
        suspendBoth(gapMs - 1_000);
        await vi.advanceTimersByTimeAsync(1_000);
      }
      expect(stop).toHaveBeenCalledTimes(gapMs > 60_000 ? 0 : 1);
    },
  );

  it("keeps the remaining awake window through two suspensions", async () => {
    const { watchdog, attempt, stop } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    await vi.advanceTimersByTimeAsync(quietMs - 2_000);
    for (let i = 0; i < 2; i += 1) {
      suspendBoth(hourMs - 1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(watchdog.decide().action).toBe("observe");
    }
    await vi.advanceTimersByTimeAsync(1_999);
    expect(stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("does not retract time charged by a read before a later long timer gap", () => {
    const { watchdog, attempt } = setup();
    attempt.beginTool({ toolName: "probe", toolCallId: "tool" });
    suspendBoth(59_000);
    const first = quietMs - (watchdog.snapshot().tools[0]!.deadlineAtMs - Date.now());
    suspendBoth(2_000);
    const second = quietMs - (watchdog.snapshot().tools[0]!.deadlineAtMs - Date.now());
    expect([first, second]).toEqual([59_000, 61_000]);
  });

  it.each([19, 79, 195, 2027])(
    "agrees with an independent busy-slot bag for seed %i",
    async (seed) => {
      const { watchdog, attempt } = setup();
      let random = seed;
      let chargedTotal = 0;
      let elapsedTotal = 0;
      let previous = 0;
      const next = () => (random = (Math.imul(random, 1_664_525) + 1_013_904_223) >>> 0);
      const busy = [1, 6, 59, 60];
      for (let trace = 0; trace < 16; trace += 1) {
        const close = attempt.beginTool({ toolName: "probe", toolCallId: String(trace) });
        const slots: number[] = [];
        let elapsedTrace = 0;
        let hasSuspension = false;
        for (let step = 0; step < 8; step += 1) {
          const asleep = trace % 2 === 1 && next() % 3 === 0;
          const seconds = asleep ? (next() % 2 === 0 ? 61 : 3_600) : busy[next() % busy.length]!;
          if (asleep) {
            hasSuspension = true;
          } else {
            slots.push(...Array.from({ length: seconds }, () => 1));
          }
          if (next() % 3 === 0) {
            stepWall(next() % 2 === 0 ? hourMs : -hourMs);
          }
          suspendBoth(seconds * 1_000 - 1_000);
          await vi.advanceTimersByTimeAsync(1_000);
          elapsedTrace += seconds * 1_000;
          const age = quietMs - (watchdog.snapshot().tools[0]!.deadlineAtMs - Date.now());
          const observed = chargedTotal + age;
          expect(age).toBe(slots.length * 1_000);
          expect(observed).toBeGreaterThanOrEqual(previous);
          expect(observed).toBeLessThanOrEqual(elapsedTotal + elapsedTrace);
          if (!hasSuspension) {
            expect(age).toBe(elapsedTrace);
          }
          previous = observed;
        }
        chargedTotal += slots.length * 1_000;
        elapsedTotal += elapsedTrace;
        close(true);
      }
    },
  );
});
