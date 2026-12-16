import path from "node:path";
import { assert, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { createModelCatalogDecisions } from "../../agents/model-catalog-decisions.js";
import { buildPreparedModelCatalogSnapshot } from "../../agents/model-catalog.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { PLUGIN_MODEL_CATALOG_GENERATED_BY } from "../../agents/plugin-model-catalog.js";
import { markPreparedModelCatalogFull } from "../../agents/prepared-model-runtime.full-catalog.js";
import { createCatalogAttemptReporter } from "../../agents/prepared-model-runtime.publication-events.js";
import { AuthStorage } from "../../agents/sessions/auth-storage.js";
import { ModelRegistry } from "../../agents/sessions/model-registry.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createApiScopedProviderStream } from "../../plugin-sdk/provider-model-shared.js";
import { withPluginMetadataSnapshotScope } from "../../plugins/current-plugin-metadata-snapshot.js";
import { loadPluginManifest } from "../../plugins/manifest.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import type { ProviderPlugin } from "../../plugins/provider-plugin.types.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { loadBundledPluginFacade } from "../../test-utils/bundled-plugin-public-surface.js";
import { buildModelsListResult, prepareModelsListResult } from "./models-list-result.js";
import {
  createModelsListTestContext,
  modelAuthStore,
  requestModelsList,
} from "./models-list-result.openai-routes.test-support.js";

const metadataSnapshot = createPluginMetadataSnapshotFixture();
const modelConfig: OpenClawConfig = {
  agents: {
    defaults: {
      model: { primary: "openai/gpt-5.6-sol" },
      models: { "openai/*": {}, "openai/gpt-5.6-sol": {} },
    },
  },
};
const openaiModel = {
  id: "gpt-5.6-sol",
  name: "GPT-5.6 Sol",
  provider: "openai",
  api: "openai-responses" as const,
  baseUrl: "https://api.openai.com/v1",
};
function oauth(label: string): AuthProfileStore["profiles"][string] {
  return {
    type: "oauth",
    provider: "openai",
    access: `${label}-access-token`,
    refresh: `${label}-refresh-token`,
    expires: Date.now() + 30 * 60_000,
  };
}
const emptyAuthStore = { version: 1, profiles: {} } as const;
const rejectedKey = { type: "api_key" as const, provider: "openai", key: "rejected-api-key" };
const rejected = (profileId: string) => ({
  provider: "openai",
  profileId,
  status: "auth-rejected" as const,
});
type DecisionOptions = Parameters<typeof createModelCatalogDecisions>[0];
function decisions(
  snapshot: DecisionOptions["snapshot"],
  preparedAuthStore: AuthProfileStore = emptyAuthStore,
  cfg = modelConfig,
  preferredProfileId?: string,
) {
  return createModelCatalogDecisions({
    cfg,
    agentId: "main",
    snapshot,
    metadataSnapshot,
    preparedAuthStore,
    preferredProfileId,
  });
}

function preloaded(
  config: OpenClawConfig,
  snapshot: Parameters<typeof createModelCatalogDecisions>[0]["snapshot"],
  catalogProjector: ReturnType<typeof createModelCatalogDecisions>,
  includeDefaultModels?: boolean,
) {
  return {
    source: {
      kind: "gateway" as const,
      context: createModelsListTestContext({
        cfg: config,
        catalog: [],
        preparedAuthStore: emptyAuthStore,
        metadataSnapshot,
      }),
    },
    params: { view: "configured" as const, includeDefaultModels },
    preloadedCatalog: { agentId: "main", config, snapshot },
    preloadedOnly: true,
    catalogProjector,
  };
}

it("discloses failed acquisition scopes on retained configured models", async () => {
  const reporter = createCatalogAttemptReporter(
    {},
    { key: "synthetic", pluginFingerprint: "synthetic", credentials: {} },
    () => true,
  );
  const snapshot = reporter.withRefreshStatus({
    entries: [openaiModel],
    routeVariants: [openaiModel],
    providerOutcomes: [{ provider: "openai", status: "ready" }],
  });
  const projector = decisions(snapshot);
  const prepared = await prepareModelsListResult(preloaded(modelConfig, snapshot, projector));
  const models = prepared.read().models;
  expect(models.length).toBeGreaterThan(0);
  reporter.failed(new Error("private endpoint and credential must not escape"), [
    "openai",
    "private-provider",
  ]);
  reporter.failed(new Error("private native failure"), [], "native");
  expect(prepared.read()).toMatchObject({
    models,
    refreshFailed: true,
    refreshFailures: [
      { acquisition: "provider", provider: "openai" },
      { acquisition: "provider" },
      { acquisition: "native" },
    ],
    providerOutcomes: [{ provider: "openai", status: "ready" }],
  });
  expect(projector.snapshot.refreshFailures).toEqual(snapshot.refreshFailures);
  expect(JSON.stringify(prepared.read())).not.toContain("private");
  const respond = await requestModelsList(
    createModelsListTestContext({
      cfg: modelConfig,
      catalog: [openaiModel],
      catalogComplete: true,
      preparedAuthStore: emptyAuthStore,
      metadataSnapshot,
      catalogDiagnostics: snapshot,
    }),
    { agentId: "main", view: "configured", includeDetails: true },
  );
  expect(respond.mock.calls[0]?.[0]).toBe(true);
  expect(respond.mock.calls[0]?.[1]).toMatchObject({
    refreshFailed: true,
    refreshFailures: prepared.read().refreshFailures,
  });
  expect(JSON.stringify(respond.mock.calls[0]?.[1])).not.toContain("private");
  reporter.published(["openai", "private-provider"], "provider");
  expect(prepared.read()).toMatchObject({
    models,
    refreshFailed: true,
    refreshFailures: [{ acquisition: "native" }],
  });
  reporter.published(undefined, "native");
  expect(prepared.read()).not.toHaveProperty("refreshFailed");
  expect(prepared.read()).not.toHaveProperty("refreshFailures");
  expect(projector.snapshot.refreshFailures).toBeUndefined();
});

it("omits endpoint-shaped acquisition identifiers even from the all view", async () => {
  const reporter = createCatalogAttemptReporter(
    {},
    { key: "synthetic", pluginFingerprint: "synthetic", credentials: {} },
    () => true,
  );
  reporter.failed(new Error("private error"), ["https://private.invalid/account"], "native");
  const context = createModelsListTestContext({
    cfg: {},
    catalog: [],
    catalogComplete: true,
    preparedAuthStore: emptyAuthStore,
    metadataSnapshot,
    catalogDiagnostics: reporter.withRefreshStatus({ entries: [], routeVariants: [] }),
  });
  const respond = await requestModelsList(context, { view: "all", includeDetails: true });
  expect(respond.mock.calls[0]?.[0]).toBe(true);
  expect(respond.mock.calls[0]?.[1]).toMatchObject({
    refreshFailed: true,
    refreshFailures: [{ acquisition: "native" }],
  });
  expect(JSON.stringify(respond.mock.calls[0]?.[1])).not.toContain("private");
});

it.each([false, true])("preserves rejection on refresh failure=%s", async (unavailable) => {
  const reporter = createCatalogAttemptReporter(
    {},
    { key: "synthetic", pluginFingerprint: "synthetic", credentials: {} },
    () => true,
  );
  const providerOutcomes = [
    rejected("openai:chatgpt"),
    ...(unavailable ? [{ provider: "unreachable", status: "unavailable" as const }] : []),
  ];
  const context = createModelsListTestContext({
    cfg: {},
    catalog: [],
    catalogComplete: true,
    preparedAuthStore: emptyAuthStore,
    metadataSnapshot,
    catalogDiagnostics: reporter.withRefreshStatus({
      entries: [],
      routeVariants: [],
      providerOutcomes,
    }),
  });

  await expect(
    buildModelsListResult({ source: { kind: "gateway", context }, params: { view: "all" } }),
  ).resolves.toEqual({
    models: [],
    providerOutcomes,
    ...(unavailable
      ? {
          refreshFailed: true,
          refreshFailures: [{ acquisition: "provider", provider: "unreachable" }],
        }
      : {}),
  });
});

it.each([false, true])(
  "marks API-key rejection unavailable (catalog=%s)",
  async (catalogRejection) => {
    const config = { ...modelConfig, auth: { order: { openai: ["openai:chatgpt"] } } };
    const snapshot = markPreparedModelCatalogFull({
      entries: [openaiModel],
      routeVariants: [openaiModel],
      providerOutcomes: [
        {
          ...rejected("openai:chatgpt"),
          ...(catalogRejection ? { rejectionScope: "catalog" as const } : {}),
        },
      ],
    });
    const projector = decisions(
      snapshot,
      modelAuthStore(
        {
          "openai:chatgpt": rejectedKey,
          "openai:other": oauth("accepted"),
        },
        catalogRejection
          ? {
              "openai:chatgpt": {
                disabledUntil: 2_000_000_000_000,
                disabledReason: "auth_permanent",
              },
            }
          : undefined,
      ),
      config,
      "openai:chatgpt",
    );
    await expect(
      buildModelsListResult({ ...preloaded(config, snapshot, projector, false), agentId: "main" }),
    ).resolves.toEqual({
      models: [
        expect.objectContaining({
          id: "gpt-5.6-sol",
          available: false,
          unavailableReason: "auth-failed",
        }),
      ],
      providerOutcomes: [rejected("openai:chatgpt")],
    });
  },
);

it("does not apply one profile rejection to a different selected profile", () => {
  const subscriptionModel = {
    ...openaiModel,
    api: "openai-chatgpt-responses" as const,
    baseUrl: "https://chatgpt.com/backend-api/codex",
  };
  const snapshot = {
    entries: [subscriptionModel],
    routeVariants: [subscriptionModel],
    providerOutcomes: [rejected("openai:rejected")],
  };
  const projector = decisions(
    snapshot,
    modelAuthStore({ "openai:rejected": oauth("rejected"), "openai:accepted": oauth("accepted") }),
    modelConfig,
    "openai:accepted",
  );

  expect(projector.evaluateEntry(subscriptionModel, [subscriptionModel])).toMatchObject({
    availability: true,
    selectedProfileId: "openai:accepted",
  });
});

it.each([false, true])("isolates ClawRouter cooldowns (managed=%s)", async (managed) => {
  const bundled = loadPluginManifest(path.resolve("extensions", "clawrouter"), false);
  assert(bundled.ok);
  expect(bundled.manifest.managesOwnAvailability).toBe(true);
  const scopedMetadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [{ ...bundled.manifest, managesOwnAvailability: managed }],
  });
  const limited = "anthropic/limited";
  const sibling = "openai/healthy";
  const catalog = [limited, sibling].map((id) => ({ id, name: id, provider: "clawrouter" }));
  const now = Date.now();
  const until = now + 15 * 60 * 60_000;
  const keyUntil = now + 60_000;
  for (const [cooldownReason, disabledUntil] of [
    ["rate_limit", keyUntil],
    ["rate_limit", now - 1],
    ["timeout", keyUntil],
    ["timeout", now - 1],
  ] as const) {
    const localCooldown = !managed || cooldownReason === "timeout";
    const context = createModelsListTestContext({
      catalog,
      metadataSnapshot: scopedMetadataSnapshot,
      preparedAuthStore: {
        version: 1,
        profiles: { shared: { provider: "clawrouter", type: "api_key", key: "fixture" } },
        usageStats: {
          shared: {
            cooldownReason,
            cooldownModel: limited,
            cooldownUntil: until,
            disabledReason: "billing",
            disabledUntil,
          },
        },
      },
    });
    const respond = await withPluginMetadataSnapshotScope(
      scopedMetadataSnapshot,
      () => requestModelsList(context, { view: "all" }),
      { trustConfigIdentity: true },
    );
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        models: expect.arrayContaining([
          expect.objectContaining({
            id: limited,
            ...(!localCooldown && disabledUntil !== keyUntil
              ? { available: true }
              : {
                  available: false,
                  unavailableReason: "cooldown",
                  unavailableUntil: localCooldown ? until : keyUntil,
                }),
          }),
          expect.objectContaining({
            id: sibling,
            ...(disabledUntil === keyUntil
              ? { available: false, unavailableReason: "cooldown", unavailableUntil: keyUntil }
              : { available: true }),
          }),
        ]),
      }),
      undefined,
    );
    if (!localCooldown && disabledUntil !== keyUntil) {
      const serialized = JSON.stringify(respond.mock.calls[0]?.[1]);
      expect(serialized).not.toContain('"unavailableUntil"');
      expect(serialized).not.toContain('"unavailableReason"');
    }
  }
});

it.each([false, true])("projects cooldown only when unavailable (%s)", async (available) => {
  const cooldown = {
    unavailableReason: "cooldown" as const,
    unavailableUntil: 2_000_000_000_000,
  };
  const config = {
    agents: { defaults: { models: { "custom/test-model": {} } } },
  } as OpenClawConfig;
  const model = { id: "test-model", name: "Test Model", provider: "custom" };
  const snapshot = markPreparedModelCatalogFull({ entries: [model], routeVariants: [model] });
  const projector = decisions(snapshot, emptyAuthStore, config);
  const evaluateEntry = vi.spyOn(projector, "evaluateEntry").mockReturnValue({
    availability: available,
    ...cooldown,
    routeResolution: null,
  });
  const evaluateNative = vi.spyOn(projector, "evaluateNative");
  const prepared = await prepareModelsListResult(preloaded(config, snapshot, projector));

  const agentRuntime = expect.objectContaining({ id: "openclaw", source: "implicit" });
  expect(prepared.read().models).toEqual([
    { ...model, agentRuntime, tags: ["configured"], available, ...(available ? {} : cooldown) },
  ]);
  const hostEvaluations = evaluateEntry.mock.calls.length;
  evaluateNative.mockReturnValue({ availability: true, routeResolution: null });
  expect(prepared.read().models).toEqual([
    { ...model, agentRuntime, tags: ["configured"], available: true },
  ]);
  evaluateNative.mockReturnValue({ availability: false, routeResolution: null });
  expect(prepared.read().models).toEqual([
    { ...model, agentRuntime, tags: ["configured"], available: false },
  ]);
  expect(evaluateEntry).toHaveBeenCalledTimes(hostEvaluations);
});

it.each([
  ["openai-responses", true],
  ["openai-completions", true],
  ["google-generative-ai", true],
  ["anthropic-messages", false],
] as const)(
  "publishes discovered audio inputs without widening runtime inputs for %s",
  async (api, supported) => {
    const provider = "clawrouter";
    const id = "example/unknown-audio-model";
    const metadata = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: provider,
          providers: [provider],
          modelCatalog: { discovery: { clawrouter: "runtime" } },
        },
      ],
    });
    const registry = ModelRegistry.fromCapturedSources(
      AuthStorage.inMemory(),
      "/unused/models.json",
      {
        modelsJsonContents: null,
        pluginMetadataSnapshot: metadata,
        pluginCatalogs: [
          {
            pluginId: provider,
            contents: JSON.stringify({
              generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
              providers: {
                clawrouter: {
                  api,
                  baseUrl: "https://router.example/v1",
                  models: [{ id, input: ["text", "image", "audio"] }],
                },
              },
            }),
          },
        ],
      },
    );
    expect(registry.find(provider, id)?.input).toEqual(["text", "image"]);
    const snapshot = await buildPreparedModelCatalogSnapshot({
      config: {},
      agentDir: "/unused",
      authCredentials: {},
      models: registry.getAll(),
      metadataSnapshot: metadata,
      includeProviderPluginAugmentation: false,
      providerOutcomes: [{ provider, status: "ready" }],
    });
    const context = createModelsListTestContext({
      metadataSnapshot: metadata,
      catalog: snapshot.entries,
      catalogComplete: true,
      preparedAuthStore: modelAuthStore({
        "clawrouter:default": { type: "api_key", provider, key: "fixture" },
      }),
      catalogDiagnostics: { providerOutcomes: [{ provider, status: "ready" }] },
    });
    const respond = await requestModelsList(context, {
      agentId: "main",
      provider,
      includeDetails: true,
      refresh: true,
    });
    expect(respond.mock.calls[0]?.[1]).toMatchObject({
      models: [{ provider, id, input: ["text", "image", "audio"] }],
    });
    if (supported) {
      expect(respond.mock.calls[0]?.[1]).toHaveProperty("models.0.dictationAudio", true);
    } else {
      expect(respond.mock.calls[0]?.[1]).not.toHaveProperty("models.0.dictationAudio");
    }
  },
);

it.each(["auto", "websocket", "websocket-cached"] as const)(
  "offers audio for an embedded Responses turn whose request guard requires HTTP despite %s",
  async (transport) => {
    const config: OpenClawConfig = {
      agents: {
        defaults: {
          thinkingDefault: "persistent",
          models: {
            [`openai/${openaiModel.id}`]: {
              agentRuntime: { id: "openclaw" },
              params: { transport },
            },
          },
        },
      },
    };
    const entry: ModelCatalogEntry = {
      ...openaiModel,
      reasoning: true,
      compat: { thinkingLevels: ["high", "persistent"] },
      input: ["text", "audio"],
    };
    const snapshot = markPreparedModelCatalogFull({ entries: [entry], routeVariants: [entry] });
    const projector = decisions(snapshot, emptyAuthStore, config);
    const available = { availability: true, routeResolution: null } as const;
    vi.spyOn(projector, "evaluateEntry").mockReturnValue(available);
    vi.spyOn(projector, "evaluateNative").mockReturnValue(available);
    const { models } = await buildModelsListResult(preloaded(config, snapshot, projector));
    expect(models[0]).toMatchObject({
      available: true,
      agentRuntime: { id: "openclaw" },
      dictationAudio: true,
      thinkingDefault: "persistent",
    });
  },
);

it.each([
  { provider: "apple-fm", api: "openai-completions", supported: false },
  { provider: "ollama", api: "openai-completions", supported: true },
  { provider: "ollama", api: "openai-completions", supported: false, stringOnly: true },
  { provider: "google", api: "google-generative-ai", supported: true },
  { provider: "google", api: "openai-completions", supported: true },
] as const)(
  "projects the prepared encoder without starting its stream %j",
  async ({ provider, api, supported, stringOnly }) => {
    const entry: ModelCatalogEntry = {
      id: "system",
      name: "System",
      provider,
      api,
      input: ["text", "audio"],
      compat: stringOnly ? { requiresStringContent: true } : undefined,
    };
    const cfg: OpenClawConfig = {
      agents: {
        defaults: { models: { [`${provider}/system`]: { agentRuntime: { id: "openclaw" } } } },
      },
    };
    const snapshot = markPreparedModelCatalogFull({ entries: [entry], routeVariants: [entry] });
    const pluginRegistry = createEmptyPluginRegistry();
    const createStreamFn = () => undefined;
    const registered: ProviderPlugin =
      provider === "google"
        ? (
            await loadBundledPluginFacade<{ buildGoogleProvider(): ProviderPlugin }>({
              pluginId: "google",
              artifactBasename: "api.js",
            })
          ).buildGoogleProvider()
        : {
            id: provider,
            label: provider,
            auth: [],
            createStreamFn:
              provider === "ollama"
                ? createApiScopedProviderStream(["ollama"], createStreamFn)
                : createStreamFn,
          };
    assert(registered.createStreamFn);
    const startStream = vi.fn(() => {
      throw new Error("Model listing must not start a stream");
    });
    registered.createStreamFn = new Proxy(registered.createStreamFn, { apply: startStream });
    pluginRegistry.providers = [{ pluginId: provider, source: "test", provider: registered }];
    const projector = createModelCatalogDecisions({
      cfg,
      agentId: "main",
      snapshot,
      metadataSnapshot,
      preparedAuthStore: emptyAuthStore,
      pluginRegistry,
    });
    const available = { availability: true, routeResolution: null } as const;
    vi.spyOn(projector, "evaluateEntry").mockReturnValue(available);
    vi.spyOn(projector, "evaluateNative").mockReturnValue(available);
    const { models } = await buildModelsListResult(preloaded(cfg, snapshot, projector));
    expect(models[0]).toMatchObject({ provider, available: true });
    expect(models[0]?.dictationAudio).toBe(supported ? true : undefined);
    expect(startStream).not.toHaveBeenCalled();
  },
);
