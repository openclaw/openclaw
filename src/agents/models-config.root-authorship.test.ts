import fs from "node:fs/promises";
import path from "node:path";
import { serializeModelRequestBody } from "@openclaw/ai/internal/shared";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { buildAnthropicRequest } from "../../packages/ai/src/transports/anthropic-messages.js";
import { resolveAnthropicTransportOptions } from "../../packages/ai/src/transports/anthropic-transport-options.js";
import { buildOpenAIResponsesParams } from "../../packages/ai/src/transports/openai-responses-params-internal.js";
import { materializeRuntimeConfig } from "../config/materialize.js";
import { cloneConfigWithResolutionFacts } from "../config/resolution-facts.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { validateConfigObjectRaw } from "../config/validation-core.js";
import * as privateFileStoreRuntime from "../infra/private-file-store.js";
import { buildOpenAICompatibleLiveModels } from "../plugin-sdk/provider-catalog-live-normalize.internal.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { captureProviderCatalogExpiries } from "../plugins/provider-catalog-expiry.js";
import { extractModelCompat } from "../plugins/provider-model-compat.js";
import type { ProviderPlugin } from "../plugins/types.js";
import {
  createOpenClawTestState,
  type OpenClawTestState as State,
} from "../test-utils/openclaw-test-state.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "./auth-profiles/runtime-snapshots.js";
import {
  configForProviders,
  modelDefinition,
  providerEntry,
} from "./model-auth.fixtures.test-support.js";
import {
  prepareImplicitProviderStaticCatalog,
  resolveImplicitProviders,
} from "./models-config.providers.implicit.js";

const { discoverProviders } = vi.hoisted(() => ({ discoverProviders: vi.fn() }));
vi.mock("../plugins/provider-discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-discovery.js")>()),
  resolveRuntimePluginDiscoveryProviders: discoverProviders,
}));

import { planOpenClawModelsJsonSourceWithInput as planSource } from "./models-config.core.js";
import { ensureOpenClawModelsJson as ensureModels } from "./models-config.js";
import {
  loadPersistedPluginModelCatalogsReadOnly,
  PLUGIN_MODEL_CATALOG_GENERATED_BY,
  replacePersistedPluginModelCatalogs,
} from "./plugin-model-catalog.js";
import { AuthStorage } from "./sessions/auth-storage.js";
import { ModelRegistry } from "./sessions/model-registry.js";
import { startCompletionServer } from "./simple-completion.test-support.js";

const native: ModelProviderConfig = {
  baseUrl: "https://native.example/v1",
  api: "openai-completions",
  models: [modelDefinition("native-model", { contextWindow: 128000 })],
};
const manualProvider = {
  ...native,
  baseUrl: "https://manual.example/v1",
  headers: { "X-Manual": "preserve" },
};
const aliases = { latest: "middle", middle: "final" };
const catalogOwner = {
  id: "catalog-owner",
  providers: ["fixture", "cached-fixture"],
  modelIdNormalization: { providers: { fixture: { aliases }, "cached-fixture": { aliases } } },
};
const createMetadata = () => createPluginMetadataSnapshotFixture({ plugins: [catalogOwner] });
function discovery(provider = native, hookAliases?: string[]): ProviderPlugin {
  return {
    id: "fixture",
    pluginId: "catalog-owner",
    label: "Fixture",
    auth: [],
    hookAliases,
    staticCatalog: { order: "simple", run: async () => ({ provider }) },
  };
}
const ids = (provider: ModelProviderConfig) => provider.models.map(({ id }) => id);

let state: State;
let metadata: ReturnType<typeof createMetadata>;
let agentDir: string;
let rootPath: string;
const context = () => ({ env: state.env, pluginMetadataSnapshot: metadata });
const ensureConfigured = () =>
  ensureModels({ models: { providers: { configured: native } } }, agentDir, context());
beforeEach(async () => {
  clearRuntimeAuthProfileStoreSnapshots();
  state = await createOpenClawTestState({ label: "manual-root-catalog" });
  metadata = createMetadata();
  agentDir = state.agentDir();
  rootPath = path.join(agentDir, "models.json");
  await fs.mkdir(agentDir, { recursive: true });
  discoverProviders.mockResolvedValue([]);
});
afterEach(async () => {
  clearRuntimeAuthProfileStoreSnapshots();
  await state.cleanup();
  vi.clearAllMocks();
});

it.each([undefined, "{broken"])("rebuilds a missing or malformed root (%s)", async (contents) => {
  if (contents !== undefined) {
    await fs.writeFile(rootPath, contents);
  }

  await ensureConfigured();
  expect(JSON.parse(await fs.readFile(rootPath, "utf8"))).toMatchObject({
    providers: { configured: { baseUrl: native.baseUrl, models: [{ id: "native-model" }] } },
  });
});

it.each(["merge", "replace"] as const)(
  "rechecks cloned defaults before %s registry loading and publication without a donor",
  async (mode) => {
    const id = "local-model";
    const route = { api: "openai-responses", baseUrl: native.baseUrl } as const;
    const seed = {
      id,
      thinkingLevelMap: { high: "medium", max: "high" },
      compat: { defaultThinkingLevel: "high" },
    };
    const { manifestRegistry } = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "configured",
          providers: ["configured"],
          modelCatalog: {
            discovery: { configured: "static" },
            providers: { configured: { ...route, models: [seed] } },
          },
        },
      ],
    });
    const runtime = materializeRuntimeConfig(
      {
        models: { mode, providers: { configured: { ...route, models: [modelDefinition(id)] } } },
      },
      { manifestRegistry },
    );
    for (const moved of [false, true]) {
      for (const edited of [false, true]) {
        const config = cloneConfigWithResolutionFacts(runtime);
        const entry = config.models?.providers?.configured;
        const row = entry?.models[0];
        assert(entry && row?.thinkingLevelMap);
        expect(row.thinkingLevelMap).toEqual(seed.thinkingLevelMap);
        if (moved) {
          entry.baseUrl = manualProvider.baseUrl;
        }
        if (edited) {
          row.thinkingLevelMap.high = "low";
        }
        const expected = moved ? (edited ? { high: "low" } : undefined) : row.thinkingLevelMap;
        const registry = ModelRegistry.fromCapturedSources(AuthStorage.inMemory(), rootPath, {
          config,
          modelsJsonContents: null,
          pluginCatalogs: [],
          pluginMetadataSnapshot: metadata,
        });
        const model = registry.find("configured", id);
        expect(model?.baseUrl).toBe(entry.baseUrl);
        expect(model?.thinkingLevelMap).toEqual(expected);
        expect(extractModelCompat(model)?.defaultThinkingLevel).toBe(moved ? undefined : "high");
        const plan = await planSource(config, agentDir, context());
        assert(plan.modelsJsonContents);
        const published = JSON.parse(plan.modelsJsonContents).providers.configured.models[0];
        expect(published.id).toBe(id);
        expect(published.thinkingLevelMap).toEqual(expected);
        expect(published.compat?.defaultThinkingLevel).toBe(moved ? undefined : "high");
      }
    }
  },
);

it("preserves manual catalog bytes when the existing file cannot be read", async () => {
  const root = { providers: { manual: manualProvider } };
  const originalBytes = Buffer.from(`${JSON.stringify(root, null, 2)}\n`);
  await fs.writeFile(rootPath, originalBytes);

  const ioError = Object.assign(new Error("fixture models.json read failed"), { code: "EIO" });
  const readError = new FsSafeError("read-failed", "models.json could not be read", {
    cause: ioError,
  });
  const createStore = privateFileStoreRuntime.privateFileStore;
  let faultTriggered = false;
  using _ = vi.spyOn(privateFileStoreRuntime, "privateFileStore").mockImplementation((rootDir) => {
    const store = createStore(rootDir);
    if (rootDir !== agentDir) {
      return store;
    }
    return {
      ...store,
      readTextIfExists: async (relativePath, options) => {
        if (relativePath === "models.json" && !faultTriggered) {
          faultTriggered = true;
          throw readError;
        }
        return store.readTextIfExists(relativePath, options);
      },
    };
  });

  await expect(ensureConfigured()).rejects.toBe(readError);
  expect(faultTriggered).toBe(true);
  expect(await fs.readFile(rootPath)).toEqual(originalBytes);
});

it("keeps manual, implicit, and generated ids literal across replanning", async () => {
  const modelIds = ["latest", "middle"];
  const models = modelIds.map((id) => ({ ...native.models[0]!, id, name: id }));
  discoverProviders.mockResolvedValue([
    discovery({ ...native, models: [...native.models, ...models] }),
  ]);
  const manual: ModelProviderConfig = {
    ...manualProvider,
    apiKey: "manual-root-key",
    models: [modelDefinition("manual-model", { contextWindow: 24576 }), ...models],
  };
  const root = {
    providers: { fixture: manual, "auth-only": { apiKey: "auth-only-key", models: [] } },
  };
  let rootContents = JSON.stringify(root);
  let pluginContents = JSON.stringify({
    generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
    providers: {
      fixture: {
        ...native,
        baseUrl: "https://persisted.example/v1",
        apiKey: "persisted-plugin-key",
      },
      "cached-fixture": { ...native, models },
    },
  });

  for (let pass = 0; pass < 3; pass++) {
    await fs.writeFile(rootPath, rootContents);
    await replacePersistedPluginModelCatalogs({
      agentDir,
      pluginCatalogWrites: { "plugins/catalog-owner/catalog.json": pluginContents },
    });
    const persistedCatalogs = loadPersistedPluginModelCatalogsReadOnly(agentDir);
    const planned = await planSource({}, agentDir, {
      ...context(),
      providerDiscoveryProviderIds: ["fixture"],
      providerDiscoveryEntriesOnly: true,
    });

    assert(planned.modelsJsonContents, "The plan must retain the manual root catalog");
    const plannedRoot = JSON.parse(planned.modelsJsonContents);
    expect(plannedRoot).toEqual(root);
    expect(ids(plannedRoot.providers.fixture)).toEqual(["manual-model", ...modelIds]);
    expect(planned.pluginCatalogs).toHaveLength(1);
    const generated = planned.pluginCatalogs.find(({ pluginId }) => pluginId === "catalog-owner");
    assert(generated, "The refreshed plugin catalog must remain independently generated");
    const generatedProviders = JSON.parse(generated.contents).providers;
    expect(generatedProviders.fixture).toMatchObject({
      baseUrl: "https://persisted.example/v1",
      apiKey: "persisted-plugin-key",
    });
    expect(ids(generatedProviders.fixture)).toEqual(["native-model", ...modelIds]);
    expect(ids(generatedProviders["cached-fixture"])).toEqual(modelIds);
    expect(await fs.readFile(rootPath, "utf8")).toBe(rootContents);
    expect(loadPersistedPluginModelCatalogsReadOnly(agentDir)).toEqual(persistedCatalogs);
    rootContents = planned.modelsJsonContents;
    pluginContents = generated.contents;
  }
});

function readCatalog(
  providers: Record<string, ModelProviderConfig>,
  modelsJsonContents: string | null = null,
) {
  return ModelRegistry.fromCapturedSources(AuthStorage.inMemory(), rootPath, {
    config: configForProviders(providers),
    modelsJsonContents,
    pluginCatalogs: loadPersistedPluginModelCatalogsReadOnly(agentDir),
    pluginMetadataSnapshot: metadata,
  });
}

async function refresh(providers: Record<string, ModelProviderConfig>, selected: string) {
  await captureProviderCatalogExpiries(
    () => ensureModels(configForProviders(providers), agentDir, context()),
    { refresh: true, providerIds: [selected] },
  );
}

it.each([
  ["retained URL", manualProvider.baseUrl, native.api],
  ["inherited API", manualProvider.baseUrl, undefined],
  ["same route", native.baseUrl, native.api],
] as const)("refreshes thinking and size on the saved route for %s", async (_, baseUrl, api) => {
  const rootId = "fixture-alias";
  const cap = { xhigh: null };
  const authored = { ...cap, high: "low" };
  const listed = { xhigh: "xhigh", max: "max" };
  const declared = providerEntry(native.baseUrl, {
    ...(api ? { api } : {}),
    models: [
      modelDefinition("capped", { thinkingLevelMap: cap }),
      modelDefinition("pinned", { baseUrl: native.baseUrl, thinkingLevelMap: cap }),
      modelDefinition("explicit", { api: native.api, thinkingLevelMap: authored }),
      modelDefinition("added", { metadataSource: "models-add", thinkingLevelMap: cap }),
      modelDefinition("plain"),
    ],
  });
  const catalog = {
    ...native,
    models: declared.models.map(({ id }) =>
      modelDefinition(id, {
        parameterCount: 4_000_000_000,
        family: "meta",
        thinkingLevelMap: listed,
        compat: { defaultThinkingLevel: "high" },
        catalogReasoningEfforts: true,
      }),
    ),
  };
  discoverProviders.mockResolvedValue([discovery(catalog, [rootId])]);
  const saved = {
    ...native,
    baseUrl,
    models: [
      ...native.models,
      { id: "explicit", thinkingLevelMap: { high: "medium", xhigh: "xhigh" } },
      modelDefinition("plain", {
        thinkingLevelMap: { max: null },
        parameterCount: 70_000_000_000,
        family: "legacy",
      }),
    ],
  };
  const manual = { ...manualProvider, models: [{ id: "manual", thinkingLevelMap: authored }] };
  await fs.writeFile(rootPath, JSON.stringify({ providers: { [rootId]: saved, manual } }));
  await replacePersistedPluginModelCatalogs({
    agentDir,
    pluginCatalogWrites: {
      "plugins/catalog-owner/catalog.json": JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: { fixture: saved },
      }),
    },
  });

  const initial = readCatalog({}, await fs.readFile(rootPath, "utf8"));
  expect(initial.getError()).toBeUndefined();
  for (const provider of [rootId, "fixture"]) {
    expect(initial.find(provider, "plain")).toMatchObject({
      baseUrl,
      parameterCount: 70_000_000_000,
      family: "legacy",
    });
  }

  const providers = { fixture: declared, [rootId]: declared };
  await ensureModels(configForProviders(providers), agentDir, context());
  const contents = await fs.readFile(rootPath, "utf8");
  const [plugin] = loadPersistedPluginModelCatalogsReadOnly(agentDir);
  assert(plugin);
  const registry = readCatalog(providers, contents);
  expect(registry.getError()).toBeUndefined();
  expect(JSON.parse(contents).providers.manual).toEqual(manual);
  expect(registry.find("manual", "manual")?.thinkingLevelMap).toEqual(authored);
  const same = baseUrl === native.baseUrl;
  const merged = { ...cap, max: "max" };
  for (const [provider, source] of [
    [rootId, contents],
    ["fixture", plugin.contents],
  ] as const) {
    const entry: ModelProviderConfig = JSON.parse(source).providers[provider];
    expect(entry.baseUrl).toBe(baseUrl);
    for (const [id, expected] of [
      ["capped", same ? merged : cap],
      ["pinned", merged],
      ["explicit", same ? { ...authored, max: "max" } : authored],
      ["added", cap],
      ["plain", same ? listed : undefined],
    ] as const) {
      const row = entry.models.find((model) => model.id === id);
      assert(row);
      expect(row.thinkingLevelMap).toEqual(expected);
      expect(row.catalogReasoningEfforts).toBe(same && id === "plain" ? true : undefined);
      expect(row.compat?.defaultThinkingLevel).toBe(same || id === "pinned" ? "high" : undefined);
      const model = registry.find(provider, id);
      expect(model?.baseUrl).toBe(id === "pinned" ? native.baseUrl : baseUrl);
      expect(model?.thinkingLevelMap).toEqual(expected);
      const sharesRoute = same || id === "pinned";
      for (const projection of [row, model]) {
        expect(projection?.parameterCount).toBe(sharesRoute ? 4_000_000_000 : undefined);
        expect(projection?.family).toBe(sharesRoute ? "meta" : undefined);
      }
    }
  }
  const replanned = await planSource(configForProviders(providers), agentDir, context());
  expect(replanned.modelsJsonContents).toBe(contents);
  expect(replanned.pluginCatalogs).toEqual([plugin]);
});

it("reuses a learned custom window only on the same route and respects an explicit cap", async () => {
  const requests: string[] = [];
  await using server = await startCompletionServer((req, res) => {
    requests.push(req.url ?? "");
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        data: [{ id: "local", context_length: 524_288, parameterCount: 500_000_000 }],
      }),
    );
  });
  const custom = {
    ...native,
    baseUrl: server.baseUrl,
    auth: "none" as const,
    models: [modelDefinition("local")],
  };
  await refresh({ custom }, "custom");
  const contents = await fs.readFile(rootPath, "utf8");
  const reload = (provider: ModelProviderConfig) =>
    readCatalog({ custom: provider }, contents).find("custom", "local")?.contextWindow;
  expect(reload(custom)).toBe(524_288);
  expect(readCatalog({ custom }, contents).find("custom", "local")?.parameterCount).toBeUndefined();
  expect(contents).not.toContain("parameterCount");
  expect(reload({ ...custom, baseUrl: server.baseUrl + "/other" })).toBe(128_000);
  const capped = modelDefinition("local", { contextWindow: 32_768 });
  const pinned = { ...custom, models: [capped] };
  expect(reload(pinned)).toBe(32_768);

  await refresh({ custom: pinned, other: manualProvider }, "other");
  await refresh({ custom, other: manualProvider }, "other");
  const rewritten = await fs.readFile(rootPath, "utf8");
  expect(readCatalog({ custom }, rewritten).find("custom", "local")?.contextWindow).toBe(128_000);
  expect(requests).toEqual(["/v1/models"]);
});

it("keeps discovered models and restores their defaults when configuration is removed", async () => {
  const listed = modelDefinition("shared", { contextWindow: 262_144 });
  const pinned = modelDefinition("shared", { contextWindow: 49_152 });
  discoverProviders.mockResolvedValue([discovery({ ...native, models: [listed] })]);
  const providers = {
    fixture: { ...native, models: [pinned, modelDefinition("removed")] },
    custom: manualProvider,
  };
  await refresh(providers, "fixture");
  const before = readCatalog(providers);
  expect(before.find("fixture", "shared")?.contextWindow).toBe(49_152);
  expect(before.find("fixture", "removed")).toBeDefined();

  discoverProviders.mockResolvedValue([]);
  const edited = { ...providers, fixture: { ...native, models: [modelDefinition("added")] } };
  await refresh(edited, "custom");
  const [saved] = loadPersistedPluginModelCatalogsReadOnly(agentDir);
  assert(saved);
  expect(ids(JSON.parse(saved.contents).providers.fixture).toSorted()).toEqual(["added", "shared"]);
  const after = readCatalog(edited);
  expect(after.find("fixture", "shared")?.contextWindow).toBe(262_144);
  expect(after.find("fixture", "removed")).toBeUndefined();
  expect(after.find("fixture", "added")).toBeDefined();
});

it("reads an older plugin cache and preserves its models across an unrelated refresh", async () => {
  const route = {
    api: "openai-responses",
    baseUrl: "https://other.example/v1",
    contextWindow: 98_304,
  } as const;
  const models = [modelDefinition("extra", route), ...native.models];
  await replacePersistedPluginModelCatalogs({
    agentDir,
    pluginCatalogWrites: {
      "plugins/catalog-owner/catalog.json": JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: { fixture: { ...native, models } },
      }),
    },
  });
  const providers = {
    Fixture: providerEntry(native.baseUrl, { api: "openai-responses" }),
    fixture: native,
    custom: manualProvider,
  };
  expect(readCatalog(providers).find("fixture", "extra")).toMatchObject(route);
  await refresh(providers, "custom");
  expect(readCatalog(providers).find("fixture", "extra")).toMatchObject(route);
});

it("keeps legacy generated output budgets until an authoritative catalog refresh", async () => {
  const contents = `{
    "generatedBy": "openclaw-plugin-model-catalog-v1",
    "providers": { "fixture": {
      "api": "anthropic-messages", "baseUrl": "https://native.example/v1",
      "models": [
        { "id": "small", "reasoning": true, "contextWindow": 128000, "maxTokens": 8192 },
        { "id": "default", "reasoning": true, "contextWindow": 128000, "maxTokens": 32768 },
        { "id": "large", "reasoning": true, "contextWindow": 128000, "maxTokens": 100000 }
      ]
    } },
    "pluginModelDefaults": { "fixture": { "large": {
      "id": "large", "reasoning": true, "contextWindow": 128000, "maxTokens": 65536
    } } }
  }`;
  await replacePersistedPluginModelCatalogs({
    agentDir,
    pluginCatalogWrites: { "plugins/catalog-owner/catalog.json": contents },
  });
  const route = { api: "anthropic-messages", baseUrl: native.baseUrl } as const;
  const providers = { fixture: { ...route, models: [] }, custom: manualProvider };
  async function check(
    registry: ModelRegistry,
    expected: readonly (readonly [string, number, number, number])[],
  ) {
    for (const [id, ceiling, off, thinking] of expected) {
      const model = registry.find("fixture", id);
      assert(model);
      expect(model.maxTokens).toBe(ceiling);
      const anthropic = { ...model, api: "anthropic-messages" as const };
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
    }
  }
  const legacy = [
    ["small", 8192, 8192, 8192],
    ["default", 32768, 32000, 32768],
    ["large", 65536, 32000, 48384],
  ] as const;
  await check(readCatalog(providers), legacy);
  const catalogMetadata = (maxTokens: number) =>
    createPluginMetadataSnapshotFixture({
      plugins: [
        {
          ...catalogOwner,
          modelCatalog: {
            providers: {
              fixture: {
                ...route,
                models: ["small", "default", "large", "omitted"].map((id) =>
                  Object.assign(modelDefinition(id, { contextWindow: 128000, maxTokens }), {
                    input: ["text" as const],
                  }),
                ),
              },
            },
          },
        },
      ],
    });
  metadata = catalogMetadata(100000);
  const largerMetadata = metadata;
  const effectiveLegacy = [
    ["small", 100000, 32000, 48384],
    ["default", 100000, 32000, 48384],
    ["large", 100000, 32000, 48384],
  ] as const;
  await check(
    ModelRegistry.fromCapturedSources(AuthStorage.inMemory(), rootPath, {
      modelsJsonContents: null,
      pluginCatalogs: loadPersistedPluginModelCatalogsReadOnly(agentDir),
      pluginMetadataSnapshot: metadata,
    }),
    effectiveLegacy,
  );
  metadata = catalogMetadata(4096);
  await check(readCatalog(providers), [["small", 4096, 4096, 4096]]);
  metadata = largerMetadata;
  const savedCatalog = loadPersistedPluginModelCatalogsReadOnly(agentDir).find(
    (catalog) => catalog.pluginId === "catalog-owner",
  );
  assert(savedCatalog);
  expect(JSON.parse(savedCatalog.contents)).toMatchObject({
    providers: {
      fixture: {
        models: [
          { id: "small", maxTokens: 8192 },
          { id: "default", maxTokens: 32768 },
          { id: "large", maxTokens: 100000 },
        ],
      },
    },
    pluginModelDefaults: { fixture: { large: { maxTokens: 65536 } } },
  });
  const configured = {
    ...providers,
    fixture: { ...route, models: [modelDefinition("large", { maxTokens: 65536 })] },
  };
  await check(readCatalog(configured), [["large", 65536, 65536, 65536]]);
  await check(
    readCatalog(providers, JSON.stringify({ providers: { fixture: configured.fixture } })),
    [["large", 65536, 65536, 65536]],
  );
  await refresh(configured, "custom");
  await check(readCatalog(configured), [["large", 65536, 65536, 65536]]);
  await check(readCatalog(providers), effectiveLegacy);
  discoverProviders.mockResolvedValue([
    {
      ...discovery(),
      staticCatalog: {
        order: "simple",
        run: async () => {
          throw new Error("listing unavailable");
        },
      },
    },
  ]);
  await refresh(configured, "fixture");
  await check(readCatalog(providers), effectiveLegacy);
  const listed = buildOpenAICompatibleLiveModels(
    [
      { id: "small", reasoning: true, max_tokens: 8192 },
      { id: "default", reasoning: true, max_tokens: 32768 },
      { id: "large", reasoning: true, max_tokens: 65536 },
      { id: "omitted", reasoning: true },
      { id: "omitted-unmatched", reasoning: true },
    ],
    { ...route, models: [] },
    undefined,
    undefined,
    "account",
  );
  discoverProviders.mockResolvedValue([discovery({ ...route, models: listed })]);
  await captureProviderCatalogExpiries(
    () =>
      ensureModels(configForProviders(configured), agentDir, {
        ...context(),
        providerDiscoveryProviderIds: ["fixture"],
      }),
    { refresh: true, providerIds: ["fixture"] },
  );
  await check(readCatalog(providers), [
    ["small", 8192, 8192, 8192],
    ["default", 32768, 32768, 32768],
    ["large", 65536, 65536, 65536],
    ["omitted", 100000, 32000, 48384],
    ["omitted-unmatched", 32768, 32000, 32768],
  ]);
  const model = readCatalog(providers).find("fixture", "omitted");
  assert(model);
  expect(
    resolveAnthropicTransportOptions(
      { ...model, api: "anthropic-messages" },
      { maxTokens: 65000, reasoning: "off" },
    ).maxTokens,
  ).toBe(65000);
});

it.each(["legacy", "with stored defaults"] as const)(
  "keeps a supported effort when an override exceeds the saved catalog limits (%s)",
  async (format) => {
    const id = "gpt-5.1";
    const route = { baseUrl: native.baseUrl, api: "openai-responses" } as const;
    const listed = modelDefinition(id, {
      compat: {
        defaultThinkingLevel: "high",
        supportedReasoningEfforts: ["low", "medium", "high"],
      },
      thinkingLevelMap: { high: "medium" },
    });
    const configured = modelDefinition(id, { thinkingLevelMap: { high: "max" } });
    const saved =
      format === "legacy" ? listed : { ...listed, thinkingLevelMap: configured.thinkingLevelMap };
    await replacePersistedPluginModelCatalogs({
      agentDir,
      pluginCatalogWrites: {
        "plugins/catalog-owner/catalog.json": JSON.stringify({
          generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
          providers: { fixture: { ...route, models: [saved] } },
          pluginModelDefaults: format === "legacy" ? undefined : { fixture: { [id]: listed } },
        }),
      },
    });
    const providers = { fixture: { ...route, models: [configured] }, custom: manualProvider };
    const expected = { id, compat: listed.compat, thinkingLevelMap: { high: "medium" } };
    expect(readCatalog(providers).find("fixture", id)).toMatchObject(expected);
    await refresh(providers, "custom");
    const [catalog] = loadPersistedPluginModelCatalogsReadOnly(agentDir);
    assert(catalog);
    expect(JSON.parse(catalog.contents)).toMatchObject({
      providers: { fixture: { models: [expected] } },
      pluginModelDefaults: { fixture: { [id]: expected } },
    });
    expect(readCatalog(providers).find("fixture", id)).toMatchObject(expected);
    const withoutOverride = readCatalog({ fixture: { ...route, models: [] } });
    expect(withoutOverride.find("fixture", id)).toMatchObject(expected);
    expect(configured.thinkingLevelMap).toEqual({ high: "max" });
  },
);

it.each([
  {
    name: "sizing only",
    thinkingLevelMap: undefined,
    expected: { high: "medium" },
    alias: "medium",
  },
  {
    name: "an explicit map identical to the static default",
    thinkingLevelMap: { high: "low" },
    expected: { high: "low" },
    alias: undefined,
  },
  {
    name: "an explicit exclusion",
    thinkingLevelMap: { xhigh: null },
    expected: { high: "medium", xhigh: null },
    alias: "medium",
  },
])(
  "refreshes materialized thinking defaults with $name",
  async ({ thinkingLevelMap, expected, alias }) => {
    const id = "fixture-model";
    const route = { baseUrl: native.baseUrl, api: "openai-responses" } as const;
    const staticRow = {
      id,
      compat: {
        supportedReasoningEfforts: ["low", "medium", "high"],
        reasoningEffortMap: { high: "low" },
      },
      thinkingLevelMap: { high: "low" },
    };
    const listed = modelDefinition(id, staticRow);
    metadata = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          ...catalogOwner,
          modelCatalog: {
            discovery: { fixture: "static" },
            providers: { fixture: { ...route, models: [staticRow] } },
          },
        },
      ],
    });
    const configured = modelDefinition(id, { contextWindow: 49152, thinkingLevelMap });
    const source = configForProviders({ fixture: { ...route, models: [configured] } });
    const config = materializeRuntimeConfig(source, {
      manifestRegistry: metadata.manifestRegistry,
    });
    expect(config.models?.providers?.fixture?.models[0]?.thinkingLevelMap).toEqual(
      thinkingLevelMap ?? listed.thinkingLevelMap,
    );
    discoverProviders.mockResolvedValue([discovery({ ...route, models: [listed] })]);
    await ensureModels(config, agentDir, context());
    const [initial] = loadPersistedPluginModelCatalogsReadOnly(agentDir);
    assert(initial);
    expect(JSON.parse(initial.contents)).toMatchObject({
      providers: { fixture: { models: [{ id, thinkingLevelMap: { high: "low" } }] } },
    });

    const updated = modelDefinition(id, {
      ...listed,
      compat: { ...listed.compat, reasoningEffortMap: { high: "medium" } },
      thinkingLevelMap: { high: "medium" },
    });
    discoverProviders.mockResolvedValue([discovery({ ...route, models: [updated] })]);
    await captureProviderCatalogExpiries(
      () =>
        ensureModels(config, agentDir, { ...context(), providerDiscoveryProviderIds: ["fixture"] }),
      {
        refresh: true,
        providerIds: ["fixture"],
      },
    );
    const [catalog] = loadPersistedPluginModelCatalogsReadOnly(agentDir);
    assert(catalog);
    expect(JSON.parse(catalog.contents)).toMatchObject({
      providers: { fixture: { models: [{ id, thinkingLevelMap: expected }] } },
      pluginModelDefaults: { fixture: { [id]: { thinkingLevelMap: { high: "medium" } } } },
    });
    const registry = ModelRegistry.fromCapturedSources(AuthStorage.inMemory(), rootPath, {
      config,
      modelsJsonContents: await fs.readFile(rootPath, "utf8"),
      pluginCatalogs: [catalog],
      pluginMetadataSnapshot: metadata,
    });
    expect(registry.find("fixture", id)?.thinkingLevelMap).toEqual(expected);
    expect(extractModelCompat(registry.find("fixture", id))?.reasoningEffortMap?.high).toBe(alias);
    expect(configured.thinkingLevelMap).toEqual(thinkingLevelMap);
  },
);

it.each([undefined, "high"] as const)(
  "reads an already overlaid v2026.12.12 row until its owner supplies a new map (%s)",
  async (defaultThinkingLevel) => {
    const id = "gpt-5.1";
    const route = { baseUrl: native.baseUrl, api: "openai-responses" } as const;
    const compat = {
      ...(defaultThinkingLevel ? { defaultThinkingLevel } : {}),
      supportedReasoningEfforts: ["low", "medium", "high"],
    };
    const configured = modelDefinition(id, { thinkingLevelMap: { high: "max" } });
    const saved = { ...configured, compat };
    await replacePersistedPluginModelCatalogs({
      agentDir,
      pluginCatalogWrites: {
        "plugins/catalog-owner/catalog.json": JSON.stringify({
          generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
          providers: { fixture: { ...route, models: [saved] } },
        }),
      },
    });
    const providers = { fixture: { ...route, models: [configured] }, custom: manualProvider };
    const original = structuredClone(providers);
    const removed = { fixture: { ...route, models: [] } };
    function check(
      declarations: Record<string, ModelProviderConfig>,
      mapping: string,
      effort: string,
    ) {
      const row = readCatalog(declarations).find("fixture", id);
      assert(row);
      expect(row.thinkingLevelMap).toEqual({ high: mapping });
      const request = buildOpenAIResponsesParams(row, { messages: [] }, { reasoning: "high" });
      const { body } = serializeModelRequestBody(request);
      const payload: unknown = JSON.parse(new TextDecoder().decode(body));
      expect(payload).toMatchObject({ model: id, reasoning: { effort } });
    }
    check(providers, "max", "high");
    await refresh(providers, "custom");
    check(providers, "max", "high");
    check(removed, "max", "high");

    const listed = modelDefinition(id, { compat, thinkingLevelMap: { high: "medium" } });
    discoverProviders.mockResolvedValue([discovery({ ...route, models: [listed] })]);
    await captureProviderCatalogExpiries(
      () =>
        ensureModels(configForProviders(providers), agentDir, {
          ...context(),
          providerDiscoveryProviderIds: ["fixture"],
        }),
      { refresh: true, providerIds: ["fixture"] },
    );
    check(providers, "medium", "medium");
    check(removed, "medium", "medium");
    expect(providers).toEqual(original);
  },
);

it("keeps discovery output under an unowned hook alias out of the root catalog", async () => {
  discoverProviders.mockResolvedValue([discovery(native, ["fixture-alias"])]);

  const planned = await planSource({}, agentDir, context());

  assert(planned.modelsJsonContents, "The plan must write a root catalog");
  expect(JSON.parse(planned.modelsJsonContents)).toEqual({ providers: {} });
  const generated = planned.pluginCatalogs.find(({ pluginId }) => pluginId === "catalog-owner");
  assert(generated, "The producing plugin must own the discovery output");
  expect(Object.keys(JSON.parse(generated.contents).providers).toSorted()).toEqual([
    "fixture",
    "fixture-alias",
  ]);
});

const customProvider = providerEntry("https://proxy.example/v1");
function discoveryParams(providers = ["fixture"], selected = providers) {
  return {
    ...context(),
    agentDir,
    pluginMetadataSnapshot: createPluginMetadataSnapshotFixture({
      plugins: [
        {
          ...catalogOwner,
          providers,
          providerEndpoints: [{ endpointClass: "openai-public", hosts: ["native.example"] }],
        },
      ],
    }),
    providerDiscoveryProviderIds: selected,
    providerDiscoveryEntriesOnly: true,
  };
}

it("does not recover a generated native endpoint over an authored custom provider", async () => {
  await replacePersistedPluginModelCatalogs({
    agentDir,
    pluginCatalogWrites: {
      "plugins/catalog-owner/catalog.json": JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: { fixture: native },
      }),
    },
  });
  const authored = { id: "manual-model", name: "Authored model", contextWindow: 16384 };
  const explicit = {
    ...native,
    ...customProvider,
    models: [{ ...native.models[0]!, ...authored }],
  };
  discoverProviders.mockResolvedValue([discovery()]);
  const planned = await planSource(
    configForProviders({ fixture: explicit }),
    agentDir,
    discoveryParams(),
  );
  const catalog = planned.pluginCatalogs.find((entry) => entry.pluginId === "catalog-owner");
  assert(catalog, "The source plan must contain the authored provider");
  expect(JSON.parse(catalog.contents).providers.fixture).toMatchObject({
    baseUrl: customProvider.baseUrl,
    models: [authored],
  });
});

it("preserves a selected native alias when its sibling has a custom endpoint", async () => {
  const provider = { ...discovery(), aliases: ["alternate"] };
  discoverProviders.mockResolvedValue([provider]);
  const params = {
    config: configForProviders({
      fixture: customProvider,
      alternate: providerEntry(native.baseUrl!),
    }),
    ...discoveryParams(["fixture", "alternate"], ["alternate"]),
  };
  const preparedStaticProviderCatalog = await prepareImplicitProviderStaticCatalog(params);
  expect(preparedStaticProviderCatalog.entries).toEqual([
    { provider, providerConfigs: { alternate: native } },
  ]);
  const discovered = await resolveImplicitProviders({
    ...params,
    preparedStaticProviderCatalog,
    explicitProviders: {
      alternate: { ...native, models: [{ ...native.models[0]!, name: "Authored model" }] },
    },
  });
  expect(discovered?.alternate?.models.map(({ id }) => id)).toEqual(["native-model"]);
  expect(discovered?.alternate?.models[0]?.name).toBe("Authored model");
  expect(discovered?.fixture).toBeUndefined();
  const next = await resolveImplicitProviders({ ...params, preparedStaticProviderCatalog });
  expect(next?.alternate).toMatchObject({
    baseUrl: native.baseUrl,
    models: [{ name: "native-model" }],
  });
  expect(preparedStaticProviderCatalog.entries[0]?.providerConfigs.alternate?.models[0]?.name).toBe(
    "native-model",
  );
  expect(native.models[0]?.name).toBe("native-model");
});

it("keeps auth handles but records excluded prepared catalogs as empty", async () => {
  const run = vi.fn(async () => ({ provider: native }));
  const provider = { ...discovery(), staticCatalog: { run } };
  discoverProviders.mockResolvedValue([provider]);
  const prepared = await prepareImplicitProviderStaticCatalog({
    ...discoveryParams(),
    config: configForProviders({ fixture: customProvider }),
  });
  expect(prepared.providers).toEqual([provider]);
  expect(prepared.entries).toEqual([{ provider, providerConfigs: {} }]);
  expect(run).not.toHaveBeenCalled();
});

it("preserves an eligible shared-hook output without aliases", async () => {
  const provider = {
    ...discovery(),
    staticCatalog: {
      order: "simple" as const,
      run: async () => ({ providers: { fixture: native, alternate: native } }),
    },
  };
  discoverProviders.mockResolvedValue([provider]);
  const params = {
    ...discoveryParams(["fixture", "alternate"]),
    providerDiscoveryProviderIds: undefined,
    config: configForProviders({ fixture: customProvider }),
  };
  const preparedStaticProviderCatalog = await prepareImplicitProviderStaticCatalog(params);
  const discovered = await resolveImplicitProviders({ ...params, preparedStaticProviderCatalog });
  expect(discovered?.alternate?.models.map(({ id }) => id)).toEqual(["native-model"]);
  expect(discovered?.fixture).toBeUndefined();
});

it("keeps a recovered CLI backend catalog with its plugin when discovery skips it", async () => {
  metadata = createPluginMetadataSnapshotFixture({
    plugins: [{ ...catalogOwner, cliBackends: ["fixture-cli"] }],
  });
  await replacePersistedPluginModelCatalogs({
    agentDir,
    pluginCatalogWrites: {
      "plugins/catalog-owner/catalog.json": JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: { "fixture-cli": native },
      }),
    },
  });

  const planned = await planSource(
    { models: { providers: { configured: native } } },
    agentDir,
    context(),
  );

  assert(planned.modelsJsonContents, "The plan must write a root catalog");
  expect(Object.keys(JSON.parse(planned.modelsJsonContents).providers)).toEqual(["configured"]);
  const generated = planned.pluginCatalogs.find(({ pluginId }) => pluginId === "catalog-owner");
  assert(generated, "The plan must keep the plugin catalog");
  expect(Object.keys(JSON.parse(generated.contents).providers)).toContain("fixture-cli");
});

it("publishes the same catalog bytes for an unset reasoning flag as for an explicit false", async () => {
  const plan = async (reasoning?: false) => {
    const row = {
      id: "uncatalogued-thinker",
      name: "Thinker",
      ...(reasoning === false && { reasoning }),
    };
    const parsed = validateConfigObjectRaw({
      models: {
        providers: {
          local: { baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions", models: [row] },
        },
      },
    });
    assert(parsed.ok);
    return (await planSource(materializeRuntimeConfig(parsed.config), agentDir, context()))
      .modelsJsonContents;
  };

  const unset = await plan();
  expect(unset).not.toContain("reasoningSource");
  expect(unset).toBe(await plan(false));
});
