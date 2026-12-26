import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it } from "vitest";
import minimaxPlugin from "./index.js";
import { buildMinimaxModelDiscovery } from "./live-model-discovery.js";
import { buildMinimaxApiModelDefinition } from "./model-definitions.js";
import { buildMinimaxDiscoveryProvider, buildMinimaxProvider } from "./provider-catalog.js";
import { MINIMAX_TEXT_MODEL_ORDER } from "./provider-models.js";

describe("DeepSeek-Flash MiniMax catalog", () => {
  it("keeps route-independent metadata without a thinking ladder", () => {
    const model = buildMinimaxApiModelDefinition("DeepSeek-Flash");
    expect(model.maxTokens).toBe(393_216);
    expect(model.contextWindow).toBe(1_000_000);
    expect(model.cost.unpriced).toEqual(["input", "output", "cacheRead", "cacheWrite"]);
    expect(model.input).toEqual(["text", "image"]);
    expect(model.reasoning).toBe(true);
    expect(model.compat).toBeUndefined();
  });

  it("scopes the DeepSeek-Flash thinking ladder to Anthropic Messages discovery", () => {
    const fallback = buildMinimaxDiscoveryProvider();
    const rows = [{ id: "DeepSeek-Flash" }];
    const anthropic = buildMinimaxModelDiscovery({
      baseUrl: "https://api.minimax.cn/anthropic",
      api: "anthropic-messages",
    }).projectRows?.(rows, fallback);
    const openai = buildMinimaxModelDiscovery({
      baseUrl: "https://api.minimax.cn/v1",
      api: "openai-completions",
    }).projectRows?.(rows, fallback);

    for (const models of [anthropic, openai]) {
      const compat = models?.find((model) => model.id === "DeepSeek-Flash")?.compat;
      expect(compat?.codeMode).toBeUndefined();
      expect(compat?.supportsTemperature).toBeUndefined();
      expect(models?.find((model) => model.id === "DeepSeek-Flash")?.cost.unpriced).toEqual([
        "input",
        "output",
        "cacheRead",
        "cacheWrite",
      ]);
    }
    expect(
      anthropic?.find((model) => model.id === "DeepSeek-Flash")?.compat?.thinkingLevels,
    ).toEqual(["off", "adaptive", "minimal", "low", "medium", "high"]);
    expect(
      openai?.find((model) => model.id === "DeepSeek-Flash")?.compat?.thinkingLevels,
    ).toBeUndefined();
  });

  it("keeps DeepSeek-Flash metadata for live discovery but out of stock static catalogs", async () => {
    expect(MINIMAX_TEXT_MODEL_ORDER).not.toContain("DeepSeek-Flash");
    expect(buildMinimaxProvider().models.map((model) => model.id)).not.toContain("DeepSeek-Flash");
    expect(buildMinimaxDiscoveryProvider().models.map((model) => model.id)).toContain(
      "DeepSeek-Flash",
    );

    const { providers } = await registerProviderPlugin({
      plugin: minimaxPlugin,
      id: "minimax",
      name: "MiniMax Provider",
    });
    for (const id of ["minimax", "minimax-portal"]) {
      const provider = requireRegisteredProvider(providers, id);
      const catalog = await provider.staticCatalog?.run({ env: {}, config: {} } as never);
      const models = catalog && "providers" in catalog ? (catalog.providers[id]?.models ?? []) : [];
      expect(models.map((model) => model.id)).not.toContain("DeepSeek-Flash");
      expect(models.map((model) => model.id)).toContain("MiniMax-M3.1-Flash");
    }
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
