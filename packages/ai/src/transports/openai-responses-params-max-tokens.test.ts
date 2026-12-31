import type { Context, Model } from "@openclaw/llm-core";
import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import { describe, expect, it } from "vitest";
import { applyCommonResponsesParams } from "../providers/openai-responses-shared.js";
import { makeProviderModel } from "../providers/provider-model.test-support.js";
import { buildOpenAIResponsesParams } from "./openai-responses-params-internal.js";

const context = { messages: [{ role: "user", content: "hello", timestamp: 0 }] } satisfies Context;
const model = makeProviderModel("openai-responses", "custom", "custom-model", {
  name: "Custom Model",
  baseUrl: "https://proxy.example.com/v1",
  reasoning: false,
  maxTokens: 128,
});

function responsesModel(overrides: Partial<Model>): Model {
  return { ...model, ...overrides };
}

describe("Responses output capacity", () => {
  const unknownCapacities = [undefined, 0, -10, Number.NaN, -Infinity, Infinity];

  it.each([
    { requested: 256, capacity: 128, expected: 128 },
    { requested: 64, capacity: 128, expected: 64 },
    { requested: 1, capacity: 128, expected: 16 },
    { requested: 360, capacity: 128, expected: 128 },
    ...unknownCapacities.map((capacity) => ({
      requested: 360,
      capacity,
      expected: 360,
    })),
  ])(
    "bounds $requested tokens by capacity $capacity in both request owners",
    ({ requested, capacity, expected }) => {
      const selected = responsesModel({ maxTokens: capacity });
      expect(
        buildOpenAIResponsesParams(selected, context, { maxTokens: requested }).max_output_tokens,
      ).toBe(expected);
      const simple = {} as ResponseCreateParamsStreaming;
      applyCommonResponsesParams(simple, selected, context, { maxTokens: requested });
      expect(simple.max_output_tokens).toBe(expected);
    },
  );

  it.each([
    { capacity: 128, expected: 128 },
    { capacity: 8, expected: 8 },
    ...unknownCapacities.map((capacity) => ({ capacity, expected: undefined })),
  ])("uses only a valid managed default for capacity $capacity", ({ capacity, expected }) => {
    const selected = responsesModel({ maxTokens: capacity });
    for (const maxTokens of [undefined, 0]) {
      expect(buildOpenAIResponsesParams(selected, context, { maxTokens }).max_output_tokens).toBe(
        expected,
      );
    }
  });

  it("reads a stateful model ceiling once when resolving the managed default", () => {
    let reads = 0;
    const selected = responsesModel({});
    Object.defineProperty(selected, "maxTokens", {
      configurable: true,
      enumerable: true,
      get: () => (reads++ === 0 ? 8 : Number.NaN),
    });
    expect(buildOpenAIResponsesParams(selected, context, {}).max_output_tokens).toBe(8);
    expect(reads).toBe(1);
  });

  it.each([undefined, 0])(
    "uses the OpenAI minimum for an unset budget with a small default (%s)",
    (maxTokens) => {
      const selected = responsesModel({
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        maxTokens: 8,
      });
      expect(buildOpenAIResponsesParams(selected, context, { maxTokens }).max_output_tokens).toBe(
        16,
      );
    },
  );
});
