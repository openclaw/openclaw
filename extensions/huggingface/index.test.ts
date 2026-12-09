import { createTestPluginApi, type TestPluginApiInput } from "openclaw/plugin-sdk/plugin-test-api";
import type { ProviderCatalogContext } from "openclaw/plugin-sdk/provider-catalog-shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import manifest from "./openclaw.plugin.json" with { type: "json" };

const guardedFetch = vi.hoisted(() => vi.fn());
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: guardedFetch,
}));

const bundledProvider = {
  baseUrl: "https://router.huggingface.co/v1",
  api: "openai-completions",
  models: [
    { id: "deepseek-ai/DeepSeek-R1", name: "DeepSeek R1", contextWindow: 131072 },
    { id: "deepseek-ai/DeepSeek-V3.1", name: "DeepSeek V3.1" },
    { id: "openai/gpt-oss-120b", name: "GPT-OSS 120B" },
  ],
};

function registerProvider() {
  const register = vi.fn<NonNullable<TestPluginApiInput["registerProvider"]>>();
  plugin.register(createTestPluginApi({ registerProvider: register }));
  return register.mock.calls[0]?.[0];
}

describe("huggingface plugin", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    guardedFetch.mockReset();
    vi.restoreAllMocks();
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
    expect(guardedFetch).not.toHaveBeenCalled();
  });

  it.each(["HUGGINGFACE_HUB_TOKEN", "HF_TOKEN"])(
    "keeps the bundled startup catalog offline with discovery enabled and %s",
    async (envVar) => {
      const token = "hf_test_token";
      const ambientToken = "hf_ambient_test_token";
      vi.stubEnv(envVar === "HF_TOKEN" ? "HUGGINGFACE_HUB_TOKEN" : "HF_TOKEN", undefined);
      vi.stubEnv(envVar, ambientToken);
      const auth = {
        apiKey: token,
        discoveryApiKey: token,
        mode: "api_key",
        source: "env",
      } as const;
      const resolveProviderApiKey = vi.fn(() => auth);
      const resolveProviderAuth = vi.fn(() => auth);
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockRejectedValue(new Error("unexpected discovery"));
      guardedFetch.mockRejectedValue(new Error("unexpected guarded discovery"));

      const staticCatalog = registerProvider()?.staticCatalog;
      const result = await staticCatalog?.run({
        config: {
          plugins: { entries: { huggingface: { config: { discovery: { enabled: true } } } } },
        },
        env: { [envVar]: token },
        resolveProviderApiKey,
        resolveProviderAuth,
      });

      const startup = await staticCatalog?.run({
        config: {},
        env: {},
        resolveProviderApiKey: () => ({ apiKey: undefined }),
        resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
      });
      expect(startup).toEqual(result);
      expect(JSON.stringify(result)).not.toContain(ambientToken);
      expect(result).toMatchObject({ provider: bundledProvider });
      expect(result).not.toHaveProperty("provider.apiKey");
      expect(JSON.stringify(result)).not.toContain(token);
      expect(resolveProviderApiKey).not.toHaveBeenCalled();
      expect(resolveProviderAuth).not.toHaveBeenCalled();
      expect(guardedFetch).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});
