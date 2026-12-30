import { describe, expect, it } from "vitest";
import {
  applyResponsesCacheWritePricing,
  mapResponsesTerminalUsage,
} from "./openai-responses-terminal-usage.js";

describe("mapResponsesTerminalUsage", () => {
  it("keeps totalTokens at the bucket sum when clamping outgrows the reported total", () => {
    expect(
      mapResponsesTerminalUsage({
        input_tokens: 2,
        output_tokens: 5,
        total_tokens: 7,
        input_tokens_details: { cached_tokens: 4 },
      }),
    ).toEqual({
      input: 0,
      output: 5,
      cacheRead: 4,
      cacheWrite: 0,
      contextUsage: { state: "unavailable" },
      totalTokens: 9,
    });
  });

  it.each([
    ["absent details", undefined],
    ["null details", null],
    ["missing cached_tokens", {}],
    ["null cached_tokens", { cached_tokens: null }],
    ["negative cached_tokens", { cached_tokens: -1 }],
    ["a write without a read count", { cache_write_tokens: 6_000 }],
  ] as const)("marks cache telemetry unavailable for %s", (_label, details) => {
    expect(
      mapResponsesTerminalUsage({
        input_tokens: 6_050,
        output_tokens: 20,
        ...(details === undefined ? {} : { input_tokens_details: details }),
      })?.cacheTelemetry,
    ).toEqual({ state: "unavailable" });
  });

  it("marks reported read counts available, including an explicit zero", () => {
    for (const details of [
      { cached_tokens: 0 },
      { cached_tokens: 0, cache_write_tokens: 6_000 },
      { cached_tokens: 6_000, cache_write_tokens: 300 },
    ]) {
      expect(
        mapResponsesTerminalUsage({
          input_tokens: 6_350,
          output_tokens: 20,
          input_tokens_details: details,
        })?.cacheTelemetry,
      ).toEqual({ state: "available" });
    }
    // Context totals stay unavailable without output or total counts; the read stays measured.
    expect(
      mapResponsesTerminalUsage({
        input_tokens: 6_050,
        input_tokens_details: { cached_tokens: 6_000 },
      }),
    ).toMatchObject({
      cacheRead: 6_000,
      cacheTelemetry: { state: "available" },
      contextUsage: { state: "unavailable" },
    });
  });

  it("keeps the billed buckets of a split larger than the prompt without measuring reuse", () => {
    const usage = mapResponsesTerminalUsage({
      input_tokens: 100,
      output_tokens: 20,
      total_tokens: 120,
      input_tokens_details: { cached_tokens: 6_000, cache_write_tokens: 300 },
    });
    expect(usage).toMatchObject({
      input: 0,
      cacheRead: 6_000,
      cacheWrite: 300,
      totalTokens: 6_320,
      contextUsage: { state: "unavailable" },
    });
    expect(usage).not.toHaveProperty("cacheTelemetry");
  });

  it("keeps the priced buckets of a write without a read count", () => {
    expect(
      mapResponsesTerminalUsage({
        input_tokens: 6_050,
        output_tokens: 20,
        input_tokens_details: { cache_write_tokens: 6_000 },
      }),
    ).toMatchObject({ input: 50, output: 20, cacheRead: 0, cacheWrite: 6_000, totalTokens: 6_070 });
  });

  it("rejects an output-absent context snapshot whose total is below its input", () => {
    expect(mapResponsesTerminalUsage({ input_tokens: 30, total_tokens: 29 })?.contextUsage).toEqual(
      {
        state: "unavailable",
      },
    );
  });

  it("accepts an output-absent context snapshot whose total covers its input", () => {
    expect(mapResponsesTerminalUsage({ input_tokens: 30, total_tokens: 30 })?.contextUsage).toEqual(
      { state: "available", promptTokens: 30, totalTokens: 30 },
    );
  });
});

describe("applyResponsesCacheWritePricing", () => {
  it.each([
    [{ ttl_12h_tokens: 4000 }, "30m", 0.02],
    [{ ttl_30m_tokens: null, ttl_12h_tokens: 4000 }, "30m", 0.02],
    [{ ttl_30m_tokens: 4000 }, "12h", 0.01],
    [{ ttl_30m_tokens: 4000, ttl_12h_tokens: null }, "12h", 0.01],
    [{}, "12h", 0.02],
    [{ ttl_30m_tokens: null, ttl_12h_tokens: null }, "12h", 0.02],
    [{ ttl_12h_tokens: 1000 }, "30m", 0.01],
    [{ ttl_12h_tokens: 4000, ttl_30m_tokens: -1 }, "30m", 0.01],
    [{ ttl_30m_tokens: 4000, ttl_12h_tokens: Number.NaN }, "12h", 0.02],
  ] as const)(
    "prices coherent single-bucket details and keeps fallback %#",
    (details, ttl, want) => {
      const usage = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 4000,
        totalTokens: 4000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0.01, total: 0.01 },
      };
      applyResponsesCacheWritePricing(
        usage,
        { input_tokens_details: { cache_write_tokens: 4000, cache_write_tokens_details: details } },
        ttl,
      );
      expect(usage.cost.cacheWrite).toBeCloseTo(want, 12);
      expect(usage.cost.total).toBeCloseTo(want, 12);
    },
  );
});
