import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { ProviderAuthMethodNonInteractiveContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  capturePluginRegistration,
  requireRegisteredProvider,
  runProviderCatalog,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { clearLiveCatalogCacheForTests } from "openclaw/plugin-sdk/provider-catalog-live-runtime";
import type {
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "openclaw/plugin-sdk/provider-onboard";
import { afterEach, expect, it, vi } from "vitest";
import { createRuntimeSpies } from "../test-support/runtime-spies.js";
import plugin from "./index.js";

const PROXY_URL = "https://litellm.example/v1";
const DEFAULT_MODEL: ModelDefinitionConfig = {
  id: "claude-opus-4-6",
  name: "Claude Opus 4.6",
  reasoning: true,
  input: ["text", "image"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1_000_000,
  maxTokens: 128_000,
};
const AUTHORED_MODEL: ModelDefinitionConfig = {
  ...DEFAULT_MODEL,
  id: "custom-model",
  contextWindow: 1000,
};
function authored(baseUrl = PROXY_URL, apiKey = "  old-key  "): ModelProviderConfig {
  return {
    baseUrl,
    apiKey,
    api: "anthropic-messages",
    request: { allowPrivateNetwork: true },
    models: [structuredClone(AUTHORED_MODEL)],
  };
}
function config(
  providers: Record<string, ModelProviderConfig>,
  mode: "merge" | "replace" = "merge",
): OpenClawConfig {
  return { models: { providers, mode } };
}
const provider = () =>
  requireRegisteredProvider(capturePluginRegistration(plugin).providers, "litellm");
async function authenticate(
  cfg: OpenClawConfig,
  opts: ProviderAuthMethodNonInteractiveContext["opts"] = {},
) {
  return provider().auth[0]?.runNonInteractive?.({
    authChoice: "litellm-api-key",
    config: cfg,
    baseConfig: cfg,
    opts,
    runtime: createRuntimeSpies(),
    resolveApiKey: async () => ({ key: "litellm-test-key", source: "profile" }),
    toApiKeyCredential: () => null,
  });
}
afterEach(() => {
  vi.unstubAllGlobals();
  clearLiveCatalogCacheForTests();
});

it.each([false, true, "not-a-url", "localhost:4000", "ftp://litellm.example"])(
  "preserves valid proxy settings and rejects invalid override %s",
  async (input) => {
    const canonical = input === true;
    const customBaseUrl = typeof input === "string" ? input : undefined;
    const alias = authored("https://old.example/v1");
    const selected = canonical ? authored("https://canonical.example/v1", "canonical-key") : alias;
    if (canonical) {
      selected.models[0] = { ...AUTHORED_MODEL, params: { temperature: 0.3 } };
    }
    const expected = {
      ...structuredClone(selected),
      api: "openai-completions",
      apiKey: canonical ? "canonical-key" : "old-key",
    };
    const result = await authenticate(
      config({ LiteLLM: alias, ...(canonical ? { litellm: selected } : {}) }),
      { customBaseUrl },
    );
    if (customBaseUrl) {
      expect(result).toBeNull();
    } else {
      expect(result?.models?.providers).toStrictEqual({ litellm: expected });
    }
  },
);

it.each([
  [undefined, "http://localhost:4000/v1/models"],
  ["https://litellm.example", `${PROXY_URL}/models`],
  [" https://proxy.example/litellm/v1// ", "https://proxy.example/litellm/v1/models"],
  [PROXY_URL, `${PROXY_URL}/models`, "LiteLLM"],
  [PROXY_URL, `${PROXY_URL}/models`, "LiteLLM", "https://litellm.example"],
] as const)(
  "discovers models from %j at %j (provider %j, canonical URL %j)",
  async (baseUrl, endpoint, key: "litellm" | "LiteLLM" = "litellm", canonicalBaseUrl?: string) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        input === endpoint
          ? Response.json({ data: [{ id: "proxy-model", object: "model", mode: "chat" }] })
          : new Response("Not Found", { status: 404 }),
      ),
    );
    const result = await runProviderCatalog({
      provider: provider(),
      config: baseUrl
        ? config({
            [key]: { baseUrl, models: [] },
            ...(canonicalBaseUrl ? { litellm: { baseUrl: canonicalBaseUrl, models: [] } } : {}),
          })
        : {},
      env: {},
      resolveProviderApiKey: () => ({ apiKey: "LITELLM_API_KEY", discoveryApiKey: "sk-test" }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    expect(result).toMatchObject({ outcomes: [{ provider: "litellm", status: "ready" }] });
    const rows = result && "provider" in result ? result.provider.models : [];
    expect(rows.map((m) => [m.id, m.inference?.chat])).toEqual([["proxy-model", undefined]]);
  },
);

it("uses advertised deployment limits even for the static starter ID", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Response.json({
        data: [
          {
            id: DEFAULT_MODEL.id,
            mode: "chat",
            parameterCount: 7_000_000_000,
            max_input_tokens: 16384,
            max_output_tokens: 4096,
          },
          { id: "proxy-embed", mode: "embedding", features: ["generate"] },
          {
            id: "mistralai/mistral-5-nano",
            mode: "chat",
            max_input_tokens: 8192,
            max_output_tokens: 2048,
          },
          {
            id: "mistralai/mistral-5-flash",
            mode: "chat",
            capabilities: { image_input: { supported: false }, thinking: { supported: false } },
          },
          {
            id: "match",
            mode: "video_generation",
            supported_endpoints: ["/video/generate"],
            parameterCount: 70_000_000_000,
          },
          { id: "match", mode: "chat", parameterCount: 4_000_000_000 },
          { id: "conflict", mode: "chat", parameterCount: 4_000_000_000, max_input_tokens: 8192 },
          {
            id: "conflict",
            mode: "chat",
            parameterCount: 70_000_000_000,
            model_info: { max_output_tokens: 1024 },
          },
        ],
      }),
    ),
  );
  const result = await runProviderCatalog({
    provider: provider(),
    config: {},
    env: {},
    resolveProviderApiKey: () => ({ apiKey: "LITELLM_API_KEY", discoveryApiKey: "sk-test" }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  });
  const models = result && "provider" in result ? result.provider.models : [];
  expect(models).toContainEqual({
    ...DEFAULT_MODEL,
    contextWindow: 16384,
    maxTokens: 4096,
    parameterCount: 7_000_000_000,
  });
  expect(models.find(({ id }) => id === "proxy-embed")?.inference?.chat).toBe(false);
  expect(models.find(({ id }) => id === "mistralai/mistral-5-nano")).toMatchObject({
    contextWindow: 8192,
    maxTokens: 2048,
    input: ["text", "image"],
    reasoning: true,
    compat: { defaultThinkingLevel: "high" },
  });
  expect(models.find(({ id }) => id === "mistralai/mistral-5-flash")).toMatchObject({
    input: ["text"],
    reasoning: false,
  });
  const conflict = models.find(({ id }) => id === "conflict");
  expect(conflict).toMatchObject({ contextWindow: 8192, maxTokens: 1024 });
  expect(conflict).not.toHaveProperty("parameterCount");
  expect(models.filter(({ id }) => id === "match")).toMatchObject([
    { parameterCount: 4_000_000_000 },
  ]);
});

it.each([
  [PROXY_URL, [], {}],
  ["http://localhost:4000", [DEFAULT_MODEL], {}],
  [PROXY_URL, [AUTHORED_MODEL, DEFAULT_MODEL], config({ litellm: authored() }, "replace")],
] as const)("configures %s without losing authored models", async (baseUrl, models, cfg) => {
  const customBaseUrl = baseUrl === PROXY_URL ? `${baseUrl}/` : undefined;
  const result = await authenticate(cfg, { litellmApiKey: "litellm-test-key", customBaseUrl });
  expect(result?.auth?.profiles).toStrictEqual({
    "litellm:default": { provider: "litellm", mode: "api_key" },
  });
  expect(result?.agents?.defaults).toStrictEqual({
    models: { "litellm/claude-opus-4-6": { alias: "LiteLLM" } },
    model: { primary: "litellm/claude-opus-4-6" },
  });
  expect(result?.models).toStrictEqual(
    config(
      {
        litellm: {
          baseUrl,
          api: "openai-completions",
          models: [...models],
          ...("models" in cfg ? { apiKey: "old-key", request: { allowPrivateNetwork: true } } : {}),
        },
      },
      "models" in cfg ? "replace" : "merge",
    ).models,
  );
});
