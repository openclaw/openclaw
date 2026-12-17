import { describe, expect, it } from "vitest";
import {
  isOpenRouterDeepSeekV4ModelId,
  normalizeOpenRouterApiModelId,
  stripOpenRouterRoutingSuffixes,
} from "./models.js";
import { resolveThinkingProfile } from "./provider-policy-api.js";

describe("isOpenRouterDeepSeekV4ModelId", () => {
  it("matches namespaced DeepSeek V4 refs", () => {
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/deepseek/deepseek-v4-flash")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/deepseek/deepseek-v4-pro")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("deepseek/deepseek-v4-flash")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/anthropic/claude-sonnet-4-6")).toBe(false);
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/deepseek-v4-flash")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/deepseek-v4-pro")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/~deepseek/deepseek-v4-pro")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("deepseek-v4-pro")).toBe(false);
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/deepseek-v4-pro:free")).toBe(false);
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/openrouter/deepseek/deepseek-v4-pro")).toBe(
      false,
    );
    expect(isOpenRouterDeepSeekV4ModelId(null)).toBe(false);
  });

  it("matches DeepSeek V4 point releases and their dated snapshots", () => {
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/deepseek/deepseek-v4.1-flash")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("deepseek/deepseek-v4.1-flash-1017")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("deepseek/deepseek-v4.1-flash:nitro")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("deepseek/deepseek-v4.2-pro")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("deepseek/deepseek-v4-flash-vision-exp")).toBe(false);
    expect(isOpenRouterDeepSeekV4ModelId("deepseek/deepseek-v4.1-flash-vision-exp")).toBe(false);
    expect(isOpenRouterDeepSeekV4ModelId("deepseek/deepseek-v41-flash")).toBe(false);
  });
});

it.each([
  ["openrouter/deepseek-v4-flash:nitro", "deepseek/deepseek-v4-flash:nitro"],
  ["openrouter/deepseek-v4-pro:floor:exacto", "deepseek/deepseek-v4-pro:floor:exacto"],
  ["openrouter/deepseek-v4-pro:free:nitro", "openrouter/deepseek-v4-pro:free:nitro"],
  ["openrouter/auto", "openrouter/auto"],
  ["openrouter/deepseek/deepseek-v4-flash:free", "deepseek/deepseek-v4-flash:free"],
  ["deepseek-v4-flash", "deepseek-v4-flash"],
])("normalizes only known short routing aliases for %s", (modelId, expected) => {
  expect(normalizeOpenRouterApiModelId(modelId)).toBe(expected);
});

it("strips only routing suffixes, keeping catalog variants", () => {
  expect(stripOpenRouterRoutingSuffixes("x-ai/grok-4:nitro:online")).toBe("x-ai/grok-4");
  expect(stripOpenRouterRoutingSuffixes("x-ai/grok-4:free:nitro")).toBe("x-ai/grok-4:free");
  expect(stripOpenRouterRoutingSuffixes("x-ai/grok-4:thinking")).toBe("x-ai/grok-4:thinking");
});

it.each([
  "openrouter/deepseek/deepseek-v4-pro",
  "openrouter/deepseek-v4-pro:floor:exacto",
  "openrouter/deepseek-v4-flash:nitro",
])(
  "exposes DeepSeek V4 thinking levels through the lightweight policy artifact for %s",
  (modelId) => {
    const profile = resolveThinkingProfile({
      provider: "openrouter",
      modelId,
    });
    expect(profile?.levels.map((level) => level.id)).toEqual([
      "off",
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(profile?.defaultLevel).toBe("high");
    expect(resolveThinkingProfile({ provider: "openrouter", modelId: "openai/gpt-5.4" })).toBe(
      undefined,
    );
  },
);
