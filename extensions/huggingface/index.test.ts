import { createTestPluginApi, type TestPluginApiInput } from "openclaw/plugin-sdk/plugin-test-api";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const bundledProvider = {
  baseUrl: "https://router.huggingface.co/v1",
  api: "openai-completions",
  models: [
    { id: "deepseek-ai/DeepSeek-R1", name: "DeepSeek R1", contextWindow: 131072 },
    { id: "deepseek-ai/DeepSeek-V3.1", name: "DeepSeek V3.1", reasoning: true },
    { id: "openai/gpt-oss-120b", name: "GPT-OSS 120B", reasoning: true },
    {
      id: "deepseek-ai/DeepSeek-V4.1-Flash",
      name: "DeepSeek V4.1 Flash",
      input: ["text", "image"],
      contextWindow: 1040000,
    },
  ],
};

function registerProvider() {
  const register = vi.fn<NonNullable<TestPluginApiInput["registerProvider"]>>();
  plugin.register(createTestPluginApi({ registerProvider: register }));
  return register.mock.calls[0]?.[0];
}

describe("huggingface plugin", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("starts new setups on a bundled model that is not deprecated", () => {
    const starterModel = registerProvider()?.auth[0]?.starterModel;
    const row = manifest.modelCatalog.providers.huggingface.models.find(
      ({ id }) => `huggingface/${id}` === starterModel,
    );
    expect(starterModel).toBe("huggingface/deepseek-ai/DeepSeek-V4.1-Flash");
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("status");
  });

  it("limits policy metadata to the matching chat route", () => {
    const provider = registerProvider();
    const id = "org/chat";
    const base = {
      id,
      name: id,
      provider: "huggingface",
      api: "openai-completions" as const,
      baseUrl: bundledProvider.baseUrl,
      input: ["text" as const],
      reasoning: true,
      contextWindow: 32768,
      maxTokens: 4096,
      parameterCount: 4_000_000_000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      headers: { "x-base": "base-only" },
      thinkingLevelMap: { xhigh: "max" },
      params: { temperature: 0.2 },
      compat: { supportsTools: false },
    };
    const selected = id + ":cheapest";
    const resolve = (
      modelId: string,
      options: { exact?: boolean; nonChat?: boolean; custom?: boolean; foreign?: boolean } = {},
    ) => {
      const customUrl = "https://inference.example/v1";
      return provider?.resolveDynamicModel?.({
        provider: base.provider,
        modelId,
        providerConfig: { baseUrl: options.custom ? customUrl : bundledProvider.baseUrl + "/" },
        modelRegistry: {
          find: (_, key) =>
            key === id || (key === selected && options.exact)
              ? {
                  ...base,
                  id: key,
                  baseUrl: options.foreign ? customUrl : base.baseUrl,
                  ...(options.nonChat ? { inference: { chat: false } } : {}),
                }
              : undefined,
          getAll: () => [],
          getAvailable: () => [],
          hasConfiguredAuth: () => false,
        },
      });
    };
    const routed = resolve(selected);
    expect(routed).toMatchObject({
      id: selected,
      thinkingLevelMap: { xhigh: "max" },
      contextWindow: 32768,
      maxTokens: 4096,
      parameterCount: 4_000_000_000,
      compat: { supportsTools: false },
    });
    expect(routed).not.toHaveProperty("headers");
    expect(routed).not.toHaveProperty("params");
    for (const flag of ["exact", "nonChat", "custom", "foreign"] as const) {
      expect(resolve(selected, { [flag]: true })).toBeUndefined();
    }
    expect(resolve(id + ":other")).toBeUndefined();
    expect(resolve(selected + ":fastest")).toBeUndefined();
  });

  it("declares Hub tools as a separate opt-in OAuth connection", () => {
    expect(manifest.mcpServers["hugging-face"]).toMatchObject({
      transport: "streamable-http",
      url: "https://huggingface.co/mcp",
      auth: "oauth",
      enabled: false,
      enabledByConfig: ["hub", "enabled"],
    });
    expect(manifest.configSchema.properties.hub.properties.enabled).toEqual({
      type: "boolean",
      default: false,
    });
  });

  it.each([
    { label: "no key is configured", config: {}, apiKey: undefined },
    {
      label: "discovery is disabled",
      config: {
        plugins: {
          entries: { huggingface: { config: { discovery: { enabled: false } } } },
        },
      },
      apiKey: "hf_test_token",
    },
  ])("keeps the bundled catalog offline when $label", async ({ config, apiKey }) => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const resolveProviderApiKey = vi.fn(() => ({ apiKey, discoveryApiKey: apiKey }));
    const context: ProviderCatalogContext = {
      config,
      env: {},
      resolveProviderApiKey,
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    };
    const provider = registerProvider();

    await expect(provider?.catalog?.run(context)).resolves.toBeNull();
    resolveProviderApiKey.mockClear();
    const result = await provider?.staticCatalog?.run(context);

    expect(result).toMatchObject({ provider: bundledProvider });
    expect(result).not.toHaveProperty("provider.apiKey");
    expect(result).not.toHaveProperty("provider.models.0.compat");
    expect(resolveProviderApiKey).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});
