import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { clampThinkingLevel } from "@openclaw/ai/internal/runtime";
import { serializeModelRequestBody } from "@openclaw/ai/internal/shared";
import { assert, describe, expect, it } from "vitest";
import { applyCommonResponsesParams } from "../../../packages/ai/src/providers/openai-responses-shared.js";
import { createOpenAICompletionsTransportStreamFn } from "../../../packages/ai/src/transports/openai-completions-transport.js";
import { buildOpenAIResponsesParams } from "../../../packages/ai/src/transports/openai-responses-params-internal.js";
import {
  resolveThinkingSelectionForModel,
  toThinkingCatalogEntry,
} from "../../auto-reply/thinking.js";
import { materializeRuntimeConfig } from "../../config/materialize.js";
import { cloneConfigWithResolutionFacts } from "../../config/resolution-facts.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { ModelCompatConfig } from "../../config/zod-schema.model-compat.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { extractModelCompat } from "../../plugins/provider-model-compat.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { model as makeCatalogModel } from "../model-catalog-fixtures.test-support.js";
import { createDiscoveredAgentModelNormalizer } from "../model-discovery-normalize.js";
import { resolveAttemptProviderInput } from "../model-input.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import { mergeProviderModels } from "../models-config.merge.js";
import type { PreparedModelRuntimeSnapshot } from "../prepared-model-runtime.types.js";
import { buildAgentRuntimePlan } from "../runtime-plan/build.js";
import { makeProviderModelFixture } from "../test-helpers/provider-model-fixture.js";
import { resolveAgentToolSurfacePlan } from "../tool-surface-model-plan.js";
import { applyConfiguredProviderOverrides } from "./model.configured-overrides.js";
import { createEmptyPreparedModelRuntimeFixture } from "./model.fixture.test-support.js";
import { buildInlineProviderModels } from "./model.inline-provider.js";
import { createEmptyAgentDiscoveryStores, resolveModelAsync } from "./model.js";
import { resolveRuntimeHooks } from "./model.provider-hooks.js";
import { normalizeConfiguredProviderModel } from "./model.registry-resolution.js";
import {
  createBundledStaticCatalogModelResolver,
  resolveManifestModelCatalogProviderAliasMetadata,
} from "./model.static-catalog.js";
import { createPreparedConfiguredRuntimeModelLookup } from "./model.static-id.js";
import { mapThinkingLevel, mapThinkingLevelForProvider } from "./utils.js";

const provider = "route-compat-fixture";
const agentDir = join(tmpdir(), provider);
const catalogRoute = { api: "openai-responses", baseUrl: "https://catalog.example/v1" } as const;
const anthropicRoute = { api: "anthropic-messages", baseUrl: "https://catalog.example" } as const;
const customRoute = { ...catalogRoute, baseUrl: "https://custom.example/v1" };
const catalogCompat: ModelCompatConfig = { codeMode: "preferred", supportsTemperature: false };
const configuredModel: ModelDefinitionConfig = makeCatalogModel("model", "Configured model", {
  maxTokens: 4096,
});

function providerConfig(
  route: Pick<ModelProviderConfig, "api" | "baseUrl">,
  models: ModelDefinitionConfig[],
  providerId = provider,
): OpenClawConfig {
  return { models: { providers: { [providerId]: { ...route, models } } } };
}

function configVariants(source: OpenClawConfig, fixture: ReturnType<typeof createCatalogFixture>) {
  return [
    source,
    materializeRuntimeConfig(source, {
      manifestRegistry: fixture.metadataSnapshot.manifestRegistry,
    }),
  ];
}

function createCatalogFixture(
  route: { api: NonNullable<ModelProviderConfig["api"]>; baseUrl: string } = catalogRoute,
  id = configuredModel.id,
  thinking?: Pick<ModelDefinitionConfig, "reasoning" | "compat" | "thinkingLevelMap">,
) {
  const catalogModel = {
    ...makeProviderModelFixture({
      provider,
      id,
      ...route,
      compat: catalogCompat,
      ...thinking,
    }),
    contextWindow: 16_000,
  };
  const { api: _api, baseUrl: _baseUrl, provider: _provider, ...catalogDefinition } = catalogModel;
  const metadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: provider,
        providers: [provider],
        modelCatalog: {
          discovery: { [provider]: "static" },
          providers: { [provider]: { ...route, models: [catalogDefinition] } },
        },
      },
    ],
  });
  return { route, catalogModel, metadataSnapshot };
}

function createResolutionOptions(
  config: OpenClawConfig,
  { route, catalogModel, metadataSnapshot }: ReturnType<typeof createCatalogFixture>,
  providerId = provider,
) {
  const stores = createEmptyAgentDiscoveryStores();
  stores.modelRegistry.registerProvider(providerId, { ...route, models: [catalogModel] });
  const configuredRuntimeModels = [
    { provider: providerId, modelId: catalogModel.id, model: catalogModel },
  ];
  const preparedModelRuntime: PreparedModelRuntimeSnapshot = {
    ...createEmptyPreparedModelRuntimeFixture({
      agentDir,
      config,
      metadataSnapshot,
      createStores: () => stores,
    }),
    configuredRuntimeModels,
    findConfiguredRuntimeModel: createPreparedConfiguredRuntimeModelLookup(
      configuredRuntimeModels,
      metadataSnapshot,
    ),
    inlineProviderModels: buildInlineProviderModels(config.models?.providers ?? {}),
  };
  return { ...stores, preparedModelRuntime, skipAgentDiscovery: true };
}

describe("model route compatibility", () => {
  it("uses the selected endpoint input over stale configured audio in either direction", async () => {
    const fixture = createCatalogFixture();
    for (const audio of [true, false]) {
      const config = providerConfig(catalogRoute, [
        { ...configuredModel, input: audio ? ["text"] : ["text", "audio"] },
      ]);
      const options = createResolutionOptions(config, fixture);
      const resolved = await resolveModelAsync(provider, configuredModel.id, agentDir, config, {
        ...options,
        authProfileMode: "api_key",
        runtimeHooks: {
          ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
          shouldPreferProviderRuntimeResolvedModel: () => true,
          prepareProviderDynamicModel: async () => ({
            ...fixture.catalogModel,
            [Symbol.for("openclaw.internal.endpoint-input.v1")]: {
              ...catalogRoute,
              modalities: audio ? ["text", "audio"] : ["text"],
            },
          }),
        },
      });
      assert(resolved.model);
      expect(resolved.model.input).toEqual(["text"]);
      expect(resolveAttemptProviderInput(resolved.model, config)).toEqual(
        audio ? ["text", "audio"] : undefined,
      );
      expect(
        resolveAttemptProviderInput({ ...resolved.model, ...customRoute }, config),
      ).toBeUndefined();
    }
  });

  it("only forwards declared native input on its supported transport", async () => {
    const config = providerConfig(catalogRoute, [
      { ...configuredModel, input: ["text", "image", "audio", "video"] },
    ]);
    const { model } = await resolveModelAsync(provider, configuredModel.id, agentDir, config, {
      ...createResolutionOptions(config, createCatalogFixture()),
      skipProviderRuntimeHooks: true,
    });
    assert(model);
    expect(model.input).toEqual(["text", "image"]);
    expect(resolveAttemptProviderInput(model, config)).toEqual(["text", "image", "audio"]);
    expect(resolveAttemptProviderInput({ ...model, ...customRoute }, config)).toBeUndefined();
    expect(
      resolveAttemptProviderInput({ ...model, api: "openai-chatgpt-responses" }, config),
    ).toBeUndefined();
    expect(resolveAttemptProviderInput({ ...model, api: "openai-completions" }, config)).toEqual([
      "text",
      "image",
      "video",
    ]);
  });

  it("keeps catalog tool exclusion through a same-route thinking override", async () => {
    const fixture = createCatalogFixture(catalogRoute, configuredModel.id, {
      reasoning: true,
      compat: { supportsTools: false },
    });
    const source = providerConfig(catalogRoute, [
      { ...configuredModel, reasoning: true, compat: { thinkingLevels: ["off", "high"] } },
    ]);
    const { acquireEffectiveToolInventoryRuntimeModelContext } =
      await import("../tools-effective-inventory.js");
    await withPluginRuntimeGenerationScope(
      { metadataSnapshot: fixture.metadataSnapshot },
      async () => {
        for (const cfg of configVariants(source, fixture)) {
          const live = await resolveModelAsync(provider, configuredModel.id, undefined, cfg, {
            ...createResolutionOptions(cfg, fixture),
            skipProviderRuntimeHooks: true,
          });
          expect(live.model?.compat).toMatchObject({
            supportsTools: false,
            thinkingLevels: ["off", "high"],
          });
          await using acquired = await acquireEffectiveToolInventoryRuntimeModelContext({
            cfg,
            modelProvider: provider,
            modelId: configuredModel.id,
          });
          const preview = acquired.run((context) => context.runtimeModel);
          expect(preview?.compat).toEqual(live.model?.compat);
        }
      },
    );
  });

  it("keeps a withdrawn size out of the next plan without losing the admitted fallback", async () => {
    const providerId = "local-refresh";
    const id = "renamed-70b";
    const route = { api: "openai-completions" as const, baseUrl: "http://localhost:8080/v1" };
    const limits = { contextWindow: 24_000, contextTokens: 16_000, maxTokens: 2_048 };
    // No inline API or registry hit. Preparation supplies the transport and fresh metadata.
    const config = providerConfig(
      { baseUrl: route.baseUrl },
      [{ ...configuredModel, id, api: undefined, ...limits }],
      providerId,
    );
    const admitted = { provider: providerId, id, name: id, ...route, parameterCount: 500_000_000 };
    const catalog = { entries: [admitted], routeVariants: [admitted] };
    const stores = createEmptyAgentDiscoveryStores();
    const preparedModelRuntime = {
      ...createEmptyPreparedModelRuntimeFixture({
        config,
        agentDir,
        metadataSnapshot: createPluginMetadataSnapshotFixture(),
        createStores: () => stores,
      }),
      inlineProviderModels: buildInlineProviderModels(config.models?.providers ?? {}),
      capturedModelCatalog: { admitted: catalog, published: catalog },
    };
    const identity = { provider: providerId, modelId: id };
    const preparedModelProfile = prepareCandidateModelProfile({
      ...identity,
      config,
      runtime: "openclaw",
      wireModelId: id,
      selectedModel: admitted,
    });
    const current = makeProviderModelFixture({ provider: providerId, id, ...route });
    let calls = 0;
    for (const [row, count, size] of [
      [{ ...current, parameterCount: 70_000_000_000 }, 70_000_000_000, "large"],
      [current, undefined, undefined],
      [undefined, admitted.parameterCount, "tiny"],
      [current, undefined, undefined],
    ] as const) {
      const resolved = await resolveModelAsync(providerId, id, agentDir, config, {
        ...stores,
        preparedModelRuntime,
        skipAgentDiscovery: true,
        authProfileMode: "api_key",
        runtimeHooks: {
          ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
          prepareProviderDynamicModel: async () => {
            calls++;
            return row;
          },
        },
      });
      assert(resolved.model);
      expect(resolved.model).toMatchObject(limits);
      expect(resolved.model.parameterCount).toBe(count);
      const plan = buildAgentRuntimePlan({
        ...identity,
        config,
        model: resolved.model,
        preparedModelProfile,
        harnessRuntime: "openclaw",
        providerRuntimeHandle: { ...identity, prepared: true },
      });
      expect(plan.modelProfile?.resolved.context.modelSizeClass).toBe(size);
    }
    expect(calls).toBe(4);
    expect(preparedModelProfile.modelProfile.resolved.context.modelSizeClass).toBe("tiny");
  });

  it.each(["same", "port", "api", "missing", "native"] as const)(
    "binds an augmented Ollama total to the attempted compatible route (%s)",
    async (variant) => {
      const providerId = "ollama";
      const id = "alias-70b";
      const route = {
        api: "openai-completions" as const,
        baseUrl: "http://localhost:11434/v1",
      };
      const config = providerConfig(
        route,
        [{ ...configuredModel, id, params: { parameterCount: 70_000_000_000 } }],
        providerId,
      );
      const catalogModel = {
        ...makeProviderModelFixture({ provider: providerId, id, ...route }),
        contextWindow: 32_768,
      };
      const { preparedModelRuntime } = createResolutionOptions(
        config,
        {
          route,
          catalogModel,
          metadataSnapshot: createPluginMetadataSnapshotFixture(),
        },
        providerId,
      );
      const row = {
        provider: providerId,
        id,
        name: id,
        ...route,
        ...(variant === "port" ? { baseUrl: "http://localhost:12434/v1" } : {}),
        ...(variant === "api" ? { api: "ollama" as const } : {}),
        ...(variant === "native" ? { nativeRuntime: "native" } : {}),
        ...(variant === "missing" ? {} : { parameterCount: 500_000_000 }),
      };
      const captured = { entries: [row], routeVariants: [row] };
      const resolved = await resolveModelAsync(providerId, id, agentDir, config, {
        preparedModelRuntime: {
          ...preparedModelRuntime,
          capturedModelCatalog: { admitted: captured, published: captured },
        },
        selectedModelStores: true,
        skipAgentDiscovery: true,
        skipProviderRuntimeHooks: true,
      });
      assert(resolved.model);
      expect(resolved.model).toMatchObject({ provider: providerId, id, ...route });
      const identity = { provider: providerId, modelId: id };
      const preparedModelProfile = prepareCandidateModelProfile({
        ...identity,
        config,
        runtime: "openclaw",
        wireModelId: id,
        selectedModel: row,
      });
      const plan = buildAgentRuntimePlan({
        ...identity,
        config,
        model: resolved.model,
        preparedModelProfile,
        harnessRuntime: "openclaw",
        providerRuntimeHandle: { ...identity, prepared: true },
      });
      expect(resolved.model.parameterCount).toBe(variant === "same" ? 500_000_000 : undefined);
      expect(plan.modelProfile?.resolved.context.modelSizeClass).toBe(
        variant === "same" ? "tiny" : undefined,
      );
    },
  );

  it("marks provider normalization only after merging the selected model's overrides", () => {
    const { catalogModel, metadataSnapshot } = createCatalogFixture();
    const config = providerConfig({ baseUrl: catalogRoute.baseUrl }, [
      { ...configuredModel, reasoning: true, thinkingLevelMap: { xhigh: null } },
    ]);
    config.agents = {
      defaults: {
        models: { [`${provider}/${catalogModel.id}`]: { params: { canonicalModelId: "target" } } },
      },
    };
    const observed: unknown[] = [];
    const pluginRegistry = createEmptyPluginRegistry();
    pluginRegistry.providers.push({
      pluginId: provider,
      source: "fixture",
      provider: {
        id: provider,
        label: provider,
        auth: [],
        normalizeResolvedModel: ({ phase, model }) => {
          observed.push([phase, model.params?.canonicalModelId, model.thinkingLevelMap]);
          return model;
        },
      },
    });
    withPluginRuntimeGenerationScope({ metadataSnapshot, pluginRegistry }, () => {
      const discoveredModel = createDiscoveredAgentModelNormalizer(agentDir, {
        config,
      })(catalogModel);
      const resolved = normalizeConfiguredProviderModel({
        provider,
        modelId: catalogModel.id,
        cfg: config,
        providerConfig: config.models?.providers?.[provider],
        manifestAlias: { provider },
        discoveredModel,
      });
      expect(resolved?.thinkingLevelMap).toEqual({ xhigh: null });
      expect(discoveredModel.thinkingLevelMap).toBeUndefined();
      expect(observed).toEqual([
        [undefined, undefined, undefined],
        ["configured", "target", { xhigh: null }],
      ]);
    });
  });

  function createThinkingFixture() {
    const fixture = createCatalogFixture();
    const catalogModel = {
      ...fixture.catalogModel,
      reasoning: true,
      compat: { ...catalogCompat, defaultThinkingLevel: "high" },
      thinkingLevelMap: { xhigh: "xhigh", max: "max" },
    };
    return { ...fixture, catalogModel };
  }

  it.each(["provider", "model"] as const)(
    "fills only missing same-route registry efforts with an explicit %s API",
    async (scope) => {
      const fixture = createThinkingFixture();
      const { compat: _compat, thinkingLevelMap, ...row } = fixture.catalogModel;
      const registryCompat: ModelCompatConfig = { ...catalogCompat, defaultThinkingLevel: "low" };
      for (const [route, registryFields, expected] of [
        [catalogRoute, {}, thinkingLevelMap],
        [customRoute, {}, undefined],
        [catalogRoute, { thinkingLevelMap: { max: null } }, { max: null }],
        [catalogRoute, { compat: registryCompat }, undefined],
      ] as const) {
        const config = providerConfig(scope === "provider" ? route : { baseUrl: route.baseUrl }, [
          { ...configuredModel, reasoning: true, ...(scope === "model" ? { api: route.api } : {}) },
        ]);
        const options = createResolutionOptions(config, fixture);
        options.modelRegistry.registerProvider(provider, {
          ...route,
          models: [{ ...row, ...route, ...registryFields }],
        });
        const resolved = await resolveModelAsync(provider, row.id, undefined, config, {
          ...options,
          skipProviderRuntimeHooks: true,
        });
        expect(resolved.error).toBeUndefined();
        expect(resolved.modelRegistry.find(provider, row.id)).toMatchObject({
          ...route,
          ...registryFields,
        });
        expect(resolved.model).toMatchObject(route);
        expect(resolved.model?.thinkingLevelMap).toEqual(expected);
        if (expected === thinkingLevelMap) {
          expect(resolved.model?.compat).toMatchObject({ defaultThinkingLevel: "high" });
          expect(resolved.model?.compat).not.toHaveProperty("codeMode");
          expect(resolved.model?.compat).not.toHaveProperty("supportsTemperature");
        }
        expect(clampThinkingLevel(resolved.model!, "max")).toBe(expected?.max ? "max" : "high");
      }
    },
  );

  it.each([
    { name: "no alias", inherited: false, alias: undefined, expected: "low" },
    { name: "inherited alias", inherited: true, alias: undefined, expected: "low" },
    { name: "configured alias", inherited: true, alias: { high: "medium" }, expected: "medium" },
  ])(
    "sends only available configured efforts after a registry miss with $name",
    async ({ inherited, alias, expected }) => {
      const fixture = createThinkingFixture();
      const catalogModel = {
        ...fixture.catalogModel,
        compat: {
          ...fixture.catalogModel.compat,
          supportedReasoningEfforts: ["none", "low", "medium", "high"],
          ...(inherited ? { reasoningEffortMap: { high: "high", low: "low" } } : {}),
        },
        thinkingLevelMap: { xhigh: "xhigh" },
      };
      const config = providerConfig({ baseUrl: catalogRoute.baseUrl }, [
        {
          ...configuredModel,
          reasoning: true,
          thinkingLevelMap: { off: "none", high: "low", xhigh: null, max: "max" },
          ...(alias
            ? {
                compat: {
                  reasoningEffortMap: alias,
                  supportedReasoningEfforts: ["none", "low", "medium", "high"],
                },
              }
            : {}),
        },
      ]);
      const resolved = await resolveModelAsync(provider, catalogModel.id, undefined, config, {
        ...createResolutionOptions(config, { ...fixture, catalogModel }),
        ...createEmptyAgentDiscoveryStores(),
        authProfileMode: "api_key",
        skipProviderRuntimeHooks: true,
      });
      expect(resolved.error).toBeUndefined();
      expect(resolved.modelRegistry.find(provider, catalogModel.id)).toBeUndefined();
      expect(resolved.model).toMatchObject(catalogRoute);
      expect(resolved.model?.thinkingLevelMap).toEqual({ off: "none", high: "low", xhigh: null });
      expect(clampThinkingLevel(resolved.model!, "max")).toBe("high");
      expect(clampThinkingLevel(resolved.model!, "xhigh")).toBe("high");
      for (const [reasoning, effort] of [
        ["off", "none"],
        ["high", expected],
        ["xhigh", expected],
        ["max", expected],
      ] as const) {
        const request = buildOpenAIResponsesParams(
          resolved.model!,
          { messages: [] },
          { reasoning },
        );
        expect(request).toMatchObject({ model: catalogModel.id, reasoning: { effort } });
      }
    },
  );

  it.each([
    {
      id: configuredModel.id,
      reasoning: "xhigh" as const,
      compat: { thinkingLevels: ["high", "xhigh"], supportedReasoningEfforts: ["low", "high"] },
      configuredCompat: undefined,
      thinkingLevelMap: { xhigh: "low" },
      effort: "low",
    },
    {
      id: configuredModel.id,
      reasoning: "high" as const,
      compat: {
        supportedReasoningEfforts: ["low", "medium", "high"],
        reasoningEffortMap: { high: "medium" },
      },
      configuredCompat: undefined,
      thinkingLevelMap: { high: "max" },
      effort: "medium",
    },
    {
      id: "gpt-5.1",
      reasoning: "high" as const,
      compat: { reasoningEffortMap: { high: "medium" } },
      configuredCompat: undefined,
      thinkingLevelMap: { high: "max" },
      effort: "medium",
    },
    {
      id: "configured-efforts",
      reasoning: "xhigh" as const,
      compat: { thinkingLevels: ["high"] },
      configuredCompat: { supportedReasoningEfforts: ["low", "high", "xhigh"] },
      thinkingLevelMap: { xhigh: "low" },
      effort: "low",
    },
  ])(
    "serializes $reasoning as $effort after a Responses registry miss for $id",
    async ({ id, reasoning, compat, configuredCompat, thinkingLevelMap, effort }) => {
      const fixture = createCatalogFixture(catalogRoute, id);
      const catalogModel = { ...fixture.catalogModel, reasoning: true, compat };
      const config = providerConfig(catalogRoute, [
        {
          ...configuredModel,
          id,
          reasoning: true,
          thinkingLevelMap,
          ...(configuredCompat ? { compat: configuredCompat } : {}),
        },
      ]);
      const resolved = await resolveModelAsync(provider, catalogModel.id, undefined, config, {
        ...createResolutionOptions(config, { ...fixture, catalogModel }),
        ...createEmptyAgentDiscoveryStores(),
        authProfileMode: "api_key",
        skipProviderRuntimeHooks: true,
      });
      expect(resolved.error).toBeUndefined();
      expect(resolved.modelRegistry.find(provider, catalogModel.id)).toBeUndefined();
      expect(resolved.model).toMatchObject({ ...catalogRoute, compat: configuredCompat ?? compat });
      if (configuredCompat) {
        expect(extractModelCompat(resolved.model)?.thinkingLevels).toBeUndefined();
        expect(resolved.model?.thinkingLevelMap).toEqual(thinkingLevelMap);
      }
      expect(clampThinkingLevel(resolved.model!, reasoning)).toBe(reasoning);
      const request = buildOpenAIResponsesParams(resolved.model!, { messages: [] }, { reasoning });
      const { body } = serializeModelRequestBody(request);
      const payload: unknown = JSON.parse(new TextDecoder().decode(body));
      expect(payload).toMatchObject({ model: catalogModel.id, reasoning: { effort } });
    },
  );

  it.each([
    ["dynamic", "map", "map"],
    ["dynamic", "alias", "map"],
    ["sized", "map", "alias"],
    ["sized", "alias", "map"],
    ["registry", "map", "alias"],
    ["registry", "alias", "alias"],
  ] as const)(
    "applies only authored overrides on a %s effort refresh from %s to %s",
    async (path, seed, refresh) => {
      const id = "gpt-5.1";
      function thinking(kind: "map" | "alias", high: string) {
        return {
          reasoning: true,
          thinkingLevelMap: kind === "map" ? { high } : undefined,
          compat: {
            defaultThinkingLevel: "high",
            supportedReasoningEfforts: ["low", "medium", "high"],
            ...(kind === "alias" ? { reasoningEffortMap: { high } } : {}),
          },
        };
      }
      const fixture = createCatalogFixture(catalogRoute, id, thinking(seed, "low"));
      const refreshed = {
        ...fixture.catalogModel,
        ...thinking(refresh, "medium"),
        ...(path === "sized" ? { maxTokensSource: "configured" as const } : {}),
      };
      const override =
        seed === "map"
          ? { thinkingLevelMap: { high: "low" } }
          : { compat: { reasoningEffortMap: { high: "low" } } };
      for (const [settings, effort] of [
        [{}, "medium"],
        [override, "low"],
      ] as const) {
        const source = providerConfig(catalogRoute, [
          { ...configuredModel, id, reasoning: true, contextWindow: 8_192, ...settings },
        ]);
        const configs = configVariants(source, fixture);
        const materialized = configs[1]!;
        expect(materialized.models?.providers?.[provider]?.models[0]).toMatchObject(override);
        const edited = cloneConfigWithResolutionFacts(materialized);
        const row = edited.models?.providers?.[provider]?.models[0];
        const translations =
          seed === "map" ? row?.thinkingLevelMap : row?.compat?.reasoningEffortMap;
        assert(translations);
        translations.high = "high";
        for (const config of [...configs, cloneConfigWithResolutionFacts(materialized), edited]) {
          const options = createResolutionOptions(config, fixture);
          if (path === "registry") {
            options.modelRegistry.registerProvider(provider, {
              ...catalogRoute,
              models: [refreshed],
            });
          }
          const resolved = await resolveModelAsync(provider, id, undefined, config, {
            ...options,
            authProfileMode: "api_key",
            runtimeHooks: {
              ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
              shouldPreferProviderRuntimeResolvedModel: () => path !== "registry",
              runProviderDynamicModel: () => (path === "registry" ? undefined : refreshed),
            },
          });
          expect(resolved.error).toBeUndefined();
          expect(resolved.model).toMatchObject({ ...catalogRoute, contextWindow: 8_192 });
          const request = buildOpenAIResponsesParams(
            resolved.model!,
            { messages: [] },
            { reasoning: "high" },
          );
          const { body } = serializeModelRequestBody(request);
          const payload: unknown = JSON.parse(new TextDecoder().decode(body));
          expect(payload).toMatchObject({
            model: id,
            reasoning: { effort: config === edited ? "high" : effort },
          });
        }
      }
    },
  );

  it.each(["map", "alias"] as const)(
    "drops the catalog %s when a cloned provider changes endpoint",
    async (seed) => {
      const id = "gpt-5.1";
      const translation = { high: "medium" };
      const fixture = createCatalogFixture(catalogRoute, id, {
        reasoning: true,
        ...(seed === "map" ? { thinkingLevelMap: translation } : {}),
        compat: {
          defaultThinkingLevel: "high",
          supportedReasoningEfforts: ["low", "medium", "high"],
          ...(seed === "alias" ? { reasoningEffortMap: translation } : {}),
        },
      });
      const source = providerConfig(catalogRoute, [{ ...configuredModel, id, reasoning: true }]);
      const runtime = configVariants(source, fixture)[1]!;
      for (const dynamic of [true, false]) {
        for (const edited of [false, true]) {
          const config = cloneConfigWithResolutionFacts(runtime);
          const entry = config.models?.providers?.[provider];
          const model = entry?.models[0];
          const map = seed === "map" ? model?.thinkingLevelMap : model?.compat?.reasoningEffortMap;
          assert(entry && map);
          expect(map.high).toBe("medium");
          entry.baseUrl = customRoute.baseUrl;
          if (edited) {
            map.high = "low";
          }
          const resolved = await resolveModelAsync(provider, id, undefined, config, {
            ...createResolutionOptions(config, fixture),
            authProfileMode: "api_key",
            runtimeHooks: {
              ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
              shouldPreferProviderRuntimeResolvedModel: () => dynamic,
              runProviderDynamicModel: () => (dynamic ? fixture.catalogModel : undefined),
            },
          });
          expect(resolved.error).toBeUndefined();
          expect(resolved.model).toMatchObject(customRoute);
          expect(extractModelCompat(resolved.model)?.defaultThinkingLevel).toBeUndefined();
          const request = buildOpenAIResponsesParams(
            resolved.model!,
            { messages: [] },
            { reasoning: "high" },
          );
          const { body } = serializeModelRequestBody(request);
          const payload: unknown = JSON.parse(new TextDecoder().decode(body));
          expect(payload).toMatchObject({
            model: id,
            reasoning: { effort: edited ? "low" : "high" },
          });
        }
      }
    },
  );

  it.each([false, true])(
    "allows an explicit xhigh translation only when the catalog owns no profile (owned %s)",
    async (owned) => {
      const id = "gpt-5.1";
      const fixture = createCatalogFixture(catalogRoute, id, {
        reasoning: true,
        thinkingLevelMap: { xhigh: null },
        compat: {
          ...(owned ? { defaultThinkingLevel: "high" } : {}),
          supportedReasoningEfforts: ["low", "high"],
        },
      });
      const source = providerConfig(catalogRoute, [
        { ...configuredModel, id, reasoning: true, thinkingLevelMap: { xhigh: "high" } },
      ]);
      for (const config of configVariants(source, fixture)) {
        const resolved = await resolveModelAsync(provider, id, undefined, config, {
          ...createResolutionOptions(config, fixture),
          ...createEmptyAgentDiscoveryStores(),
          authProfileMode: "api_key",
          skipProviderRuntimeHooks: true,
        });
        expect(resolved.error).toBeUndefined();
        const model = resolved.model;
        assert(model);
        expect(model.thinkingLevelMap?.xhigh).toBe(owned ? null : "high");
        expect(clampThinkingLevel(model, "xhigh")).toBe(owned ? "high" : "xhigh");
        const request = buildOpenAIResponsesParams(model, { messages: [] }, { reasoning: "xhigh" });
        expect(request.reasoning?.effort).toBe("high");
      }
    },
  );

  it.each([
    ["max", "high"],
    ["low", "high"],
    ["max", undefined],
    ["low", undefined],
  ] as const)(
    "checks %s against inherited model effort without an alias and with default %s",
    async (replacement, defaultThinkingLevel) => {
      const id = "gpt-5.1";
      const fixture = createCatalogFixture(catalogRoute, id, {
        reasoning: true,
        thinkingLevelMap: { high: "medium" },
        compat: {
          ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
          supportedReasoningEfforts: ["low", "medium", "high"],
        },
      });
      const source = providerConfig(catalogRoute, [
        { ...configuredModel, id, reasoning: true, thinkingLevelMap: { high: replacement } },
      ]);
      const effort = replacement === "max" ? "medium" : "low";
      for (const config of configVariants(source, fixture)) {
        const resolved = await resolveModelAsync(provider, id, undefined, config, {
          ...createResolutionOptions(config, fixture),
          ...createEmptyAgentDiscoveryStores(),
          authProfileMode: "api_key",
          skipProviderRuntimeHooks: true,
        });
        expect(resolved.error).toBeUndefined();
        expect(resolved.modelRegistry.find(provider, id)).toBeUndefined();
        const model = resolved.model!;
        expect(model.thinkingLevelMap?.high).toBe(effort);
        expect(extractModelCompat(model)?.reasoningEffortMap).toBeUndefined();
        const context = { messages: [] };
        const direct = { model: id, input: [], stream: true as const };
        applyCommonResponsesParams(direct, model, context, { reasoningEffort: "high" });
        for (const request of [
          direct,
          buildOpenAIResponsesParams(model, context, { reasoning: "high" }),
        ]) {
          const { body } = serializeModelRequestBody(request);
          const payload: unknown = JSON.parse(new TextDecoder().decode(body));
          expect(payload).toMatchObject({ model: id, reasoning: { effort } });
        }
      }
    },
  );

  it.each([
    {
      baseUrl: customRoute.baseUrl,
      effort: "disabled",
      alias: undefined,
      managedDefault: undefined,
    },
    { baseUrl: "https://api.openai.com/v1", effort: "none", alias: "none", managedDefault: "none" },
  ])("resolves off separately from omitted reasoning on $baseUrl", async (testCase) => {
    const id = "gpt-5.1";
    const { baseUrl, effort, alias, managedDefault } = testCase;
    const route = { ...catalogRoute, baseUrl };
    const fixture = createCatalogFixture(route, id, {
      reasoning: true,
      compat: { reasoningEffortMap: { off: "none" } },
    });
    const source = providerConfig(route, [
      { ...configuredModel, id, reasoning: true, thinkingLevelMap: { off: "disabled" } },
    ]);
    function expectEffort(request: unknown, expected: string | undefined) {
      const { body } = serializeModelRequestBody(request);
      const payload: unknown = JSON.parse(new TextDecoder().decode(body));
      expect(payload).toMatchObject({ model: id });
      if (expected === undefined) {
        expect(payload).not.toHaveProperty("reasoning");
      } else {
        expect(payload).toHaveProperty("reasoning.effort", expected);
      }
    }
    for (const config of configVariants(source, fixture)) {
      const resolved = await resolveModelAsync(provider, id, undefined, config, {
        ...createResolutionOptions(config, fixture),
        ...createEmptyAgentDiscoveryStores(),
        authProfileMode: "api_key",
        skipProviderRuntimeHooks: true,
      });
      expect(resolved.error).toBeUndefined();
      expect(resolved.modelRegistry.find(provider, id)).toBeUndefined();
      const model = resolved.model!;
      expect(model).toMatchObject({ id, ...route, thinkingLevelMap: { off: "disabled" } });
      expect(extractModelCompat(model)?.reasoningEffortMap?.off).toBe(alias);
      const context = { messages: [] };
      expectEffort(buildOpenAIResponsesParams(model, context, { reasoning: "off" }), effort);
      expectEffort(buildOpenAIResponsesParams(model, context, undefined), managedDefault);
      const direct = { model: id, input: [], stream: true as const };
      const omitted = { ...direct };
      applyCommonResponsesParams(direct, model, context, { reasoningEffort: "off" });
      applyCommonResponsesParams(omitted, model, context);
      expectEffort(direct, effort);
      expectEffort(omitted, effort);
    }
  });

  it.each([
    {
      name: "matching",
      staticRoute: catalogRoute,
      expected: { high: "low", xhigh: null },
      efforts: { xhigh: "medium", max: "medium" },
    },
    {
      name: "changed",
      staticRoute: customRoute,
      expected: { high: "low", xhigh: "low", max: "max" },
      efforts: { xhigh: "low", max: "xhigh" },
    },
  ])("reapplies efforts to a merged registry hit with a $name static route", async (testCase) => {
    const fixture = createCatalogFixture(testCase.staticRoute);
    const profile = {
      reasoning: true,
      compat: { ...catalogCompat, thinkingLevels: ["high"] },
      thinkingLevelMap: { xhigh: null },
    };
    const authored = {
      ...configuredModel,
      reasoning: true,
      compat: {
        supportedReasoningEfforts: ["low", "medium", "high", "xhigh"],
        reasoningEffortMap: { high: "medium" },
      },
      thinkingLevelMap: { high: "low", xhigh: "low", max: "max" },
    };
    const config = providerConfig(catalogRoute, [authored]);
    const options = createResolutionOptions(config, {
      ...fixture,
      catalogModel: { ...fixture.catalogModel, ...profile },
    });
    const merged = mergeProviderModels<ModelProviderConfig>(
      { ...catalogRoute, models: [{ ...configuredModel, ...profile }] },
      { ...catalogRoute, models: [authored] },
    );
    options.modelRegistry.registerProvider(provider, {
      ...catalogRoute,
      models: merged.models.map(({ id, reasoning, compat, thinkingLevelMap }) =>
        Object.assign({}, fixture.catalogModel, catalogRoute, {
          id,
          reasoning,
          compat,
          thinkingLevelMap,
        }),
      ),
    });
    const resolved = await resolveModelAsync(provider, authored.id, undefined, config, {
      ...options,
      skipProviderRuntimeHooks: true,
    });
    expect(resolved.error).toBeUndefined();
    const registered = resolved.modelRegistry.find(provider, authored.id);
    expect(registered).toMatchObject({ ...catalogRoute, compat: authored.compat });
    expect(registered?.thinkingLevelMap).toEqual({ high: "low", xhigh: null });
    expect(extractModelCompat(registered)?.thinkingLevels).toBeUndefined();
    expect(resolved.model).toMatchObject({ ...catalogRoute, compat: authored.compat });
    expect(resolved.model?.thinkingLevelMap).toEqual(testCase.expected);
    for (const reasoning of ["xhigh", "max"] as const) {
      const request = buildOpenAIResponsesParams(resolved.model!, { messages: [] }, { reasoning });
      expect(request.reasoning?.effort).toBe(testCase.efforts[reasoning]);
    }
  });

  it.each([undefined, { high: "high" }, { xhigh: null }])(
    "keeps inherited levels within a configured ladder with map %j",
    async (thinkingLevelMap) => {
      const config = providerConfig(catalogRoute, [
        {
          ...configuredModel,
          reasoning: true,
          compat: { thinkingLevels: ["off", "high"] },
          ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
        },
      ]);
      const resolved = await resolveModelAsync(provider, configuredModel.id, undefined, config, {
        ...createResolutionOptions(config, createThinkingFixture()),
        skipProviderRuntimeHooks: true,
      });
      expect(resolved.error).toBeUndefined();
      expect(resolved.model?.compat).toMatchObject({ thinkingLevels: ["off", "high"] });
      expect(resolved.model?.thinkingLevelMap).toEqual(thinkingLevelMap);
      expect(clampThinkingLevel(resolved.model!, "max")).toBe("high");
      expect(clampThinkingLevel(resolved.model!, "xhigh")).toBe("high");
    },
  );

  it.each([
    ["matching route", catalogRoute.baseUrl, undefined, { xhigh: null, max: "max" }],
    ["changed route", customRoute.baseUrl, undefined, { xhigh: null }],
    ["models-add", catalogRoute.baseUrl, "models-add", { xhigh: null }],
  ] as const)(
    "resolves configured thinking caps after a registry miss on %s",
    async (_name, baseUrl, metadataSource, expected) => {
      const config = providerConfig({ baseUrl }, [
        { ...configuredModel, reasoning: true, metadataSource, thinkingLevelMap: { xhigh: null } },
      ]);
      const resolved = await resolveModelAsync(provider, configuredModel.id, undefined, config, {
        ...createResolutionOptions(config, createThinkingFixture()),
        ...createEmptyAgentDiscoveryStores(),
        authProfileMode: "api_key",
        skipProviderRuntimeHooks: true,
      });
      expect(resolved.error).toBeUndefined();
      expect(resolved.modelRegistry.find(provider, configuredModel.id)).toBeUndefined();
      expect(resolved.model?.api).toBe(catalogRoute.api);
      expect(resolved.model?.baseUrl).toBe(baseUrl);
      expect(resolved.model?.thinkingLevelMap).toEqual(expected);
      expect(clampThinkingLevel(resolved.model!, "xhigh")).toBe("high");
      expect(clampThinkingLevel(resolved.model!, "max")).toBe("max" in expected ? "max" : "high");
    },
  );

  it("drops OpenAI-specific profile defaults while the Azure alias owns the route", () => {
    const alias = "azure-openai-responses";
    const modelId = "gpt-5.6-sol";
    const endpoint = "https://example.openai.azure.com/openai/v1";
    let previous: ReturnType<typeof prepareCandidateModelProfile> | undefined;
    for (const baseUrl of [undefined, endpoint, undefined]) {
      const aliasConfig = baseUrl ? { baseUrl, models: [] } : undefined;
      const cfg: OpenClawConfig = aliasConfig
        ? { models: { providers: { [alias]: aliasConfig } } }
        : {};
      const manifestAlias = resolveManifestModelCatalogProviderAliasMetadata({
        provider: alias,
        modelId,
        cfg,
      });
      const providerId = manifestAlias.provider;
      const discoveredModel = createBundledStaticCatalogModelResolver({
        cfg,
        includeRuntimeDiscovery: true,
      })({ provider: providerId, modelId });
      assert(discoveredModel);
      const row = applyConfiguredProviderOverrides({
        provider: providerId,
        modelId,
        discoveredModel,
        manifestAlias,
        cfg,
        providerConfig: aliasConfig,
      });
      assert(row);
      expect(row).toMatchObject({
        id: modelId,
        provider: baseUrl ? alias : "openai",
        api: baseUrl ? alias : "openai-responses",
        baseUrl: baseUrl ?? "https://api.openai.com/v1",
      });
      const selected = prepareCandidateModelProfile({
        provider: providerId,
        modelId,
        wireModelId: row.id,
        selectedModel: row,
        modelParams: row.params,
        runtime: "openclaw",
        policy: resolveProviderModelProfilePolicy({ provider: providerId }),
        previous,
      });
      expect(selected).not.toBe(previous);
      previous = selected;
      const { profileId, common } = selected.modelProfile.resolved;
      expect(profileId).toBe(baseUrl ? "openclaw/gpt-5" : "openclaw/openai-gpt-5");
      const defaults = common?.behavior?.chat?.defaults;
      expect([defaults?.tools?.parallelCalls, defaults?.generation?.verbosity]).toStrictEqual(
        baseUrl ? [undefined, undefined] : [true, "low"],
      );
    }
  });

  it("restricts Cloudflare Responses effort mapping to the selected gateway", async () => {
    const providerId = "cloudflare-ai-gateway";
    const id = "gpt-5.5";
    const route = {
      api: "openai-responses",
      baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/openai",
    } as const;
    const catalogModel = {
      ...makeProviderModelFixture({
        provider: providerId,
        id,
        ...route,
        reasoning: true,
        thinkingLevelMap: { high: "medium" },
      }),
      contextWindow: 16_000,
    };
    const metadataSnapshot = createPluginMetadataSnapshotFixture();

    for (const [baseUrl, mapped, effort] of [
      [route.baseUrl, "medium", "medium"],
      ["https://foreign.example/v1", undefined, "high"],
    ] as const) {
      const config = providerConfig(
        { ...route, baseUrl },
        [{ ...configuredModel, id, name: id, reasoning: true }],
        providerId,
      );
      const resolved = await resolveModelAsync(providerId, id, undefined, config, {
        ...createResolutionOptions(config, { route, catalogModel, metadataSnapshot }, providerId),
        skipProviderRuntimeHooks: true,
      });
      expect(resolved.error).toBeUndefined();
      const model = resolved.model;
      assert(model);
      expect(model).toMatchObject({ provider: providerId, id, api: route.api, baseUrl });
      expect(model.thinkingLevelMap?.high).toBe(mapped);

      const selected = resolveThinkingSelectionForModel({
        provider: providerId,
        model: id,
        agentRuntime: "openclaw",
        catalog: [toThinkingCatalogEntry(model)],
        level: "high",
      });
      expect(selected).toMatchObject({ requestedLevel: "high", level: "high", supported: true });
      const reasoning = mapThinkingLevel(mapThinkingLevelForProvider(selected.level, model));
      const request = buildOpenAIResponsesParams(model, { messages: [] }, { reasoning });
      expect(request).toMatchObject({ model: id, reasoning: { effort } });
      expect(request).not.toHaveProperty("reasoning_effort");
    }
  });

  it.each([
    { name: "inherited API", route: { baseUrl: customRoute.baseUrl } },
    { name: "inline API", route: customRoute },
    { name: "changed API", route: { ...catalogRoute, api: "openai-completions" as const } },
  ])("drops the previous route's thinking map with $name", async ({ route }) => {
    const fixture = createThinkingFixture();
    for (const thinkingLevelMap of [undefined, { high: "low", xhigh: null }]) {
      const config = providerConfig(route, [
        { ...configuredModel, reasoning: true, ...(thinkingLevelMap ? { thinkingLevelMap } : {}) },
      ]);
      const resolved = await resolveModelAsync(provider, configuredModel.id, undefined, config, {
        ...createResolutionOptions(config, fixture),
        skipProviderRuntimeHooks: true,
      });
      expect(resolved.error).toBeUndefined();
      expect(resolved.model?.baseUrl).toBe(route.baseUrl);
      expect(resolved.model?.api).toBe("api" in route ? route.api : catalogRoute.api);
      expect(Object.hasOwn(resolved.model!, "thinkingLevelMap")).toBe(Boolean(thinkingLevelMap));
      expect(resolved.model?.thinkingLevelMap).toEqual(thinkingLevelMap);
      expect(clampThinkingLevel(resolved.model!, "max")).toBe("high");
    }
  });

  it.each([
    { name: "inherited API", inline: false, refresh: "none", source: "authored" },
    { name: "inline API", inline: true, refresh: "none", source: "authored" },
    { name: "runtime refresh", inline: true, refresh: "full", source: "authored" },
    { name: "models-add refresh", inline: true, refresh: "full", source: "models-add" },
    { name: "absent map", inline: true, refresh: "none", source: "absent" },
    { name: "partial refresh", inline: true, refresh: "partial", source: "absent" },
    { name: "capped partial refresh", inline: true, refresh: "partial", source: "authored" },
    { name: "refreshed exclusion", inline: true, refresh: "excluded", source: "authored" },
    { name: "shorter ladder", inline: true, refresh: "limited", source: "authored" },
  ])("keeps catalog efforts and explicit caps on $name", async ({ inline, refresh, source }) => {
    const fixture = createThinkingFixture();
    const { catalogModel } = fixture;
    const { compat: _compat, thinkingLevelMap, ...runtimeModel } = catalogModel;
    const config = providerConfig(inline ? catalogRoute : { baseUrl: catalogRoute.baseUrl }, [
      {
        ...configuredModel,
        reasoning: true,
        metadataSource: source === "models-add" ? "models-add" : undefined,
        ...(source === "absent" ? {} : { thinkingLevelMap: { high: "low", xhigh: null } }),
      },
    ]);
    const resolved = await resolveModelAsync(provider, catalogModel.id, undefined, config, {
      ...createResolutionOptions(config, fixture),
      authProfileMode: "api_key",
      runtimeHooks: {
        ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
        shouldPreferProviderRuntimeResolvedModel: () => refresh !== "none",
        runProviderDynamicModel: () => ({
          ...runtimeModel,
          name: "Refreshed",
          ...(refresh === "full" ? { thinkingLevelMap } : {}),
          ...(refresh === "excluded"
            ? { thinkingLevelMap: { max: null }, maxTokensSource: "configured" }
            : {}),
          ...(refresh === "limited" ? { compat: { supportedReasoningEfforts: ["high"] } } : {}),
        }),
      },
    });
    expect(resolved.error).toBeUndefined();
    if (refresh !== "none") {
      expect(resolved.model?.name).toBe("Refreshed");
    }
    const capped = source === "authored";
    const excluded = refresh === "excluded";
    const limited = refresh === "limited";
    expect(resolved.model?.thinkingLevelMap).toEqual({
      ...(capped ? { high: "low" } : {}),
      xhigh: capped ? null : "xhigh",
      ...(limited ? {} : { max: excluded ? null : "max" }),
    });
    expect(clampThinkingLevel(resolved.model!, "xhigh")).toBe(capped ? "high" : "xhigh");
    expect(clampThinkingLevel(resolved.model!, "max")).toBe(excluded || limited ? "high" : "max");
    const request = buildOpenAIResponsesParams(
      resolved.model!,
      { messages: [] },
      { reasoning: "high" },
    );
    expect(request.reasoning?.effort).toBe(capped && !limited ? "low" : "high");
  });

  it.each([
    {
      name: "prepared catalog capabilities",
      id: "anthropic/claude-opus-5.5",
      catalogCompat: {
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["max", "xhigh", "high", "medium", "low"],
      },
      configuredCompat: undefined,
      thinkingLevelMap: { off: null },
      requestedLevel: "xhigh" as const,
      expectedScalarSupport: true,
      expectedEfforts: expect.arrayContaining(["xhigh"]),
      expectedReasoning: { effort: "xhigh" },
    },
    {
      name: "declared ladder over a binary catalog guess",
      id: "fixture/reasoning-model",
      catalogCompat: { supportsReasoningEffort: false },
      configuredCompat: {
        supportedReasoningEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
      },
      thinkingLevelMap: undefined,
      requestedLevel: "max" as const,
      expectedScalarSupport: true,
      expectedEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
      expectedReasoning: { effort: "max" },
    },
    {
      name: "declared disable control over a binary catalog guess",
      id: "fixture/reasoning-model",
      catalogCompat: { supportsReasoningEffort: false },
      configuredCompat: { supportedReasoningEfforts: ["none", "low", "high"] },
      thinkingLevelMap: undefined,
      requestedLevel: "off" as const,
      expectedScalarSupport: true,
      expectedEfforts: ["none", "low", "high"],
      expectedReasoning: { effort: "none" },
    },
    {
      name: "declared scalar opt-in over an empty catalog ladder",
      id: "fixture/reasoning-model",
      catalogCompat: { supportsReasoningEffort: false, supportedReasoningEfforts: [] },
      configuredCompat: { supportsReasoningEffort: true },
      thinkingLevelMap: undefined,
      requestedLevel: "high" as const,
      expectedScalarSupport: true,
      expectedEfforts: undefined,
      expectedReasoning: { effort: "high" },
    },
    {
      name: "declared scalar opt-in with an accepted catalog ladder",
      id: "fixture/reasoning-model",
      catalogCompat: { supportsReasoningEffort: true, supportedReasoningEfforts: ["low", "high"] },
      configuredCompat: { supportsReasoningEffort: true },
      thinkingLevelMap: undefined,
      requestedLevel: "high" as const,
      expectedScalarSupport: true,
      expectedEfforts: ["low", "high"],
      expectedReasoning: { effort: "high" },
    },
    {
      name: "declared map over an empty catalog ladder",
      id: "fixture/reasoning-model",
      catalogCompat: { supportsReasoningEffort: false, supportedReasoningEfforts: [] },
      configuredCompat: { reasoningEffortMap: { high: "medium" } },
      thinkingLevelMap: undefined,
      requestedLevel: "high" as const,
      expectedScalarSupport: true,
      expectedEfforts: undefined,
      expectedReasoning: { effort: "medium" },
    },
    {
      name: "explicit scalar opt-out over a declared map",
      id: "fixture/reasoning-model",
      catalogCompat: { supportsReasoningEffort: false, supportedReasoningEfforts: [] },
      configuredCompat: { supportsReasoningEffort: false, reasoningEffortMap: { high: "medium" } },
      thinkingLevelMap: undefined,
      requestedLevel: "high" as const,
      expectedScalarSupport: false,
      expectedEfforts: [],
      expectedReasoning: { enabled: true },
    },
    {
      name: "binary catalog without a declared ladder",
      id: "fixture/reasoning-model",
      catalogCompat: { supportsReasoningEffort: false },
      configuredCompat: undefined,
      thinkingLevelMap: undefined,
      requestedLevel: "off" as const,
      expectedScalarSupport: false,
      expectedEfforts: undefined,
      expectedReasoning: { enabled: false },
    },
  ])("retains OpenRouter $name on the catalog route", async (testCase) => {
    const reasoning = true;
    const providerId = "openrouter";
    const id = testCase.id;
    const baseUrl = "https://openrouter.ai/api/v1";
    const route = { api: "openai-completions" as const, baseUrl };
    const catalogModel = {
      ...makeProviderModelFixture({ provider: providerId, id, ...route }),
      reasoning: true,
      contextWindow: 1_000_000,
      thinkingLevelMap: testCase.thinkingLevelMap,
      compat: testCase.catalogCompat,
    };
    const configured = {
      ...makeProviderModelFixture({ provider: providerId, id, api: route.api, baseUrl }),
      reasoning,
      contextWindow: 200_000,
      contextTokens: 520_000,
      thinkingLevelMap: undefined,
      compat: {
        supportsDeveloperRole: false,
        ...testCase.configuredCompat,
      },
    };
    const config = providerConfig(
      route,
      [
        {
          ...configuredModel,
          id,
          name: id,
          reasoning,
          contextTokens: 520_000,
          maxTokens: 128_000,
          compat: testCase.configuredCompat,
        },
      ],
      providerId,
    );
    const metadataSnapshot = createPluginMetadataSnapshotFixture();
    const { preparedModelRuntime } = createResolutionOptions(
      config,
      { route, catalogModel: configured, metadataSnapshot },
      providerId,
    );
    const resolved = await resolveModelAsync(providerId, id, undefined, config, {
      preparedModelRuntime,
      skipAgentDiscovery: true,
      authProfileMode: "api_key",
      runtimeHooks: {
        ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
        shouldPreferProviderRuntimeResolvedModel: () => baseUrl === route.baseUrl,
        runProviderDynamicModel: () => catalogModel,
      },
      allowBundledStaticCatalogFallback: true,
    });
    expect(resolved.error).toBeUndefined();
    expect(resolved.model).toMatchObject({
      contextTokens: 520_000,
      reasoning,
      compat: {
        supportsReasoningEffort: testCase.expectedScalarSupport,
      },
    });
    expect(extractModelCompat(resolved.model)?.supportedReasoningEfforts).toEqual(
      testCase.expectedEfforts,
    );
    expect(resolved.model?.thinkingLevelMap).toEqual(testCase.thinkingLevelMap);
    expect(clampThinkingLevel(resolved.model!, testCase.requestedLevel)).toBe(
      testCase.requestedLevel,
    );
    const requests: Array<{ model?: string; reasoning?: { effort?: string; enabled?: boolean } }> =
      [];
    const host = getAiTransportHost();
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async (input, init) => {
        const request = new Request(input, init);
        expect(new URL(request.url).pathname).toBe("/api/v1/chat/completions");
        const payload = (await request.json()) as {
          model?: string;
          reasoning?: { effort?: string; enabled?: boolean };
        };
        requests.push({ model: payload.model, reasoning: payload.reasoning });
        const event = {
          id: "synthetic-reply",
          choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
        };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const stream = await createOpenAICompletionsTransportStreamFn()(
        resolved.model!,
        { messages: [{ role: "user", content: "Synthetic test", timestamp: 1 }] },
        { apiKey: "synthetic-key", reasoning: testCase.requestedLevel, transport: "sse" },
      );
      const result = await stream.result();
      expect(result.errorMessage).toBeUndefined();
      expect(requests).toEqual([{ model: id, reasoning: testCase.expectedReasoning }]);
    } finally {
      configureAiTransportHost(host);
    }
  });

  const cases: Array<{
    name: string;
    catalog?: Parameters<typeof createCatalogFixture>[0];
    route: Pick<ModelProviderConfig, "api" | "baseUrl">;
    authored: ModelCompatConfig | undefined;
    expected: ModelCompatConfig | undefined;
    expectedBaseUrl?: string;
  }> = [
    {
      name: "Anthropic versioned catalog endpoint with an authored preference",
      catalog: anthropicRoute,
      route: { ...anthropicRoute, baseUrl: `${anthropicRoute.baseUrl}/v1/` },
      authored: { codeMode: "capable" },
      expected: catalogCompat,
      expectedBaseUrl: anthropicRoute.baseUrl,
    },
    {
      name: "custom API without authored capabilities",
      route: { ...catalogRoute, api: "openai-completions" },
      authored: undefined,
      expected: undefined,
    },
  ];
  it.each(cases)(
    "keeps $name capabilities bound to their route",
    async ({ catalog, route, authored, expected, expectedBaseUrl }) => {
      const fixture = createCatalogFixture(catalog);
      const { catalogModel, metadataSnapshot } = fixture;
      await withPluginRuntimeGenerationScope({ metadataSnapshot }, async () => {
        const source = providerConfig(route, [
          { ...configuredModel, ...(authored ? { compat: authored } : {}) },
        ]);
        for (const config of configVariants(source, fixture)) {
          const resolved = await resolveModelAsync(provider, catalogModel.id, undefined, config, {
            ...createResolutionOptions(config, fixture),
            skipProviderRuntimeHooks: true,
          });
          expect(resolved.error).toBeUndefined();
          const configSource = config === source ? "source" : "materialized";
          if (expectedBaseUrl !== undefined) {
            expect.soft(resolved.model?.baseUrl, configSource).toBe(expectedBaseUrl);
          }
          const compat = extractModelCompat(resolved.model);
          expect.soft(compat?.codeMode, configSource).toBe(expected?.codeMode);
          expect
            .soft(compat?.supportsTemperature, configSource)
            .toBe(expected?.supportsTemperature);
          const surface = resolveAgentToolSurfacePlan({
            config,
            model: resolved.model,
            modelProvider: provider,
            modelId: catalogModel.id,
            toolsEnabled: true,
            forceDirectMessageTool: false,
            isRawModelRun: false,
          });
          expect.soft(surface, configSource).toMatchObject({
            codeModeControlsEnabled: expected?.codeMode === "preferred",
            toolSearchControlsEnabled: expected?.codeMode !== "preferred",
          });
        }
      });
    },
  );

  const discoveredCompat: ModelCompatConfig = { codeMode: "capable" };
  it("keeps capabilities from the provider-only catalog route when discovery is preferred", async () => {
    const fixture = createCatalogFixture();
    const { catalogModel, metadataSnapshot } = fixture;
    await withPluginRuntimeGenerationScope({ metadataSnapshot }, async () => {
      const source = providerConfig(catalogRoute, []);
      for (const config of configVariants(source, fixture)) {
        const resolved = await resolveModelAsync(provider, catalogModel.id, undefined, config, {
          ...createResolutionOptions(config, fixture),
          authProfileMode: "api_key",
          runtimeHooks: {
            ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
            shouldPreferProviderRuntimeResolvedModel: () => true,
            runProviderDynamicModel: () => ({
              ...catalogModel,
              ...customRoute,
              compat: discoveredCompat,
            }),
          },
        });
        const configSource = config === source ? "source" : "materialized";
        expect(resolved.error).toBeUndefined();
        expect.soft(resolved.model?.baseUrl, configSource).toBe(catalogRoute.baseUrl);
        expect.soft(resolved.model?.compat, configSource).toEqual(catalogCompat);
      }
    });
  });

  it("refreshes a catalog-derived row through the provider resolver before offering new efforts", async () => {
    const providerId = "openrouter";
    const id = "acme/effort-model";
    const route = { api: "openai-completions" as const, baseUrl: "https://openrouter.ai/api/v1" };
    const catalogRow = {
      ...makeProviderModelFixture({ provider: providerId, id, ...route }),
      reasoning: true,
      contextWindow: 1_000_000,
      catalogReasoningEfforts: true,
      compat: {
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["low", "medium", "high"],
      },
    };
    const refreshedRow = {
      ...catalogRow,
      compat: {
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["xhigh", "high", "medium", "low"],
      },
    };
    const config = providerConfig(route, [], providerId);
    const metadataSnapshot = createPluginMetadataSnapshotFixture();
    const { preparedModelRuntime } = createResolutionOptions(
      config,
      { route, catalogModel: catalogRow, metadataSnapshot },
      providerId,
    );
    const resolved = await resolveModelAsync(providerId, id, undefined, config, {
      preparedModelRuntime,
      skipAgentDiscovery: true,
      authProfileMode: "api_key",
      runtimeHooks: {
        ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
        shouldPreferProviderRuntimeResolvedModel: () => false,
        runProviderDynamicModel: () => refreshedRow,
      },
    });
    expect(resolved.error).toBeUndefined();
    expect(extractModelCompat(resolved.model)?.supportedReasoningEfforts).toEqual([
      "xhigh",
      "high",
      "medium",
      "low",
    ]);
    expect(clampThinkingLevel(resolved.model!, "xhigh")).toBe("xhigh");

    const requests: Array<{ reasoning?: { effort?: string; enabled?: boolean } }> = [];
    const host = getAiTransportHost();
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async (input, init) => {
        const payload = (await new Request(input, init).json()) as {
          reasoning?: { effort?: string; enabled?: boolean };
        };
        requests.push({ reasoning: payload.reasoning });
        const event = {
          id: "synthetic-reply",
          choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
        };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const stream = await createOpenAICompletionsTransportStreamFn()(
        resolved.model!,
        { messages: [{ role: "user", content: "Synthetic test", timestamp: 1 }] },
        { apiKey: "synthetic-key", reasoning: "xhigh", transport: "sse" },
      );
      const result = await stream.result();
      expect(result.errorMessage).toBeUndefined();
      expect(requests).toEqual([{ reasoning: { effort: "xhigh" } }]);
    } finally {
      configureAiTransportHost(host);
    }
  });

  it("keeps the prepared catalog-derived row when the provider resolver declines after a failed capability load", async () => {
    const providerId = "openrouter";
    const id = "acme/effort-model";
    const route = { api: "openai-completions" as const, baseUrl: "https://openrouter.ai/api/v1" };
    const catalogRow = {
      ...makeProviderModelFixture({ provider: providerId, id, ...route }),
      reasoning: true,
      input: ["text", "image"] as Array<"text" | "image">,
      contextWindow: 1_000_000,
      catalogReasoningEfforts: true,
      compat: {
        supportsReasoningEffort: true,
        supportedReasoningEfforts: ["low", "medium", "high"],
      },
    };
    const config = providerConfig(route, [], providerId);
    const metadataSnapshot = createPluginMetadataSnapshotFixture();
    const { preparedModelRuntime } = createResolutionOptions(
      config,
      { route, catalogModel: catalogRow, metadataSnapshot },
      providerId,
    );
    const resolved = await resolveModelAsync(providerId, id, undefined, config, {
      preparedModelRuntime,
      skipAgentDiscovery: true,
      authProfileMode: "api_key",
      runtimeHooks: {
        ...resolveRuntimeHooks({ skipProviderRuntimeHooks: true }),
        shouldPreferProviderRuntimeResolvedModel: () => false,
        runProviderDynamicModel: () => undefined,
      },
    });
    expect(resolved.error).toBeUndefined();
    expect(resolved.model?.reasoning).toBe(true);
    expect(resolved.model?.contextWindow).toBe(1_000_000);
    expect(extractModelCompat(resolved.model)?.supportedReasoningEfforts).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(clampThinkingLevel(resolved.model!, "high")).toBe("high");

    const requests: Array<{ reasoning?: { effort?: string; enabled?: boolean } }> = [];
    const host = getAiTransportHost();
    configureAiTransportHost({
      ...host,
      buildModelFetch: () => async (input, init) => {
        const payload = (await new Request(input, init).json()) as {
          reasoning?: { effort?: string; enabled?: boolean };
        };
        requests.push({ reasoning: payload.reasoning });
        const event = {
          id: "synthetic-reply",
          choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
        };
        return new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    try {
      const stream = await createOpenAICompletionsTransportStreamFn()(
        resolved.model!,
        { messages: [{ role: "user", content: "Synthetic test", timestamp: 1 }] },
        { apiKey: "synthetic-key", reasoning: "high", transport: "sse" },
      );
      const result = await stream.result();
      expect(result.errorMessage).toBeUndefined();
      expect(requests).toEqual([{ reasoning: { effort: "high" } }]);
    } finally {
      configureAiTransportHost(host);
    }
  });
});
