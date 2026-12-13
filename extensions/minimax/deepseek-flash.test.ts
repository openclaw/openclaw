import { describe, expect, it } from "vitest";
import { buildMinimaxApiModelDefinition } from "./model-definitions.js";
import { MINIMAX_TEXT_MODEL_ORDER } from "./provider-models.js";
import { resolveMinimaxThinkingProfile } from "./thinking.js";

describe("DeepSeek-Flash MiniMax catalog", () => {
  it("lists DeepSeek-Flash after MiniMax-M3.1-Flash", () => {
    expect(MINIMAX_TEXT_MODEL_ORDER).toContain("DeepSeek-Flash");
    expect(MINIMAX_TEXT_MODEL_ORDER.indexOf("DeepSeek-Flash")).toBeGreaterThan(
      MINIMAX_TEXT_MODEL_ORDER.indexOf("MiniMax-M3.1-Flash"),
    );
  });

  it("allows turning thinking off", () => {
    expect(resolveMinimaxThinkingProfile("DeepSeek-Flash")).toEqual({
      levels: ["off", "low", "medium", "high", "xhigh", "max"].map((id) => ({ id })),
      defaultLevel: "max",
    });
  });

  it("uses 393216 max tokens and plan cost", () => {
    const model = buildMinimaxApiModelDefinition("DeepSeek-Flash");
    expect(model.maxTokens).toBe(393_216);
    expect(model.contextWindow).toBe(1_000_000);
    expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });
});
