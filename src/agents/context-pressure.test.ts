import { describe, expect, it } from "vitest";
import { exceedsContextWindow, isToolBatchBoundarySafe } from "./context-pressure.js";

const WINDOW = 272_000;

describe("exceedsContextWindow", () => {
  it("treats unknown or invalid sizes as fitting", () => {
    expect(exceedsContextWindow(undefined, WINDOW)).toBe(false);
    expect(exceedsContextWindow(WINDOW + 1, undefined)).toBe(false);
    expect(exceedsContextWindow(Number.NaN, WINDOW)).toBe(false);
    expect(exceedsContextWindow(WINDOW + 1, 0)).toBe(false);
    expect(exceedsContextWindow(WINDOW, WINDOW)).toBe(false);
    expect(exceedsContextWindow(WINDOW + 1, WINDOW)).toBe(true);
  });
});

describe("isToolBatchBoundarySafe", () => {
  const settled = {
    pendingToolCalls: 0,
    itemLifecycle: { startedCount: 2, completedCount: 2, activeCount: 0 },
    asyncActivity: false,
    parkedCodeModeRun: false,
    approvalPromptSent: false,
  };
  it("accepts only a fully settled batch", () => {
    expect(isToolBatchBoundarySafe(settled)).toBe(true);
    expect(isToolBatchBoundarySafe({ ...settled, pendingToolCalls: 1 })).toBe(false);
    expect(
      isToolBatchBoundarySafe({
        ...settled,
        itemLifecycle: { startedCount: 2, completedCount: 1, activeCount: 1 },
      }),
    ).toBe(false);
    // A background exec reports into this attempt.
    expect(isToolBatchBoundarySafe({ ...settled, asyncActivity: true })).toBe(false);
    expect(isToolBatchBoundarySafe({ ...settled, approvalPromptSent: true })).toBe(false);
    // A parked Code Mode `wait` is bound to this session; compaction may rotate it.
    expect(isToolBatchBoundarySafe({ ...settled, parkedCodeModeRun: true })).toBe(false);
  });
});
