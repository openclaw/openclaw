import { describe, expect, it } from "vitest";
import {
  applyProviderReportedUsageCost,
  calculateCost,
  clampThinkingLevel,
  getSupportedThinkingLevels,
} from "./model-utils.js";
import { makeProviderModel } from "./providers/provider-model.test-support.js";
import type { Model, Usage } from "./types.js";
import { createZeroUsage } from "./utils/usage.js";

function makeModel(
  thinkingLevelMap: Model["thinkingLevelMap"],
  overrides: Partial<Model> = {},
): Model {
  return makeProviderModel("openai-responses", "openai", "test-model", {
    name: "Test Model",
    baseUrl: "https://example.com",
    thinkingLevelMap,
    maxTokens: 4096,
    ...overrides,
  });
}

it.each([0, 0.5])("recalculates cost components while keeping a reported total of %s", (total) => {
  const model = makeModel(undefined, {
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0, unpriced: ["cacheWrite"] },
  });
  const usage: Usage = createZeroUsage();
  usage.input = 1000;
  usage.cacheWrite = 3;
  expect(calculateCost(model, usage).status).toBe("partial");
  usage.cacheWrite = 0;
  expect(calculateCost(model, usage)).toMatchObject({ total: 0.001 });
  expect(usage.cost.status).toBeUndefined();
  usage.cacheWrite = 3;
  calculateCost(model, usage);
  applyProviderReportedUsageCost(usage, total);
  usage.input = 2000;
  usage.output = 10;
  usage.cacheRead = 800;
  expect(calculateCost(model, usage)).toEqual({
    input: 0.002,
    output: 0.00002,
    cacheRead: 0.0004,
    cacheWrite: 0,
    total,
    totalOrigin: "provider-billed",
  });
  expect(usage.cost.status).toBeUndefined();
});

describe("clampThinkingLevel", () => {
  it("honors a mapped logical Max opt-out on the transport alias", () => {
    const model = makeModel(
      { max: null },
      {
        api: "openclaw-openai-responses-transport",
        compat: {
          supportedReasoningEfforts: ["ProviderLow", "ProviderHigh"],
          reasoningEffortMap: { high: "ProviderLow", MAX: "ProviderHigh" },
        },
      },
    );

    expect(getSupportedThinkingLevels(model)).not.toContain("max");
  });

  it.each(["anthropic-messages"] as const)("does not apply OpenAI compat levels to %s", (api) => {
    const model = makeModel(undefined, {
      api,
      compat: { supportedReasoningEfforts: ["max"] },
    });
    expect(clampThinkingLevel(model, "max")).toBe("high");
  });

  it.each([
    { api: "openclaw-openai-completions-transport", compat: { supportsReasoningEffort: false } },
  ])(
    "does not expose mapped extended levels when scalar effort is disabled: $api $compat",
    ({ api, compat }) => {
      const model = makeModel({ xhigh: "xhigh", max: "max" }, { api, compat });

      expect(getSupportedThinkingLevels(model)).toEqual([
        "off",
        "minimal",
        "low",
        "medium",
        "high",
      ]);
      expect(clampThinkingLevel(model, "xhigh")).toBe("high");
      expect(clampThinkingLevel(model, "max")).toBe("high");
    },
  );

  it("downgrades explicit extended-level opt-outs", () => {
    expect(clampThinkingLevel(makeModel({ xhigh: null, max: "max" }), "xhigh")).toBe("high");
  });

  it("honors canonical Fable capabilities when catalog reasoning is stale", () => {
    const model = makeModel(undefined, {
      id: "company-fable",
      api: "anthropic-messages",
      provider: "microsoft-foundry",
      reasoning: false,
      params: { canonicalModelId: "claude-fable-5" },
    });

    expect(getSupportedThinkingLevels(model)).toContain("max");
    expect(clampThinkingLevel(model, "max")).toBe("max");
  });

  it("preserves Claude thinking levels and mandatory adaptive contract on the transport alias", () => {
    const api = "openclaw-anthropic-messages-transport";
    const opus = makeModel(undefined, { id: "claude-opus-4-6", api, provider: "anthropic" });
    expect(getSupportedThinkingLevels(opus)).toContain("max");
    expect(clampThinkingLevel(opus, "max")).toBe("max");
    expect(clampThinkingLevel(opus, "xhigh")).toBe("high");

    const optedOut = makeModel({ max: null }, { ...opus, thinkingLevelMap: { max: null } });
    expect(getSupportedThinkingLevels(optedOut)).not.toContain("max");

    const nonClaude = makeModel(undefined, { api, compat: { supportedReasoningEfforts: ["max"] } });
    expect(clampThinkingLevel(nonClaude, "max")).toBe("high");

    const mandatory = makeModel(undefined, {
      ...opus,
      reasoning: false,
      params: {
        claudeCapabilities: {
          adaptiveThinking: true,
          disabledThinking: false,
          xhighEffort: true,
          maxEffort: true,
        },
      },
    });
    expect(getSupportedThinkingLevels(mandatory)).toEqual(expect.arrayContaining(["xhigh", "max"]));
    expect(clampThinkingLevel(mandatory, "xhigh")).toBe("xhigh");
    expect(clampThinkingLevel(mandatory, "max")).toBe("max");
  });
});
