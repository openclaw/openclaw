import path from "node:path";
import { assert, beforeAll, describe, expect, it } from "vitest";
import { buildAnthropicRequest } from "../../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../../packages/ai/src/transports/anthropic-transport-options.js";
import { applyModelDefaults } from "../../config/defaults.js";
import { cloneConfigWithResolutionFacts } from "../../config/resolution-facts.js";
import { validateConfigObjectRaw } from "../../config/validation-core.js";
import { buildOpenAICompatibleLiveModels } from "../../plugin-sdk/provider-catalog-live-normalize.internal.js";
import { buildCatalogModel } from "../../plugin-sdk/provider-catalog.test-support.js";
import { withPluginMetadataSnapshotScope } from "../../plugins/current-plugin-metadata-snapshot.js";
import { loadPluginManifest, type PluginManifestProviderEndpoint } from "../../plugins/manifest.js";
import { makeEmptyPluginMetadataOwners } from "../../plugins/plugin-metadata-empty.test-support.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../../plugins/plugin-metadata-snapshot.types.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { registerSingleProviderPlugin } from "../../test-utils/plugin-registration.js";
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
  expect(model).toMatchObject({ api: "anthropic-messages", baseUrl: "https://example.test/v1" });
  expect(
    resolveAnthropicTransportOptions({ ...model, api: "anthropic-messages" }, { reasoning: "off" })
      .maxTokens,
  ).toBe(32_000);
});

const budgetProvider = "budget-compatible";
const budgetBaseUrl = "https://budget.example.test/v1";
const budgetApi = "anthropic-messages" as const;
const proxyBudgetRoute = {
  baseUrl: "https://proxy.example.test/v1",
  expectedBaseUrl: "https://proxy.example.test",
};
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
  expect(model.api).toBe(budgetApi);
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

describe("sparse catalog route budgets", () => {
  let minimaxProviderEndpoints: PluginManifestProviderEndpoint[] | undefined;

  beforeAll(() => {
    const manifest = loadPluginManifest(
      path.resolve(import.meta.dirname, "../../../extensions/minimax"),
    );
    assert(manifest.ok);
    minimaxProviderEndpoints = manifest.manifest.providerEndpoints;
  });

  it.each<{
    label: string;
    baseUrl?: string;
    expectedBaseUrl?: string;
    catalogBaseUrl?: string;
    maxTokens?: number;
    providerLimit?: number;
    filledProfile?: boolean;
    inheritApi?: boolean;
    expected: number[];
  }>([
    { label: "same route", expected: [65_536, 65_536] },
    { label: "filled profile", filledProfile: true, expected: [65_536, 65_536] },
    {
      label: "normalized route",
      baseUrl: "https://budget.example.test",
      expected: [65_536, 65_536],
    },
    { label: "inherited API", inheritApi: true, expected: [65_536, 65_536] },
    {
      label: "logical route",
      catalogBaseUrl: "https://api.minimax.io/anthropic",
      baseUrl: "https://api.minimaxi.com/anthropic",
      expectedBaseUrl: "https://api.minimaxi.com/anthropic",
      expected: [65_536, 65_536],
    },
    {
      label: "other route",
      ...proxyBudgetRoute,
      expected: [32_000, 48_384],
    },
    {
      label: "other route filled profile",
      ...proxyBudgetRoute,
      filledProfile: true,
      expected: [32_000, 48_384],
    },
    {
      label: "authored model on other route",
      ...proxyBudgetRoute,
      maxTokens: 8192,
      expected: [8192, 8192],
    },
    {
      label: "authored provider on other route",
      ...proxyBudgetRoute,
      providerLimit: 65_536,
      expected: [65_536, 65_536],
    },
  ])(
    "keeps sparse catalog budget ownership for $label",
    async ({
      baseUrl = budgetBaseUrl,
      expectedBaseUrl = "https://budget.example.test",
      catalogBaseUrl = budgetBaseUrl,
      maxTokens,
      providerLimit,
      filledProfile,
      inheritApi,
      expected,
    }) => {
      const provider = { api: budgetApi, baseUrl: catalogBaseUrl, models: [budgetRow()] };
      const metadata = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "budget-owner",
            providers: [budgetProvider],
            modelCatalog: { providers: { [budgetProvider]: provider } },
          },
          {
            id: "minimax",
            providers: ["minimax"],
            providerEndpoints: minimaxProviderEndpoints,
          },
        ],
      });
      const parsed = validateConfigObjectRaw({
        models: {
          providers: {
            [budgetProvider]: {
              ...(inheritApi ? {} : { api: budgetApi }),
              baseUrl,
              ...(providerLimit === undefined ? {} : { maxTokens: providerLimit }),
              models: [
                {
                  id: "budget-model",
                  name: "Configured name",
                  ...(maxTokens === undefined ? {} : { maxTokens }),
                  ...(filledProfile
                    ? { compat: budgetRow().compat, thinkingLevelMap: budgetRow().thinkingLevelMap }
                    : {}),
                },
              ],
            },
          },
        },
      });
      assert(parsed.ok);
      await withPluginMetadataSnapshotScope(metadata, async () => {
        const cfg = applyModelDefaults(parsed.config, {
          manifestRegistry: metadata.manifestRegistry,
        });
        expect(cfg.models?.providers?.[budgetProvider]?.models[0]?.maxTokens).toBe(
          maxTokens ?? 65_536,
        );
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
        expect(resolved).toMatchObject({
          api: budgetApi,
          baseUrl: expectedBaseUrl,
          maxTokens: maxTokens ?? 65_536,
        });
        expect(await requestBudgets(resolved)).toEqual(expected);
      });
    },
  );

  it.each<{
    label: string;
    target?: string;
    expectedBaseUrl?: string;
    catalogUrl?: string;
    pinnedModelUrl?: boolean;
    filledProfile?: boolean;
    authored?: "model" | "provider";
    expected: number[];
  }>([
    { label: "inherited API foreign route", expected: [32_000, 48_384] },
    { label: "filled profile foreign route", filledProfile: true, expected: [32_000, 48_384] },
    {
      label: "normalized route",
      target: "https://budget.example.test/v1/",
      expectedBaseUrl: "https://budget.example.test",
      expected: [65_536, 65_536],
    },
    {
      label: "model route wins",
      pinnedModelUrl: true,
      expectedBaseUrl: "https://budget.example.test",
      expected: [65_536, 65_536],
    },
    { label: "authored model", authored: "model", expected: [65_536, 65_536] },
    { label: "authored provider", authored: "provider", expected: [65_536, 65_536] },
    {
      label: "logical route",
      catalogUrl: "https://api.minimax.io/anthropic",
      target: "https://api.minimaxi.com/anthropic",
      expectedBaseUrl: "https://api.minimaxi.com/anthropic",
      expected: [65_536, 65_536],
    },
  ])(
    "rechecks unsaved cloned budget scope for $label",
    async ({
      label: _label,
      target = "https://proxy.example.test",
      expectedBaseUrl = "https://proxy.example.test",
      catalogUrl = "https://budget.example.test",
      pinnedModelUrl,
      filledProfile,
      authored,
      expected,
    }) => {
      const catalog = { api: budgetApi, baseUrl: catalogUrl, models: [budgetRow()] };
      const metadata = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "budget-owner",
            providers: [budgetProvider],
            modelCatalog: { providers: { [budgetProvider]: catalog } },
          },
          { id: "minimax", providers: ["minimax"], providerEndpoints: minimaxProviderEndpoints },
        ],
      });
      const parsed = validateConfigObjectRaw({
        models: {
          providers: {
            [budgetProvider]: {
              baseUrl: catalogUrl,
              ...(authored === "provider" ? { maxTokens: 65_536 } : {}),
              models: [
                {
                  id: "budget-model",
                  name: "Budget model",
                  ...(authored === "model" ? { maxTokens: 65_536 } : {}),
                  ...(pinnedModelUrl ? { baseUrl: catalogUrl } : {}),
                  ...(filledProfile
                    ? { compat: budgetRow().compat, thinkingLevelMap: budgetRow().thinkingLevelMap }
                    : {}),
                },
              ],
            },
          },
        },
      });
      assert(parsed.ok);
      await withPluginMetadataSnapshotScope(metadata, async () => {
        const original = applyModelDefaults(parsed.config, {
          manifestRegistry: metadata.manifestRegistry,
        });
        const clone = cloneConfigWithResolutionFacts(original);
        const entry = clone.models?.providers?.[budgetProvider];
        assert(entry);
        const outcomes: number[][] = [];
        for (const [cfg, route] of [
          [original, catalogUrl],
          [clone, target],
          [original, catalogUrl],
          [clone, catalogUrl],
        ] as const) {
          if (cfg === clone) {
            entry.baseUrl = route;
          }
          const registry = ModelRegistry.fromCapturedSources(
            AuthStorage.inMemory(),
            "/synthetic/models.json",
            {
              config: cfg,
              modelsJsonContents: null,
              pluginCatalogs: [],
              staticProviderConfigs: { [budgetProvider]: catalog },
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
          expect(resolved).toMatchObject({
            api: budgetApi,
            baseUrl: cfg === clone && route !== catalogUrl ? expectedBaseUrl : catalogUrl,
            maxTokens: 65_536,
          });
          outcomes.push(await requestBudgets(resolved));
        }
        expect(outcomes).toEqual([[65_536, 65_536], expected, [65_536, 65_536], [65_536, 65_536]]);
      });
    },
  );
});

it.each<{
  label: string;
  baseUrl?: string;
  expectedBaseUrl?: string;
  authored?: boolean;
  providerLimit?: number;
  staticOnly?: boolean;
  losingStatic?: boolean;
  expected: number[];
}>([
  { label: "same route", expected: [65_536, 65_536] },
  {
    label: "other route",
    ...proxyBudgetRoute,
    expected: [32_000, 48_384],
  },
  {
    label: "authored root on other route",
    ...proxyBudgetRoute,
    authored: true,
    expected: [65_536, 65_536],
  },
  {
    label: "authored provider on other route",
    ...proxyBudgetRoute,
    providerLimit: 65_536,
    expected: [65_536, 65_536],
  },
  {
    label: "losing same-route static catalog",
    ...proxyBudgetRoute,
    losingStatic: true,
    expected: [32_000, 48_384],
  },
  {
    label: "static fallback on other route",
    ...proxyBudgetRoute,
    staticOnly: true,
    expected: [32_000, 48_384],
  },
  { label: "static fallback on same route", staticOnly: true, expected: [65_536, 65_536] },
])(
  "keeps connection-only budget ownership for $label",
  async ({
    baseUrl = budgetBaseUrl,
    expectedBaseUrl = "https://budget.example.test",
    authored,
    providerLimit,
    staticOnly,
    losingStatic,
    expected,
  }) => {
    const provider = { api: budgetApi, baseUrl: budgetBaseUrl, models: [budgetRow()] };
    const cfg = {
      models: {
        providers: {
          [budgetProvider]: {
            api: budgetApi,
            baseUrl,
            models: [],
            ...(providerLimit === undefined ? {} : { maxTokens: providerLimit }),
          },
        },
      },
    };
    const metadata = createPluginMetadataSnapshotFixture();
    const registry = ModelRegistry.fromCapturedSources(
      AuthStorage.inMemory(),
      "/synthetic/models.json",
      {
        config: cfg,
        modelsJsonContents: authored
          ? JSON.stringify({ providers: { [budgetProvider]: provider } })
          : null,
        pluginCatalogs: [],
        staticProviderConfigs: staticOnly || authored ? {} : { [budgetProvider]: provider },
        pluginMetadataSnapshot: metadata,
      },
    );
    const fallback =
      staticOnly || losingStatic
        ? ModelRegistry.fromCapturedSources(
            AuthStorage.inMemory(),
            "/synthetic/static-models.json",
            {
              modelsJsonContents: null,
              pluginCatalogs: [],
              staticProviderConfigs: {
                [budgetProvider]: losingStatic
                  ? {
                      ...provider,
                      baseUrl,
                      models: [{ ...budgetRow(), maxTokens: 8192 }],
                    }
                  : provider,
              },
              pluginMetadataSnapshot: metadata,
            },
          )
        : undefined;
    const resolved = await resolveModelWithPreparedRegistry({
      provider: budgetProvider,
      modelId: "budget-model",
      modelRegistry: registry,
      cfg,
      manifestAlias: { provider: budgetProvider },
      runtimeHooks: budgetHooks(),
      preparedAuthProfile: {},
      ...(fallback
        ? { getStaticCatalogModel: () => fallback.find(budgetProvider, "budget-model") }
        : {}),
    });
    assert(resolved);
    expect(resolved).toMatchObject({ api: budgetApi, baseUrl: expectedBaseUrl, maxTokens: 65_536 });
    expect(await requestBudgets(resolved)).toEqual(expected);
  },
);

it.each([
  [
    "non-exact listed",
    "budget-model-next",
    { max_tokens: 65_536 },
    undefined,
    undefined,
    65_536,
    "discovered",
    [65_536, 65_536],
  ],
  [
    "non-exact provider",
    "budget-model-next",
    {},
    65_536,
    undefined,
    65_536,
    "discovered",
    [65_536, 65_536],
  ],
  [
    "prefix borrowed",
    "budget-model-next",
    {},
    undefined,
    undefined,
    65_536,
    undefined,
    [32_000, 48_384],
  ],
  [
    "account exact",
    "budget-model",
    {},
    undefined,
    "account",
    65_536,
    "discovered",
    [65_536, 65_536],
  ],
  [
    "account listed",
    "budget-model",
    { max_tokens: 8192 },
    24_576,
    "account",
    65_536,
    "discovered",
    [8192, 8192],
  ],
  [
    "account provider",
    "budget-model",
    {},
    24_576,
    "account",
    65_536,
    "discovered",
    [24_576, 24_576],
  ],
  [
    "configured listed",
    "budget-model",
    { max_tokens: 65_536 },
    undefined,
    "configured",
    undefined,
    "discovered",
    [65_536, 65_536],
  ],
  [
    "configured winner",
    "budget-model",
    { max_tokens: 8192 },
    undefined,
    "configured",
    65_536,
    "discovered",
    [65_536, 65_536],
  ],
] as const)(
  "keeps %s discovery budget ownership through the registry",
  async (_label, id, listed, providerLimit, policy, seedLimit, expectedSource, expected) => {
    const { maxTokens: _maxTokens, ...seed } = budgetRow();
    const parsed = validateConfigObjectRaw({
      models: {
        providers: {
          [budgetProvider]: {
            api: budgetApi,
            baseUrl: budgetBaseUrl,
            models: [{ ...seed, ...(seedLimit === undefined ? {} : { maxTokens: seedLimit }) }],
            ...(providerLimit === undefined ? {} : { maxTokens: providerLimit }),
          },
        },
      },
    });
    assert(parsed.ok);
    const fallback = parsed.config.models?.providers?.[budgetProvider];
    assert(fallback);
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
    const resolved: ProviderRuntimeModel | undefined = await resolveModelWithPreparedRegistry({
      provider: budgetProvider,
      modelId: id,
      modelRegistry: registry,
      manifestAlias: { provider: budgetProvider },
      runtimeHooks: budgetHooks(),
      preparedAuthProfile: {},
    });
    assert(resolved);
    expect(resolved.maxTokensSource).toBe(expectedSource);
    expect(await requestBudgets(resolved)).toEqual(expected);
  },
);

it("honors a declared dynamic hook budget before host completion", async () => {
  const registry = ModelRegistry.fromCapturedSources(
    AuthStorage.inMemory(),
    "/synthetic/models.json",
    {
      modelsJsonContents: null,
      pluginCatalogs: [],
      pluginMetadataSnapshot: createPluginMetadataSnapshotFixture(),
    },
  );
  const resolved = await resolveModelWithPreparedRegistry({
    provider: budgetProvider,
    modelId: "dynamic-model",
    modelRegistry: registry,
    manifestAlias: { provider: budgetProvider },
    preparedAuthProfile: {},
    runtimeHooks: {
      ...budgetHooks(),
      runProviderDynamicModel: () => ({
        ...budgetRow(),
        id: "dynamic-model",
        maxTokensSource: "discovered",
        provider: budgetProvider,
        api: budgetApi,
        baseUrl: budgetBaseUrl,
      }),
    },
  });
  assert(resolved);
  expect(await requestBudgets(resolved)).toEqual([65_536, 65_536]);
});

describe("catalog dynamic output budgets", () => {
  const providers = new Map<string, Awaited<ReturnType<typeof registerSingleProviderPlugin>>>();
  beforeAll(async () => {
    for (const pluginId of ["vercel-ai-gateway", "opencode-go"]) {
      const plugin = await loadBundledPluginFacade<{
        default: Parameters<typeof registerSingleProviderPlugin>[0];
      }>({ pluginId, artifactBasename: "index.js" });
      providers.set(pluginId, await registerSingleProviderPlugin(plugin.default));
    }
  });

  it.each([
    {
      providerId: "vercel-ai-gateway",
      id: "openai/gpt-5.4",
      baseUrl: "https://ai-gateway.vercel.sh",
      maxTokens: 128_000,
      reasoning: true,
      expected: [128_000, 128_000],
    },
    {
      providerId: "vercel-ai-gateway",
      id: "custom/provider-model",
      baseUrl: "https://ai-gateway.vercel.sh",
      maxTokens: 128_000,
      reasoning: false,
      expected: [32_000, 48_384],
    },
    {
      providerId: "opencode-go",
      id: "qwen3.8-max",
      baseUrl: "https://opencode.ai/inference/go/anthropic",
      maxTokens: 131_072,
      reasoning: true,
      expected: [131_072, 131_072],
    },
  ])(
    "honors only catalog dynamic declarations for $providerId/$id",
    async ({ providerId, id, baseUrl, maxTokens, reasoning, expected }) => {
      const provider = providers.get(providerId);
      assert(provider);
      const cfg = {
        models: {
          mode: "replace" as const,
          providers: { [providerId]: { api: budgetApi, baseUrl, models: [] } },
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
      let returned: ProviderRuntimeModel | null | undefined;
      const resolved = await resolveModelWithPreparedRegistry({
        provider: providerId,
        modelId: id,
        modelRegistry: registry,
        cfg,
        manifestAlias: { provider: providerId },
        preparedAuthProfile: {},
        runtimeHooks: {
          ...budgetHooks(),
          runProviderDynamicModel: ({ context }) => {
            returned = provider.resolveDynamicModel?.(context);
            return returned;
          },
        },
      });
      assert(returned && resolved);
      expect(returned).toMatchObject({ id, api: budgetApi, baseUrl, maxTokens, reasoning });
      expect(resolved).toMatchObject({ id, api: budgetApi, baseUrl, maxTokens, reasoning });
      expect(resolved.cost).toEqual(returned.cost);
      expect(await requestBudgets(resolved)).toEqual(expected);
    },
  );
});

describe("bundled normalizer output ownership", () => {
  const provider = "deepseek";
  const id = "deepseek-v4-pro";
  const native = "https://api.deepseek.com";
  const proxy = "https://proxy.example.test";
  const oldCost = { input: 1.74, output: 3.48, cacheRead: 0.145, cacheWrite: 0 };
  const currentCost = { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 0 };
  let metadata: ReturnType<typeof createPluginMetadataSnapshotFixture>;
  beforeAll(() => {
    const manifest = loadPluginManifest(
      path.resolve(import.meta.dirname, "../../../extensions/deepseek"),
    );
    assert(manifest.ok);
    metadata = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: provider,
          providers: [provider],
          modelCatalog: manifest.manifest.modelCatalog,
          providerEndpoints: manifest.manifest.providerEndpoints,
        },
      ],
    });
  });
  it.each<{
    label: string;
    native?: boolean;
    modelLimit?: number;
    providerLimit?: number;
    oldCost?: boolean;
    repeat?: boolean;
    rebind?: boolean;
    expectedSource?: "configured" | "discovered";
    expected: number[];
  }>([
    { label: "sparse proxy", expected: [32_000, 48_384] },
    {
      label: "native catalog",
      native: true,
      expectedSource: "discovered",
      expected: [384_000, 384_000],
    },
    {
      label: "authored model",
      modelLimit: 65_536,
      expectedSource: "configured",
      expected: [65_536, 65_536],
    },
    {
      label: "low authored model",
      modelLimit: 8192,
      expectedSource: "configured",
      expected: [8192, 8192],
    },
    {
      label: "authored catalog-sized cap with pricing refresh",
      modelLimit: 384_000,
      oldCost: true,
      expectedSource: "configured",
      expected: [384_000, 384_000],
    },
    {
      label: "different provider cap is not selected",
      providerLimit: 65_536,
      expected: [32_000, 48_384],
    },
    {
      label: "generated cap survives pricing clone",
      oldCost: true,
      repeat: true,
      expected: [32_000, 48_384],
    },
    {
      label: "scoped cap survives pricing clone and return",
      native: true,
      oldCost: true,
      rebind: true,
      expectedSource: "discovered",
      expected: [384_000, 384_000],
    },
  ])("preserves selected budget through $label", async (spec) => {
    const api = spec.native ? "openai-completions" : "anthropic-messages";
    const parsed = validateConfigObjectRaw({
      models: {
        providers: {
          [provider]: {
            api,
            baseUrl: spec.native ? native : proxy,
            ...(spec.providerLimit === undefined ? {} : { maxTokens: spec.providerLimit }),
            models: [
              {
                id,
                name: "DeepSeek V4 Pro",
                ...(spec.modelLimit === undefined ? {} : { maxTokens: spec.modelLimit }),
                ...(spec.oldCost ? { contextWindow: 1_000_000, cost: oldCost } : {}),
              },
            ],
          },
        },
      },
    });
    assert(parsed.ok);
    let cfg = parsed.config;
    for (let pass = 0; pass < (spec.repeat || spec.rebind ? 3 : 1); pass++) {
      const baseUrl = spec.rebind && pass === 1 ? proxy : spec.native ? native : proxy;
      if (spec.rebind && pass > 0) {
        cfg = cloneConfigWithResolutionFacts(cfg);
        cfg.models!.providers![provider]!.baseUrl = baseUrl;
      }
      cfg = withPluginMetadataSnapshotScope(metadata, () =>
        applyModelDefaults(cfg, { manifestRegistry: metadata.manifestRegistry }),
      );
      const registry = ModelRegistry.fromCapturedSources(
        AuthStorage.inMemory(),
        "/synthetic/models.json",
        {
          config: cfg,
          modelsJsonContents: null,
          pluginCatalogs: [],
          pluginMetadataSnapshot: metadata,
        },
      );
      const model: ProviderRuntimeModel | undefined = await resolveModelWithPreparedRegistry({
        provider,
        modelId: id,
        modelRegistry: registry,
        cfg,
        manifestAlias: { provider },
        runtimeHooks: budgetHooks(),
        preparedAuthProfile: {},
      });
      assert(model);
      expect(model).toMatchObject({ api, baseUrl, maxTokens: spec.modelLimit ?? 384_000 });
      expect(model.cost).toMatchObject(
        spec.oldCost && spec.modelLimit === undefined && pass === 0 ? oldCost : currentCost,
      );
      expect(model.maxTokensSource).toBe(
        spec.rebind && pass === 1 ? undefined : spec.expectedSource,
      );
      if (api === "anthropic-messages") {
        expect(await requestBudgets(model)).toEqual(spec.expected);
      }
    }
  });
});
