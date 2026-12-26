import { assert, describe, expect, it } from "vitest";
import { buildAnthropicRequest } from "../../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../../packages/ai/src/transports/anthropic-transport-options.js";
import { applyModelDefaults } from "../../config/defaults.js";
import { cloneConfigWithResolutionFacts } from "../../config/resolution-facts.js";
import { validateConfigObjectRaw } from "../../config/validation-core.js";
import { buildOpenAICompatibleLiveModels } from "../../plugin-sdk/provider-catalog-live-normalize.internal.js";
import { buildCatalogModel } from "../../plugin-sdk/provider-catalog.test-support.js";
import { makeEmptyPluginMetadataOwners } from "../../plugins/plugin-metadata-empty.test-support.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { AuthStorage } from "../sessions/auth-storage.js";
import { parseRegistryRuntimeModels } from "../sessions/model-registry-runtime-model.js";
import { captureProviderSource } from "../sessions/model-registry-sources.js";
import { ModelRegistry } from "../sessions/model-registry.js";
import { applyConfiguredProviderOverrides } from "./model.configured-overrides.js";
import { createProviderRuntimeTestMock } from "./model.provider-runtime.test-support.js";
import { resolveModelWithPreparedRegistry } from "./model.registry-resolution.js";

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

function defaultedConfig(raw: unknown) {
  const result = validateConfigObjectRaw(raw);
  assert(result.ok, result.ok ? undefined : JSON.stringify(result.issues));
  return cloneConfigWithResolutionFacts(applyModelDefaults(result.config));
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
    expect(
      resolveAnthropicTransportOptions(
        { ...resolved, api: "anthropic-messages" },
        { reasoning: "off" },
      ).maxTokens,
    ).toBe(expected);
  },
);

it.each([
  ["listed", { max_tokens: 65_536 }, undefined, 65_536, "discovered"],
  ["provider", {}, 65_536, 65_536, "discovered"],
  ["borrowed", {}, undefined, 32_000, undefined],
] as const)(
  "uses the %s declaration, not a sibling limit",
  (_label, listed, providerLimit, expected, source) => {
    const fallback = {
      api: "anthropic-messages" as const,
      baseUrl: "https://example.test/v1",
      ...(providerLimit === undefined ? {} : { maxTokens: providerLimit }),
      models: [buildCatalogModel("seed-model", { contextWindow: 128_000, maxTokens: 65_536 })],
    };
    const models = buildOpenAICompatibleLiveModels(
      [{ id: "seed-model-next", ...listed }],
      fallback,
    );
    const [model] = parseRegistryRuntimeModels(
      { custom: captureProviderSource({ ...fallback, models }, "static") },
      new Map(),
    );
    assert(model);
    const resolved = applyConfiguredProviderOverrides({
      provider: "custom",
      modelId: model.id,
      discoveredModel: model,
      manifestAlias: { provider: "custom" },
      providerMetadataOwners,
      runtimeHooks: createProviderRuntimeTestMock({ handledDynamicProviders: [] }),
    })!;
    expect(resolved.maxTokensSource).toBe(source);
    expect(
      resolveAnthropicTransportOptions(
        { ...resolved, api: "anthropic-messages" },
        { reasoning: "off" },
      ).maxTokens,
    ).toBe(expected);
  },
);

it("keeps an exact defaulted row undeclared when live context metadata changes", () => {
  const cfg = defaultedConfig({
    models: {
      mode: "replace",
      providers: {
        custom: {
          api: "anthropic-messages",
          baseUrl: "https://example.test/v1",
          models: [{ id: "custom-model", name: "Custom model" }],
        },
      },
    },
  });
  const fallback = cfg.models!.providers!.custom;
  assert(fallback);
  const models = buildOpenAICompatibleLiveModels(
    [{ id: "custom-model", context_window: 262_144 }],
    fallback,
  );
  const [model] = parseRegistryRuntimeModels(
    { custom: captureProviderSource({ ...fallback, models }, "static") },
    new Map(),
  );
  assert(model);
  expect(
    resolveAnthropicTransportOptions({ ...model, api: "anthropic-messages" }, { reasoning: "off" })
      .maxTokens,
  ).toBe(32_000);
});

const budgetProvider = "budget-compatible";
const budgetBaseUrl = "https://budget.example.test/v1";
const budgetApi = "anthropic-messages" as const;
const budgetRow = () => ({
  ...buildCatalogModel("budget-model", {
    reasoning: true,
    maxTokens: 65_536,
    thinkingLevelMap: { low: "low", high: "high", max: "high" },
    compat: { defaultThinkingLevel: "high", supportedReasoningEfforts: ["low", "high"] },
  }),
  contextWindow: 128_000,
  input: ["text" as const],
});
const budgetHooks = () => createProviderRuntimeTestMock({ handledDynamicProviders: [] });

async function requestBudgets(model: NonNullable<ReturnType<ModelRegistry["find"]>>) {
  const anthropic = { ...model, api: budgetApi };
  const limits: number[] = [];
  for (const reasoning of ["off", "max"] as const) {
    const { params } = await buildAnthropicRequest(
      anthropic,
      { messages: [] },
      resolveAnthropicTransportOptions(anthropic, { reasoning }),
      "transport",
      false,
      false,
    );
    assert(params.max_tokens !== undefined);
    limits.push(params.max_tokens);
  }
  return limits;
}

it("retains registered provider metadata and its declared budget through normal resolution", async () => {
  const row = budgetRow();
  const cfg = {
    models: {
      providers: { [budgetProvider]: { api: budgetApi, baseUrl: budgetBaseUrl, models: [] } },
    },
  };
  const registry = ModelRegistry.fromCapturedSources(
    AuthStorage.inMemory(),
    "/synthetic/models.json",
    {
      config: cfg,
      modelsJsonContents: null,
      pluginCatalogs: [],
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
    },
  );
  registry.registerProvider(budgetProvider, {
    api: budgetApi,
    baseUrl: budgetBaseUrl,
    models: [row],
  });
  const resolved = await resolveModelWithPreparedRegistry({
    provider: budgetProvider,
    modelId: row.id,
    modelRegistry: registry,
    cfg,
    manifestAlias: { provider: budgetProvider },
    runtimeHooks: budgetHooks(),
    preparedAuthProfile: {},
  });
  assert(resolved);
  expect(resolved).toMatchObject({
    reasoning: true,
    compat: row.compat,
    thinkingLevelMap: row.thinkingLevelMap,
    cost: row.cost,
    contextWindow: 128_000,
  });
  expect(await requestBudgets(resolved)).toEqual([65_536, 65_536]);
});

it("retains an exact catalog declaration materialized into a sparse config overlay", async () => {
  const provider = { api: budgetApi, baseUrl: budgetBaseUrl, models: [budgetRow()] };
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "budget-owner",
        providers: [budgetProvider],
        modelCatalog: { providers: { [budgetProvider]: provider } },
      },
    ],
  });
  const parsed = validateConfigObjectRaw({
    models: {
      providers: {
        [budgetProvider]: {
          api: budgetApi,
          baseUrl: budgetBaseUrl,
          models: [{ id: "budget-model", name: "Configured name" }],
        },
      },
    },
  });
  assert(parsed.ok);
  const cfg = applyModelDefaults(parsed.config, { manifestRegistry: metadata.manifestRegistry });
  expect(cfg.models?.providers?.[budgetProvider]?.models[0]?.maxTokens).toBe(65_536);
  const registry = ModelRegistry.fromCapturedSources(
    AuthStorage.inMemory(),
    "/synthetic/models.json",
    {
      config: cfg,
      modelsJsonContents: null,
      pluginCatalogs: [],
      staticProviderConfigs: { [budgetProvider]: provider },
      pluginMetadataSnapshot: metadata,
    },
  );
  const resolved = await resolveModelWithPreparedRegistry({
    provider: budgetProvider,
    modelId: "budget-model",
    modelRegistry: registry,
    cfg,
    manifestAlias: { provider: budgetProvider },
    runtimeHooks: budgetHooks(),
    preparedAuthProfile: {},
  });
  assert(resolved);
  expect(resolved.maxTokens).toBe(65_536);
  expect(await requestBudgets(resolved)).toEqual([65_536, 65_536]);
});

it.each([
  ["exact", "budget-model", {}, undefined, "account", [65_536, 65_536]],
  ["listed", "budget-model", { max_tokens: 8192 }, 24_576, "account", [8192, 8192]],
  ["provider", "budget-model", {}, 24_576, "account", [24_576, 24_576]],
  ["borrowed", "budget-model-next", {}, undefined, undefined, [32_000, 48_384]],
] as const)(
  "keeps %s discovery budget ownership through the registry",
  async (_label, id, listed, providerLimit, policy, expected) => {
    const fallback = {
      api: budgetApi,
      baseUrl: budgetBaseUrl,
      models: [budgetRow()],
      ...(providerLimit === undefined ? {} : { maxTokens: providerLimit }),
    };
    const models = buildOpenAICompatibleLiveModels(
      [{ id, object: "model", ...listed }],
      fallback,
      undefined,
      undefined,
      policy,
    );
    const registry = ModelRegistry.fromCapturedSources(
      AuthStorage.inMemory(),
      "/synthetic/models.json",
      {
        modelsJsonContents: null,
        pluginCatalogs: [],
        staticProviderConfigs: { [budgetProvider]: { ...fallback, models } },
        pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
      },
    );
    const resolved = await resolveModelWithPreparedRegistry({
      provider: budgetProvider,
      modelId: id,
      modelRegistry: registry,
      manifestAlias: { provider: budgetProvider },
      runtimeHooks: budgetHooks(),
      preparedAuthProfile: {},
    });
    assert(resolved);
    expect(await requestBudgets(resolved)).toEqual(expected);
  },
);

it("honors the documented dynamic hook's numeric declaration before host completion", async () => {
  const registry = ModelRegistry.fromCapturedSources(
    AuthStorage.inMemory(),
    "/synthetic/models.json",
    {
      modelsJsonContents: null,
      pluginCatalogs: [],
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
    },
  );
  let calls = 0;
  const resolved = await resolveModelWithPreparedRegistry({
    provider: budgetProvider,
    modelId: "dynamic-model",
    modelRegistry: registry,
    manifestAlias: { provider: budgetProvider },
    preparedAuthProfile: {},
    runtimeHooks: {
      ...budgetHooks(),
      runProviderDynamicModel: () => {
        calls++;
        return {
          ...budgetRow(),
          id: "dynamic-model",
          provider: budgetProvider,
          api: budgetApi,
          baseUrl: budgetBaseUrl,
        };
      },
    },
  });
  assert(resolved);
  expect(calls).toBe(1);
  expect(await requestBudgets(resolved)).toEqual([65_536, 65_536]);
});
