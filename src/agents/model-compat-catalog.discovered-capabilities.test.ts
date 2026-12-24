import { assert, describe, expect, it } from "vitest";
import "../plugins/current-plugin-metadata-snapshot.js";
import type { ModelDefinitionConfig } from "../config/types.models.js";
import type { ModelCompatConfig } from "../config/zod-schema.model-compat.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { applyConfiguredProviderOverrides } from "./embedded-agent-runner/model.configured-overrides.js";
import { createEmptyAgentDiscoveryStores } from "./embedded-agent-runner/model.js";
import { createProviderRuntimeTestMock } from "./embedded-agent-runner/model.provider-runtime.test-support.js";
import { resolveExplicitModelWithRegistry } from "./embedded-agent-runner/model.registry-resolution.js";
import { mergeProviderModels } from "./models-config.merge.js";

type Route = { provider: string; api: "openai-completions"; baseUrl: string };
const litellm: Route = {
  provider: "litellm",
  api: "openai-completions",
  baseUrl: "https://proxy.example.com",
};
const chutes: Route = {
  provider: "chutes",
  api: "openai-completions",
  baseUrl: "https://llm.chutes.ai/v1",
};
const byteplus: Route = {
  provider: "byteplus-plan",
  api: "openai-completions",
  baseUrl: "https://ark.ap-southeast.bytepluses.com/api/coding/v3",
};
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const listed = {
  id: "listed-model",
  name: "listed-model",
  reasoning: true,
  input: ["text"],
  cost,
  contextWindow: 128_000,
  maxTokens: 16_384,
} satisfies ModelDefinitionConfig;
const runtimeHooks = createProviderRuntimeTestMock({ handledDynamicProviders: [] });

function configured(compat?: ModelCompatConfig): ModelDefinitionConfig {
  return { ...listed, ...(compat ? { compat } : {}) };
}

function liveRow(route: Route, compat?: ModelCompatConfig): ProviderRuntimeModel {
  return { ...listed, ...route, ...(compat ? { compat } : {}) };
}

type Resolve = (
  configuredModel: ModelDefinitionConfig,
  live: ProviderRuntimeModel,
) => ModelCompatConfig["supportsUsageInStreaming"];

const entryPoints: Record<string, Resolve> = {
  "generated provider merge": (configuredModel, live) => {
    const { provider, api, baseUrl, ...row } = live;
    const merged = mergeProviderModels(
      { api, baseUrl, models: [row] },
      { api, baseUrl, apiKey: "key", models: [configuredModel] },
      { providerId: provider },
    ).models;
    expect(merged).toHaveLength(1);
    return merged[0]?.compat?.supportsUsageInStreaming;
  },
  "inline registry resolution": (configuredModel, live) => {
    const { provider, api, baseUrl } = live;
    const { modelRegistry } = createEmptyAgentDiscoveryStores();
    modelRegistry.registerProvider(provider, { api, baseUrl, apiKey: "key", models: [live] });
    const resolved = resolveExplicitModelWithRegistry({
      provider,
      modelId: listed.id,
      cfg: { models: { providers: { [provider]: { api, baseUrl, models: [configuredModel] } } } },
      modelRegistry,
      manifestAlias: { provider },
      runtimeHooks,
    });
    assert(resolved?.kind === "resolved");
    return resolved.model.compat?.supportsUsageInStreaming;
  },
  "discovered row override": (configuredModel, live) => {
    const resolved = applyConfiguredProviderOverrides({
      provider: live.provider,
      modelId: listed.id,
      discoveredModel: live,
      providerConfig: { api: live.api, baseUrl: live.baseUrl, models: [configuredModel] },
      manifestAlias: { provider: live.provider },
      runtimeHooks,
    });
    assert(resolved);
    return resolved.compat?.supportsUsageInStreaming;
  },
};

const metadataSnapshot = createPluginMetadataSnapshotFixture({
  plugins: [
    {
      id: "byteplus",
      providers: [byteplus.provider],
      providerRequest: {
        providers: { [byteplus.provider]: { openAICompletions: { supportsStreamingUsage: true } } },
      },
    },
  ],
});

function withMetadata<T>(run: () => T): T {
  return withPluginRuntimeGenerationScope({ metadataSnapshot }, run);
}

describe.each(Object.entries(entryPoints))("operator streaming usage: %s", (_, resolve) => {
  it("keeps the configured opt-in over a live inventory row on a custom route", () => {
    const live = liveRow(litellm);

    expect(withMetadata(() => resolve(configured({ supportsUsageInStreaming: true }), live))).toBe(
      true,
    );
  });

  it("keeps a capability the live row declares", () => {
    const live = liveRow(litellm, { supportsUsageInStreaming: false });

    expect(withMetadata(() => resolve(configured({ supportsUsageInStreaming: true }), live))).toBe(
      false,
    );
  });

  it.each([
    ["a provider-declared endpoint", chutes, true],
    ["a provider with its own streaming-usage policy", byteplus, false],
  ] as const)("leaves the catalog in charge on %s", (_label, route, saved) => {
    const live = liveRow(route);

    const [withSaved, withoutSaved] = withMetadata(() => [
      resolve(configured({ supportsUsageInStreaming: saved }), live),
      resolve(configured(), live),
    ]);

    expect(withSaved).toBe(withoutSaved);
    expect(withSaved).not.toBe(saved);
  });
});

describe("operator streaming usage with captured plugin metadata", () => {
  const captured = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "proxy-owner",
        providers: [litellm.provider],
        providerRequest: {
          providers: {
            [litellm.provider]: { openAICompletions: { supportsStreamingUsage: true } },
          },
        },
      },
    ],
  }).owners;
  const live = liveRow(litellm);
  const optOut = configured({ supportsUsageInStreaming: false });

  it.each([
    [
      "generated provider merge",
      () =>
        mergeProviderModels(
          { api: live.api, baseUrl: live.baseUrl, models: [listed] },
          { api: live.api, baseUrl: live.baseUrl, apiKey: "key", models: [optOut] },
          { providerId: litellm.provider, owners: captured },
        ).models[0]?.compat?.supportsUsageInStreaming,
    ],
    [
      "discovered row override",
      () =>
        applyConfiguredProviderOverrides({
          provider: litellm.provider,
          modelId: listed.id,
          discoveredModel: live,
          providerConfig: { api: live.api, baseUrl: live.baseUrl, models: [optOut] },
          manifestAlias: { provider: litellm.provider },
          providerMetadataOwners: captured,
          runtimeHooks,
        })?.compat?.supportsUsageInStreaming,
    ],
  ])("follows the captured provider policy in the %s", (label, resolve) => {
    expect(withMetadata(() => entryPoints[label]?.(optOut, live))).toBe(false);
    expect(withMetadata(resolve)).not.toBe(false);
  });
});
