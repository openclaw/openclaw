import { describe, expect, it } from "vitest";
import { recordLiveServingContextLimit } from "../plugins/provider-catalog-expiry.js";
import {
  effectiveModelServingContextWindow,
  readModelServingContextWindow,
} from "./model-serving-context.js";

describe("serving evidence freshness", () => {
  it("supersedes overflow with a newer same-route discovery without widening authored limits", () => {
    const route = {
      id: "refreshed-model",
      provider: "freshness-fixture",
      api: "openai-completions",
      baseUrl: "http://127.0.0.1:21165/v1",
    };
    const discovered = { ...route, tokens: 40_960, observedAt: 1_000 };
    const overflow = { ...route, tokens: 16_384, observedAt: 2_000 };
    recordLiveServingContextLimit(overflow, route.provider);
    const model = { ...route, contextWindow: 131_072, servingContextLimit: discovered };
    expect(readModelServingContextWindow(model)).toBe(16_384);
    // Reusing older catalog data must not erase the later provider rejection.
    expect(readModelServingContextWindow(structuredClone(model))).toBe(16_384);
    const refreshed = {
      ...model,
      servingContextLimit: { ...discovered, observedAt: 3_000 },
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
