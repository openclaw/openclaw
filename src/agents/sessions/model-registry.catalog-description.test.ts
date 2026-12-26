import { assert, describe, expect, it, vi } from "vitest";
import { buildAnthropicRequest } from "../../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../../packages/ai/src/transports/anthropic-transport-options.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { validateConfigObjectRaw } from "../../config/validation-core.js";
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
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 32_768,
    inference: { chat: true, chatEvidence: "unlikely" as const },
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

  function createBoundaryRegistry(
    contents: string,
    sources: Omit<Parameters<typeof ModelRegistry.fromCapturedSources>[2], "pluginCatalogs">,
  ) {
    return ModelRegistry.fromCapturedSources(
      AuthStorage.inMemory({ [provider]: { type: "api_key", key: "fixture-key" } }),
      "/unused/models.json",
      { ...sources, pluginCatalogs: [{ pluginId, contents }] },
    );
  }

  function createBoundaryMetadata(api: ModelDefinitionConfig["api"], id: string) {
    return createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: pluginId,
          providers: [provider],
          modelCatalog: {
            providers: {
              [provider]: {
                api,
                baseUrl,
                models: [{ ...hostedRow(id), maxTokens: 100_000, compat: undefined }],
              },
            },
          },
        },
      ],
    });
  }

  function applyBoundaryOverrides(
    selected: NonNullable<ReturnType<ModelRegistry["find"]>>,
    id: string,
    config: Parameters<typeof applyConfiguredProviderOverrides>[0]["cfg"],
    snapshot: ReturnType<typeof createPluginMetadataSnapshotFixture>,
  ) {
    return applyConfiguredProviderOverrides({
      provider,
      modelId: id,
      cfg: config,
      providerConfig: config?.models?.providers?.[provider],
      discoveredModel: selected,
      manifestAlias: { provider },
      providerMetadataOwners: snapshot.owners,
      runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    });
  }

  async function requestMaxTokens(
    model: NonNullable<ReturnType<ModelRegistry["find"]>>,
    reasoning: "off" | "max",
  ) {
    assert(model.api === "anthropic-messages");
    const anthropic = { ...model, api: "anthropic-messages" as const };
    const options = resolveAnthropicTransportOptions(anthropic, { reasoning });
    const { params } = await buildAnthropicRequest(
      anthropic,
      { messages: [] },
      options,
      "transport",
      false,
      false,
    );
    return params.max_tokens;
  }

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
      true,
      undefined,
      undefined,
    ],
    [
      "claude-sonnet-4-5",
      "anthropic-messages",
      undefined,
      undefined,
      100_000,
      true,
      32_000,
      48_384,
    ],
    [
      "aliased-claude",
      "anthropic-messages",
      undefined,
      "claude-sonnet-5",
      100_000,
      true,
      100_000,
      100_000,
    ],
  ] as const)(
    "keeps output-limit ownership for %s on %s with API override %s",
    async (id, api, configuredApi, canonicalModelId, ceiling, defaulted, off, thinking) => {
      const config = configuredApi
        ? { models: { providers: { [provider]: { api: configuredApi, baseUrl, models: [] } } } }
        : undefined;
      const pluginMetadataSnapshot = createBoundaryMetadata("openai-completions", id);
      const registry = createBoundaryRegistry(
        JSON.stringify({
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
        {
          modelsJsonContents: null,
          config,
          pluginMetadataSnapshot,
        },
      );
      const selected = registry.find(provider, id);
      assert(selected);
      expect(selected).toMatchObject({ maxTokens: ceiling, maxTokensDefaulted: defaulted });
      const resolved = applyBoundaryOverrides(selected, id, config, pluginMetadataSnapshot);
      assert(resolved);
      expect(resolved.api).toBe(configuredApi ?? api);
      expect(resolved.maxTokens).toBe(ceiling);
      if (resolved.api !== "anthropic-messages") {
        return;
      }
      for (const [reasoning, maxTokens] of [
        ["off", off],
        ["max", thinking],
      ] as const) {
        const serializedMaxTokens = await requestMaxTokens(resolved, reasoning);
        expect(serializedMaxTokens).toBe(maxTokens);
      }
    },
  );

  it.each([
    ["anthropic-messages", false, true, 100_000, ["saved", "configured-only"]],
    ["anthropic-messages", true, true, 8_192, ["saved"]],
    ["openai-completions", false, true, 100_000, ["saved", "configured-only"]],
    ["openai-completions", true, true, 8_192, ["saved"]],
    ["anthropic-messages", true, false, 100_000, ["saved", "configured-only"]],
  ] as const)(
    "keeps generated snapshot restoration scoped to config on %s (%s, records: %s)",
    async (api, withConfig, restorationRecords, ceiling, ids) => {
      const saved = { ...discovered("saved"), api, reasoning: true, maxTokens: 100_000 };
      const contents = JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          [provider]: {
            api: "openai-completions",
            baseUrl,
            models: [
              { ...saved, inheritedRoute: { api: true, baseUrl: false } },
              discovered("configured-only"),
            ],
          },
        },
        ...(restorationRecords
          ? {
              pluginModelDefaults: {
                [provider]: { saved: { ...saved, maxTokens: 8_192 } },
              },
              configuredOnlyModelIds: { [provider]: ["configured-only"] },
            }
          : {}),
      });
      const registry = createBoundaryRegistry(contents, {
        modelsJsonContents: null,
        config: withConfig ? {} : undefined,
        pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
          plugins: [{ id: pluginId, providers: [provider] }],
        }),
      });
      expect.soft(registry.getAll().map((model) => model.id)).toEqual(ids);
      const selected = registry.find(provider, "saved");
      assert(selected);
      expect.soft(selected.maxTokens).toBe(ceiling);
      if (selected.api !== "anthropic-messages") {
        return;
      }
      for (const [reasoning, expected] of [
        ["off", ceiling === 8_192 ? 8_192 : 32_000],
        ["max", ceiling === 8_192 ? 8_192 : 48_384],
      ] as const) {
        const serializedMaxTokens = await requestMaxTokens(selected, reasoning);
        expect.soft(serializedMaxTokens).toBe(expected);
      }
    },
  );

  it.each([
    ["agent", undefined, "claude-sonnet-5", undefined, undefined, 100_000],
    ["provider", "claude-sonnet-5", undefined, undefined, undefined, 100_000],
    ["model", undefined, undefined, "claude-sonnet-5", undefined, 100_000],
    ["agent over provider", "claude-sonnet-5", "compatible", undefined, undefined, 65_536],
    ["model over agent", "compatible", "claude-sonnet-5", "compatible", undefined, 65_536],
    ["agent over cached", undefined, "compatible", undefined, "claude-sonnet-5", 65_536],
    ["cached", undefined, undefined, undefined, "claude-sonnet-5", 100_000],
    ["normalized agent key", undefined, "claude-sonnet-5", undefined, undefined, 100_000],
    ["API override", undefined, "claude-sonnet-5", undefined, undefined, 100_000],
  ] as const)(
    "selects the output ceiling after effective canonical params: %s",
    async (kind, providerCanonical, agentCanonical, modelCanonical, cachedCanonical, ceiling) => {
      const id = "deployment";
      const canonicalParams = (canonicalModelId: string | undefined) =>
        canonicalModelId ? { canonicalModelId } : undefined;
      const validated = validateConfigObjectRaw({
        models: {
          providers: {
            [provider]: {
              api: "anthropic-messages",
              baseUrl,
              params: canonicalParams(providerCanonical),
              models: modelCanonical
                ? [{ id, name: "Deployment", params: canonicalParams(modelCanonical) }]
                : [],
            },
          },
        },
        agents: {
          defaults: {
            models: {
              [kind === "normalized agent key"
                ? `${provider.toUpperCase()}/DEPLOYMENT`
                : `${provider}/${id}`]: {
                params: canonicalParams(agentCanonical),
              },
            },
          },
        },
      });
      assert(validated.ok);
      const config = validated.config;
      const pluginMetadataSnapshot = createBoundaryMetadata("anthropic-messages", id);
      const registry = createBoundaryRegistry(
        JSON.stringify({
          generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
          providers: {
            [provider]: {
              api: kind === "API override" ? "openai-completions" : "anthropic-messages",
              baseUrl,
              models: [
                {
                  ...discovered(id),
                  api: kind === "API override" ? "openai-completions" : "anthropic-messages",
                  maxTokens: 65_536,
                  maxTokensDefaulted: false,
                  params: canonicalParams(cachedCanonical),
                },
              ],
            },
          },
        }),
        {
          modelsJsonContents: null,
          config,
          pluginMetadataSnapshot,
        },
      );
      const selected = registry.find(provider, id);
      assert(selected);
      const resolved = applyBoundaryOverrides(selected, id, config, pluginMetadataSnapshot);
      assert(resolved?.api === "anthropic-messages");
      expect(resolved.maxTokens).toBe(ceiling);
      for (const reasoning of ["off", "max"] as const) {
        const serializedMaxTokens = await requestMaxTokens(resolved, reasoning);
        expect(serializedMaxTokens).toBe(ceiling);
      }
    },
  );

  it.each([
    [
      "legacy API",
      "openai-completions",
      undefined,
      "anthropic-messages",
      undefined,
      undefined,
      100_000,
      32_000,
      48_384,
    ],
    [
      "fresh API",
      "openai-completions",
      false,
      "anthropic-messages",
      undefined,
      undefined,
      65_536,
      65_536,
      65_536,
    ],
    [
      "legacy explicit",
      "openai-completions",
      undefined,
      "anthropic-messages",
      32_768,
      undefined,
      32_768,
      32_768,
      32_768,
    ],
    [
      "fresh explicit",
      "openai-completions",
      false,
      "anthropic-messages",
      32_768,
      undefined,
      32_768,
      32_768,
      32_768,
    ],
    [
      "root Claude",
      "anthropic-messages",
      false,
      undefined,
      undefined,
      "claude-sonnet-5",
      100_000,
      100_000,
      100_000,
    ],
    [
      "root compatible",
      "anthropic-messages",
      false,
      undefined,
      undefined,
      "compatible",
      65_536,
      65_536,
      65_536,
    ],
    [
      "config over root",
      "anthropic-messages",
      false,
      undefined,
      undefined,
      "claude-sonnet-5",
      65_536,
      65_536,
      65_536,
    ],
    [
      "inherited Messages route",
      "anthropic-messages",
      false,
      "openai-completions",
      undefined,
      undefined,
      65_536,
      65_536,
      65_536,
      true,
    ],
    [
      "inherited OpenAI route",
      "openai-completions",
      false,
      "anthropic-messages",
      undefined,
      undefined,
      100_000,
      undefined,
      undefined,
      true,
    ],
    [
      "other API",
      "anthropic-messages",
      false,
      "openai-completions",
      undefined,
      undefined,
      100_000,
      undefined,
      undefined,
    ],
  ] as const)(
    "keeps root-authored overrides in output-limit selection: %s",
    async (
      kind,
      api,
      maxTokensDefaulted,
      rootApi,
      rootMaxTokens,
      canonicalModelId,
      ceiling,
      off,
      thinking,
      inheritedApi?: boolean,
    ) => {
      const id = "root-deployment";
      const config =
        kind === "config over root"
          ? {
              agents: {
                defaults: {
                  models: { [`${provider}/${id}`]: { params: { canonicalModelId: "compatible" } } },
                },
              },
            }
          : {};
      const pluginMetadataSnapshot = createBoundaryMetadata(api, id);
      const registry = createBoundaryRegistry(
        JSON.stringify({
          generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
          providers: {
            [provider]: {
              api,
              baseUrl,
              models: [
                {
                  ...discovered(id),
                  api: inheritedApi ? undefined : api,
                  maxTokens: 65_536,
                  maxTokensDefaulted,
                  ...(kind === "root compatible"
                    ? { params: { canonicalModelId: "claude-sonnet-5" } }
                    : {}),
                },
              ],
            },
          },
        }),
        {
          config,
          modelsJsonContents: JSON.stringify({
            providers: {
              [provider]: {
                api: inheritedApi ? rootApi : api,
                baseUrl,
                models: [
                  {
                    id: inheritedApi ? "other-deployment" : id,
                    api: inheritedApi ? undefined : rootApi,
                    maxTokens: rootMaxTokens,
                    ...(canonicalModelId ? { params: { canonicalModelId } } : {}),
                  },
                ],
              },
            },
          }),
          pluginMetadataSnapshot,
        },
      );
      expect(registry.getError()).toBeUndefined();
      const selected = registry.find(provider, id);
      assert(selected);
      const resolved = applyBoundaryOverrides(selected, id, config, pluginMetadataSnapshot);
      assert(resolved);
      expect(resolved.api).toBe(inheritedApi ? api : (rootApi ?? api));
      expect.soft(resolved.maxTokens).toBe(ceiling);
      if (resolved.api !== "anthropic-messages") {
        return;
      }
      for (const [reasoning, expected] of [
        ["off", off],
        ["max", thinking],
      ] as const) {
        const serializedMaxTokens = await requestMaxTokens(resolved, reasoning);
        expect.soft(serializedMaxTokens).toBe(expected);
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
            const listed = {
              ...discovered("same-region-class"),
              input: ["text" as const, "audio" as const],
            };
            const rows = readGeneratedPluginModelCatalogProviders({
              catalogPluginId: pluginId,
              pluginMetadataSnapshot,
              isProviderAvailable: () => true,
              config: {},
              providers: {
                [provider]: {
                  baseUrl: endpoint,
                  api: "openai-completions",
                  models: [listed],
                },
              },
            });
            expect(listed.maxTokens).toBe(32_768);
            const projected = rows[provider]?.models?.[0];
            assert(projected);
            expect(projected).toMatchObject({ input: ["text", "image", "audio"] });
            expect(projected).not.toHaveProperty("inference.audioInput");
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
        maxTokensDefaulted: true,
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
