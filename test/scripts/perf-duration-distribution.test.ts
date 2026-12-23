import { describe, expect, it } from "vitest";
import { summarizeBenchmarkDistribution } from "../../scripts/lib/perf-duration-distribution.ts";

describe("summarizeBenchmarkDistribution", () => {
  it.each([
    { samples: [8], expected: { median: 8, p95: 8, min: 8, max: 8 } },
    { samples: [9, 1, 5], expected: { median: 5, p95: 9, min: 1, max: 9 } },
    { samples: [10, 2, 8, 4], expected: { median: 6, p95: 10, min: 2, max: 10 } },
    {
      samples: Array.from({ length: 20 }, (_, i) => 20 - i),
      expected: { median: 10.5, p95: 19, min: 1, max: 20 },
    },
    {
      samples: [],
      expected: { median: Number.NaN, p95: undefined, min: undefined, max: undefined },
    },
  ])("summarizes $samples without reordering them", ({ samples, expected }) => {
    const original = [...samples];
    expect(summarizeBenchmarkDistribution(samples)).toEqual(expected);
    expect(samples).toEqual(original);
  });
});
