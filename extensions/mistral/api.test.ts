import { describe, expect, it } from "vitest";
import { buildOpenAICompletionsParams } from "../../packages/ai/src/transports/openai-completions-params.js";
import { makeCompletionsModel } from "../../packages/ai/src/transports/openai-completions.test-support.js";
import {
  applyMistralModelCompat,
  MISTRAL_MEDIUM_3_5_ID,
  MISTRAL_SMALL_4_ID,
  MISTRAL_SMALL_LATEST_ID,
} from "./api.js";

const transportCompat = {
  supportsStore: false,
  supportsPromptCacheKey: true,
  supportsLongCacheRetention: false,
  maxTokensField: "max_tokens",
} as const;

const emptyContext = { systemPrompt: "system", messages: [], tools: [] };

function mistralRequestParams(model: Record<string, unknown>, reasoningEffort: string) {
  return buildOpenAICompletionsParams(
    makeCompletionsModel({
      provider: "mistral",
      baseUrl: "https://api.mistral.ai/v1",
      ...applyMistralModelCompat(model),
    }),
    emptyContext,
    { reasoningEffort, reasoning: true } as never,
  );
}

const bundledReasoningEffortMap = {
  off: "none",
  minimal: "none",
  low: "high",
  medium: "high",
  high: "high",
  xhigh: "high",
  adaptive: "high",
  max: "high",
} as const;

describe("applyMistralModelCompat", () => {
  it("applies the Mistral request-shape compat flags", () => {
    expect(applyMistralModelCompat({})).toEqual({
      compat: { ...transportCompat, supportsReasoningEffort: false },
    });
  });

  it.each([MISTRAL_SMALL_LATEST_ID, MISTRAL_SMALL_4_ID, MISTRAL_MEDIUM_3_5_ID])(
    "applies reasoning compat and overrides unsafe flags for %s",
    (id) => {
      const normalized = applyMistralModelCompat({
        id,
        compat: {
          supportsStore: true,
          supportsReasoningEffort: false,
          maxTokensField: "max_completion_tokens" as const,
        },
      });
      expect(normalized.compat).toEqual({
        ...transportCompat,
        supportsReasoningEffort: true,
        reasoningEffortMap: bundledReasoningEffortMap,
      });
    },
  );

  it("sends reasoning_effort for a hosted reasoning row with no authored compat", () => {
    const normalized = applyMistralModelCompat({ id: "zai-glm-5-3", reasoning: true });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      reasoningEffortMap: bundledReasoningEffortMap,
    });
  });

  it("keeps a configured supportsReasoningEffort opt-in", () => {
    const normalized = applyMistralModelCompat({
      id: "mistral-large-latest",
      compat: {
        supportsStore: true,
        supportsReasoningEffort: true,
        maxTokensField: "max_completion_tokens" as const,
      },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
    });
  });

  it("maps a reasoning row with no authored compat onto the effort map", () => {
    const normalized = applyMistralModelCompat({
      id: "mistral-large-latest",
      reasoning: true,
      compat: { supportsStore: true, maxTokensField: "max_completion_tokens" as const },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      reasoningEffortMap: bundledReasoningEffortMap,
    });
  });

  it("keeps a configured reasoningEffortMap", () => {
    const reasoningEffortMap = { off: "none", high: "high" };
    const normalized = applyMistralModelCompat({
      id: "mistral-large-latest",
      compat: { reasoningEffortMap },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      reasoningEffortMap,
    });
  });

  it("derives the effort map from a catalog row thinkingLevelMap", () => {
    const normalized = applyMistralModelCompat({
      id: "zai-glm-5-4",
      reasoning: true,
      thinkingLevelMap: { low: "low", high: "high", max: "max" },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      reasoningEffortMap: { low: "low", high: "high", max: "max" },
    });
  });

  it("adds the adaptive level to a row that opts into adaptive thinking", () => {
    const normalized = applyMistralModelCompat({
      id: "mistral-small-latest",
      reasoning: true,
      compat: { adaptiveThinking: true },
      thinkingLevelMap: { off: "none", high: "high" },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      adaptiveThinking: true,
      reasoningEffortMap: { off: "none", high: "high", adaptive: "high" },
    });
  });

  it("leaves a published effort list to the transport clamp", () => {
    const normalized = applyMistralModelCompat({
      id: "mistral-large-4",
      reasoning: true,
      compat: { supportedReasoningEfforts: ["low", "medium", "high"] },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
    });
  });

  it("returns the same object when the compat patch is already present", () => {
    const model = {
      compat: {
        ...transportCompat,
        supportsReasoningEffort: true,
        reasoningEffortMap: { ...bundledReasoningEffortMap },
      },
      reasoning: true,
    };
    expect(applyMistralModelCompat(model)).toBe(model);
  });
});

describe("mistral reasoning_effort request shape", () => {
  it("sends the mapped effort for a hosted reasoning row", () => {
    expect(mistralRequestParams({ id: "zai-glm-5-3", reasoning: true }, "high")).toMatchObject({
      model: "zai-glm-5-3",
      reasoning_effort: "high",
    });
  });

  it("sends none when thinking is off", () => {
    expect(mistralRequestParams({ id: "zai-glm-5-3", reasoning: true }, "off")).toMatchObject({
      reasoning_effort: "none",
    });
  });

  it("omits the parameter for a model that does not reason", () => {
    expect(mistralRequestParams({ id: "codestral-latest" }, "high")).not.toHaveProperty(
      "reasoning_effort",
    );
  });
});
