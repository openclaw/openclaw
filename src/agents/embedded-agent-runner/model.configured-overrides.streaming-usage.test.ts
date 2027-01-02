import { assert, describe, expect, it, vi } from "vitest";
import "../../plugins/current-plugin-metadata-snapshot.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import type { ModelCompatConfig } from "../../config/zod-schema.model-compat.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { mergeProviderModels } from "../models-config.merge.js";
import { applyConfiguredProviderOverrides } from "./model.configured-overrides.js";
import { createEmptyAgentDiscoveryStores } from "./model.js";
import { createProviderRuntimeTestMock } from "./model.provider-runtime.test-support.js";
import { resolveExplicitModelWithRegistry } from "./model.registry-resolution.js";

type Route = { provider: string; api: "openai-completions"; baseUrl: string };
const litellm: Route = {
  provider: "litellm",
  api: "openai-completions",
  baseUrl: "https://proxy.example.com",
};
const arcee: Route = {
  provider: "arcee",
  api: "openai-completions",
  baseUrl: "https://api.arcee.ai/api/v1",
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

function configured(
  compat?: ModelCompatConfig,
  extra?: Partial<ModelDefinitionConfig>,
): ModelDefinitionConfig {
  return { ...listed, ...extra, ...(compat ? { compat } : {}) };
}

function liveRow(route: Route, compat?: ModelCompatConfig): ProviderRuntimeModel {
  return { ...listed, ...route, ...(compat ? { compat } : {}) };
}

function snapshotHonoring(providers: string[]) {
  return createPluginMetadataSnapshotFixture({
    plugins: providers.map((provider) => ({
      id: `${provider}-plugin`,
      providers: [provider],
      providerRequest: {
        providers: { [provider]: { openAICompletions: { honorConfiguredStreamingUsage: true } } },
      },
    })),
  });
}

type Owners = ReturnType<typeof snapshotHonoring>["owners"];
type Resolve = (
  configuredModel: ModelDefinitionConfig,
  live: ProviderRuntimeModel,
  owners?: Owners,
) => ModelCompatConfig["supportsUsageInStreaming"];

const entryPoints: [string, Resolve][] = [
  [
    "inline registry resolution",
    (configuredModel, live, owners) => {
      const { provider, api, baseUrl } = live;
      const { modelRegistry } = createEmptyAgentDiscoveryStores();
      modelRegistry.registerProvider(provider, { api, baseUrl, apiKey: "key", models: [live] });
      if (owners) {
        vi.spyOn(modelRegistry, "getProviderMetadataOwners").mockReturnValue(owners);
      }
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
  ],
  [
    "discovered row override",
    (configuredModel, live, owners) => {
      const resolved = applyConfiguredProviderOverrides({
        provider: live.provider,
        modelId: listed.id,
        discoveredModel: live,
        providerConfig: { api: live.api, baseUrl: live.baseUrl, models: [configuredModel] },
        manifestAlias: { provider: live.provider },
        ...(owners ? { providerMetadataOwners: owners } : {}),
        runtimeHooks,
      });
      assert(resolved);
      return resolved.compat?.supportsUsageInStreaming;
    },
  ],
];

const current = snapshotHonoring([litellm.provider]);

function withCurrent<T>(run: () => T): T {
  return withPluginRuntimeGenerationScope({ metadataSnapshot: current }, run);
}

describe.each(entryPoints)("configured streaming usage: %s", (_, resolve) => {
  it.each([
    [true, "no compat", undefined],
    [true, "a published false", false],
    [false, "a declared true", true],
  ] as const)(
    "keeps a configured %s over a live row with %s for a provider that honors it",
    (saved, _rowLabel, rowValue) => {
      const live = liveRow(
        litellm,
        rowValue === undefined ? undefined : { supportsUsageInStreaming: rowValue },
      );

      expect(
        withCurrent(() => resolve(configured({ supportsUsageInStreaming: saved }), live)),
      ).toBe(saved);
    },
  );

  it("leaves the row value in place when the config states none", () => {
    const live = liveRow(litellm, { supportsUsageInStreaming: true });

    expect(withCurrent(() => resolve(configured(), live))).toBe(true);
  });

  it("leaves the row value in place for a row marked models-add", () => {
    const live = liveRow(litellm, { supportsUsageInStreaming: true });
    const added = configured({ supportsUsageInStreaming: false }, { metadataSource: "models-add" });

    expect(withCurrent(() => resolve(added, live))).toBe(true);
  });

  it("leaves the catalog in charge for a provider that does not honor it", () => {
    const live = liveRow(arcee);

    const [withSaved, withoutSaved] = withCurrent(() => [
      resolve(configured({ supportsUsageInStreaming: true }), live),
      resolve(configured(), live),
    ]);

    expect(withSaved).toBe(withoutSaved);
    expect(withSaved).not.toBe(true);
  });

  it("reads the declaration from captured owners instead of the current snapshot", () => {
    const optIn = configured({ supportsUsageInStreaming: true });

    expect(
      withCurrent(() => resolve(optIn, liveRow(arcee), snapshotHonoring([arcee.provider]).owners)),
    ).toBe(true);
    expect(
      withCurrent(() => resolve(optIn, liveRow(litellm), snapshotHonoring([]).owners)),
    ).not.toBe(true);
  });
});

describe("configured streaming usage in the generated provider merge", () => {
  it.each([true, false])("does not write a configured %s into the generated row", (saved) => {
    const { provider, api, baseUrl, ...row } = liveRow(litellm);

    const merged = withCurrent(
      () =>
        mergeProviderModels(
          { api, baseUrl, models: [row] },
          {
            api,
            baseUrl,
            apiKey: "key",
            models: [configured({ supportsUsageInStreaming: saved })],
          },
          { providerId: provider },
        ).models,
    );

    expect(merged).toHaveLength(1);
    expect(merged[0]?.compat?.supportsUsageInStreaming).toBeUndefined();
  });
});
