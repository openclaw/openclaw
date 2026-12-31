import { describe, expect, it } from "vitest";
import {
  clearHistoryGuardSummaryTimeouts,
  defersHistoryGuardSummaryRetry,
  exceedsContextWindow,
  historyGuardTimeoutKey,
  historyGuardTimeoutSegment,
  isToolBatchBoundarySafe,
  rememberHistoryGuardSummaryTimeout,
} from "./context-pressure.js";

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
    expect(isToolBatchBoundarySafe({ ...settled, asyncActivity: true })).toBe(false);
    expect(isToolBatchBoundarySafe({ ...settled, approvalPromptSent: true })).toBe(false);
    expect(isToolBatchBoundarySafe({ ...settled, parkedCodeModeRun: true })).toBe(false);
  });
});

describe("history-guard timeout pause", () => {
  it("expires and ignores a later saved-history segment", () => {
    clearHistoryGuardSummaryTimeouts();
    const session = {
      getSessionId: () => "guard",
      getSessionTarget: () => ({ storePath: "/tmp/guard.sqlite", sessionId: "guard" }),
      getBranch: () => [{ type: "message", id: "m1" }],
    };
    const key = historyGuardTimeoutKey(session);
    rememberHistoryGuardSummaryTimeout(key, {
      until: Date.now() + 60_000,
      segment: historyGuardTimeoutSegment(session),
    });
    expect(defersHistoryGuardSummaryRetry(key, "")).toBe(true);
    expect(defersHistoryGuardSummaryRetry(key, "compact-1")).toBe(false);
    rememberHistoryGuardSummaryTimeout(key, {
      until: Date.now() - 1,
      segment: "",
    });
    expect(defersHistoryGuardSummaryRetry(key, "")).toBe(false);
    clearHistoryGuardSummaryTimeouts();
  });
});
