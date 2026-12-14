import { describe, expect, it } from "vitest";
import { makeEmptyPluginMetadataOwners } from "../../plugins/plugin-metadata-empty.test-support.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { applyConfiguredProviderOverrides } from "./model.configured-overrides.js";
import { createProviderRuntimeTestMock } from "./model.provider-runtime.test-support.js";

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
  const chatGPT = {
    api: "openai-chatgpt-responses",
    baseUrl: "https://chatgpt.com/backend-api/codex",
  } as const;
  const platform = { api: "openai-responses", baseUrl: "https://api.openai.com/v1" } as const;
  const subscriptionCompat = { cachesInstructions: false, codeMode: "preferred" } as const;
  const override = { cachesInstructions: true, codeMode: "capable" } as const;
  const platformCompat = { supportsTemperature: false };

  it.each([
    { name: "ChatGPT", route: chatGPT, expected: subscriptionCompat },
    { name: "no static row", route: chatGPT, noStatic: true, expected: subscriptionCompat },
    { name: "explicit settings", route: chatGPT, compat: override, expected: override },
    {
      name: "explicit system role",
      route: chatGPT,
      compat: { cachesInstructions: false, supportsDeveloperRole: false },
      expected: { ...subscriptionCompat, supportsDeveloperRole: false },
    },
    {
      name: "partial override",
      route: chatGPT,
      compat: { cachesInstructions: true },
      expected: { ...subscriptionCompat, cachesInstructions: true },
    },
    {
      name: "custom endpoint",
      route: { ...chatGPT, baseUrl: "https://proxy.example.com" },
      expected: undefined,
    },
    { name: "public API", route: platform, expected: platformCompat },
  ])(
    "uses route-specific capabilities for an explicit OpenAI row: $name",
    ({ route, compat, expected, noStatic }) => {
      const id = "gpt-6.2-astra";
      const model = { ...catalogModel, provider: "openai", id, name: id, contextWindow: 32_000 };
      const resolved = applyConfiguredProviderOverrides({
        provider: "openai",
        modelId: id,
        discoveredModel: {
          ...model,
          ...route,
          maxTokensSource: "configured",
          compat: subscriptionCompat,
        },
        providerConfig: {
          ...route,
          models: [
            {
              id,
              name: id,
              input: ["text"],
              reasoning: true,
              cost: model.cost,
              maxTokens: 512,
              compat,
            },
          ],
        },
        manifestAlias: { provider: "openai" },
        providerMetadataOwners,
        preferDiscoveredModelMetadata: true,
        getStaticCatalogModel: () =>
          noStatic ? undefined : { ...model, ...platform, compat: platformCompat },
        runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
      });
      expect(resolved?.maxTokens).toBe(512);
      expect(resolved?.compat).toEqual(expected);
    },
  );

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
