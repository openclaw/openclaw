import { expect, it } from "vitest";
import {
  temporalSelectionError,
  temporalQuery,
  type TemporalSelection,
} from "./search-date-filters.js";
const selection = (changes: Partial<TemporalSelection> = {}): TemporalSelection => ({
  since: "",
  until: "",
  timeField: "occurred_at",
  ...changes,
});

it.each(["Since", "Until"] as const)(
  "%s accepts only real calendar dates or timestamps with seconds and an explicit time zone",
  (field) => {
    const key = field === "Since" ? "since" : "until";
    for (const value of [
      "2026-12-04",
      "2024-02-29",
      "2026-12-04T12:00:00Z",
      "2026-12-04T07:00:00-05:00",
    ]) {
      expect(temporalSelectionError(selection({ [key]: value }))).toBe("");
    }
    for (const value of [
      "yesterday",
      "2026-02-29",
      "2026-12-04T12:00Z",
      "2026-12-04T12:00:00",
      "2026-10-04T24:30:00Z",
    ]) {
      expect(temporalSelectionError(selection({ [key]: value }))).toBe(
        `Enter a date for ${field} (inclusive), like 2026-12-04. For a date and time, include seconds and a time zone, like 2026-12-04T12:00:00Z.`,
      );
    }
  },
);

it("uses an inclusive Until boundary for calendar dates and timestamp instants", () => {
  expect(temporalSelectionError(selection({ since: "2026-10-05", until: "2026-10-04" }))).toMatch(
    /Since can’t be after Until/,
  );
  expect(
    temporalSelectionError(selection({ since: "2026-10-04T23:59:59Z", until: "2026-10-04" })),
  ).toBe("");
  expect(
    temporalSelectionError(
      selection({ since: "2026-12-04T12:00:00Z", until: "2026-12-04T07:00:00-05:00" }),
    ),
  ).toBe("");
});

it("text search date predicates omit blanks", () => {
  expect(temporalQuery(selection())).toStrictEqual({ timeField: "occurred_at" });
  expect(temporalQuery(selection({ timeField: "due_at", since: "2026-10-04" }))).toStrictEqual({
    timeField: "due_at",
    since: "2026-10-04",
  });
});
