import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it } from "vitest";
import minimaxPlugin from "./index.js";
import { buildMinimaxApiModelDefinition } from "./model-definitions.js";
import { MINIMAX_TEXT_MODEL_ORDER } from "./provider-models.js";

describe("DeepSeek-Flash MiniMax catalog", () => {
  it("lists DeepSeek-Flash after MiniMax-M3.1-Flash", () => {
    expect(MINIMAX_TEXT_MODEL_ORDER.indexOf("DeepSeek-Flash")).toBeGreaterThan(
      MINIMAX_TEXT_MODEL_ORDER.indexOf("MiniMax-M3.1-Flash"),
    );
  });

  it("uses 393216 max tokens and plan cost", () => {
    const model = buildMinimaxApiModelDefinition("DeepSeek-Flash");
    expect(model.maxTokens).toBe(393_216);
    expect(model.contextWindow).toBe(1_000_000);
    expect(model.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  it("does not build the model for an explicit ref that no account listing provided", async () => {
    const { providers } = await registerProviderPlugin({
      plugin: minimaxPlugin,
      id: "minimax",
      name: "MiniMax Provider",
    });
    for (const id of ["minimax", "minimax-portal"]) {
      const provider = requireRegisteredProvider(providers, id);
      expect(
        provider.resolveDynamicModel?.({
          provider: id,
          modelId: "DeepSeek-Flash",
          providerConfig: {},
        } as never),
      ).toBeUndefined();
    }
  });
});
