import { Cron } from "croner";
import { describe, expect, it, vi } from "vitest";
import { computeNextRunAtMs, computePreviousRunAtMs } from "./schedule.js";
import type { CronSchedule } from "./types.js";

function expectOccurrences(schedule: CronSchedule, now: string, next?: string, previous?: string) {
  const nowMs = Date.parse(now);
  expect(computeNextRunAtMs(schedule, nowMs)).toBe(next ? Date.parse(next) : undefined);
  expect(computePreviousRunAtMs(schedule, nowMs)).toBe(previous ? Date.parse(previous) : undefined);
}

describe("cron schedule", () => {
  describe("daylight-saving transitions", () => {
    it.each([
      ["15,30,45 2 * * *", "2026-10-02T15:20:00Z", "2026-10-02T15:45:00Z"],
      ["15,30,45 2 * * *", "2026-10-03T15:29:59.999Z", "2026-10-03T15:30:00Z"],
      ["15,35,45 2 * * *", "2026-10-03T15:20:00Z", "2026-10-03T15:35:00Z"],
      ["30 15,30,45 2 * * *", "2026-10-03T15:20:00Z", "2026-10-03T15:30:30Z"],
      ["15,30,45 2 * * *", "2026-10-03T15:30:00Z", "2026-10-03T15:45:00Z"],
      ["15,30,45 2 * * *", "2026-10-03T15:30:00.001Z", "2026-10-03T15:45:00Z"],
      ["15,30,45 1 * * *", "2026-04-04T15:05:00Z", "2026-04-05T14:45:00Z"],
    ])("selects the first Lord Howe occurrence of %s strictly after %s", (expr, now, next) => {
      const schedule = { kind: "cron", expr, tz: "Australia/Lord_Howe" } as const;
      expect(computeNextRunAtMs(schedule, Date.parse(now))).toBe(Date.parse(next));
    });

    it.each([
      [
        "Lord Howe repeated half-hour skips duplicate per-second occurrences",
        "Australia/Lord_Howe",
        "* * * * * *",
        ["2026-04-04T15:10:00.000Z", "2026-04-04T15:30:00.000Z", "2026-04-04T14:59:59.000Z"],
      ],
      [
        "New York preserves the final valid second before a spring-forward gap",
        "America/New_York",
        "59 59 1,2 * * *",
        ["2027-03-14T07:05:00.000Z", "2027-03-15T05:59:59.000Z", "2027-03-14T06:59:59.000Z"],
      ],
      [
        "Oslo skips a nonexistent spring-forward reminder",
        "Europe/Oslo",
        "30 2 * * *",
        ["2026-03-29T00:45:00.000Z", "2026-03-30T00:30:00.000Z", "2026-03-28T01:30:00.000Z"],
      ],
    ] as const)("%s", (_label, tz, expr, [now, next, previous]) => {
      expectOccurrences({ kind: "cron", expr, tz }, now, next, previous);
    });

    it.each([
      [
        "skips nonexistent future occurrences but preserves historical timezone rules",
        "30 2 * 3 SUN#2",
        "2026-01-01T00:00:00.000Z",
        "2006-03-12T07:30:00.000Z",
      ],
      [
        "never spills a nonexistent year-limited reminder into another year",
        "0 30 2 14 3 * 2027",
        "2026-07-01T00:00:00.000Z",
        undefined,
      ],
      [
        "recovers the first occurrence of a year-limited reminder during its repeated hour",
        "0 30 1 1 11 * 2026",
        "2026-11-01T06:15:00.000Z",
        "2026-11-01T05:30:00.000Z",
      ],
    ] as const)("%s", (_name, expr, now, previous) => {
      expectOccurrences({ kind: "cron", expr, tz: "America/New_York" }, now, undefined, previous);
    });

    it.each([
      ["next-second", "2027-03-14T06:45:00.000Z", 1],
      ["tomorrow", "2027-03-13T23:45:00.000Z", 2],
    ] as const)("%s retry rejects a real spring-forward gap", (_, now, forcedPastCalls) => {
      const spy = vi.spyOn(Cron.prototype, "nextRun");
      for (let count = 0; count < forcedPastCalls; count += 1) {
        spy.mockImplementationOnce(() => new Date("2027-03-13T07:30:00.000Z"));
      }
      try {
        expect(
          computeNextRunAtMs(
            { kind: "cron", expr: "30 2 * * *", tz: "America/New_York" },
            Date.parse(now),
          ),
        ).toBe(Date.parse("2027-03-15T06:30:00.000Z"));
      } finally {
        spy.mockRestore();
      }
    });
  });

  it("throws a clear error when cron expr is missing at runtime", () => {
    const nowMs = Date.parse("2025-12-13T00:00:00.000Z");
    const malformed = { kind: "cron" } as unknown as { kind: "cron"; expr: string; tz?: string };
    expect(() => computeNextRunAtMs(malformed, nowMs)).toThrow(
      "invalid cron schedule: expr is required",
    );
  });

  describe("day-of-month beyond a crossed month's length", () => {
    it.each([
      [
        "leap-day anniversary keeps its previous occurrence",
        "0 0 29 2 *",
        "2028-06-01T00:00:00.000Z",
        "2032-02-29T00:00:00.000Z",
        "2028-02-29T00:00:00.000Z",
      ],
      [
        "impossible February 31 never matches",
        "0 0 31 2 *",
        "2028-03-02T00:00:00.000Z",
        undefined,
        undefined,
      ],
    ] as const)("%s", (_label, expr, now, next, previous) => {
      expectOccurrences({ kind: "cron", expr, tz: "UTC" }, now, next, previous);
    });

    it("keeps a pre-1970 previous occurrence", () => {
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "0 0 29 2 *", tz: "UTC" },
          Date.parse("1968-06-01T00:00:00.000Z"),
        ),
      ).toBe(Date.parse("1968-02-29T00:00:00.000Z"));
    });

    it("advances on a fractional reference instead of looping", () => {
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "0 0 29 2 *", tz: "UTC" },
          Date.parse("2028-02-29T00:00:00.000Z") + 0.5,
        ),
      ).toBe(Date.parse("2028-02-29T00:00:00.000Z"));
    });

    it("widens the probe when the first run lands after the reference", () => {
      expect(
        computePreviousRunAtMs(
          { kind: "cron", expr: "0 0 29 2 *", tz: "UTC" },
          Date.parse("2026-11-10T00:00:00.000Z"),
        ),
      ).toBe(Date.parse("2024-02-29T00:00:00.000Z"));
    });

    it("bounds fallback work for dense wildcard matches", () => {
      const spy = vi.spyOn(Cron.prototype, "nextRun");
      try {
        expect(
          computePreviousRunAtMs(
            { kind: "cron", expr: "* * * 29 2 *", tz: "UTC" },
            Date.parse("2028-06-01T00:00:00.000Z"),
          ),
        ).toBe(Date.parse("2028-02-29T23:59:59.000Z"));
      } finally {
        const calls = spy.mock.calls.length;
        spy.mockRestore();
        expect(calls).toBeLessThanOrEqual(64);
      }
    });
  });

  const maxDateMs = 8_640_000_000_000_000n;
  it.each([
    ...[
      { everyMs: Number(maxDateMs) + 1 },
      { everyMs: 1, anchorMs: Number(maxDateMs) + 1 },
      { everyMs: 0.5, anchorMs: 0 },
      { everyMs: 1, anchorMs: -1 },
    ].map((fields) => ({ fields, nowMs: 0, expected: undefined })),
    ...[1n, maxDateMs - 8n, maxDateMs - 4n, maxDateMs - 2n, maxDateMs].flatMap((anchor) =>
      [1n, 2n, 3n, 5n].flatMap((interval) =>
        [-1n, 0n, 1n].map((offset) => {
          const cursor = anchor + offset;
          const next = [anchor, anchor + interval, anchor + 2n * interval].find(
            (candidate) => candidate > cursor && candidate <= maxDateMs,
          );
          return {
            fields: { everyMs: Number(interval), anchorMs: Number(anchor) },
            nowMs: Number(cursor),
            expected: next === undefined ? undefined : Number(next),
          };
        }),
      ),
    ),
  ])(
    "keeps interval occurrences Date-valid: $fields after $nowMs",
    ({ fields, nowMs, expected }) => {
      expect(computeNextRunAtMs({ kind: "every", ...fields }, nowMs)).toBe(expected);
    },
  );

  it("returns undefined instead of throwing for an invalid NaN cursor", () => {
    expect(computeNextRunAtMs({ kind: "every", everyMs: 60_000 }, Number.NaN)).toBeUndefined();
    expectOccurrences({ kind: "cron", expr: "0 * * * *", tz: "UTC" }, "invalid");
  });

  it("advances to next day when job completes within same second it fired (#17821)", () => {
    const noonMs = Date.parse("2026-02-08T12:00:00.000Z");
    expect(computeNextRunAtMs({ kind: "cron", expr: "0 0 12 * * *", tz: "UTC" }, noonMs + 21)).toBe(
      noonMs + 86_400_000,
    );
  });
  it("never reports a time-due run for event stream schedules", () => {
    expect(computeNextRunAtMs({ kind: "stream", command: ["node", "events.mjs"] }, 0)).toBe(
      undefined,
    );
  });
});
