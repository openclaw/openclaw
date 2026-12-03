import { describe, expect, it } from "vitest";
import { formatRelativeDuration } from "./rate-limit-time.js";

describe("formatRelativeDuration", () => {
  it("keeps sub-minute wait times in seconds", () => {
    expect(formatRelativeDuration(45_000)).toBe("45 seconds");
  });

  it("uses the singular for a one-second wait", () => {
    expect(formatRelativeDuration(1_000)).toBe("1 second");
  });

  it("rounds a minute just past the boundary down to one minute", () => {
    expect(formatRelativeDuration(60_500)).toBe("1 minute");
  });

  it("reports an hour for a reset 60 minutes and 5 seconds away", () => {
    expect(formatRelativeDuration(60 * 60_000 + 5_000)).toBe("1 hour");
  });

  it("reports a day for a reset 24 hours and 1 second away", () => {
    expect(formatRelativeDuration(24 * 3_600_000 + 1_000)).toBe("1 day");
  });

  it("carries 23 hours 59 minutes into one day", () => {
    expect(formatRelativeDuration(23 * 3_600_000 + 59 * 60_000)).toBe("1 day");
  });

  it("rounds to the nearest unit in the middle of a range", () => {
    expect(formatRelativeDuration(90 * 60_000)).toBe("2 hours");
    expect(formatRelativeDuration(20 * 60_000)).toBe("20 minutes");
  });

  it("keeps an hour and a half below the half-hour boundary at one hour", () => {
    expect(formatRelativeDuration(60 * 60_000 + 29 * 60_000 + 30_000)).toBe("1 hour");
    expect(formatRelativeDuration(60 * 60_000 + 30 * 60_000 + 1_000)).toBe("2 hours");
  });

  it("does not compound rounding from minutes into hours", () => {
    expect(formatRelativeDuration(23 * 60 * 60_000 + 29 * 60_000)).toBe("23 hours");
  });

  it("keeps a day and a half below the half-day boundary at one day", () => {
    expect(formatRelativeDuration(35 * 60 * 60_000 + 30 * 60_000)).toBe("1 day");
    expect(formatRelativeDuration(36 * 60 * 60_000 + 30 * 60_000)).toBe("2 days");
  });
});
