import { assert, describe, expect, it } from "vitest";
import { resolveAnthropicTransportOptions } from "../../../packages/ai/src/transports/anthropic-transport-options.js";
import { applyModelDefaults } from "../../config/defaults.js";
import { cloneConfigWithResolutionFacts } from "../../config/resolution-facts.js";
import { validateConfigObjectRaw } from "../../config/validation-core.js";
import { withPluginMetadataSnapshotScope } from "../../plugins/current-plugin-metadata-snapshot.js";
import { makeEmptyPluginMetadataOwners } from "../../plugins/plugin-metadata-empty.test-support.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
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

function defaultedConfig(raw: unknown, options?: Parameters<typeof applyModelDefaults>[1]) {
  const result = validateConfigObjectRaw(raw);
  assert(result.ok, result.ok ? undefined : JSON.stringify(result.issues));
  return cloneConfigWithResolutionFacts(applyModelDefaults(result.config, options));
}

it.each([
  ["omitted", undefined, undefined, 32_000, undefined],
  ["model", 65_536, undefined, 65_536, "configured"],
  ["provider", undefined, 65_536, 65_536, "configured"],
  ["small", 8192, undefined, 8192, "configured"],
] as const)(
  "retains %s source through defaults and runtime resolution",
  (_label, maxTokens, providerLimit, expected, source) => {
    const raw = {
      models: {
        mode: "replace",
        providers: {
          custom: {
            api: "anthropic-messages",
            baseUrl: "https://example.test/v1",
            ...(providerLimit === undefined ? {} : { maxTokens: providerLimit }),
            models: [
              {
                id: "custom-model",
                name: "Custom model",
                ...(maxTokens === undefined ? {} : { maxTokens }),
              },
            ],
          },
        },
      },
    };
    const cfg = defaultedConfig(raw);
    const resolved = applyConfiguredProviderOverrides({
      provider: "custom",
      modelId: "custom-model",
      cfg,
      providerConfig: cfg.models!.providers!.custom,
      manifestAlias: { provider: "custom" },
      providerMetadataOwners,
      runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    })!;
    expect(resolved.maxTokensSource).toBe(source);
    expect(resolved).toMatchObject({
      api: "anthropic-messages",
      baseUrl: "https://example.test/v1",
    });
    expect(
      resolveAnthropicTransportOptions(
        { ...resolved, api: "anthropic-messages" },
        { reasoning: "off" },
      ).maxTokens,
    ).toBe(expected);
    expect(
      resolveAnthropicTransportOptions(
        { ...resolved, api: "anthropic-messages" },
        { reasoning: "max" },
      ).maxTokens,
    ).toBe(source ? expected : 32_768);
  },
);

it("keeps an unsaved borrowed limit conservative after cloning and rebinding its route", () => {
  const provider = "borrowed";
  const baseUrl = "https://catalog.example.test/v1";
  const row = {
    id: "custom-model",
    name: "Borrowed model",
    reasoning: false,
    input: ["text" as const],
    cost: catalogModel.cost,
    contextWindow: 128_000,
    maxTokens: 65_536,
  };
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: provider,
        providers: [provider],
        modelCatalog: {
          providers: { [provider]: { api: "anthropic-messages", baseUrl, models: [row] } },
        },
      },
    ],
  });
  withPluginMetadataSnapshotScope(metadata, () => {
    const cfg = defaultedConfig(
      {
        models: {
          providers: {
            [provider]: {
              api: "anthropic-messages",
              baseUrl,
              models: [{ id: row.id, name: row.name }],
            },
          },
        },
      },
      { manifestRegistry: metadata.manifestRegistry },
    );
    const clone = cloneConfigWithResolutionFacts(cfg);
    const entry = clone.models!.providers![provider]!;
    entry.baseUrl = "https://proxy.example.test/v1";
    const resolved = applyConfiguredProviderOverrides({
      provider,
      modelId: row.id,
      cfg: clone,
      providerConfig: entry,
      manifestAlias: { provider },
      providerMetadataOwners: metadata.owners,
      runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    });
    assert(resolved);
    expect(resolved).toMatchObject({ maxTokens: 65_536, baseUrl: "https://proxy.example.test/v1" });
    expect(
      resolveAnthropicTransportOptions(
        { ...resolved, api: "anthropic-messages" },
        { reasoning: "off" },
      ).maxTokens,
    ).toBe(32_000);
    expect(
      resolveAnthropicTransportOptions(
        { ...resolved, api: "anthropic-messages" },
        { reasoning: "max" },
      ).maxTokens,
    ).toBe(48_384);
    expect(cfg.models!.providers![provider]!.baseUrl).toBe(baseUrl);
  });
});
