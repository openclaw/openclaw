import { describe, expect, it, vi } from "vitest";
import { recordLiveServingContextLimit } from "../plugins/provider-catalog-expiry.js";
import {
  effectiveModelServingContextWindow,
  readModelServingContextWindow,
} from "./model-serving-context.js";

describe("serving evidence freshness", () => {
  it("forgets an overflow on a static route without another catalog refresh", () => {
    const model = {
      id: "resized",
      provider: "static-local",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:21165/v1",
      contextWindow: 131_072,
    };
    const now = Date.now();
    using clock = vi.spyOn(Date, "now").mockReturnValue(now);
    recordLiveServingContextLimit({ ...model, tokens: 16_384 }, model.provider);
    clock.mockReturnValue(now + 4 * 60_000);
    expect(readModelServingContextWindow(model)).toBe(16_384);
    clock.mockReturnValue(now + 5 * 60_000);
    expect(readModelServingContextWindow(model)).toBeUndefined();
    recordLiveServingContextLimit({ ...model, tokens: 65_536 }, model.provider);
    expect(effectiveModelServingContextWindow(model)).toBe(65_536);
  });

  it("keeps an overflow on the regional endpoint that reported it", () => {
    const china = {
      id: "qwen3.6-plus",
      provider: "qwen",
      api: "openai-completions",
      baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
    };
    const intl = { ...china, baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1" };
    recordLiveServingContextLimit({ ...china, tokens: 16_384 }, china.provider);
    expect(readModelServingContextWindow(china)).toBe(16_384);
    expect(readModelServingContextWindow(intl)).toBeUndefined();
  });

  it("supersedes overflow with a newer same-route discovery without widening authored limits", () => {
    const route = {
      id: "refreshed-model",
      provider: "freshness-fixture",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:21165/v1",
    };
    const now = Date.now();
    const discovered = { ...route, tokens: 40_960, observedAt: now - 1_000 };
    const overflow = { ...route, tokens: 16_384, observedAt: now };
    recordLiveServingContextLimit(overflow, route.provider);
    const model = { ...route, contextWindow: 131_072, servingContextLimit: discovered };
    expect(readModelServingContextWindow(model)).toBe(16_384);
    // Reusing older catalog data must not erase the later provider rejection.
    expect(readModelServingContextWindow(structuredClone(model))).toBe(16_384);
    const refreshed = {
      ...model,
      servingContextLimit: { ...discovered, observedAt: now + 1_000 },
    };
    expect(readModelServingContextWindow(refreshed)).toBe(40_960);
    expect(effectiveModelServingContextWindow({ ...refreshed, contextTokens: 24_576 })).toBe(
      24_576,
    );
    expect(effectiveModelServingContextWindow({ ...refreshed, contextWindow: 8_192 })).toBe(8_192);
    // A refreshed turn does not rewrite a previously prepared catalog snapshot.
    expect(readModelServingContextWindow(model)).toBe(16_384);
    expect(
      readModelServingContextWindow({
        ...model,
        servingContextLimit: {
          ...refreshed.servingContextLimit,
          baseUrl: route.baseUrl + "/other",
        },
      }),
    ).toBe(16_384);
  });
});
