import { expect, it, vi } from "vitest";
import {
  beginCleanupStep,
  collectAgentCleanupMetrics,
  finishCleanupStep,
} from "./agent-cleanup-metrics.js";

it("bounds age tracking and isolates retired collectors from late completions", () => {
  const step = "openclaw-trajectory-flush";
  expect(beginCleanupStep(step)).toBeUndefined();
  vi.useFakeTimers();
  const a = collectAgentCleanupMetrics();
  const b = collectAgentCleanupMetrics();
  try {
    const read = () => b.read()?.steps.find((item) => item.step === step);
    const tickets = Array.from({ length: 256 }, () => beginCleanupStep(step));
    vi.advanceTimersByTime(1000);
    const extra = beginCleanupStep(step);
    vi.advanceTimersByTime(1000);
    const last = beginCleanupStep(step);
    const newer = beginCleanupStep(step);
    expect(a.read()).toEqual(b.read());
    expect(read()).toMatchObject({ pending: 259, oldestSeconds: 2 });
    a.stop();
    a.stop();
    for (const ticket of tickets.toReversed()) {
      finishCleanupStep(ticket);
    }
    finishCleanupStep(newer);
    expect(read()).toMatchObject({ pending: 2, oldestSeconds: 1 });
    finishCleanupStep(extra);
    expect(read()).toMatchObject({ pending: 1, oldestSeconds: 1 });
    finishCleanupStep(last);
    expect(read()).toMatchObject({ pending: 0, oldestSeconds: 0 });
    const late = beginCleanupStep(step);
    b.stop();
    const next = collectAgentCleanupMetrics();
    try {
      finishCleanupStep(late, "success");
      expect(next.read()?.steps.find((item) => item.step === step)).toMatchObject({
        pending: 0,
        success: 0,
      });
    } finally {
      next.stop();
    }
  } finally {
    a.stop();
    b.stop();
    vi.useRealTimers();
  }
});
