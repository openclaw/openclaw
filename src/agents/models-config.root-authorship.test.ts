import fs from "node:fs/promises";
import path from "node:path";
import { FsSafeError } from "@openclaw/fs-safe/errors";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import type { ModelProviderConfig } from "../config/types.models.js";
import * as privateFileStoreRuntime from "../infra/private-file-store.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { captureProviderCatalogExpiries } from "../plugins/provider-catalog-expiry.js";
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

  const fresh = modelDefinition("fresh", { contextWindow: 98_304, contextTokens: 64_000 });
  discoverProviders.mockResolvedValue([discovery({ ...native, models: [fresh] })]);
  const config = configForProviders({ fixture: { ...native, models: [] } });
  const replanned = await planSource(config, agentDir, {
    ...context(),
    providerDiscoveryProviderIds: ["fixture"],
    providerDiscoveryEntriesOnly: true,
  });
  const [catalog] = replanned.pluginCatalogs;
  assert(catalog);
  const provider = JSON.parse(catalog.contents).providers.fixture;
  expect(provider.baseUrl).toBe("https://persisted.example/v1");
  expect(ids(provider)).toEqual([fresh.id]);
  expect(provider.models[0]).not.toHaveProperty("contextWindow");
  expect(provider.models[0]).not.toHaveProperty("contextTokens");

  const pinned = modelDefinition(fresh.id, { baseUrl: native.baseUrl });
  const withPin = await publishFixture({ ...native, models: [pinned] }, "fixture");
  expect(withPin.models[0]?.contextWindow).toBe(fresh.contextWindow);
  const unpinned = { ...native, models: [modelDefinition(fresh.id)] };
  expect(readFixture(unpinned).registry.find("fixture", fresh.id)?.contextWindow).toBe(128_000);

  const renamed = modelDefinition(fresh.id, { name: "Renamed" });
  await publishFixture({ ...native, models: [renamed] }, "fixture");
  discoverProviders.mockResolvedValue([]);
  const restored = await publishFixture({ ...native, models: [] }, "custom");
  expect(ids(restored)).toEqual([fresh.id]);
  expect(restored.models[0]?.name).toBe(fresh.name);
  expect(restored.models[0]).not.toHaveProperty("contextWindow");
  expect(restored.models[0]).not.toHaveProperty("contextTokens");
});

it("drops a removed custom window when publishing without a listing", async () => {
  const publish = async (contextWindow?: number) => {
    const custom = {
      ...native,
      auth: "none" as const,
      models: [modelDefinition("local", { contextWindow })],
    };
    await ensureModels(configForProviders({ custom }), agentDir, {
      ...context(),
      providerDiscoveryEntriesOnly: true,
    });
    return JSON.parse(await fs.readFile(rootPath, "utf8")).providers.custom.models[0];
  };
  expect(await publish(1_048_576)).toHaveProperty("contextWindow", 1_048_576);
  expect(await publish()).not.toHaveProperty("contextWindow");
});

it.each([native.api, undefined])("keeps unselected models with provider API %s", async (api) => {
  const pinned = modelDefinition("pinned", {
    api: "openai-responses",
    baseUrl: "https://other.example/v1",
  });
  const routed = { ...pinned, id: "discovered-route" };
  const mixed = modelDefinition("native-model", { api: pinned.api });
  const models = [mixed, modelDefinition("discovered")];
  const modelApi = models.map((model) => ({ ...model, api: native.api }));
  await replacePersistedPluginModelCatalogs({
    agentDir,
    pluginCatalogWrites: {
      "plugins/catalog-owner/catalog.json": JSON.stringify({
        generatedBy: PLUGIN_MODEL_CATALOG_GENERATED_BY,
        providers: {
          fixture: { ...native, models: [...models, pinned, routed] },
          "cached-fixture": { baseUrl: native.baseUrl, models: modelApi },
        },
      }),
    },
  });
  const config = configForProviders({
    Fixture: providerEntry(native.baseUrl, { api: "openai-responses" }),
    fixture: providerEntry(native.baseUrl, { api, models: [...native.models, pinned] }),
    "cached-fixture": { ...native, api },
    custom: manualProvider,
  });
  const registry = ModelRegistry.fromCapturedSources(AuthStorage.inMemory(), rootPath, {
    config,
    modelsJsonContents: null,
    pluginCatalogs: loadPersistedPluginModelCatalogsReadOnly(agentDir),
    pluginMetadataSnapshot: metadata,
  });
  expect.soft(registry.find("fixture", "discovered")?.api).toBe(native.api);
  await captureProviderCatalogExpiries(() => ensureModels(config, agentDir, context()), {
    refresh: true,
    providerIds: ["custom"],
  });
  const [saved] = loadPersistedPluginModelCatalogsReadOnly(agentDir);
  assert(saved);
  const providers = JSON.parse(saved.contents).providers;
  expect(ids(providers.fixture)).toEqual(["native-model", "discovered", "pinned", routed.id]);
  expect(providers.fixture.models[0].api).toBe(pinned.api);
  expect(providers.fixture.models.at(-1)).toMatchObject(routed);
  const cached = providers["cached-fixture"];
  expect(ids(cached)).toEqual(["native-model", "discovered"]);
  expect(cached.models[0].api ?? cached.api).toBe(native.api);
});

function readFixture(fixture: ModelProviderConfig) {
  const pluginCatalogs = loadPersistedPluginModelCatalogsReadOnly(agentDir);
  const registry = ModelRegistry.fromCapturedSources(AuthStorage.inMemory(), rootPath, {
    config: configForProviders({ fixture, custom: manualProvider }),
    modelsJsonContents: null,
    pluginCatalogs,
    pluginMetadataSnapshot: metadata,
  });
  expect(registry.getError()).toBeUndefined();
  return { registry, saved: pluginCatalogs[0] };
}

async function publishFixture(fixture: ModelProviderConfig, selected: string) {
  const config = configForProviders({ fixture, custom: manualProvider });
  await captureProviderCatalogExpiries(() => ensureModels(config, agentDir, context()), {
    refresh: true,
    providerIds: [selected],
  });
  const { registry, saved } = readFixture(fixture);
  assert(saved);
  const stored: ModelProviderConfig = JSON.parse(saved.contents).providers.fixture;
  expect(stored.api).toBe(fixture.api ?? native.api);
  for (const model of stored.models) {
    expect(registry.find("fixture", model.id)).toMatchObject({
      api: model.api ?? stored.api,
      baseUrl: model.baseUrl ?? stored.baseUrl,
      contextWindow: model.contextWindow ?? 128_000,
    });
  }
  return stored;
}

it("keeps models contributed by two hooks for one declared provider", async () => {
  const first = discovery({ ...native, models: [modelDefinition("first")] });
  const second = discovery({ ...native, models: [modelDefinition("second")] }, ["fixture"]);
  discoverProviders.mockResolvedValue([first, { ...second, id: "cached-fixture" }]);
  expect(ids(await publishFixture(native, "fixture")).toSorted()).toEqual([
    "first",
    "native-model",
    "second",
  ]);
});

it("applies config edits without losing unrelated discovery on scoped refresh", async () => {
  const route = {
    api: "openai-responses",
    baseUrl: "https://model.example/v1",
    contextWindow: 98_304,
  } as const;
  const discovered = modelDefinition("discovered", route);
  const removed = modelDefinition("removed");
  const added = modelDefinition("added");
  const publish = async (models: ModelProviderConfig["models"], selected: string) => {
    const fixture =
      selected === "fixture" ? { ...native, models } : providerEntry(native.baseUrl, { models });
    return ids(await publishFixture(fixture, selected)).toSorted();
  };
  discoverProviders.mockResolvedValue([discovery({ ...native, models: [discovered] })]);
  expect(await publish([removed], "fixture")).toEqual(["discovered", "removed"]);
  discoverProviders.mockResolvedValue([]);
  expect(await publish([added], "custom")).toEqual(["added", "discovered"]);
  const renamed = modelDefinition(discovered.id, { name: "Renamed" });
  expect(await publish([], "custom")).toEqual(["discovered"]);
  for (const api of [native.api, "anthropic-messages"] as const) {
    const fixture = { ...native, api, models: [renamed, added] };
    expect(readFixture(fixture).registry.find("fixture", discovered.id)).toMatchObject(route);
    const stored = await publishFixture(fixture, "custom");
    expect(stored.models.find((row) => row.id === discovered.id)).toMatchObject({
      ...discovered,
      name: renamed.name,
    });
    const restored = await publishFixture({ ...native, api, models: [] }, "custom");
    expect(restored.models).toMatchObject([discovered]);
  }
  const redirected = { ...renamed, baseUrl: "https://other.example/v1" };
  const edited = await publishFixture({ ...native, models: [redirected] }, "custom");
  expect(edited.models[0]).not.toHaveProperty("contextWindow");
  const original = { ...native, models: [] };
  expect(readFixture(original).registry.find("fixture", discovered.id)).toMatchObject(route);
  expect((await publishFixture(original, "custom")).models).toMatchObject([discovered]);
});

it("reapplies current overrides to the original plugin row across scoped refreshes", async () => {
  const listed = modelDefinition("shared", { contextWindow: 98_304, name: "Server" });
  const pinned = modelDefinition("shared", { contextWindow: 262_144, name: "Operator" });
  const publish = async (selected: string, model?: typeof listed) => {
    const models = model ? [...native.models, model] : native.models;
    const provider = await publishFixture({ ...native, models }, selected);
    return provider.models.find((row) => row.id === listed.id);
  };
  const unnamed = modelDefinition("native-model", { name: "" });
  const inherited = { ...listed, id: "inherited", baseUrl: "https://model.example/v1" };
  const unconfigured = modelDefinition("unconfigured");
  discoverProviders.mockResolvedValue([
    discovery({ ...native, models: [listed, unnamed, inherited, unconfigured] }),
  ]);
  expect(await publish("fixture", pinned)).toMatchObject(pinned);
  discoverProviders.mockResolvedValue([]);
  expect(await publish("custom", pinned)).toMatchObject(pinned);
  expect(await publish("custom", modelDefinition("shared"))).toMatchObject({
    contextWindow: listed.contextWindow,
  });
  expect(await publish("custom")).toMatchObject(listed);
  const routed = { ...pinned, baseUrl: "https://other.example/v1" };
  expect(await publish("custom", routed)).toMatchObject(routed);
  const moved = modelDefinition("shared", { baseUrl: routed.baseUrl });
  expect(await publish("custom", moved)).not.toHaveProperty("contextWindow");
  expect(await publish("custom")).toMatchObject(listed);
  const changed: ModelProviderConfig = {
    ...native,
    api: "openai-responses",
    models: [...native.models, modelDefinition("shared"), modelDefinition(inherited.id)],
  };
  expect(readFixture(native).registry.find("fixture", unconfigured.id)?.api).toBe(native.api);
  const { registry } = readFixture(changed);
  expect(registry.find("fixture", unconfigured.id)).toBeUndefined();
  for (const id of [listed.id, inherited.id]) {
    expect(registry.find("fixture", id)).toMatchObject({
      api: changed.api,
      baseUrl: changed.baseUrl,
      contextWindow: 128_000,
    });
  }
  const temporary = { ...pinned, api: native.api };
  const apiOnly = modelDefinition(inherited.id, { api: native.api });
  const withPin = { ...changed, models: [...native.models, temporary, apiOnly] };
  const expected = { api: native.api, baseUrl: inherited.baseUrl, contextWindow: 98_304 };
  expect(readFixture(withPin).registry.find("fixture", inherited.id)).toMatchObject(expected);
  for (let pass = 0; pass < 2; pass++) {
    const edited = await publishFixture(withPin, "custom");
    expect(edited.models.find((row) => row.id === listed.id)).toMatchObject(temporary);
    expect(edited.models.find((row) => row.id === inherited.id)).toMatchObject(expected);
  }
  expect(readFixture(changed).registry.find("fixture", listed.id)).toMatchObject({
    api: changed.api,
    contextWindow: 128_000,
  });
  const reverted = await publishFixture(native, "custom");
  expect(reverted.models.find((row) => row.id === inherited.id)).toMatchObject(inherited);
  expect(readFixture(changed).registry.find("fixture", inherited.id)).toMatchObject({
    api: changed.api,
    contextWindow: 128_000,
  });
  for (let pass = 0; pass < 2; pass++) {
    const stored = await publishFixture(changed, "custom");
    expect(ids(stored)).not.toContain(unconfigured.id);
    expect(stored.models.find((row) => row.id === listed.id)).not.toHaveProperty("contextWindow");
  }
});

it.each([
  { api: "openai-responses", baseUrl: native.baseUrl },
  { api: native.api, baseUrl: "https://other.example/v1" },
] as const)("keeps the first plugin listing bound to its original route %j", async (route) => {
  const listed = modelDefinition("shared", { contextWindow: 98_304 });
  const pinned = modelDefinition(listed.id, { contextWindow: 262_144 });
  const fixture = { ...native, ...route, models: [pinned] };
  discoverProviders.mockResolvedValue([discovery({ ...native, models: [listed] })]);
  expect((await publishFixture(fixture, "fixture")).models).toMatchObject([pinned]);

  const unpinned = { ...fixture, models: [modelDefinition(listed.id)] };
  expect(readFixture(unpinned).registry.find("fixture", listed.id)).toMatchObject({
    ...route,
    contextWindow: 128_000,
  });
  discoverProviders.mockResolvedValue([]);
  const saved = await publishFixture(unpinned, "custom");
  expect(saved.models[0]).not.toHaveProperty("contextWindow");
  const matching = modelDefinition(listed.id, { api: native.api, baseUrl: native.baseUrl });
  discoverProviders.mockResolvedValue([discovery({ ...native, models: [listed] })]);
  const refreshed = await publishFixture({ ...fixture, models: [matching] }, "fixture");
  expect(refreshed.models).toMatchObject([{ ...matching, contextWindow: listed.contextWindow }]);
});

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
