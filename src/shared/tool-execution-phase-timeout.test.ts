import { expect, it, vi } from "vitest";
import {
  enterToolExecutionPhaseTimeout,
  runWithToolExecutionPhaseTimeouts,
} from "./tool-execution-phase-timeout.js";

it("restores the remaining deadline for overlapping phases and isolates other tool calls", async () => {
  vi.useFakeTimers();
  try {
    const update = vi.fn();
    const other = vi.fn();
    let late: Disposable | undefined;
    await runWithToolExecutionPhaseTimeouts("exec-a", update, async () => {
      const preparation = enterToolExecutionPhaseTimeout(120_000, "exec-a");
      vi.advanceTimersByTime(40_000);
      const nested = enterToolExecutionPhaseTimeout(90_000);
      enterToolExecutionPhaseTimeout(999_000, "exec-b")[Symbol.dispose]();
      await runWithToolExecutionPhaseTimeouts("exec-b", other, async () => {
        enterToolExecutionPhaseTimeout(15_000, "exec-b")[Symbol.dispose]();
      });
      nested[Symbol.dispose]();
      preparation[Symbol.dispose]();
      late = enterToolExecutionPhaseTimeout(50_000);
    });
    late?.[Symbol.dispose]();
    expect(update.mock.calls.flat()).toEqual([120_000, 90_000, 80_000, undefined, 50_000]);
    expect(other.mock.calls.flat()).toEqual([15_000, undefined]);
  } finally {
    vi.useRealTimers();
  }
});
