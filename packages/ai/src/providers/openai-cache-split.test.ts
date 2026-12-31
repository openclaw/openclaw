// Responses and Chat Completions decide the cache split the same way for the same wire facts.
import { describe, expect, it } from "vitest";
import { parseOpenAICompletionsUsage } from "../transports/openai-transport-shared.js";
import type { Usage } from "../types.js";
import { makeOpenAIProviderModel } from "./openai-provider.test-support.js";
import {
  applyResponsesCacheWritePricing,
  mapResponsesTerminalUsage,
} from "./openai-responses-terminal-usage.js";

const prices = { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 0.5 };
const model = makeOpenAIProviderModel("openai-completions", { cost: prices });

type Wire = { prompt?: unknown; read?: unknown; write?: unknown };

function responses({ prompt, read, write }: Wire) {
  return mapResponsesTerminalUsage({
    ...(prompt === undefined ? {} : { input_tokens: prompt }),
    output_tokens: 20,
    input_tokens_details: {
      ...(read === undefined ? {} : { cached_tokens: read }),
      ...(write === undefined ? {} : { cache_write_tokens: write }),
    },
  } as unknown as Parameters<typeof mapResponsesTerminalUsage>[0]);
}

function completions({ prompt, read, write }: Wire, writeField = "cache_write_tokens") {
  return parseOpenAICompletionsUsage(
    {
      ...(prompt === undefined ? {} : { prompt_tokens: prompt }),
      completion_tokens: 20,
      ...(typeof prompt === "number" ? { total_tokens: prompt + 20 } : {}),
      prompt_tokens_details: {
        ...(read === undefined ? {} : { cached_tokens: read }),
        ...(write === undefined ? {} : { [writeField]: write }),
      },
    } as unknown as Parameters<typeof parseOpenAICompletionsUsage>[0],
    model,
  );
}

function mappedResponses(wire: Wire) {
  const usage = responses(wire);
  if (!usage) {
    throw new Error("Responses usage was not mapped");
  }
  return usage;
}

const expectNumericBuckets = (
  usage: Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite" | "totalTokens"> | undefined,
) => {
  for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const) {
    expect(Number.isFinite(usage?.[key]) && typeof usage?.[key] === "number").toBe(true);
    expect(usage?.[key]).toBeGreaterThanOrEqual(0);
  }
};

describe("OpenAI cache split", () => {
  it.each<[string, Wire, "available" | "unavailable" | undefined, number, number]>([
    ["a missing read beside a write", { prompt: 100, write: 60 }, "unavailable", 0, 60],
    ["a negative read beside a write", { prompt: 100, read: -1, write: 60 }, "unavailable", 0, 60],
    ["a non-numeric read", { prompt: 100, read: "30" }, "unavailable", 0, 0],
    [
      "an explicit zero read beside a write",
      { prompt: 100, read: 0, write: 60 },
      "available",
      0,
      60,
    ],
    ["a valid read and write", { prompt: 100, read: 30, write: 60 }, "available", 30, 60],
    ["a valid read without a prompt count", { read: 30 }, "available", 30, 0],
    ["a valid read beside an invalid prompt count", { prompt: -5, read: 30 }, "available", 30, 0],
    ["a split larger than the prompt", { prompt: 100, read: 90, write: 60 }, undefined, 90, 60],
    [
      "a string write beside a valid read",
      { prompt: 6050, read: 6000, write: "0" },
      "available",
      6000,
      0,
    ],
    ["a non-numeric write", { prompt: 6050, read: 6000, write: "6000" }, "available", 6000, 0],
    ["a negative write", { prompt: 6050, read: 6000, write: -5 }, "available", 6000, 0],
    [
      "a non-finite write",
      { prompt: 6050, read: 6000, write: Number.POSITIVE_INFINITY },
      "available",
      6000,
      0,
    ],
    ["a NaN write", { prompt: 6050, read: 6000, write: Number.NaN }, "available", 6000, 0],
    ["a null write", { prompt: 6050, read: 6000, write: null }, "available", 6000, 0],
  ])("treats %s the same on both routes", (_label, wire, state, cacheRead, cacheWrite) => {
    for (const usage of [responses(wire), completions(wire)]) {
      expect(usage?.cacheTelemetry?.state).toBe(state);
      expect(usage?.cacheRead).toBe(cacheRead);
      expect(usage?.cacheWrite).toBe(cacheWrite);
      expectNumericBuckets(usage);
    }
  });

  it("keeps a valid read as the measured split when the write is a string", () => {
    const wire = { prompt: 6050, read: 6000, write: "0" };
    const expected = {
      input: 50,
      cacheRead: 6000,
      cacheWrite: 0,
      totalTokens: 6070,
      cacheTelemetry: { state: "available" },
      contextUsage: { state: "available", promptTokens: 6050, totalTokens: 6070 },
    };
    expect(responses(wire)).toMatchObject(expected);
    const chat = completions(wire);
    expect(chat).toMatchObject(expected);
    expect(chat.cost).toMatchObject({
      input: (50 * prices.input) / 1e6,
      cacheRead: (6000 * prices.cacheRead) / 1e6,
      cacheWrite: 0,
    });
    expect(typeof chat.cost.total).toBe("number");
    expect(chat.cost.total).toBeCloseTo((50 * 1 + 20 * 2 + 6000 * 0.25) / 1e6, 12);
  });

  it.each(["cache_write_tokens", "cache_creation_input_tokens"])(
    "prices a valid %s write and keeps billed totals",
    (field) => {
      const chat = completions({ prompt: 6050, read: 0, write: 6000 }, field);
      expect(chat).toMatchObject({ input: 50, cacheRead: 0, cacheWrite: 6000, totalTokens: 6070 });
      expect(chat.cost.cacheWrite).toBeCloseTo((6000 * prices.cacheWrite) / 1e6, 12);
      expect(chat.cost.total).toBeCloseTo((50 + 40 + 3000) / 1e6, 12);
    },
  );

  it("prices Responses writes from the sanitized count", () => {
    const usage = {
      ...mappedResponses({ prompt: 6050, read: 0, write: 6000 }),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0.003, total: 0.003 },
    };
    applyResponsesCacheWritePricing(usage, {
      input_tokens_details: { cache_write_tokens: 6000 },
    });
    expect(usage.cacheWrite).toBe(6000);
    expect(usage.cost.cacheWrite).toBeCloseTo(0.003, 12);
    const invalid = {
      ...mappedResponses({ prompt: 6050, read: 6000, write: "0" }),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    applyResponsesCacheWritePricing(invalid, {
      input_tokens_details: { cache_write_tokens: "0" as unknown as number },
    });
    expect(invalid.cost).toMatchObject({ cacheWrite: 0, total: 0 });
  });
});
