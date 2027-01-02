import { describe, expect, it } from "vitest";
import { buildMistralModelDefinition, MISTRAL_DEFAULT_MODEL_ID } from "./model-definitions.js";
import { buildMistralProvider } from "./provider-catalog.js";

describe("mistral model definitions", () => {
  it("uses current OpenClaw pricing for the default model", () => {
    const model = buildMistralModelDefinition();
    expect(model.name).toBe("Mistral Large 4 (latest)");
    expect(model.reasoning).toBe(true);
    expect(model.id).toBe(MISTRAL_DEFAULT_MODEL_ID);
    expect(model.contextWindow).toBe(1_048_576);
    expect(model.maxTokens).toBe(16384);
    expect(model.cost).toEqual({
      input: 0.7,
      output: 2.1,
      cacheRead: 0.07,
      cacheWrite: 0,
    });
  });

  it.each([
    ["mistral-5-flash", ["text", "image"], 0.21, 0.6, 0.025],
    ["mistral-5-0-flash", ["text", "image"], 0.21, 0.6, 0.025],
    ["mistral-5-nano", ["text", "image"], 0.105, 0.3, 0.0125],
    ["mistral-5-0-nano", ["text", "image"], 0.105, 0.3, 0.0125],
    ["zai-glm-5-4", ["text", "image"], 1.4, 4.4, 0.14],
    ["zai-glm-5-3", ["text"], 1.4, 4.4, 0.14],
    ["zai-glm-5", ["text"], 1.4, 4.4, 0.14],
    ["zai-glm-latest", ["text"], 1.4, 4.4, 0.14],
    ["glm-5-latest", ["text"], 1.4, 4.4, 0.14],
    ["glm-5-latest-short", ["text"], 1.4, 4.4, 0.14],
    ["zai-glm-5-3-flash", ["text", "image"], 0.15, 0.5, 0.03],
    ["deepseek-v4-1-flash-1017", ["text", "image"], 0.3, 1.2, 0.007],
  ] as const)(
    "uses Mistral's modalities and rates for %s",
    (id, input, prompt, output, cacheRead) => {
      expect(buildMistralProvider().models.find((model) => model.id === id)).toMatchObject({
        input,
        reasoning: true,
        contextWindow: 1_048_576,
        cost: { input: prompt, output, cacheRead, cacheWrite: 0 },
      });
    },
  );

  it.each([
    ["3b", 0.1, 131_072],
    ["8b", 0.15, 262_144],
    ["14b", 0.2, 262_144],
  ] as const)("includes both Ministral 3 %s IDs", (size, price, contextWindow) => {
    const models = buildMistralProvider().models;
    for (const suffix of ["latest", "2512"]) {
      expect(models.find((model) => model.id === `ministral-${size}-${suffix}`)).toMatchObject({
        input: ["text", "image"],
        reasoning: false,
        contextWindow,
        cost: { input: price, output: price },
      });
    }
  });

  it("prices cached input at ten percent for legacy Mistral, Ministral, Codestral and Devstral", () => {
    for (const model of buildMistralProvider().models) {
      if (/^(ministral|mistral-(large|medium|small)|codestral|devstral)-/.test(model.id)) {
        expect(model.cost.cacheRead).toBeCloseTo(model.cost.input * 0.1, 10);
        expect(model.cost.cacheWrite).toBe(0);
      }
    }
  });
});
