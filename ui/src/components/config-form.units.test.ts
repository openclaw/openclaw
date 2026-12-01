import { describe, expect, it } from "vitest";
import { formatConfigUnitPreview } from "./config-form.units.ts";

describe("formatConfigUnitPreview", () => {
  it.each([
    [1500, "ms", "ms → 1.5 sec"],
    [250, "ms", "ms"],
    [7200, "seconds", "sec → 2 hr"],
    [30, "seconds", "sec"],
    [1440, "minutes", "min → 1 day"],
    [48, "hours", "hr → 2 days"],
    [30, "days", "days"],
    [5 * 1024 * 1024, "bytes", "byte → 5 MB"],
    [undefined, "ms", "ms"],
    [0, "minutes", "min"],
  ] as const)("formats %s %s as %s", (value, unit, expected) => {
    expect(formatConfigUnitPreview(value, unit)).toBe(expected);
  });
});
