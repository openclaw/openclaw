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
  it.each([
    ["0 9 1 * ?", "2027-01-01T09:00Z", "2026-12-01T09:00Z"],
    ["30 0 9 ? * MON", "2026-12-28T09:00:30Z", "2026-12-21T09:00:30Z"],
    ["0 9 27 * MON", "2026-12-27T09:00Z", "2026-12-21T09:00Z"],
  ] as const)("respects day-of-month and weekday constraints in %s", (expr, next, previous) => {
    expectOccurrences({ kind: "cron", expr, tz: "UTC" }, "2026-12-24T12:00Z", next, previous);
  });

  it.each([
    ["0 9 * 2 ?", "UTC", "2030-02-01T09:00Z", "2029-02-28T09:00Z"],
    ["0 9 1,31 APR ?", "UTC", "2030-04-01T09:00Z", "2029-04-01T09:00Z"],
    ["0 9 31 APR,DEC ?", "UTC", "2029-12-31T09:00Z", "2028-12-31T09:00Z"],
    ["0 0 9 * 2 ? 2028", "Asia/Tokyo", undefined, "2028-02-29T00:00Z"],
    ["0 0 29 2 ?", "UTC", "2032-02-29T00:00Z", "2028-02-29T00:00Z"],
    ["59 59 23 29 FEB ? 2024,2029", "America/New_York", undefined, "2024-03-01T04:59:59Z"],
  ] as const)("finds valid slots across short months for %s in %s", (expr, tz, next, previous) => {
    expectOccurrences({ kind: "cron", expr, tz }, "2029-06-01T00:00Z", next, previous);
  });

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
