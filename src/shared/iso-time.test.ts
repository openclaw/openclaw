import { describe, expect, it } from "vitest";
import {
  hasValidIsoCalendarComponents,
  isOffsetlessIsoDateTime,
  normalizeUtcIso,
  parseIsoCalendarTimeMs,
} from "./iso-time.js";

describe("hasValidIsoCalendarComponents", () => {
  it.each([
    "2026-07-05",
    "2028-02-29T12:30Z",
    "2028-02-29T12:30:45.123456+01:30",
    "2028-02-29T24:00:00Z",
    "2028-02-29T24:00:00.0000Z",
    "+275760-09-13T00:00:00.000Z",
    "-271821-04-20T00:00:00.000Z",
    "+275760-09-13T01:00:00+01:00",
    "-271821-04-19T23:00:00-01:00",
    "-271821-04-19T24:00:00Z",
    "+275760-09-13T00:00:00.001Z",
  ])("accepts valid calendar components in %s", (value) => {
    expect(hasValidIsoCalendarComponents(value)).toBe(true);
  });

  it.each([
    "2026-02-29",
    "2026-11-31T00:00:00Z",
    "2026-00-10T00:00:00Z",
    "2026-07-05T24:00:00.001Z",
    "2026-07-05T24:00:00.0001Z",
    "2026-07-05T12:60:00Z",
    "2026-07-05T12:00:60Z",
    "2026-7-05",
    "-000000-01-01",
    "275760-09-13T00:00:00.000Z",
  ])("rejects invalid calendar components or shape in %s", (value) => {
    expect(hasValidIsoCalendarComponents(value)).toBe(false);
  });
});

describe("ISO offset handling", () => {
  it.each([
    ["2026-07-05", "2026-07-05T00:00:00Z"],
    ["0099-07-05t12:30:45.123456", "0099-07-05t12:30:45.123456Z"],
    ["2026-02-29", "2026-02-29T00:00:00Z"],
    ["2026-07-05T12:30z", null],
    ["2026-07-05T12:30+01:30", null],
    ["2026-07-05T12:30-0430", null],
    ["-000000-01-01", null],
  ] as const)("classifies and normalizes %s", (input, utc) => {
    expect(isOffsetlessIsoDateTime(input)).toBe(utc !== null);
    expect(normalizeUtcIso(input)).toBe(utc ?? input);
  });

  it.each([
    ["+275760-09-13T01:00:00+01:00", 8_640_000_000_000_000 + 3_600_000],
    ["-271821-04-19T23:00:00-01:00", -8_640_000_000_000_000 - 3_600_000],
  ] as const)("retains the wall time before applying the offset in %s", (input, wallTimeMs) => {
    expect(parseIsoCalendarTimeMs(input)).toBe(wallTimeMs);
  });
});
