import { expect, it } from "vitest";
import { nextRun, parseCron } from "./cron.js";

function next(expr: string, timeZone: string, after: string): string {
  return new Date(nextRun(parseCron(expr, timeZone), Date.parse(after))).toISOString();
}

it.each([
  [
    "weekday",
    "0 0 * * 1",
    "America/Los_Angeles",
    "2026-03-07T08:00:00Z",
    "2026-03-09T07:00:00.000Z",
  ],
  [
    "weekday range",
    "15 0 * * 1-5",
    "America/Los_Angeles",
    "2026-03-07T08:00:00Z",
    "2026-03-09T07:15:00.000Z",
  ],
  [
    "day of month",
    "0 0 9 * *",
    "America/Los_Angeles",
    "2026-03-08T07:00:00Z",
    "2026-03-09T07:00:00.000Z",
  ],
  [
    "Paris weekday",
    "0 0 * * 1",
    "Europe/Paris",
    "2026-03-28T23:00:00Z",
    "2026-03-29T22:00:00.000Z",
  ],
])(
  "tests the civil day after a spring-forward skip from local midnight (%s)",
  (_name, expr, timeZone, after, expected) => {
    expect(next(expr, timeZone, after)).toBe(expected);
  },
);

it.each([
  ["Australia/Lord_Howe", "2026-04-04T15:10:00Z", "2026-04-04T15:30:00.000Z"],
  ["America/New_York", "2026-11-01T05:59:00Z", "2026-11-01T07:00:00.000Z"],
  ["Antarctica/Troll", "2026-10-25T00:59:00Z", "2026-10-25T03:00:00.000Z"],
])("keeps the first distinct minute after a rollback in %s", (zone, after, expected) => {
  expect(next("* * * * *", zone, after)).toBe(expected);
});

it("skips a spring gap without losing the first valid minute", () => {
  expect(next("15,30,45 2 * * *", "Australia/Lord_Howe", "2026-10-03T14:59:00Z")).toBe(
    "2026-10-03T15:30:00.000Z",
  );
});

it("keeps the next Monday midnight after a fall-back day", () => {
  expect(next("0 0 * * 1", "America/Los_Angeles", "2026-10-31T07:00:00Z")).toBe(
    "2026-11-02T08:00:00.000Z",
  );
});

it("does not step back when the next civil day has no local midnight", () => {
  expect(next("0 1 * * 0", "America/Santiago", "2026-09-05T04:00:00Z")).toBe(
    "2026-09-06T04:00:00.000Z",
  );
  expect(next("0 0 * * 0", "America/Santiago", "2026-09-05T04:00:00Z")).toBe(
    "2026-09-13T03:00:00.000Z",
  );
});
