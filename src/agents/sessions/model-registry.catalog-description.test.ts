import fs from "node:fs/promises";
import path from "node:path";
import { assert, describe, expect, it, vi } from "vitest";
import { buildAnthropicRequest } from "../../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../../packages/ai/src/transports/anthropic-transport-options.js";
import { copyModelOutputLimit } from "../../config/model-provider-rows.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import { resolveRemoteCatalogUrl } from "../../model-catalog/remote-config.js";
import { withRemoteModelCatalogSnapshot } from "../../model-catalog/remote-overlay.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import {
  captureProfileDefaultSources,
  prepareProviderManifestModelDefaults,
} from "../../plugins/provider-manifest-defaults.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import { createOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
  loadPersistedPluginModelCatalogsReadOnly,
  encodePluginModelCatalogRelativePath,
} from "../plugin-model-catalog.js";
import { AuthStorage } from "./auth-storage.js";
import { parseRegistryRuntimeModels } from "./model-registry-runtime-model.js";
import {
  captureProviderSource,
  readGeneratedPluginModelCatalogProviders,
} from "./model-registry-sources.js";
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

it.each<{
  label: string;
  expectedSource?: "configured" | "discovered";
  sameRoute: boolean;
  savedLimit?: number;
  hostedLimit?: number;
  configuredLimit?: number;
  authored?: { route: "same" | "foreign"; maxTokens?: number; models?: false };
  expectedWire: number[];
}>([
  {
    label: "other route absent saved cap",
    expectedSource: undefined,
    sameRoute: false,
    savedLimit: undefined,
    hostedLimit: 65_536,
    configuredLimit: undefined,
    expectedWire: [32_000, 48_384],
  },
  {
    label: "same route absent saved cap",
    expectedSource: "discovered",
    sameRoute: true,
    savedLimit: undefined,
    hostedLimit: 65_536,
    configuredLimit: undefined,
    expectedWire: [65_536, 65_536],
  },
  {
    label: "saved cap is selected",
    expectedSource: "discovered",
    sameRoute: false,
    savedLimit: 65_536,
    hostedLimit: undefined,
    configuredLimit: undefined,
    expectedWire: [65_536, 65_536],
  },
  {
    label: "different saved cap loses to hosted",
    expectedSource: undefined,
    sameRoute: false,
    savedLimit: 8192,
    hostedLimit: 65_536,
    configuredLimit: undefined,
    expectedWire: [32_000, 48_384],
  },
  {
    label: "equal saved cap loses to hosted",
    expectedSource: "discovered",
    sameRoute: false,
    savedLimit: 65_536,
    hostedLimit: 65_536,
    configuredLimit: undefined,
    expectedWire: [65_536, 65_536],
  },
  {
    label: "authored config cap wins",
    expectedSource: "configured",
    sameRoute: false,
    savedLimit: undefined,
    hostedLimit: 65_536,
    configuredLimit: 8192,
    expectedWire: [8192, 8192],
  },
  {
    label: "authored foreign route borrows cap",
    sameRoute: true,
    savedLimit: 65_536,
    authored: { route: "foreign" },
    expectedWire: [32_000, 48_384],
  },
  {
    label: "authored same route inherits cap",
    sameRoute: true,
    savedLimit: 65_536,
    authored: { route: "same" },
    expectedSource: "discovered",
    expectedWire: [65_536, 65_536],
  },
  {
    label: "authored foreign cap wins",
    sameRoute: true,
    savedLimit: 65_536,
    authored: { route: "foreign", maxTokens: 8192 },
    expectedSource: "configured",
    expectedWire: [8192, 8192],
  },
  {
    label: "provider override retains model route",
    sameRoute: true,
    savedLimit: 65_536,
    authored: { route: "foreign", models: false },
    expectedSource: "discovered",
    expectedWire: [65_536, 65_536],
  },
])(
  "keeps the winning catalog budget declaration on its route: $label",
  async ({
    label: _label,
    sameRoute,
    savedLimit,
    hostedLimit,
    configuredLimit,
    authored,
    expectedWire,
    expectedSource,
  }) => {
    const state = await createOpenClawTestState({ label: "late-catalog-budget" });
    try {
      const agentDir = state.agentDir();
      await fs.mkdir(agentDir, { recursive: true });
      const provider = "late-compatible";
      const pluginId = "late-owner";
      const id = "late-model";
      const api = "anthropic-messages" as const;
      const routeA = "https://catalog.example.test/v1";
      const routeB = sameRoute ? routeA : "https://saved.example.test/v1";
      const sourceRow = {
        id,
        name: "Saved model",
        reasoning: true,
        input: ["text"],
        contextWindow: 128_000,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        ...(savedLimit === undefined ? {} : { maxTokens: savedLimit }),
      };
      const contents = JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: { [provider]: { api, baseUrl: routeB, models: [sourceRow] } },
      });
      await replacePersistedPluginModelCatalogs({
        agentDir,
        env: state.env,
        pluginCatalogWrites: { [encodePluginModelCatalogRelativePath(pluginId)]: contents },
      });
      const saved = loadPersistedPluginModelCatalogsReadOnly(agentDir);
      expect(saved).toHaveLength(1);
      const [savedCatalog] = saved;
      assert(savedCatalog);
      const persisted = JSON.parse(savedCatalog.contents).providers[provider].models[0];
      expect(Object.hasOwn(persisted, "maxTokens")).toBe(savedLimit !== undefined);
      if (savedLimit !== undefined) {
        expect(persisted.maxTokens).toBe(savedLimit);
      }
      const authoredBaseUrl =
        authored?.route === "foreign" ? "https://authored.example.test/v1" : routeB;
      const authoredContents = authored
        ? JSON.stringify({
            providers: {
              [provider]: {
                api,
                baseUrl: authoredBaseUrl,
                models:
                  authored.models === false
                    ? []
                    : [{ ...sourceRow, maxTokens: authored.maxTokens }],
              },
            },
          })
        : null;
      if (authoredContents !== null) {
        await fs.writeFile(path.join(agentDir, "models.json"), authoredContents);
      }
      const metadata = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: pluginId,
            providers: [provider],
            modelCatalog: {
              discovery: { [provider]: "refreshable" },
              providers: { [provider]: { api, baseUrl: routeA, models: [] } },
            },
          },
        ],
      });
      const config =
        configuredLimit === undefined
          ? undefined
          : {
              models: {
                providers: {
                  [provider]: {
                    api,
                    baseUrl: routeB,
                    models: [
                      { ...sourceRow, input: ["text" as const], maxTokens: configuredLimit },
                    ],
                  },
                },
              },
            };
      const model: ProviderRuntimeModel | undefined = withRemoteModelCatalogSnapshot(
        {
          sourceUrl: resolveRemoteCatalogUrl({}),
          generatedAt: 1,
          revision: "late-fixture",
          recommendations: {},
          providers: {
            [provider]: {
              api,
              baseUrl: routeA,
              models: [
                {
                  id,
                  name: "Hosted model",
                  reasoning: true,
                  input: ["text"],
                  contextWindow: 128_000,
                  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
                  ...(hostedLimit === undefined ? {} : { maxTokens: hostedLimit }),
                },
              ],
            },
          },
          pricing: {},
          upstreamPricing: {},
        },
        () => {
          const registry = ModelRegistry.fromCapturedSources(
            AuthStorage.inMemory({ [provider]: { type: "api_key", key: "fixture-key" } }),
            path.join(agentDir, "models.json"),
            {
              config,
              modelsJsonContents: authoredContents,
              pluginCatalogs: saved,
              pluginMetadataSnapshot: metadata,
            },
          );
          expect(registry.getError()).toBeUndefined();
          return authored
            ? registry.fork(AuthStorage.inMemory()).find(provider, id)
            : registry.find(provider, id);
        },
      );
      assert(model);
      const selectedLimit = configuredLimit ?? authored?.maxTokens ?? hostedLimit ?? savedLimit;
      const selectedBaseUrl = authored && authored.models !== false ? authoredBaseUrl : routeB;
      expect(model).toMatchObject({ id, api, baseUrl: selectedBaseUrl, maxTokens: selectedLimit });
      expect(model.maxTokensSource).toBe(expectedSource);
      const candidates = [model];
      if (authored) {
        const { headers, ...recaptureModel } = model;
        expect(headers).toBeUndefined();
        copyModelOutputLimit(model, recaptureModel);
        const [recaptured] = parseRegistryRuntimeModels(
          {
            [provider]: captureProviderSource(
              { api, baseUrl: selectedBaseUrl, models: [recaptureModel] },
              "static",
            ),
          },
          new Map(),
        );
        assert(recaptured);
        expect(recaptured).toMatchObject({
          api,
          baseUrl: selectedBaseUrl,
          maxTokens: selectedLimit,
        });
        candidates.push(recaptured);
        const { contextWindow, cost } = recaptureModel;
        assert(typeof contextWindow === "number");
        assert(typeof cost.input === "number" && typeof cost.output === "number");
        assert(typeof cost.cacheRead === "number" && typeof cost.cacheWrite === "number");
        const registeredRow = {
          ...recaptureModel,
          contextWindow,
          cost: {
            input: cost.input,
            output: cost.output,
            cacheRead: cost.cacheRead,
            cacheWrite: cost.cacheWrite,
          },
        };
        copyModelOutputLimit(recaptureModel, registeredRow);
        const registration = ModelRegistry.inMemory(AuthStorage.inMemory());
        registration.registerProvider(provider, {
          api,
          baseUrl: selectedBaseUrl,
          models: [registeredRow],
        });
        const registered: ProviderRuntimeModel | undefined = registration.find(provider, id);
        assert(registered);
        expect(registered).toMatchObject({
          api,
          baseUrl: selectedBaseUrl,
          maxTokens: selectedLimit,
        });
        expect(registered.maxTokensSource).toBe(
          expectedSource === "configured" ? "discovered" : expectedSource,
        );
        candidates.push(registered);
      }
      for (const candidate of candidates) {
        const budgets: number[] = [];
        for (const reasoning of ["off", "max"] as const) {
          expect(candidate.api).toBe(api);
          const selected = { ...candidate, api };
          const { params } = await buildAnthropicRequest(
            selected,
            { messages: [] },
            resolveAnthropicTransportOptions(selected, { reasoning }),
            "transport",
            false,
            false,
          );
          assert(params.max_tokens !== undefined);
          budgets.push(params.max_tokens);
        }
        const after = loadPersistedPluginModelCatalogsReadOnly(agentDir);
        expect(after).toEqual(saved);
        expect(budgets).toEqual(expectedWire);
      }
      if (authoredContents !== null) {
        expect(await fs.readFile(path.join(agentDir, "models.json"), "utf8")).toBe(
          authoredContents,
        );
      }
    } finally {
      await state.cleanup();
    }
  },
);
