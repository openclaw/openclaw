import { describe, expect, it } from "vitest";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { makeEmptyPluginMetadataOwners } from "../../plugins/plugin-metadata-empty.test-support.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { applyConfiguredProviderOverrides } from "./model.configured-overrides.js";
import { createProviderRuntimeTestMock } from "./model.provider-runtime.test-support.js";

const route = { api: "openai-completions", baseUrl: "https://proxy.example.com" } as const;
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

// A live `/v1/models` row knows that a model exists, not what the proxy supports.
const discoveredModel: ProviderRuntimeModel = {
  id: "gpt-proxy",
  name: "gpt-proxy",
  provider: "litellm",
  ...route,
  reasoning: true,
  input: ["text"],
  cost,
  contextWindow: 128_000,
  maxTokens: 16_384,
};

function authoredModel(compat: ModelDefinitionConfig["compat"]): ModelDefinitionConfig {
  return {
    id: discoveredModel.id,
    name: discoveredModel.name,
    reasoning: true,
    input: ["text"],
    cost,
    contextWindow: 128_000,
    maxTokens: 16_384,
    compat,
  };
}

function resolve(params: {
  authored: ModelDefinitionConfig;
  discovered?: ProviderRuntimeModel;
  staticCatalogModel?: ProviderRuntimeModel;
  preferDiscoveredModelMetadata?: boolean;
}) {
  return applyConfiguredProviderOverrides({
    provider: "litellm",
    modelId: discoveredModel.id,
    discoveredModel: params.discovered ?? discoveredModel,
    providerConfig: { ...route, models: [params.authored] },
    manifestAlias: { provider: "litellm" },
    providerMetadataOwners: makeEmptyPluginMetadataOwners(),
    runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    ...(params.staticCatalogModel ? { staticCatalogModel: params.staticCatalogModel } : {}),
    ...(params.preferDiscoveredModelMetadata ? { preferDiscoveredModelMetadata: true } : {}),
  });
}

describe("configured transport capabilities across live discovery", () => {
  it("keeps an authored streaming-usage declaration once discovery returns the model", () => {
    const resolved = resolve({ authored: authoredModel({ supportsUsageInStreaming: true }) });

    expect(resolved?.compat?.supportsUsageInStreaming).toBe(true);
  });

  it("keeps an authored opt-out and the discovered row's other compat", () => {
    const resolved = resolve({
      authored: authoredModel({ supportsUsageInStreaming: false }),
      discovered: {
        ...discoveredModel,
        compat: { supportsUsageInStreaming: true, supportsTemperature: false },
      },
    });

    expect(resolved?.compat?.supportsUsageInStreaming).toBe(false);
    expect(resolved?.compat?.supportsTemperature).toBe(false);
  });

  it("lets discovery win for rows added from discovery when discovered metadata is preferred", () => {
    const resolved = resolve({
      authored: {
        ...authoredModel({ supportsUsageInStreaming: false }),
        metadataSource: "models-add",
      },
      discovered: { ...discoveredModel, compat: { supportsUsageInStreaming: true } },
      preferDiscoveredModelMetadata: true,
    });

    expect(resolved?.compat?.supportsUsageInStreaming).toBe(true);
  });

  it("leaves the discovered row's capability in place when the operator states none", () => {
    const resolved = resolve({
      authored: authoredModel(undefined),
      discovered: { ...discoveredModel, compat: { supportsUsageInStreaming: true } },
    });

    expect(resolved?.compat?.supportsUsageInStreaming).toBe(true);
  });

  it("keeps static catalog rows authoritative for their route", () => {
    const resolved = resolve({
      authored: authoredModel({ supportsUsageInStreaming: true }),
      staticCatalogModel: { ...discoveredModel, compat: { supportsUsageInStreaming: false } },
    });

    expect(resolved?.compat?.supportsUsageInStreaming).toBe(false);
  });
});
