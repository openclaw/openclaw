// Canonical Responses terminal mapping is shared by the package processor and the agent transport.
import { describe, expect, it } from "vitest";
import { mapResponsesTerminalUsage } from "./openai-responses-terminal-usage.js";

describe("mapResponsesTerminalUsage", () => {
  it("keeps totalTokens at the bucket sum when clamping outgrows the reported total", () => {
    // cached_tokens exceeding input_tokens clamps input to 0, so the reported total understates it.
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

  it("keeps reported read counts measured, including an explicit zero", () => {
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
        }),
      ).not.toHaveProperty("cacheTelemetry");
    }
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
