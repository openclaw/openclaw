import { describe, expect, it } from "vitest";
import { makeEmptyPluginMetadataOwners } from "../../plugins/plugin-metadata-empty.test-support.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { resolveModelContextWindowProfile } from "../model-context-window.js";
import { applyConfiguredProviderOverrides } from "./model.configured-overrides.js";
import { createProviderRuntimeTestMock } from "./model.provider-runtime.test-support.js";
import { makeModel } from "./model.test-harness.js";

const providerMetadataOwners: PluginMetadataSnapshotOwnerMaps = {
  ...makeEmptyPluginMetadataOwners(),
  providerEndpoints: [
    { endpointClass: "anthropic-public", hosts: ["api.anthropic.com"] },
    { endpointClass: "vercel-ai-gateway", hosts: ["ai-gateway.vercel.sh"] },
  ],
};
const catalogModel: ProviderRuntimeModel = {
  id: "claude-sonnet-4-6",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 1,
  maxTokens: 1,
  name: "Claude Sonnet 4.6",
  provider: "anthropic",
  api: "anthropic-messages",
  baseUrl: "https://api.anthropic.com",
};

function resolveRoute(baseUrl: string) {
  return applyConfiguredProviderOverrides({
    provider: "anthropic",
    modelId: catalogModel.id,
    discoveredModel: catalogModel,
    providerConfig: { api: "anthropic-messages", baseUrl, models: [] },
    manifestAlias: { provider: "anthropic" },
    providerMetadataOwners,
    runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
  });
}

describe("configured model proxy routing", () => {
  it.each([
    { route: "matching", expected: 200_000 },
    { route: "other endpoint", expected: 1_000_000 },
    { route: "replace", expected: 1_000_000 },
    { route: "own choices", expected: 1_000_000 },
  ])("resolves a saved window for a listed model: $route", ({ route, expected }) => {
    const baseUrl = route === "other endpoint" ? "https://proxy.example.com" : catalogModel.baseUrl;
    const discoveredModel = {
      ...catalogModel,
      baseUrl,
      contextWindow: 1_000_000,
      contextWindows:
        route === "own choices" ? [{ id: "32k", label: "32K", contextWindow: 32_000 }] : undefined,
    };
    const model = applyConfiguredProviderOverrides({
      provider: "anthropic",
      modelId: catalogModel.id,
      cfg: { models: { mode: route === "replace" ? "replace" : "merge" } },
      discoveredModel,
      inlineRegistryModel: discoveredModel,
      staticCatalogModel: {
        ...catalogModel,
        contextWindow: 1_000_000,
        contextWindows: [{ id: "200k", label: "200K", contextWindow: 200_000 }],
        contextWindowDefault: "200k",
      },
      providerConfig: {
        api: "anthropic-messages",
        baseUrl,
        models: [{ ...makeModel(catalogModel.id), contextWindow: undefined }],
      },
      manifestAlias: { provider: "anthropic" },
      providerMetadataOwners,
      runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    });
    const budget = (selected?: string) =>
      resolveModelContextWindowProfile({ catalogEntry: model, selected }).contextTokens;
    expect(budget("200k")).toBe(expected);
    expect(budget()).toBe(1_000_000);
    if (route === "own choices") {
      expect(budget("32k")).toBe(32_000);
    }
  });

  it.each([
    ["https://api.anthropic.com", "preferred"],
    ["https://proxy.example.com", undefined],
  ])(
    "resolves catalog capabilities independently of configured output limits at %s",
    (baseUrl, expectedCodeMode) => {
      const staticCatalogModel: ProviderRuntimeModel = {
        ...catalogModel,
        contextWindow: 32_000,
        maxTokens: 2048,
        compat: { codeMode: "preferred", supportsTemperature: false },
      };
      const resolved = applyConfiguredProviderOverrides({
        provider: "anthropic",
        modelId: catalogModel.id,
        discoveredModel: {
          ...staticCatalogModel,
          maxTokens: 512,
          maxTokensSource: "configured",
          compat: { codeMode: "capable" },
        },
        providerConfig: { api: "anthropic-messages", baseUrl, models: [] },
        manifestAlias: { provider: "anthropic" },
        providerMetadataOwners,
        getStaticCatalogModel: () => staticCatalogModel,
        runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
      });
      expect(resolved?.maxTokens).toBe(512);
      expect(resolved?.maxTokensSource).toBe("configured");
      expect(resolved?.compat?.codeMode).toBe(expectedCodeMode);
      expect(resolved?.compat?.supportsTemperature).toBe(expectedCodeMode ? false : undefined);
    },
  );

  it("keeps catalog models routed through Vercel AI Gateway as operator proxy routes", () => {
    expect(resolveRoute("https://ai-gateway.vercel.sh")?.baseUrl).toBe(
      "https://ai-gateway.vercel.sh",
    );
    expect(resolveRoute("https://proxy.example.com")?.baseUrl).toBe("https://proxy.example.com");
  });
});

it.each(["provider", "model"] as const)(
  "honors an explicit %s GenerateContent override over Flash's catalog route",
  (scope) => {
    const model: ProviderRuntimeModel = {
      ...catalogModel,
      provider: "google",
      id: "gemini-3.8-flash",
      name: "Gemini Flash",
      api: "google-interactions",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    };
    const resolved = applyConfiguredProviderOverrides({
      provider: "google",
      modelId: model.id,
      discoveredModel: model,
      providerConfig: {
        baseUrl: model.baseUrl,
        ...(scope === "provider" ? { api: "google-generative-ai" as const } : {}),
        models:
          scope === "model"
            ? [
                {
                  id: model.id,
                  name: model.name,
                  api: "google-generative-ai" as const,
                  reasoning: false,
                  input: ["text" as const],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 1,
                  maxTokens: 1,
                },
              ]
            : [],
      },
      manifestAlias: { provider: "google" },
      providerMetadataOwners,
      runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    });
    expect(resolved).toMatchObject({
      id: model.id,
      api: "google-generative-ai",
      baseUrl: model.baseUrl,
    });
  },
);

it("keeps provider-resolved vision input when an inline Ollama row omits input", () => {
  const resolved = applyConfiguredProviderOverrides({
    provider: "ollama",
    modelId: "huihui_ai/qwen3.5-abliterated:122b",
    discoveredModel: {
      ...catalogModel,
      id: "huihui_ai/qwen3.5-abliterated:122b",
      name: "huihui_ai/qwen3.5-abliterated:122b",
      provider: "ollama",
      api: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      input: ["text", "image"],
    },
    providerConfig: {
      api: "ollama",
      baseUrl: "http://127.0.0.1:11434",
      models: [
        {
          id: "huihui_ai/qwen3.5-abliterated:122b",
          name: "huihui_ai/qwen3.5-abliterated:122b",
          reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 8192,
          maxTokens: 1024,
        },
      ],
    },
    manifestAlias: { provider: "ollama" },
    providerMetadataOwners,
    preferDiscoveredModelMetadata: true,
    runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
  });
  expect(resolved?.input).toEqual(["text", "image"]);
});
