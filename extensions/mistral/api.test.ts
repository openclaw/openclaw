import { describe, expect, it } from "vitest";
import type { OpenAICompletionsOptions } from "../../packages/ai/src/provider-options.js";
import { buildOpenAICompletionsParams } from "../../packages/ai/src/transports/openai-completions-params.js";
import { makeCompletionsModel } from "../../packages/ai/src/transports/openai-completions.test-support.js";
import {
  applyMistralModelCompat,
  MISTRAL_MEDIUM_3_5_ID,
  MISTRAL_SMALL_4_ID,
  MISTRAL_SMALL_LATEST_ID,
} from "./api.js";
import { buildMistralProvider } from "./provider-catalog.js";
import { resolveThinkingProfile } from "./provider-policy-api.js";

const transportCompat = {
  supportsStore: false,
  supportsPromptCacheKey: true,
  supportsLongCacheRetention: false,
  maxTokensField: "max_tokens",
} as const;

const emptyContext = { systemPrompt: "system", messages: [], tools: [] };

function mistralRequestParams(
  model: Record<string, unknown>,
  reasoningEffort: OpenAICompletionsOptions["reasoningEffort"],
) {
  return buildOpenAICompletionsParams(
    makeCompletionsModel({
      provider: "mistral",
      baseUrl: "https://api.mistral.ai/v1",
      ...applyMistralModelCompat(model),
    }),
    emptyContext,
    { reasoningEffort, temperature: 0 },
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
        id: "zai-glm-5-3-flash",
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

  it.each(["zai-glm-5-3", "zai-glm-5-3-flash"])("maps %s to low, high or max", (id) => {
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

  it("fills levels a configured reasoningEffortMap leaves out like the thinking-level clamp", () => {
    const normalized = normalizedModel({
      id: "mistral-future-reasoner",
      compat: { reasoningEffortMap: { off: "none", low: "low", high: "high" } },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      reasoningEffortMap: {
        off: "none",
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "high",
        max: "high",
      },
    });
  });

  it("layers a partial configured reasoningEffortMap over bundled efforts", () => {
    const normalized = normalizedModel({
      id: MISTRAL_SMALL_LATEST_ID,
      compat: { reasoningEffortMap: { low: "none" } },
    });
    expect(normalized.compat).toMatchObject({
      reasoningEffortMap: { ...bundledReasoningEffortMap, low: "none" },
    });
  });

  it("prefers a configured reasoningEffortMap over a row thinkingLevelMap", () => {
    const normalized = normalizedModel({
      id: "mistral-future-reasoner",
      reasoning: true,
      thinkingLevelMap: { low: "low", medium: "medium" },
      compat: { reasoningEffortMap: { medium: "high" } },
    });
    expect(normalized.compat).toMatchObject({
      supportsReasoningEffort: true,
      reasoningEffortMap: { low: "low", medium: "high", high: "high" },
    });
  });

  it("derives the effort map from a catalog row thinkingLevelMap", () => {
    const normalized = normalizedModel({
      id: "mistral-future-reasoner",
      reasoning: true,
      thinkingLevelMap: { low: "low", high: "high", max: "max" },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      reasoningEffortMap: {
        minimal: "low",
        low: "low",
        medium: "high",
        high: "high",
        xhigh: "high",
        max: "max",
      },
    });
  });

  it("keeps bundled efforts for levels a configured map leaves out", () => {
    const normalized = normalizedModel({
      id: "zai-glm-5-3-flash",
      reasoning: true,
      thinkingLevelMap: { low: "low", high: "high", max: "max" },
      compat: { supportsReasoningEffort: true },
    });
    expect(normalized.compat).toMatchObject({
      supportsReasoningEffort: true,
      reasoningEffortMap: { off: "low", medium: "high", low: "low", high: "high", max: "max" },
    });
  });

  it("adds the adaptive level to a row that opts into adaptive thinking", () => {
    const normalized = normalizedModel({
      id: "mistral-future-reasoner",
      reasoning: true,
      compat: { adaptiveThinking: true },
      thinkingLevelMap: { off: "none", high: "high" },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      adaptiveThinking: true,
      reasoningEffortMap: {
        off: "none",
        minimal: "high",
        low: "high",
        medium: "high",
        high: "high",
        xhigh: "high",
        max: "high",
        adaptive: "high",
      },
    });
  });

  it("keeps only bundled efforts a published effort list accepts", () => {
    const normalized = normalizedModel({
      id: "mistral-large-4",
      reasoning: true,
      compat: { supportedReasoningEfforts: ["low", "medium", "high"] },
    });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: true,
      supportedReasoningEfforts: ["low", "medium", "high"],
      reasoningEffortMap: {
        minimal: "low",
        low: "low",
        medium: "medium",
        high: "high",
        xhigh: "high",
        max: "high",
      },
    });
  });

  it("sends no effort for a reasoning row without effort metadata", () => {
    const normalized = normalizedModel({ id: "mistral-future-reasoner", reasoning: true });
    expect(normalized.compat).toEqual({
      ...transportCompat,
      supportsReasoningEffort: false,
    });
  });

  it("honors an explicit opt-out over an authored effort map", () => {
    const model = {
      id: "zai-glm-5-3",
      reasoning: true,
      thinkingLevelMap: { high: "high" },
      compat: { supportsReasoningEffort: false, reasoningEffortMap: { high: "high" } },
    };
    expect(normalizedModel(model).compat).toMatchObject({ supportsReasoningEffort: false });
    expect(mistralRequestParams(model, "high")).not.toHaveProperty("reasoning_effort");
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
  it.each(["mistral-5-flash", "mistral-5-0-flash", "mistral-5-nano", "mistral-5-0-nano"])(
    "omits temperature and maps required reasoning for %s",
    (id) => {
      const model = buildMistralProvider().models.find((row) => row.id === id);
      expect(model).toMatchObject({
        reasoning: true,
        input: ["text", "image"],
        contextWindow: 1_048_576,
      });
      for (const [level, effort] of [
        ["off", "low"],
        ["low", "low"],
        ["medium", "high"],
        ["high", "high"],
        ["xhigh", "max"],
        ["max", "max"],
      ] as const) {
        const params = mistralRequestParams({ ...model }, level);
        expect(params).not.toHaveProperty("temperature");
        expect(params.reasoning_effort).toBe(effort);
      }
    },
  );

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

  it("maps a bundled level through its effort map when the row only lists accepted efforts", () => {
    const model = {
      id: MISTRAL_SMALL_LATEST_ID,
      reasoning: true,
      compat: { supportedReasoningEfforts: ["none", "high"] },
    };
    expect(mistralRequestParams(model, "minimal")).toMatchObject({ reasoning_effort: "none" });
    expect(mistralRequestParams(model, "off")).toMatchObject({ reasoning_effort: "none" });
    expect(mistralRequestParams(model, "low")).toMatchObject({ reasoning_effort: "high" });
  });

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

  it("sends a listed effort for a level a configured partial map leaves out", () => {
    const params = mistralRequestParams(
      {
        id: "deepseek-v4-1-flash-1017",
        reasoning: true,
        thinkingLevelMap: { off: "none", low: "low", high: "high", max: "max" },
        compat: { supportsReasoningEffort: true },
      },
      "medium",
    );
    expect(params).toMatchObject({ reasoning_effort: "high" });
  });

  it.each([
    ["custom", { HIGH: "high" }, "high", "high"],
    ["custom", { high: "low", HIGH: "high" }, "high", "low"],
    ["mistral-small-latest", { LOW: "none" }, "low", "none"],
  ] as const)(
    "normalizes configured effort keys for %s",
    (id, reasoningEffortMap, level, expected) => {
      const params = mistralRequestParams(
        { id, reasoning: true, compat: { reasoningEffortMap } },
        level,
      );
      expect(params).toMatchObject({ reasoning_effort: expected });
    },
  );

  it("uses the next listed level up for a gap in an asymmetric map", () => {
    const params = mistralRequestParams(
      {
        id: "mistral-future-reasoner",
        reasoning: true,
        compat: { reasoningEffortMap: { minimal: "low", high: "high" } },
      },
      "medium",
    );
    expect(params).toMatchObject({ reasoning_effort: "high" });
  });

  it("keeps accepted efforts alongside an explicit off mapping", () => {
    const compat = {
      supportedReasoningEfforts: ["none", "low", "medium", "high"],
      reasoningEffortMap: { off: "none" },
    };
    const model = { id: "custom", reasoning: true, compat };
    expect(mistralRequestParams(model, "high")).toMatchObject({ reasoning_effort: "high" });
    expect(mistralRequestParams(model, "off")).toMatchObject({ reasoning_effort: "none" });
    expect(
      resolveThinkingProfile({ provider: "mistral", modelId: model.id, compat })?.levels.map(
        ({ id }) => id,
      ),
    ).toEqual(["off", "low", "medium", "high"]);
  });

  it("does not clamp an enabled request to off when max is available", () => {
    const model = {
      id: "custom",
      reasoning: true,
      compat: {
        reasoningEffortMap: { off: "none", max: "max" },
        thinkingLevels: ["off", "xhigh", "max"],
      },
    };
    expect(mistralRequestParams(model, "xhigh")).toMatchObject({ reasoning_effort: "max" });
    expect(mistralRequestParams(model, "off")).toMatchObject({ reasoning_effort: "none" });
  });

  it("omits enabled levels for a map that lists only off", () => {
    const model = {
      id: "mistral-future-reasoner",
      reasoning: true,
      compat: { reasoningEffortMap: { off: "none" } },
    };
    expect(normalizedModel(model)).toMatchObject({
      thinkingLevelMap: {
        minimal: null,
        low: null,
        medium: null,
        high: null,
        xhigh: null,
        max: null,
      },
    });
    expect(mistralRequestParams(model, "high")).not.toHaveProperty("reasoning_effort");
    expect(mistralRequestParams(model, "off")).toMatchObject({ reasoning_effort: "none" });
  });

  it.each([MISTRAL_SMALL_LATEST_ID, MISTRAL_MEDIUM_3_5_ID, "deepseek-v4-1-flash-1017"])(
    "keeps High available when only Off is mapped on %s",
    (id) => {
      const model = { id, reasoning: true, compat: { reasoningEffortMap: { off: "none" } } };
      expect(mistralRequestParams(model, "off")).toMatchObject({ reasoning_effort: "none" });
      expect(mistralRequestParams(model, "high")).toMatchObject({ reasoning_effort: "high" });
    },
  );

  it("sends a row-level Medium override on GLM 5.4", () => {
    const model = { id: "zai-glm-5-4", reasoning: true, thinkingLevelMap: { medium: "max" } };
    expect(mistralRequestParams(model, "medium")).toMatchObject({ reasoning_effort: "max" });
  });

  it("omits the parameter for a reasoning row without effort metadata", () => {
    expect(
      mistralRequestParams({ id: "mistral-future-reasoner", reasoning: true }, "high"),
    ).not.toHaveProperty("reasoning_effort");
  });

  it("omits the parameter for a model that does not reason", () => {
    expect(
      mistralRequestParams({ id: "codestral-latest", reasoning: false }, "high"),
    ).not.toHaveProperty("reasoning_effort");
  });
});

describe("Mistral thinking controls", () => {
  const context = { provider: "mistral", modelId: "unmapped", agentRuntime: "openclaw" };

  it.each([
    ["zai-glm-5-4", ["low", "high", "max"]],
    ["deepseek-v4-1-flash-1017", ["off", "low", "high", "xhigh", "max"]],
  ] as const)("sends the advertised efforts for %s", (modelId, levels) => {
    const profile = resolveThinkingProfile({ ...context, modelId });
    expect(profile?.defaultLevel).toBe("high");
    expect(profile?.levels.map(({ id }) => id)).toEqual(levels);
    for (const level of levels) {
      expect(mistralRequestParams({ id: modelId, reasoning: true }, level)).toMatchObject({
        reasoning_effort: level === "off" ? "none" : level,
      });
    }
  });

  it.each(["zai-glm-5-3", "zai-glm-5-4", "deepseek-v4-1-flash-1017"])(
    "offers explicitly mapped Medium on %s without exposing fallback levels",
    (modelId) => {
      const compat = {
        reasoningEffortMap: { medium: "max" },
        supportedReasoningEfforts: ["low", "high", "max"],
      };
      const profile = resolveThinkingProfile({ ...context, modelId, compat });
      expect(profile?.levels.map(({ id }) => id)).toEqual(["low", "medium", "high", "max"]);
      expect(
        mistralRequestParams({ id: modelId, reasoning: true, compat }, "medium"),
      ).toMatchObject({
        reasoning_effort: "max",
      });
    },
  );

  it("respects effort restrictions and explicit exclusions on mapped levels", () => {
    const row = {
      ...context,
      modelId: "zai-glm-5-4",
      compat: { reasoningEffortMap: { medium: "max" }, supportedReasoningEfforts: ["high"] },
    };
    expect(resolveThinkingProfile(row)?.levels).toEqual([{ id: "high" }]);
    expect(
      resolveThinkingProfile({
        ...row,
        compat: { reasoningEffortMap: { medium: "max" } },
        thinkingLevelMap: { medium: null },
      })?.levels,
    ).not.toContainEqual({ id: "medium" });
  });

  it("hides effort choices without a usable mapping on the direct route", () => {
    const off = { levels: [{ id: "off" }], defaultLevel: "off" };
    expect(resolveThinkingProfile(context)).toEqual(off);
    expect(
      resolveThinkingProfile({
        ...context,
        modelId: "mistral-large-latest",
        compat: { supportedReasoningEfforts: [] },
      }),
    ).toEqual(off);
    expect(
      resolveThinkingProfile({
        ...context,
        modelId: "custom",
        compat: { reasoningEffortMap: { off: "none" } },
      }),
    ).toEqual(off);
  });

  it("exposes logical levels for accepted native wire values", () => {
    const compat = {
      supportedReasoningEfforts: ["LOW", "HIGH"],
      reasoningEffortMap: { low: "LOW", high: "HIGH" },
    };
    const profile = resolveThinkingProfile({ ...context, modelId: "custom", compat });
    expect(profile?.levels.map(({ id }) => id)).toEqual(["off", "low", "high"]);
    expect(mistralRequestParams({ id: "custom", reasoning: true, compat }, "high")).toMatchObject({
      reasoning_effort: "HIGH",
    });
  });

  it.each([MISTRAL_SMALL_LATEST_ID, MISTRAL_SMALL_4_ID, MISTRAL_MEDIUM_3_5_ID])(
    "keeps %s off by default and adaptive after an effort override",
    (modelId) => {
      const profile = resolveThinkingProfile({
        ...context,
        modelId,
        thinkingLevelMap: { max: null },
        compat: { reasoningEffortMap: { low: "none" } },
      });
      expect(profile?.defaultLevel).toBe("off");
      const levels = profile?.levels.map(({ id }) => id);
      expect(levels).toContain("adaptive");
      expect(levels).not.toContain("max");
    },
  );

  it("omits adaptive when its chat and completion efforts disagree", () => {
    const levels = resolveThinkingProfile({
      ...context,
      modelId: MISTRAL_SMALL_LATEST_ID,
      compat: {
        supportedReasoningEfforts: ["none", "high"],
        reasoningEffortMap: { adaptive: "high", high: "none" },
      },
    })?.levels.map(({ id }) => id);
    expect(levels).not.toContain("adaptive");
    const excluded = resolveThinkingProfile({
      ...context,
      modelId: MISTRAL_SMALL_LATEST_ID,
      thinkingLevelMap: { high: null },
      compat: { reasoningEffortMap: { xhigh: "none" } },
    })?.levels.map(({ id }) => id);
    expect(excluded).not.toContain("adaptive");
  });

  it("matches padded mapped efforts against the accepted list", () => {
    const levels = resolveThinkingProfile({
      ...context,
      modelId: "custom",
      compat: { supportedReasoningEfforts: ["high"], reasoningEffortMap: { high: " high " } },
    })?.levels.map(({ id }) => id);
    expect(levels).toContain("high");
  });

  it("keeps Large 4 controls after a partial effort override", () => {
    expect(
      resolveThinkingProfile({
        ...context,
        modelId: "mistral-large-latest",
        compat: { reasoningEffortMap: { low: "low" } },
      }),
    ).toEqual({ levels: [{ id: "low" }, { id: "medium" }, { id: "high" }], defaultLevel: "high" });
  });

  it("leaves explicit support and other runtimes in control", () => {
    expect(resolveThinkingProfile({ ...context, agentRuntime: "vibe" })).toBeUndefined();
    expect(
      resolveThinkingProfile({ ...context, compat: { supportsReasoningEffort: true } }),
    ).toBeUndefined();
    expect(
      resolveThinkingProfile({ ...context, compat: { reasoningEffortMap: { HIGH: "high" } } }),
    ).toBeUndefined();
  });
});
