import { assert, describe, expect, it, vi } from "vitest";
import { buildAnthropicRequest } from "../../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../../packages/ai/src/transports/anthropic-transport-options.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { resolveRemoteCatalogUrl } from "../../model-catalog/remote-config.js";
import { withRemoteModelCatalogSnapshot } from "../../model-catalog/remote-overlay.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import {
  captureProfileDefaultSources,
  prepareProviderManifestModelDefaults,
} from "../../plugins/provider-manifest-defaults.js";
import { applyConfiguredProviderOverrides } from "../embedded-agent-runner/model.configured-overrides.js";
import { createProviderRuntimeTestMock } from "../embedded-agent-runner/model.provider-runtime.test-support.js";
import { PLUGIN_MODEL_CATALOG_GENERATED_BY } from "../plugin-model-catalog.js";
import { AuthStorage } from "./auth-storage.js";
import { readGeneratedPluginModelCatalogProviders } from "./model-registry-sources.js";
import { ModelRegistry } from "./model-registry.js";

vi.mock("../../plugins/provider-manifest-defaults.generated.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../plugins/provider-manifest-defaults.generated.js")
  >()),
  PROVIDER_MANIFEST_MODEL_DEFAULTS: [
    {
      profileId: "fixture/listed",
      pluginId: "listing-owner",
      providerCatalogEntry: "catalog.ts",
      provider: "listing-example",
      model: "profile-listed",
      defaultThinkingLevel: "high",
    },
  ],
}));

describe("ModelRegistry generated catalog description", () => {
  const provider = "listing-example";
  const pluginId = "listing-owner";
  const baseUrl = "https://listing.example.test/v1";
  const discovered = (id: string) => ({
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 32_768,
    inference: { chat: true, chatEvidence: "unlikely" },
  });
  const hostedRow = (id: string) => ({
    id,
    name: `Hosted ${id}`,
    parameterCount: 4_000_000_000,
    family: "meta",
    reasoning: true,
    input: ["text" as const, "image" as const],
    cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
    contextWindow: 1_048_576,
    contextTokens: 983_040,
    maxTokens: 65_536,
    compat: { supportsReasoningEffort: true, supportedReasoningEfforts: ["low", "medium", "high"] },
  });

  it.each([
    { efforts: undefined, authored: false, retainsSource: true },
    { efforts: [], authored: false, retainsSource: false },
    { efforts: ["high"], authored: false, retainsSource: false },
    { efforts: undefined, authored: true, retainsSource: false },
  ])(
    "preserves default provenance through parse, fork and scope expansion: %j",
    ({ efforts, authored, retainsSource }) => {
      const model = {
        id: "profile-listed",
        name: "Profile listed",
        reasoning: true,
        input: ["text"],
        contextWindow: 32768,
        maxTokens: 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      } satisfies ModelDefinitionConfig;
      const prepared = prepareProviderManifestModelDefaults({
        pluginId,
        origin: "bundled",
        providerCatalogEntry: "catalog.ts",
        providerDiscoverySource: "/plugins/listing-owner/catalog.ts",
        modelCatalog: {
          providers: { [provider]: { api: "openai-completions", baseUrl, models: [model] } },
        },
      });
      const source = captureProfileDefaultSources([
        prepared.defaults![provider]!.models[0]!.compat,
      ]);
      const registry = ModelRegistry.fromCapturedSources(
        AuthStorage.inMemory({ [provider]: { type: "api_key", key: "fixture-key" } }),
        "/unused/models.json",
        {
          modelsJsonContents: null,
          config: authored
            ? {
                models: {
                  providers: {
                    [provider]: {
                      api: "openai-completions",
                      baseUrl,
                      models: [{ ...model, compat: { defaultThinkingLevel: "high" } }],
                    },
                  },
                },
              }
            : undefined,
          pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
            plugins: [
              {
                id: pluginId,
                providers: [provider],
                modelCatalog: prepared.modelCatalog,
                manifestModelDefaults: prepared.defaults,
              },
            ],
          }),
          pluginCatalogs: [
            {
              pluginId,
              contents: JSON.stringify({
                generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
                providers: {
                  [provider]: {
                    api: "openai-completions",
                    baseUrl,
                    models: [
                      {
                        ...model,
                        ...(efforts !== undefined
                          ? { compat: { supportedReasoningEfforts: efforts } }
                          : {}),
                      },
                      { ...model, id: "unknown-listed" },
                    ],
                  },
                },
              }),
            },
          ],
        },
      );
      const expectedSource = retainsSource ? source : [];
      const selected = registry.find(provider, model.id)!;
      expect(selected.compat).toHaveProperty("defaultThinkingLevel", "high");
      if (efforts !== undefined) {
        expect(selected.compat).toHaveProperty("supportedReasoningEfforts", efforts);
      }
      expect(captureProfileDefaultSources([selected.compat])).toEqual(expectedSource);
      expect(
        captureProfileDefaultSources([registry.find(provider, "unknown-listed")?.compat]),
      ).toEqual([]);
      expect(captureProfileDefaultSources(registry.getAll().map((entry) => entry.compat))).toEqual(
        expectedSource,
      );
      const fork = registry.fork(AuthStorage.inMemory(), undefined, {
        provider,
        modelId: model.id,
      });
      expect(fork.find(provider, model.id)).not.toBe(selected);
      expect(captureProfileDefaultSources([fork.find(provider, model.id)?.compat])).toEqual(
        expectedSource,
      );
      expect(fork.getAll()).toHaveLength(2);
      expect(captureProfileDefaultSources(fork.getAll().map((entry) => entry.compat))).toEqual(
        expectedSource,
      );
    },
  );

  it.each([
    ["compatible", "anthropic-messages", undefined, undefined, 100_000, true, 32_000, 48_384],
    [
      "compatible",
      "openai-completions",
      "anthropic-messages",
      undefined,
      100_000,
      true,
      32_000,
      48_384,
    ],
    [
      "compatible",
      "anthropic-messages",
      "openai-completions",
      undefined,
      100_000,
      false,
      undefined,
      undefined,
    ],
    [
      "claude-sonnet-4-5",
      "anthropic-messages",
      undefined,
      undefined,
      100_000,
      false,
      32_000,
      48_384,
    ],
    [
      "aliased-claude",
      "anthropic-messages",
      undefined,
      "claude-sonnet-5",
      100_000,
      false,
      100_000,
      100_000,
    ],
  ] as const)(
    "keeps output-limit ownership for %s on %s with API override %s",
    async (id, api, configuredApi, canonicalModelId, ceiling, defaulted, off, thinking) => {
      const config = configuredApi
        ? { models: { providers: { [provider]: { api: configuredApi, baseUrl, models: [] } } } }
        : undefined;
      const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: pluginId,
            providers: [provider],
            modelCatalog: {
              providers: {
                [provider]: {
                  api: "openai-completions",
                  baseUrl,
                  models: [{ ...hostedRow(id), maxTokens: 100_000, compat: undefined }],
                },
              },
            },
          },
        ],
      });
      const registry = ModelRegistry.fromCapturedSources(
        AuthStorage.inMemory({ [provider]: { type: "api_key", key: "fixture-key" } }),
        "/unused/models.json",
        {
          modelsJsonContents: null,
          config,
          pluginMetadataSnapshot,
          pluginCatalogs: [
            {
              pluginId,
              contents: JSON.stringify({
                generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
                providers: {
                  [provider]: {
                    api: "openai-completions",
                    baseUrl,
                    models: [
                      {
                        ...discovered(id),
                        api,
                        maxTokens: 65_536,
                        ...(canonicalModelId ? { params: { canonicalModelId } } : {}),
                      },
                    ],
                  },
                },
              }),
            },
          ],
        },
      );
      const selected = registry.find(provider, id);
      assert(selected);
      expect(selected).toMatchObject({ maxTokens: ceiling, maxTokensDefaulted: defaulted });
      const resolved = applyConfiguredProviderOverrides({
        provider,
        modelId: id,
        cfg: config,
        providerConfig: config?.models.providers[provider],
        discoveredModel: selected,
        manifestAlias: { provider },
        providerMetadataOwners: pluginMetadataSnapshot.owners,
        runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
      });
      assert(resolved);
      expect(resolved.api).toBe(configuredApi ?? api);
      expect(resolved.maxTokens).toBe(ceiling);
      if (resolved.api !== "anthropic-messages") {
        return;
      }
      const anthropic = { ...resolved, api: "anthropic-messages" as const };
      for (const [reasoning, maxTokens] of [
        ["off", off],
        ["max", thinking],
      ] as const) {
        const options = resolveAnthropicTransportOptions(anthropic, { reasoning });
        const { params } = await buildAnthropicRequest(
          anthropic,
          { messages: [] },
          options,
          "transport",
          false,
          false,
        );
        expect(params.max_tokens).toBe(maxTokens);
      }
    },
  );

  it.each([
    { efforts: undefined, catalogCompat: true },
    { efforts: ["medium"], catalogCompat: true },
    { efforts: [], catalogCompat: true },
    { efforts: ["medium"], catalogCompat: false },
  ])(
    "describes listed IDs while preserving reported efforts $efforts (catalog compat: $catalogCompat)",
    ({ efforts, catalogCompat }) => {
      const regionalUrl = "https://region.example.test/v1";
      const pluginMetadataSnapshot = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: pluginId,
            providers: [provider],
            providerEndpoints: [
              { endpointClass: "modelstudio-native", baseUrls: [baseUrl, regionalUrl] },
            ],
            modelCatalog: {
              providers: { [provider]: { baseUrl, api: "openai-completions", models: [] } },
              discovery: { [provider]: "refreshable" },
            },
          },
        ],
      });
      const registry = withRemoteModelCatalogSnapshot(
        {
          sourceUrl: resolveRemoteCatalogUrl({}),
          generatedAt: 1,
          revision: "fixture",
          recommendations: {},
          providers: {
            [provider]: {
              baseUrl,
              api: "openai-completions",
              models: [
                { ...hostedRow("hosted-listed"), ...(!catalogCompat ? { compat: undefined } : {}) },
                hostedRow("hosted-unlisted"),
                hostedRow("saved-host"),
                hostedRow("saved-api"),
                hostedRow("same-host"),
                { ...hostedRow("same-region-class"), inference: { chat: true, audioInput: false } },
              ],
            },
          },
          pricing: {},
          upstreamPricing: {},
        },
        () => {
          for (const endpoint of [regionalUrl, baseUrl]) {
            const rows = readGeneratedPluginModelCatalogProviders({
              catalogPluginId: pluginId,
              pluginMetadataSnapshot,
              isProviderAvailable: () => true,
              config: {},
              providers: {
                [provider]: {
                  baseUrl: endpoint,
                  api: "openai-completions",
                  models: [{ ...discovered("same-region-class"), input: ["text", "audio"] }],
                },
              },
            });
            expect(rows[provider]?.models[0]).toMatchObject({ input: ["text", "image", "audio"] });
            expect(rows[provider]?.models[0]).not.toHaveProperty("inference.audioInput");
          }
          return ModelRegistry.fromCapturedSources(
            AuthStorage.inMemory({ [provider]: { type: "api_key", key: "fixture-key" } }),
            "/unused/models.json",
            {
              modelsJsonContents: null,
              pluginCatalogs: [
                {
                  pluginId,
                  contents: JSON.stringify({
                    generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
                    providers: {
                      [provider]: {
                        baseUrl: "https://manual.example.test/v1",
                        api: "openai-completions",
                        models: [
                          {
                            ...discovered("hosted-listed"),
                            baseUrl,
                            ...(efforts === undefined
                              ? {}
                              : {
                                  compat: {
                                    supportedReasoningEfforts: efforts,
                                    supportsTemperature: false,
                                  },
                                }),
                          },
                          discovered("saved-host"),
                          {
                            ...discovered("saved-api"),
                            baseUrl,
                            api: "openai-responses",
                            parameterCount: 42_000_000_000,
                            family: "local",
                          },
                          { ...discovered("same-host"), baseUrl: baseUrl + "/" },
                          {
                            ...discovered("same-region-class"),
                            baseUrl: regionalUrl,
                            input: ["text", "audio"],
                          },
                          discovered("unknown-listed"),
                        ],
                      },
                    },
                  }),
                },
              ],
              pluginMetadataSnapshot,
            },
          );
        },
      );

      expect(registry.find(provider, "hosted-listed")).toMatchObject({
        name: "Hosted hosted-listed",
        parameterCount: 4_000_000_000,
        family: "meta",
        input: ["text", "image"],
        cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0 },
        contextWindow: 1_048_576,
        contextTokens: 983_040,
        maxTokens: 65_536,
        maxTokensDefaulted: false,
        compat: {
          ...(catalogCompat ? { supportsReasoningEffort: true } : { supportsTemperature: false }),
          supportedReasoningEfforts: efforts ?? ["low", "medium", "high"],
        },
        baseUrl,
      });
      expect(registry.find(provider, "hosted-listed")).not.toHaveProperty("inference.chatEvidence");
      expect(registry.find(provider, "hosted-unlisted")).toBeUndefined();
      const moved = registry.find(provider, "saved-host");
      expect(moved?.baseUrl).toBe("https://manual.example.test/v1");
      expect(moved?.parameterCount).toBeUndefined();
      expect(moved?.family).toBeUndefined();
      expect(registry.find(provider, "saved-api")).toMatchObject({
        api: "openai-responses",
        parameterCount: 42_000_000_000,
        family: "local",
      });
      expect(registry.find(provider, "same-region-class")).toMatchObject({
        baseUrl: regionalUrl,
        input: ["text", "image"],
        parameterCount: 4_000_000_000,
        family: "meta",
      });
      expect(registry.find(provider, "same-host")).toMatchObject({
        parameterCount: 4_000_000_000,
        family: "meta",
      });
      expect(registry.find(provider, "unknown-listed")).toMatchObject({
        contextWindow: 128_000,
        maxTokens: 32_768,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        inference: { chat: true, chatEvidence: "unlikely" },
      });
    },
  );
});
