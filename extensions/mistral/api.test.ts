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

function normalizedModel(model: Record<string, unknown>) {
  return applyMistralModelCompat(model) as Record<string, unknown> & { compat?: unknown };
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
      const normalized = normalizedModel({
        id,
        compat: {
          supportsStore: true,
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

  it("preserves an explicit effort opt-out on a newly bundled hosted model", () => {
    expect(
      applyMistralModelCompat({
        id: "zai-glm-5-4",
        compat: { supportsReasoningEffort: false },
      }).compat,
    ).toEqual({ ...transportCompat, supportsReasoningEffort: false });
  });

  it.each(["mistral-large-latest", "mistral-large-4", "mistral-large-4-0"])(
    "maps %s only to supported Large 4 reasoning efforts",
    (id) => {
      expect(applyMistralModelCompat({ id })).toEqual({
        id,
        compat: {
          ...transportCompat,
          supportsReasoningEffort: true,
          reasoningEffortMap: {
            off: "low",
            minimal: "low",
            low: "low",
            medium: "medium",
            high: "high",
            xhigh: "high",
            max: "high",
          },
        },
      });
    },
  );

  it.each(["zai-glm-5-3", "zai-glm-5-3-flash", "zai-glm-5-4"])(
    "maps %s to low, high or max",
    (id) => {
      expect(applyMistralModelCompat({ id })).toMatchObject({
        compat: {
          supportsReasoningEffort: true,
          reasoningEffortMap: {
            off: "low",
            minimal: "low",
            low: "low",
            medium: "high",
            high: "high",
            xhigh: "max",
            max: "max",
          },
        },
      });
    },
  );

  it("maps DeepSeek Flash to the efforts accepted by Mistral", () => {
    expect(applyMistralModelCompat({ id: "deepseek-v4-1-flash-1017" })).toMatchObject({
      compat: {
        supportsReasoningEffort: true,
        reasoningEffortMap: {
          off: "none",
          minimal: "low",
          low: "low",
          medium: "high",
          high: "high",
          xhigh: "xhigh",
          max: "max",
        },
      },
    });
  });

  it("keeps a configured supportsReasoningEffort opt-in", () => {
    const normalized = normalizedModel({
      id: "mistral-large-2512",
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

  it("keeps a configured reasoningEffortMap", () => {
    const reasoningEffortMap = { off: "none", high: "high" };
    const normalized = normalizedModel({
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
    const normalized = normalizedModel({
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
    const normalized = normalizedModel({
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
    const normalized = normalizedModel({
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

  // No effort list is known, so the transport sends the selected level unchanged and
  // omits `off` instead of guessing a value this model may reject.
  it("lets a hosted reasoning row send the selected level when no effort list is known", () => {
    const normalized = normalizedModel({ id: "mistral-future-reasoner", reasoning: true });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
    });
  });

  it("honors an explicit opt-out on a hosted row", () => {
    const normalized = normalizedModel({
      id: "zai-glm-5-3",
      reasoning: true,
      compat: { supportsReasoningEffort: false },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: false,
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
  it("sends the mapped effort for a bundled reasoning row", () => {
    expect(
      mistralRequestParams({ id: MISTRAL_SMALL_LATEST_ID, reasoning: true }, "high"),
    ).toMatchObject({
      model: MISTRAL_SMALL_LATEST_ID,
      reasoning_effort: "high",
    });
  });

  it("sends none when thinking is off on a bundled row that accepts none", () => {
    expect(
      mistralRequestParams({ id: MISTRAL_SMALL_LATEST_ID, reasoning: true }, "off"),
    ).toMatchObject({
      reasoning_effort: "none",
    });
  });

  it("sends the clamped effort for a hosted row that publishes its accepted efforts", () => {
    const params = mistralRequestParams(
      {
        id: "mistral-large-4",
        reasoning: true,
        compat: { supportedReasoningEfforts: ["low", "medium", "high"] },
      },
      "high",
    );
    expect(params).toMatchObject({ model: "mistral-large-4", reasoning_effort: "high" });
  });

  // Large 4 rejects `none` with HTTP 400, so off must omit the parameter entirely.
  it("omits the parameter for off on a hosted row that does not accept none", () => {
    const params = mistralRequestParams(
      {
        id: "mistral-large-4",
        reasoning: true,
        compat: { supportedReasoningEfforts: ["low", "medium", "high"] },
      },
      "off",
    );
    expect(params).not.toHaveProperty("reasoning_effort");
  });

  it("sends the selected level for a hosted row with no published effort metadata", () => {
    expect(mistralRequestParams({ id: "mistral-future-reasoner", reasoning: true }, "high")).toMatchObject({
      reasoning_effort: "high",
    });
  });

  it("omits the parameter for off on a hosted row with no published effort metadata", () => {
    expect(mistralRequestParams({ id: "mistral-future-reasoner", reasoning: true }, "off")).not.toHaveProperty(
      "reasoning_effort",
    );
  });

  it("omits the parameter for a model that does not reason", () => {
    expect(mistralRequestParams({ id: "codestral-latest" }, "high")).not.toHaveProperty(
      "reasoning_effort",
    );
  });
});
