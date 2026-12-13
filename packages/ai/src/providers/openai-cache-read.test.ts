// Responses and Chat Completions decide cache-read telemetry the same way for the same wire facts.
import { describe, expect, it } from "vitest";
import { parseOpenAICompletionsUsage } from "../transports/openai-transport-shared.js";
import { makeOpenAIProviderModel } from "./openai-provider.test-support.js";
import { mapResponsesTerminalUsage } from "./openai-responses-terminal-usage.js";

const model = makeOpenAIProviderModel("openai-completions", {
  cost: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 0.5 },
});

type Wire = { prompt?: unknown; read?: unknown; write?: number };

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

function completions({ prompt, read, write }: Wire) {
  return parseOpenAICompletionsUsage(
    {
      ...(prompt === undefined ? {} : { prompt_tokens: prompt }),
      completion_tokens: 20,
      prompt_tokens_details: {
        ...(read === undefined ? {} : { cached_tokens: read }),
        ...(write === undefined ? {} : { cache_write_tokens: write }),
      },
    } as unknown as Parameters<typeof parseOpenAICompletionsUsage>[0],
    model,
  );
}

describe("OpenAI cache-read telemetry", () => {
  it.each<[string, Wire, "available" | "unavailable" | undefined, number]>([
    ["a missing read beside a write", { prompt: 100, write: 60 }, "unavailable", 0],
    ["a negative read beside a write", { prompt: 100, read: -1, write: 60 }, "unavailable", 0],
    ["a non-numeric read", { prompt: 100, read: "30" }, "unavailable", 0],
    ["an explicit zero read beside a write", { prompt: 100, read: 0, write: 60 }, "available", 0],
    ["a valid read and write", { prompt: 100, read: 30, write: 60 }, "available", 30],
    ["a valid read without a prompt count", { read: 30 }, "available", 30],
    ["a valid read beside an invalid prompt count", { prompt: -5, read: 30 }, "available", 30],
    ["a split larger than the prompt", { prompt: 100, read: 90, write: 60 }, undefined, 90],
  ])("treats %s the same on both routes", (_label, wire, state, cacheRead) => {
    for (const usage of [responses(wire), completions(wire)]) {
      expect(usage?.cacheTelemetry?.state).toBe(state);
      expect(usage?.cacheRead).toBe(cacheRead);
      expect(usage?.cacheWrite).toBe(wire.write ?? 0);
    }
  });
});
