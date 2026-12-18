// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { describe, beforeEach, expect, it, vi } from "vitest";
import { withinTest } from "../../test/helpers/promise.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.sqlite-entry.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { AgentDefaultsConfig } from "../config/types.agent-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { buildModelsListResult } from "../gateway/server-methods/models-list-result.js";
import { createModelsListTestContext } from "../gateway/server-methods/models-list-result.openai-routes.test-support.js";
import { modelsHandlers } from "../gateway/server-methods/models.js";
import { registerGatewayModelCatalogPrivateAccess } from "../gateway/server-model-catalog-auth.js";
import {
  loadPreparedGatewayModelCatalogSnapshot,
  readPreparedGatewayModelCatalogOwnerSnapshot,
} from "../gateway/server-model-catalog.js";
import { createSessionActivitySummaries } from "../gateway/session-activity-summaries.js";
import { prepareSessionUtilityRoute } from "../gateway/session-utility-route.js";
import { setGatewayPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-snapshot.js";
import { clearCurrentPluginMetadataSnapshot } from "../plugins/current-plugin-metadata-state.js";
import {
  createOwnedTestInstance,
  createTestInstance,
} from "../plugins/plugin-instance.test-support.js";
import { PluginInvocationScope } from "../plugins/plugin-invocation-scope.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { resolveEmbeddedRunModelSetup } from "./embedded-agent-runner/run/model-setup.js";
import type { AgentHarnessModelCatalogResult, AgentHarness } from "./harness/types.js";
import { harnessRegistry, snapshot } from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import {
  loadPreparedModelCatalogSnapshot as loadCatalog,
  loadProviderScopedThinkingCatalog,
} from "./prepared-model-catalog.js";
import {
  scopePreparedModelRuntimeLease,
  withPreparedModelRuntimePluginGenerationScope,
} from "./prepared-model-runtime-generation-scope.js";
import {
  acquirePreparedModelRuntimeSnapshot,
  loadPublishedGatewayReplyDispatchRuntime,
  publishPreparedModelRuntimeSnapshot,
  getPreparedModelRuntimeSnapshot as readSnapshot,
  markPreparedModelRuntimeSnapshotsStale as invalidate,
  refreshPreparedModelRuntimeSnapshots,
} from "./prepared-model-runtime.js";
import { resolvePreparedModelRuntimeOwnerBySnapshot } from "./prepared-model-runtime.owner.js";
import { registerPreparedModelRuntimePublicationListener } from "./prepared-model-runtime.publication-events.js";
import type {
  PreparedModelRuntimeInput,
  PreparedModelRuntimeLease,
  PreparedModelRuntimeSnapshot,
  PreparedModelCatalogRefreshOptions,
} from "./prepared-model-runtime.types.js";

const fixture = usePreparedModelRuntimeHarness({ label: "native-demand" });
const { mocks } = fixture;
beforeEach(() => {
  mocks.configuredAgentIds = ["pro"];
});

function installHarnesses(
  ...harnesses: (Pick<AgentHarness, "id" | "loadModelCatalog"> &
    Partial<
      Pick<
        AgentHarness,
        "label" | "authBootstrap" | "readModelCatalogReadiness" | "modelCatalogProviderIds"
      >
    >)[]
) {
  mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(() => {
    const registry = createEmptyPluginRegistry();
    for (const harness of harnesses) {
      registry.agentHarnesses.push(...harnessRegistry(harness.id, harness).agentHarnesses);
    }
    return registry;
  });
}

function modelsResult(models: object[], extra = {}) {
  return expect.objectContaining({
    models: expect.arrayContaining(models.map((model) => expect.objectContaining(model))),
    ...extra,
  });
}

function expectModels(respond: ReturnType<typeof vi.fn>, models: object[], extra = {}) {
  expect(respond.mock.calls).toEqual([[true, modelsResult(models, extra), undefined]]);
}

function nativeModel(provider: string, id: string, nativeRuntime: string, name = "Native model") {
  return { provider, id, nativeRuntime, name };
}

const saved = { provider: "custom", id: "saved-model", name: "Saved model" };

function nativeConfig(
  model: string,
  models: NonNullable<AgentDefaultsConfig["models"]>,
  agentIds = ["pro"],
): OpenClawConfig {
  return {
    agents: {
      entries: Object.fromEntries(agentIds.map((id) => [id, {}])),
      defaults: { model, models },
    },
  };
}

function publish(config: OpenClawConfig) {
  return refreshPreparedModelRuntimeSnapshots(config, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
}

async function prepareOwner(
  config: OpenClawConfig,
  options: PreparedModelCatalogRefreshOptions = { changedOnly: true },
) {
  await publish(config);
  const owner = readSnapshot(fixture.agentInput("pro", config))!;
  await owner.loadFullModelCatalog!({ ...options, wait: true });
  return owner;
}

it("admits a recap when native discovery makes the retained utility catalog authoritative", async () => {
  const config = nativeConfig("custom/vendor/chat", {});
  const utility = { ...saved, id: "vendor/small" };
  const metadata = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "router",
        modelCatalog: {
          providers: { custom: { defaultUtilityModels: { vendor: utility.id }, models: [] } },
        },
      },
    ],
  });
  installHarnesses({ id: "native-test", loadModelCatalog: async () => [] });
  mocks.runPreparedModelCatalogWorker.mockResolvedValue(snapshot([utility]));
  setRuntimeConfigSnapshot(config);
  setGatewayPluginMetadataSnapshot(metadata, { config });
  const scheduler = createTestGatewayScheduler();
  const service = createSessionActivitySummaries({
    scheduler,
    getConfig: () => config,
    onChanged: () => {},
  });
  try {
    await publish(config);
    const agentId = "pro";
    const owner = readSnapshot(fixture.agentInput(agentId, config))!;
    const catalog = await owner.loadFullModelCatalog!({ includeNative: false });
    expect(catalog.authoritative).toBe(false);
    const target = {
      key: "agent:pro:catalog-recap",
      agentId,
      storePath: resolveSessionStorePathCore(config.session?.store, { agentId }),
    };
    const entry: SessionEntry = { sessionId: "catalog-recap", updatedAt: 1 };
    expect(service.beginCompletion(target, entry)).toBeUndefined();

    const completed = await owner.loadNativeModelCatalog!();
    expect(completed).not.toBe(catalog);
    expect(completed.authoritative).not.toBe(false);
    expect(catalog.authoritative).toBe(false);
    expect(prepareSessionUtilityRoute(config, agentId, entry).ref).toBe("custom/vendor/small");
    const completion = service.beginCompletion(target, entry);
    expect(completion).toBeDefined();
    completion?.release();

    setGatewayPluginMetadataSnapshot(createPluginMetadataSnapshotFixture(), { config });
    expect(service.beginCompletion(target, entry)).toBeUndefined();
  } finally {
    await service.dispose();
    await scheduler.stop();
    clearCurrentPluginMetadataSnapshot();
  }
});

it("serves published models while native discovery outlives the requesting scope", async ({
  signal,
}) => {
  const config: OpenClawConfig = {
    agents: {
      entries: { pro: {} },
      defaults: { model: "custom/saved-model", modelPolicy: { allow: ["custom/*"] } },
    },
  };
  const discovered = { provider: "custom", id: "discovered-model", name: "Discovered model" };
  const started = createDeferredCore();
  const release = createDeferredCore();
  const instance = createOwnedTestInstance("native-test");
  const scope = new PluginInvocationScope(instance.owner!.registry!, [instance]);
  const loadNative = vi.fn(async () => {
    started.resolve();
    await release.promise;
    return instance.run(() => [discovered]);
  });
  installHarnesses({ id: "native-test", loadModelCatalog: loadNative });
  mocks.runPreparedModelCatalogWorker.mockResolvedValue(snapshot([saved]));
  const owner = await prepareOwner(config);
  const sessionKey = "agent:pro:catalog-reader";
  setRuntimeConfigSnapshot(config);
  await upsertSessionEntryCore(
    { agentId: "pro", sessionKey },
    { sessionId: "catalog-reader", updatedAt: 1 },
  );
  const pick = createPicker(config, { sessionKey, view: "configured" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const requests = Array.from({ length: 3 }, () => scope.run(pick));
  try {
    await withinTest(started.promise, signal);
    for (const response of await withinTest(Promise.all(requests), signal)) {
      expectModels(response, [saved]);
    }
    scope.release();
    release.resolve();
    await owner.loadNativeModelCatalog!();
    expectModels(await pick(), [discovered]);
    expect(loadNative).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    vi.useRealTimers();
    await Promise.allSettled(requests);
  }
});

function createPicker(
  config: OpenClawConfig,
  pickerParams: {
    sessionKey?: string;
    view?: "all" | "configured";
    preparedOnly?: boolean;
    provider?: string;
  } = {},
) {
  const context = createModelsListTestContext({ agentId: "pro", cfg: config, catalog: [] });
  registerGatewayModelCatalogPrivateAccess(context.loadGatewayModelCatalogSnapshot, {
    loadDeferred: (params) =>
      loadPreparedGatewayModelCatalogSnapshot({ ...params, getConfig: () => config }),
    readPrepared: (params) =>
      readPreparedGatewayModelCatalogOwnerSnapshot({ ...params, getConfig: () => config }),
  });
  context.readPreparedModelsList = (request) =>
    buildModelsListResult({ source: { kind: "gateway", context }, ...request });
  return async (refresh = false) => {
    const respond = vi.fn();
    await modelsHandlers["models.list"]!({
      req: { type: "req", id: "native-demand", method: "models.list" },
      params: {
        agentId: "pro",
        view: "all",
        includeDefaultModels: false,
        refresh,
        ...pickerParams,
      },
      respond,
      client: null,
      isWebchatConnect: () => false,
      context,
    });
    return respond;
  };
}

it("keeps headless picker discovery scoped and cached before full demand", async () => {
  const config: OpenClawConfig = {
    gateway: { controlUi: { enabled: false } },
    agents: {
      entries: { pro: {} },
      defaults: { model: "custom/saved-model", modelPolicy: { allow: ["*"] } },
    },
  };
  const native = nativeModel("custom", "native-model", "native-test");
  const otherNative = nativeModel("other", "other-native-model", "native-test");
  const uncredentialed = { provider: "other", id: "hosted-model", name: "Hosted model" };
  const fullOnly = { provider: "outside", id: "full-model", name: "Full model" };
  installHarnesses({ id: "native-test", loadModelCatalog: async () => [native, otherNative] });
  mocks.runPreparedModelCatalogWorker.mockResolvedValue(
    snapshot([saved, uncredentialed, fullOnly]),
  );
  await publish(config);
  const owner = readSnapshot(fixture.agentInput("pro", config))!;
  expect(mocks.runPreparedModelCatalogWorker).not.toHaveBeenCalled();

  await owner.loadNativeModelCatalog!();
  await using leases = new AsyncDisposableStack();
  const reply = await loadPublishedGatewayReplyDispatchRuntime({
    agentId: "pro",
    onRuntimeLease: (lease) => leases.use(lease),
  });
  expect(reply?.modelCatalog.entries).toContainEqual(expect.objectContaining(native));
  expect(owner.readFullModelCatalog!()?.entries).toContainEqual(expect.objectContaining(native));
  await createPicker(config, { preparedOnly: true })();
  expect(mocks.runPreparedModelCatalogWorker).not.toHaveBeenCalled();

  const scopedPick = createPicker(config, { provider: "other" });
  await scopedPick();
  await vi.waitFor(() =>
    expect(owner.readFullModelCatalog!()?.entries).toContainEqual(
      expect.objectContaining(uncredentialed),
    ),
  );
  await scopedPick();
  expect(mocks.runPreparedModelCatalogWorker).toHaveBeenCalledExactlyOnceWith(["other"]);
  expect(owner.readFullModelCatalog!()?.entries).not.toContainEqual(
    expect.objectContaining(fullOnly),
  );

  const pick = createPicker(config);
  await pick();
  await vi.waitFor(() =>
    expect(mocks.runPreparedModelCatalogWorker).toHaveBeenLastCalledWith(undefined),
  );
  await vi.waitFor(() =>
    expect(owner.readFullModelCatalog!()?.entries).toContainEqual(
      expect.objectContaining(fullOnly),
    ),
  );
  await pick();
  expect(mocks.runPreparedModelCatalogWorker).toHaveBeenCalledTimes(2);
});

it("keeps reads passive and reacquires retired native observations on explicit demand", async () => {
  const agentIds = ["default", "pro", "unused"];
  mocks.configuredAgentIds = agentIds;
  const config = nativeConfig(
    "demo/native-model",
    {
      "demo/native-model": { agentRuntime: { id: "native-test" } },
    },
    agentIds,
  );
  const native = nativeModel("demo", "native-model", "native-test");
  mocks.resolveNativeModelPrimary.mockReturnValue("demo/native-model");
  const observed = new Set<string>();
  const loadNative = vi.fn<NonNullable<AgentHarness["loadModelCatalog"]>>(async ({ agentDir }) => {
    observed.add(agentDir);
    return [native];
  });
  installHarnesses({
    id: "native-test",
    authBootstrap: "harness",
    loadModelCatalog: loadNative,
    readModelCatalogReadiness: ({ agentDir }) =>
      observed.has(agentDir) ? { accountType: "apiKey" } : undefined,
  });
  const providerRows = [{ provider: "builtin", id: "known", name: "Known" }];
  mocks.runPreparedModelCatalogWorker.mockResolvedValue(snapshot(providerRows));
  await publish(config);
  for (const agentId of agentIds) {
    await readSnapshot(fixture.agentInput(agentId, config))!.loadFullModelCatalog!({
      changedOnly: true,
    });
  }
  expect(loadNative).not.toHaveBeenCalled();
  const read = () => loadCatalog({ agentId: "pro", config });
  const acquire = () => readSnapshot(fixture.agentInput("pro", config))!.loadNativeModelCatalog!();
  const requestPicker = createPicker(config);
  const pick = async () => {
    expectModels(await requestPicker(), [{ provider: native.provider, id: native.id }]);
  };
  await Promise.all([pick(), pick()]);
  expect(loadNative).toHaveBeenCalledOnce();
  const [first, concurrent] = await Promise.all([read(), read()]);
  expect(first.entries).toContainEqual(expect.objectContaining(native));
  expect(concurrent.entries).toEqual(first.entries);
  expect(loadNative).toHaveBeenCalledOnce();
  expect(observed).toEqual(new Set([fixture.state.agentDir("pro")]));
  observed.clear();
  expect((await read()).entries).toContainEqual(expect.objectContaining(native));
  expect(loadNative).toHaveBeenCalledOnce();
  await acquire();
  expect(loadNative).toHaveBeenCalledTimes(2);
  observed.clear();
  loadNative.mockResolvedValueOnce({
    entries: [native],
    outcomes: [{ provider: "demo", status: "unavailable" }],
  });
  await acquire();
  await read();
  await read();
  expect(loadNative).toHaveBeenCalledTimes(3);
  await publish(config);
  expect(loadNative).toHaveBeenCalledTimes(3);
  await acquire();
  expect((await read()).entries).toContainEqual(expect.objectContaining(native));
  expect(loadNative).toHaveBeenCalledTimes(4);
});

it.each(["discovery failure", "superseded owner"])(
  "preserves the models.list publication contract after native %s",
  async (outcome) => {
    const config: OpenClawConfig = { agents: { entries: { pro: {} } } };
    const failure = new Error("Native model/list unavailable");
    const loadNative = vi.fn(async () => {
      if (outcome === "superseded owner") {
        invalidate();
      }
      throw failure;
    });
    installHarnesses({ id: "native-test", loadModelCatalog: loadNative });
    mocks.runPreparedModelCatalogWorker.mockResolvedValue(
      snapshot([saved], {
        providerOutcomes: [{ provider: saved.provider, status: "ready" }],
      }),
    );
    const owner = await prepareOwner(config);
    expect(loadNative).not.toHaveBeenCalled();
    const pick = createPicker(config);
    if (outcome === "discovery failure") {
      const providerCatalog = await owner.loadFullModelCatalog!({
        providerIds: [saved.provider],
        refresh: true,
        wait: true,
        includeNative: false,
      });
      expect(providerCatalog.providerOutcomes).toContainEqual({
        provider: saved.provider,
        status: "ready",
      });
    }
    const respond = await pick();
    expect(loadNative).toHaveBeenCalledOnce();
    if (outcome !== "discovery failure") {
      expect(respond.mock.calls).toEqual([
        [
          false,
          undefined,
          expect.objectContaining({ code: "UNAVAILABLE", retryable: true, retryAfterMs: 0 }),
        ],
      ]);
      return;
    }
    expectModels(respond, [saved], { refreshFailed: true });
    await pick();
    expect(loadNative).toHaveBeenCalledOnce();
    await expect(
      owner.loadNativeModelCatalog!({
        provider: "custom",
        modelId: "native",
        runtime: "native-test",
      }),
    ).rejects.toBe(failure);
    const releaseRefresh = createDeferredCore();
    loadNative.mockImplementationOnce(async () => {
      await releaseRefresh.promise;
      throw failure;
    });
    let failedRefresh: Promise<void> | undefined;
    try {
      expectModels(await pick(true), [saved]);
      failedRefresh = expect(
        loadCatalog({ agentId: "pro", config, refreshFullCatalog: "wait" }),
      ).rejects.toBe(failure);
      releaseRefresh.resolve();
      await failedRefresh;
      const failed = await pick();
      expectModels(failed, [saved], { refreshFailed: true });
      expect(failed.mock.calls[0]?.[1]).not.toHaveProperty("pendingProviders");
      expect(loadNative).toHaveBeenCalledTimes(3);
    } finally {
      releaseRefresh.resolve();
      await failedRefresh;
    }
  },
);

it.each([
  { sharedProvider: false, runtime: "native-test" },
  { sharedProvider: true, runtime: "constructor" },
  { sharedProvider: true, runtime: "__proto__" },
])(
  "reacquires a retired $runtime after a sibling failure (shared provider: $sharedProvider)",
  async ({ sharedProvider, runtime }) => {
    const config = nativeConfig("demo/native-model", {
      "demo/native-model": {
        agentRuntime: { id: runtime },
        ...(sharedProvider ? { pickerRuntimes: ["failed-native"] } : {}),
      },
    });
    mocks.resolveNativeModelPrimary.mockReturnValue("demo/native-model");
    const native = nativeModel("demo", "native-model", runtime);
    let healthyReady = false;
    let failedReady = sharedProvider;
    const loadHealthy = vi.fn(async () => {
      healthyReady = true;
      return [native];
    });
    const loadFailed = vi.fn(async () => {
      if (!failedReady) {
        throw new Error("Sibling native discovery unavailable");
      }
      return [{ ...native, nativeRuntime: "failed-native" }];
    });
    installHarnesses(
      ...(
        [
          [runtime, loadHealthy, () => healthyReady],
          ["failed-native", loadFailed, () => failedReady],
        ] as const
      ).map(([id, loadModelCatalog, isReady]) => ({
        id,
        label: id,
        authBootstrap: "harness" as const,
        loadModelCatalog,
        readModelCatalogReadiness: () => (isReady() ? { accountType: "apiKey" } : undefined),
      })),
    );
    await prepareOwner(config);
    const pick = createPicker(config);
    await pick();
    if (sharedProvider) {
      failedReady = false;
      await pick(true);
    }
    const acquisitions = loadHealthy.mock.calls.length;
    const expectHealthy = async () => {
      expectModels(await pick(), [{ id: native.id, available: true }], { refreshFailed: true });
    };
    await expectHealthy();
    expect(loadHealthy).toHaveBeenCalledTimes(acquisitions);
    expect(loadFailed).toHaveBeenCalledTimes(acquisitions);
    healthyReady = false;
    await expectHealthy();
    expect(loadHealthy).toHaveBeenCalledTimes(acquisitions + 1);
    expect(loadFailed).toHaveBeenCalledTimes(acquisitions + 1);
  },
);

it("acquires remaining native runtimes after an initial provider-scoped refresh", async () => {
  const config = nativeConfig("first/native-model", {
    "first/native-model": { agentRuntime: { id: "native-first" } },
    "second/configured-hint": { pickerRuntimes: ["native-second"] },
  });
  mocks.resolveNativeModelPrimary.mockReturnValue("first/native-model");
  const first = nativeModel("first", "native-model", "native-first", "First");
  const second = nativeModel("second", "discovered-model", "native-second", "Second");
  const loadFirst = vi.fn(async () => [first]);
  const loadSecond = vi.fn(async () => [second]);
  installHarnesses(
    ...(
      [
        [first, loadFirst],
        [second, loadSecond],
      ] as const
    ).map(([entry, loadModelCatalog]) => ({
      id: entry.nativeRuntime,
      label: entry.name,
      authBootstrap: "harness" as const,
      loadModelCatalog,
    })),
  );
  await prepareOwner(config, { providerIds: ["first"], refresh: true, wait: true });
  expect(loadSecond).not.toHaveBeenCalled();
  const respond = await createPicker(config)();
  expect(loadSecond).toHaveBeenCalledOnce();
  expectModels(respond, [{ provider: second.provider, id: second.id }]);
});

it("lets settled and uncalled plugins reload while another native lookup is hung (#199521)", async () => {
  const config = nativeConfig("fast/native-model", {
    "fast/native-model": { agentRuntime: { id: "native-fast" } },
  });
  mocks.resolveNativeModelPrimary.mockReturnValue("fast/native-model");
  const registry = createEmptyPluginRegistry();
  const [fastPlugin, failPlugin, hangPlugin, sibling] = [
    "native-fast",
    "native-fail",
    "native-hang",
    "sibling-provider",
  ].map((id) => {
    const record = createPluginRecord({ id, status: "loaded" });
    registry.plugins.push(record);
    return createTestInstance(id, { record, registry });
  });
  const started = createDeferredCore();
  const hung = createDeferredCore<never[]>();
  const harnesses = [
    { id: "native-fast", plugin: fastPlugin!, load: async () => [] },
    {
      id: "native-fail",
      plugin: failPlugin!,
      load: async () => {
        throw new Error("synthetic native catalog failure");
      },
    },
    {
      id: "native-hang",
      plugin: hangPlugin!,
      load: () => {
        started.resolve();
        return hung.promise;
      },
    },
  ];
  for (const { id, plugin, load } of harnesses) {
    registry.agentHarnesses.push(
      ...harnessRegistry(id, { loadModelCatalog: plugin.wrap(load) }).agentHarnesses,
    );
  }
  mocks.loadAgentRuntimePluginRegistryHandle.mockReturnValue(registry);
  mocks.runPreparedModelCatalogWorker.mockResolvedValue(snapshot([saved]));
  const owner = await prepareOwner(config);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const served = owner.loadNativeModelCatalog!();
    await started.promise;
    await vi.waitFor(() => {
      for (const plugin of [fastPlugin!, failPlugin!, sibling!]) {
        expect(plugin.retainedWorkCount).toBe(0);
        expect(plugin.ordinaryCallCount).toBe(0);
      }
    });
    for (const plugin of [fastPlugin!, failPlugin!, sibling!]) {
      const releaseReservation = plugin.reserveReplacement();
      await plugin.waitForIdle(new AbortController().signal);
      releaseReservation();
    }
    expect(hangPlugin!.retainedWorkCount).toBe(0);
    expect(hangPlugin!.ordinaryCallCount).toBe(1);
    expect(hangPlugin!.retentionSnapshot().references).toContainEqual(
      expect.objectContaining({
        kind: "call",
        owner: { agentId: "pro", serviceId: "model-catalog-discovery" },
      }),
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await served).entries).toContainEqual(expect.objectContaining(saved));
    hung.resolve([]);
    await vi.waitFor(() => expect(hangPlugin!.ordinaryCallCount).toBe(0));
  } finally {
    hung.resolve([]);
    vi.useRealTimers();
  }
});

describe("native selection authority", () => {
  function setProviderCatalog(
    entries: ModelCatalogEntry[],
    providerOutcomes?: ModelCatalogSnapshot["providerOutcomes"],
  ) {
    mocks.runPreparedModelCatalogWorker.mockResolvedValue({
      entries,
      routeVariants: [...entries],
      ...(providerOutcomes ? { providerOutcomes } : {}),
    });
  }
  function expectCatalogModels(
    actual: readonly ModelCatalogEntry[] | undefined,
    ...expected: Partial<ModelCatalogEntry>[]
  ) {
    for (const model of expected) {
      expect(actual).toContainEqual(expect.objectContaining(model));
    }
  }

  function expectMissing(entries: readonly ModelCatalogEntry[], model: Partial<ModelCatalogEntry>) {
    expect(entries).not.toContainEqual(expect.objectContaining(model));
  }
  function holdDiscovery<T>(result: () => T) {
    const entered = createDeferredCore();
    const release = createDeferredCore();
    return {
      entered: entered.promise,
      release: release.resolve,
      load: async () => {
        entered.resolve();
        await release.promise;
        return result();
      },
    };
  }
  function nativeSelection(
    entry: Pick<ModelCatalogEntry, "provider" | "id"> & { nativeRuntime: string },
    modelId = entry.id,
  ) {
    return { provider: entry.provider, modelId, runtime: entry.nativeRuntime };
  }

  async function renewProvider(owner: PreparedModelRuntimeSnapshot, provider: string) {
    const inventory = resolvePreparedModelRuntimeOwnerBySnapshot(owner)!.catalogInventory!;
    inventory.providers.get(provider)!.expiresAt = 0;
    const published = createDeferredCore();
    const unsubscribe = registerPreparedModelRuntimePublicationListener((event) => {
      if (event.phase === "catalog-published") {
        published.resolve();
      }
    });
    try {
      owner.refreshExpiredModelCatalog!();
      await published.promise;
    } finally {
      unsubscribe();
    }
  }
  async function pickerFixture(standalone = false, cold = false, runtimeA = "native-a") {
    const { resolveNativeModelPrimary } =
      await vi.importActual<typeof import("./agent-scope.js")>("./agent-scope.js");
    mocks.resolveNativeModelPrimary.mockImplementation(resolveNativeModelPrimary);
    const a = { provider: "provider-a", id: "model", name: "A", nativeRuntime: runtimeA };
    const b = { provider: "provider-b", id: "model", name: "B", nativeRuntime: "native-b" };
    const loadA = vi.fn<() => Promise<AgentHarnessModelCatalogResult>>(async () => [a]);
    const loadB = vi.fn<() => Promise<AgentHarnessModelCatalogResult>>(async () => [b]);
    installHarnesses(
      { id: a.nativeRuntime, loadModelCatalog: loadA },
      { id: b.nativeRuntime, loadModelCatalog: loadB },
    );
    const config: OpenClawConfig = { agents: { entries: { pro: {} } } };
    const input = {
      config,
      agentId: "pro",
      agentDir: fixture.state.agentDir("pro"),
      allowGatewaySubagentBinding: true,
    };
    mocks.configuredAgentIds = ["pro"];
    setProviderCatalog([]);
    if (!standalone) {
      if (cold) {
        mocks.configuredAgentIds = [];
      }
      await refreshPreparedModelRuntimeSnapshots(config, {
        gatewayLifecycle: true,
        catalogMode: "static",
        allowGatewaySubagentBinding: true,
      });
      mocks.configuredAgentIds = ["pro"];
    }
    const owner =
      standalone || cold
        ? await publishPreparedModelRuntimeSnapshot(input, {
            catalogMode: "static",
            provenance: standalone ? "standalone" : "configured",
          })
        : readSnapshot(input)!;
    if (!standalone && !cold) {
      await owner.loadFullModelCatalog!();
    }
    return { input, owner, a, b, loadA, loadB };
  }
  async function resolveNativeSelection(
    input: PreparedModelRuntimeInput,
    lease: PreparedModelRuntimeLease,
    selected: { provider: string; id: string; nativeRuntime: string },
    assertCurrent = () => {},
  ) {
    const workspaceDir = lease.snapshot.workspaceDir!;
    const preparedModelRuntime = Object.freeze({
      ...lease.snapshot,
      repoRoot: workspaceDir,
      projectKey: "native-selection-project",
      activeProjectKeys: ["native-selection-project"],
    });
    return await withPluginRuntimeGenerationScope(preparedModelRuntime, () =>
      resolveEmbeddedRunModelSetup({
        assertCurrent,
        runParams: {
          config: input.config,
          agentId: input.agentId,
          sessionId: "cold",
          runId: "cold",
          workspaceDir,
          prompt: "Use the saved native choice",
          timeoutMs: 30000,
          agentHarnessRuntimeOverride: selected.nativeRuntime,
        },
        provider: selected.provider,
        modelId: selected.id,
        agentDir: input.agentDir,
        workspaceDir,
        globalLane: "test",
        hookRunner: undefined,
        hookContext: { sessionId: "cold", workspaceDir },
        onHooksResolved: () => {},
        preparedModelRuntime,
      }),
    );
  }
  it("keeps native selection bound to its admitted lease when run authority is revoked", async () => {
    const { input, b, loadB } = await pickerFixture(false, true);
    await using lease = await acquirePreparedModelRuntimeSnapshot(input);
    let leaseOpen = true;
    let runCurrent = true;
    const discovery = holdDiscovery(() => [b]);
    loadB.mockImplementation(discovery.load);
    let setup: ReturnType<typeof resolveNativeSelection> | undefined;
    try {
      setup = withPreparedModelRuntimePluginGenerationScope(
        lease.pluginGeneration,
        () =>
          resolveNativeSelection(input, lease, b, () => {
            if (!runCurrent) {
              throw new Error("Native selection run authority revoked");
            }
          }),
        () => (leaseOpen ? lease.snapshot : undefined),
      );
      await Promise.race([
        discovery.entered,
        setup.then(() => {
          throw new Error("Native model setup completed before selected discovery");
        }),
      ]);
      runCurrent = false;
      discovery.release();
      await expect(setup).rejects.toThrow("Native selection run authority revoked");
    } finally {
      discovery.release();
      await Promise.allSettled([setup]);
      leaseOpen = false;
    }
  });
  it("preserves native auth rejection through provider renewals without a refresh error (constructor)", async () => {
    const runtimeA = "constructor";
    const { owner, a, b, loadA, loadB } = await pickerFixture(true, false, runtimeA);
    const api = { provider: "api-provider", id: "model", name: "API model" };
    setProviderCatalog([api], [{ provider: api.provider, status: "ready" }]);
    loadB.mockResolvedValue({
      entries: [b],
      outcomes: [{ provider: b.provider, status: "ready" }],
    });
    await owner.loadFullModelCatalog!({ refresh: true });
    await owner.loadFullModelCatalog!({ refresh: true, providerIds: [a.provider] });
    const failure = {
      provider: a.provider,
      status: "auth-rejected",
      rejectionScope: "catalog",
    } as const;
    const updatedB = { ...b, name: "Updated native B" };
    loadA.mockResolvedValue({
      entries: [],
      outcomes: [{ ...failure, provider: ` ${a.provider.toUpperCase()} ` }],
    });
    loadB.mockResolvedValue({
      entries: [updatedB],
      outcomes: [{ provider: b.provider, status: "ready" }],
    });
    const partial = await owner.loadFullModelCatalog!({ refresh: true });
    expect(partial.authoritative).toBe(false);
    expect(partial.refreshFailed).toBeUndefined();
    expect(partial.providerOutcomes).toContainEqual(failure);
    expectCatalogModels(partial.entries, a, updatedB);

    const nativeCalls = loadA.mock.calls.length;
    await renewProvider(owner, api.provider);
    const renewed = owner.readFullModelCatalog!()!;
    expect(loadA).toHaveBeenCalledTimes(nativeCalls);
    expect(renewed.authoritative).toBe(false);
    expect(renewed.refreshFailed).toBeUndefined();
    expect(renewed.providerOutcomes).toContainEqual(failure);
    expectCatalogModels(renewed.entries, updatedB);

    loadA.mockResolvedValue({ entries: [] });
    const cleared = await owner.loadFullModelCatalog!({ refresh: true });
    expect(cleared.refreshFailed).toBeUndefined();
    expect(cleared.providerOutcomes?.some(({ provider }) => provider === a.provider)).toBe(false);
    expectMissing(cleared.entries, { provider: a.provider });
    expectCatalogModels(cleared.entries, updatedB);
  });
  it("keeps API provider readiness independent of a failed native runtime for the same provider", async () => {
    const { owner, a, loadA } = await pickerFixture(true);
    const api = { provider: a.provider, id: "api-model", name: "API model" };
    const ready = { provider: a.provider, status: "ready" } as const;
    setProviderCatalog([api], [ready]);
    loadA.mockResolvedValue({
      entries: [],
      outcomes: [{ provider: a.provider, status: "unavailable", rejectionScope: "catalog" }],
    });
    const partial = await owner.loadFullModelCatalog!({ refresh: true });
    expect(partial.refreshFailed).toBe(true);
    expect(partial.providerOutcomes?.filter(({ provider }) => provider === a.provider)).toEqual([
      ready,
    ]);
    expectCatalogModels(partial.entries, api);
    loadA.mockResolvedValue({ entries: [] });
    const recovered = await owner.loadFullModelCatalog!({ refresh: true });
    expect(recovered.refreshFailed).toBeUndefined();
    expect(recovered.providerOutcomes?.filter(({ provider }) => provider === a.provider)).toEqual([
      ready,
    ]);
  });
  it("rejects native readiness that retires its owner after queue", async () => {
    const { owner, b, loadB } = await pickerFixture(true, true);
    await owner.loadFullModelCatalog!({ refresh: true });
    const calls = loadB.mock.calls.length;
    const readReadiness = vi.fn(() => {
      invalidate();
      return { accountType: "native" };
    });
    const nativeHarness = owner.pluginRegistry!.agentHarnesses.find(
      (registration) => registration.harness.id === b.nativeRuntime,
    )!.harness;
    nativeHarness.readModelCatalogReadiness = vi
      .fn()
      .mockReturnValueOnce(undefined)
      .mockImplementation(readReadiness);
    await expect(owner.loadNativeModelCatalog!(nativeSelection(b))).rejects.toThrow("superseded");
    expect(owner.isCurrent()).toBe(false);
    expect(loadB).toHaveBeenCalledTimes(calls);
  });
});

it("keeps refresh responses passive while native discovery completes", async ({ signal }) => {
  const config = nativeConfig("custom/saved-model", {});
  const initial = nativeModel("acp-vibe", "native-model", "acp-vibe", "Initial model");
  const refreshed = { ...initial, name: "Refreshed model" };
  const started = createDeferredCore();
  const publishUpdate = createDeferredCore();
  const published = createDeferredCore();
  const release = createDeferredCore();
  const loadNative = vi.fn<NonNullable<AgentHarness["loadModelCatalog"]>>(async () => [initial]);
  installHarnesses({
    id: "acp-vibe",
    authBootstrap: "harness",
    modelCatalogProviderIds: ["acp-vibe", "mistral"],
    loadModelCatalog: loadNative,
  });
  mocks.runPreparedModelCatalogWorker.mockResolvedValue(snapshot([saved]));
  const owner = await prepareOwner(config, { refresh: true, wait: true });
  const pick = createPicker(config, { provider: initial.provider });
  await pick();
  loadNative.mockImplementationOnce(async ({ onSnapshot }) => {
    started.resolve();
    await publishUpdate.promise;
    await onSnapshot?.([refreshed]);
    published.resolve();
    await release.promise;
    return [refreshed];
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let responseFinished = false;
  const response = pick(true).then((result) => {
    responseFinished = true;
    return result;
  });
  const calls: Promise<unknown>[] = [response];
  try {
    await withinTest(started.promise, signal);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(responseFinished, "refresh blocked the already-published inventory").toBe(true);
    expectModels(
      await withinTest(response, signal),
      [{ provider: initial.provider, id: initial.id, name: initial.name }],
      { pendingProviders: expect.arrayContaining([initial.provider]) },
    );
    publishUpdate.resolve();
    await withinTest(published.promise, signal);
    const coalesced = pick(true);
    calls.push(coalesced);
    expectModels(
      await withinTest(coalesced, signal),
      [{ provider: refreshed.provider, id: refreshed.id, name: refreshed.name }],
      { pendingProviders: expect.arrayContaining([initial.provider]) },
    );
    const completed = loadCatalog({
      agentId: "pro",
      config,
      refreshFullCatalog: "wait",
      providerDiscoveryProviderIds: [initial.provider],
    });
    calls.push(completed);
    const settled = vi.fn();
    void completed.then(settled);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(settled).not.toHaveBeenCalled();
    release.resolve();
    await withinTest(completed, signal);
    expect(owner.readFullModelCatalog!()?.pendingProviders ?? []).not.toContain(initial.provider);
    expect(owner.readFullModelCatalog!()?.entries).toContainEqual(
      expect.objectContaining(refreshed),
    );
  } finally {
    publishUpdate.resolve();
    release.resolve();
    vi.useRealTimers();
    await Promise.allSettled(calls);
  }
});

it("starts uncovered runtimes when a full catalog queues behind scoped Vibe", async ({
  signal,
}) => {
  const config = nativeConfig("custom/saved-model", {});
  const initial = nativeModel("acp-vibe", "initial", "acp-vibe");
  const later = nativeModel("acp-vibe", "later", "acp-vibe");
  const other = nativeModel("other", "ready", "native-other");
  const observed =
    createDeferredCore<
      NonNullable<Parameters<NonNullable<AgentHarness["loadModelCatalog"]>>[0]["onSnapshot"]>
    >();
  const release = createDeferredCore();
  const loadVibe = vi.fn<NonNullable<AgentHarness["loadModelCatalog"]>>(async ({ onSnapshot }) => {
    await onSnapshot!([initial]);
    observed.resolve(onSnapshot!);
    await release.promise;
    return [initial, later];
  });
  const otherStarted = createDeferredCore();
  const otherRelease = createDeferredCore();
  const loadOther = vi.fn(async () => {
    otherStarted.resolve();
    await otherRelease.promise;
    return [other];
  });
  installHarnesses(
    { id: "acp-vibe", modelCatalogProviderIds: ["acp-vibe"], loadModelCatalog: loadVibe },
    {
      id: "native-other",
      modelCatalogProviderIds: ["other"],
      loadModelCatalog: loadOther,
    },
  );
  mocks.runPreparedModelCatalogWorker.mockResolvedValue(snapshot([saved]));
  const owner = await prepareOwner(config);
  await using lease = scopePreparedModelRuntimeLease(
    await acquirePreparedModelRuntimeSnapshot(fixture.agentInput("pro", config)),
  );
  const select = (row: ModelCatalogEntry) =>
    loadProviderScopedThinkingCatalog({
      config,
      agentId: "pro",
      provider: row.provider,
      model: row.id,
      agentRuntime: row.nativeRuntime,
    });
  const initialSelection = select(initial);
  const calls: Promise<unknown>[] = [initialSelection];
  const absent = { ...initial, id: "absent" };
  try {
    const emit = await withinTest(observed.promise, signal);
    const first = await withinTest(initialSelection, signal);
    expect(first).toContainEqual(expect.objectContaining(initial));
    const full = owner.loadNativeModelCatalog!();
    const disjoint = lease.run(() => select(other));
    calls.push(full, disjoint);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(loadOther).toHaveBeenCalledOnce();
    await withinTest(otherStarted.promise, signal);
    expect(loadVibe).toHaveBeenCalledOnce();
    otherRelease.resolve();
    expect(await withinTest(disjoint, signal)).toContainEqual(expect.objectContaining(other));
    expect(loadOther).toHaveBeenCalledOnce();
    const waiting = lease.run(() => select(later));
    const missing = select(absent);
    calls.push(waiting, missing);
    const settled = vi.fn();
    const missingSettled = vi.fn();
    void waiting.then(settled);
    void missing.then(missingSettled);
    expect(settled).not.toHaveBeenCalled();
    await emit([initial, later]);
    expect(await withinTest(waiting, signal)).toContainEqual(expect.objectContaining(later));
    expect(owner.readFullModelCatalog!()!.entries).toContainEqual(expect.objectContaining(other));
    expect(owner.readFullModelCatalog!()!.authoritative).toBe(false);
    expect(missingSettled).not.toHaveBeenCalled();
    const read = await loadCatalog({ agentId: "pro", config });
    expect(read.entries).toContainEqual(expect.objectContaining(later));
    expect(loadVibe).toHaveBeenCalledOnce();
    release.resolve();
    expect(await withinTest(missing, signal)).not.toContainEqual(expect.objectContaining(absent));
  } finally {
    release.resolve();
    otherRelease.resolve();
    await Promise.allSettled(calls);
    await owner.loadFullModelCatalog!({ wait: true });
  }
});

it("live owner continues discovery after the selecting lease closes", async ({ signal }) => {
  const config = nativeConfig("custom/saved-model", {});
  const firstRow = nativeModel("acp-vibe", "first", "acp-vibe");
  const lateRow = nativeModel("acp-vibe", "late", "acp-vibe");
  const later = createDeferredCore();
  const accepted = createDeferredCore<boolean>();
  const release = createDeferredCore();
  const load = vi.fn<NonNullable<AgentHarness["loadModelCatalog"]>>(async ({ onSnapshot }) => {
    await onSnapshot!([firstRow]);
    await later.promise;
    accepted.resolve(
      await onSnapshot!([firstRow, lateRow]).then(
        () => true,
        () => false,
      ),
    );
    await release.promise;
    return [firstRow, lateRow];
  });
  installHarnesses({
    id: "acp-vibe",
    modelCatalogProviderIds: ["acp-vibe"],
    loadModelCatalog: load,
  });
  mocks.runPreparedModelCatalogWorker.mockResolvedValue(snapshot([saved]));
  const owner = await prepareOwner(config, { includeNative: false, refresh: true, wait: true });
  const lease = scopePreparedModelRuntimeLease(
    await acquirePreparedModelRuntimeSnapshot(fixture.agentInput("pro", config)),
  );
  expect(lease.snapshot.loadNativeModelCatalog).toBe(owner.loadNativeModelCatalog);
  const select = (entry: typeof firstRow) =>
    lease.run(() =>
      lease.snapshot.loadNativeModelCatalog!({
        provider: entry.provider,
        modelId: entry.id,
        runtime: "acp-vibe",
      }),
    );
  const first = select(firstRow);
  const calls: Promise<unknown>[] = [first];
  try {
    expect((await withinTest(first, signal)).entries).toContainEqual(
      expect.objectContaining(firstRow),
    );
    const waiting = select(lateRow);
    const closedWait = waiting.then(
      () => true,
      () => false,
    );
    calls.push(waiting, closedWait);
    await lease[Symbol.asyncDispose]();
    expect(owner.isCurrent()).toBe(true);
    later.resolve();
    expect(
      await withinTest(accepted.promise, signal),
      "live owner lost late publication after caller disposal",
    ).toBe(true);
    expect(
      await withinTest(closedWait, signal),
      "closed caller must not receive a later selection",
    ).toBe(false);
    expect(owner.readFullModelCatalog!()?.entries).toContainEqual(expect.objectContaining(lateRow));
  } finally {
    later.resolve();
    release.resolve();
    await lease[Symbol.asyncDispose]();
    await Promise.allSettled(calls);
    if (owner.isCurrent()) {
      await owner.loadFullModelCatalog!({ wait: true });
    }
  }
});
