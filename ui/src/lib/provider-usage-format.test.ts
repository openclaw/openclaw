import { describe, expect, it } from "vitest";
import { runsOutText } from "./provider-usage-format.ts";

const HOUR = 3_600_000;
const WEEK = 7 * 24 * HOUR;
const now = Date.parse("2026-12-29T12:00:00");

describe("runsOutText", () => {
  it("waits for a tenth of a long window before forecasting", () => {
    const window = { resetAt: now + WEEK - HOUR, durationMs: WEEK };
    expect(runsOutText({ ...window, usedPercent: 3 }, now, now)).toBeUndefined();
    const later = { usedPercent: 40, resetAt: now + WEEK - 24 * HOUR, durationMs: WEEK };
    expect(runsOutText(later, now, now)).toBe("Thu 12:00 AM");
  });

  it("measures pace from when the reading was taken", () => {
    const updatedAt = now - HOUR;
    const window = { usedPercent: 60, resetAt: updatedAt + 3 * HOUR, durationMs: 5 * HOUR };
    expect(runsOutText(window, updatedAt, now)).toBe("12:20 PM");
    expect(runsOutText(window, updatedAt, now + HOUR)).toBeUndefined();
    expect(runsOutText(window, undefined, now)).toBeUndefined();
  });

  it("shows a date instead of a weekday six or more days out", () => {
    const window = { usedPercent: 75, resetAt: now + 10 * 24 * HOUR, durationMs: 30 * 24 * HOUR };
    expect(runsOutText(window, now, now)).toMatch(/^Jan \d{1,2}\b/);
  });
});
