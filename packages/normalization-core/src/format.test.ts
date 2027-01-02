import { describe, expect, it } from "vitest";
import { bucketRelativeTimeMs, formatByteSize, formatCompactTokenCount } from "./format.js";

describe("bucketRelativeTimeMs", () => {
  it.each([
    [59_499, { value: 59, unit: "second" }],
    [89_500, { value: 1, unit: "minute" }],
    [5_369_500, { value: 1, unit: "hour" }],
    [2.49 * 86_400_000, { value: 2, unit: "day" }],
  ] as const)("buckets %sms directly from elapsed milliseconds", (durationMs, expected) => {
    expect(bucketRelativeTimeMs(durationMs)).toEqual(expected);
  });
});

describe("formatByteSize", () => {
  const legacy = { style: "legacy-binary", maxUnit: "giga", separator: " " } as const;
  const iec = { style: "iec", maxUnit: "tera", separator: " " } as const;
  it.each([
    [5 * 1024 * 1024, { ...legacy, maxUnit: "kilo", fractionDigits: 1 }, "5120.0 KB"],
    [1_048_575, { ...iec, maxUnit: "kilo", fractionDigits: 0 }, "1024 KiB"],
    [1_048_575, { ...iec, fractionDigits: 1 }, "1.0 MiB"],
    [1_073_741_823, { ...iec, fractionDigits: 0 }, "1 GiB"],
    [1_073_741_823, { ...legacy, fractionDigits: 0, floorUnits: ["mega"] }, "1023 MB"],
  ] as const)("formats %s bytes", (bytes, options, expected) => {
    expect(formatByteSize(bytes, options)).toBe(expected);
  });

  it("supports caller-owned dynamic precision and rounding", () => {
    expect(
      formatByteSize(Math.floor(99.6 * 1024 * 1024), {
        ...legacy,
        fractionDigits: (_value, unit) => (unit === "giga" ? 1 : unit === "byte" ? null : 0),
        floorUnits: ["kilo", "mega"],
      }),
    ).toBe("99 MB");
  });
});

describe("formatCompactTokenCount", () => {
  it.each([
    [999_500, { thousandsPrecision: 1 }, "999.5k"],
    [999_950, { thousandsPrecision: 1 }, "1.0m"],
    [999_949_999, { maxUnit: "billion", millionsSuffix: "M" }, "999.9M"],
    [999_950_000, { maxUnit: "billion" }, "1.0B"],
    [999_999_999, { maxUnit: "billion", trimTrailingZero: true }, "1B"],
    [1_000_000_000, { maxUnit: "billion", millionsSuffix: "M", trimTrailingZero: true }, "1B"],
    [999_999_999, { maxUnit: "million", millionsSuffix: "M" }, "1000.0M"],
  ] as const)("rounds %s within the selected units (%j)", (tokens, options, expected) => {
    expect(formatCompactTokenCount(tokens, options)).toBe(expected);
  });
});
