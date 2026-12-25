import { expect, it } from "vitest";
import { i18n } from "../../i18n/index.ts";
import { captureI18nStateForTesting } from "../../i18n/lib/translate.test-support.ts";
import { buildPeakErrorHours, usageThroughputStats } from "./metrics.ts";

it("formats the five highest nonzero server error rates", () => {
  expect(
    buildPeakErrorHours(Array(8).fill(100), [2, 4, 6, 8, 10, 12, 14, 16]).map(({ value, sub }) => ({
      value,
      sub,
    })),
  ).toEqual(
    [16, 14, 12, 10, 8].map((errors) => ({
      value: `${errors.toFixed(2)}%`,
      sub: `${errors} errors · 100 msgs`,
    })),
  );
  expect(buildPeakErrorHours([10, 0], [0, 1])).toEqual([]);
});

it("keeps throughput empty when the selected day has no timing", () => {
  const latency = {
    count: 1,
    avgMs: 60_000,
    p95Ms: 60_000,
    minMs: 60_000,
    maxMs: 60_000,
    timedMs: 60_000,
    timedTokens: 1_000,
    timedCost: 0.1,
  };
  expect(usageThroughputStats({ latency }, ["2026-05-14"])).toEqual({});
});

it("shows hourly rates and message counts in the display language", async () => {
  const restore = captureI18nStateForTesting();
  try {
    await i18n.setLocale("de");
    const [peak] = buildPeakErrorHours([10000], [1250]);
    if (!peak) {
      throw new Error("Expected a peak error hour");
    }
    expect(peak.value).toBe("12,50\u00a0%");
    expect(peak.sub).toContain("1.250");
    expect(peak.sub).toContain("10.000");
  } finally {
    await restore();
  }
});
