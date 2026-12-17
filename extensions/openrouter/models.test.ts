import { describe, expect, it } from "vitest";
import { isOpenRouterDeepSeekV4ModelId, stripOpenRouterRoutingSuffixes } from "./models.js";

describe("isOpenRouterDeepSeekV4ModelId", () => {
  it("matches namespaced DeepSeek V4 refs", () => {
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/deepseek/deepseek-v4-flash")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/deepseek/deepseek-v4-pro")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("deepseek/deepseek-v4-flash")).toBe(true);
    expect(isOpenRouterDeepSeekV4ModelId("openrouter/anthropic/claude-sonnet-4-6")).toBe(false);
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

it("strips only routing suffixes, keeping catalog variants", () => {
  expect(stripOpenRouterRoutingSuffixes("x-ai/grok-4:nitro:online")).toBe("x-ai/grok-4");
  expect(stripOpenRouterRoutingSuffixes("x-ai/grok-4:free:nitro")).toBe("x-ai/grok-4:free");
  expect(stripOpenRouterRoutingSuffixes("x-ai/grok-4:thinking")).toBe("x-ai/grok-4:thinking");
});
