// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { setImmediate } from "node:timers/promises";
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
import { AsyncWorkScope, trackAsyncWork } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import * as modelResolver from "./embedded-agent-runner/model.js";
import { resolveEmbeddedRunModelSetup } from "./embedded-agent-runner/run/model-setup.js";
import type {
  AgentHarnessModelCatalogParams,
  AgentHarnessModelCatalogResult,
  AgentHarness,
} from "./harness/types.js";
import { harnessRegistry, snapshot } from "./model-catalog-fixtures.test-support.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "./model-catalog.types.js";
import { prepareModelChoice } from "./model-runtime-choice.js";
import { loadPreparedModelCatalogSnapshot as loadCatalog } from "./prepared-model-catalog.js";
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
        | "label"
        | "authBootstrap"
        | "autoSelection"
        | "readModelCatalogReadiness"
        | "modelCatalogProviderIds"
        | "isolatedModelCatalogLookup"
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
  await owner.loadFullModelCatalog!(options);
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

    expect(await owner.loadNativeModelCatalog!()).toBe(catalog);
    expect(catalog.authoritative).not.toBe(false);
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

it.for(["listed", "auth-rejected", "not-listed"] as const)(
  "uses a %s answer from an ordinary discovery started before the held spawn probe",
  async (status, { signal }) => {
    const provider = "private-native";
    const model = nativeModel(provider, "listed", provider);
    const raw = `${provider}/${model.id}`;
    const config = nativeConfig(raw, {});
    const started = createDeferredCore();
    const release = createDeferredCore();
    const ordinaryStarted = createDeferredCore();
    const releaseOrdinary = createDeferredCore();
    const answer = {
      provider,
      status: status === "auth-rejected" ? "auth-rejected" : "ready",
    } as const;
    const loadNative = vi.fn(async (request: AgentHarnessModelCatalogParams) => {
      if (request.isolatedLookup) {
        started.resolve();
        await release.promise;
        return { entries: [] };
      }
      ordinaryStarted.resolve();
      await releaseOrdinary.promise;
      return { entries: status === "listed" ? [model] : [], outcomes: [answer] };
    });
    installHarnesses({
      id: provider,
      authBootstrap: "harness",
      autoSelection: { providerIds: [provider] },
      modelCatalogProviderIds: [provider],
      isolatedModelCatalogLookup: true,
      loadModelCatalog: loadNative,
    });
    setRuntimeConfigSnapshot(config);
    await publish(config);
    const owner = readSnapshot(fixture.agentInput("pro", config))!;
    const resolve = vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValueOnce({
      ...owner.createStores(),
      error: "The registry has no entry for this selection.",
      failureReason: "unknown-model",
    });
    const selection = { runtime: provider, provider, modelId: model.id };
    const renewing = owner.loadNativeModelCatalog!({ ...selection, modelId: "renewal" });
    await ordinaryStarted.promise;
    const choice = prepareModelChoice({
      cfg: config,
      agentId: "pro",
      workspaceDir: owner.workspaceDir,
      raw,
      source: "automatic",
      spawn: {},
    });
    try {
      await withinTest(
        Promise.race([
          started.promise,
          choice.then((result) => {
            throw new Error(`Spawn returned before the probe: ${JSON.stringify(result)}`);
          }),
        ]),
        signal,
      );
      const probing = owner.loadNativeModelCatalog!({ ...selection, isolatedLookup: true });
      releaseOrdinary.resolve();
      const newer = await renewing;
      expect(newer.nativeProviderOutcomes?.[provider]).toEqual([answer]);
      const [catalog, result] = await withinTest(Promise.all([probing, choice]), signal);
      expect(catalog).toBe(newer);
      expect(result).toMatchObject(
        status === "listed"
          ? { kind: "resolved", ref: { provider, model: model.id } }
          : {
              kind: "unavailable",
              error: expect.stringContaining(
                status === "auth-rejected" ? "Sign-in needed" : "is not listed",
              ),
            },
      );
    } finally {
      releaseOrdinary.resolve();
      release.resolve();
      await Promise.allSettled([renewing, choice]);
      resolve.mockRestore();
    }
  },
);

it("publishes an isolated spawn lookup after the borrowed turn drains", async ({ signal }) => {
  const provider = "private-native";
  const model = nativeModel(provider, "listed", provider);
  const raw = `${provider}/${model.id}`;
  const config = nativeConfig(raw, {});
  const started = createDeferredCore();
  const release = createDeferredCore();
  const instance = createOwnedTestInstance(provider);
  const invocation = new PluginInvocationScope(instance.owner!.registry!, [instance]);
  const work = new AsyncWorkScope();
  const loadNative = vi.fn(() =>
    trackAsyncWork(async () => {
      started.resolve();
      await release.promise;
      return instance.run(() => [model]);
    }),
  );
  installHarnesses({
    id: provider,
    authBootstrap: "harness",
    autoSelection: { providerIds: [provider] },
    modelCatalogProviderIds: [provider],
    isolatedModelCatalogLookup: true,
    loadModelCatalog: loadNative,
  });
  setRuntimeConfigSnapshot(config);
  await publish(config);
  const input = fixture.agentInput("pro", config);
  await using lease = scopePreparedModelRuntimeLease(
    await acquirePreparedModelRuntimeSnapshot(input),
  );
  const owner = lease.snapshot;
  const unresolved = {
    ...owner.createStores(),
    error: "The registry has no entry for this selection.",
    failureReason: "unknown-model" as const,
  };
  const resolve = vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValueOnce(unresolved);
  const choose = (callerSignal?: AbortSignal) =>
    prepareModelChoice({
      cfg: config,
      agentId: "pro",
      workspaceDir: owner.workspaceDir,
      raw,
      source: "automatic",
      spawn: { signal: callerSignal },
    });
  const published = createDeferredCore();
  const unsubscribe = registerPreparedModelRuntimePublicationListener((event) => {
    if (
      event.phase === "catalog-published" &&
      owner
        .readFullModelCatalog?.()
        ?.entries.some((entry) => entry.nativeRuntime === provider && entry.id === model.id)
    ) {
      published.resolve();
    }
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const choice = work.run(() => invocation.run(() => lease.run(() => choose(work.signal))));
  try {
    await withinTest(
      Promise.race([
        started.promise,
        choice.then((result) => {
          throw new Error(`Spawn returned before discovery: ${JSON.stringify(result)}`);
        }),
      ]),
      signal,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(choice).resolves.toMatchObject({
      kind: "unavailable",
      error: expect.stringContaining("still loading"),
    });
    await lease[Symbol.asyncDispose]();
    invocation.release();
    expect(work.hasPendingWork).toBe(false);
    await work.drain();
    expect(work.signal.aborted).toBe(true);
    release.resolve();
    await withinTest(published.promise, signal);
    expect(owner.readFullModelCatalog?.()?.entries).toContainEqual(expect.objectContaining(model));
    await expect(choose()).resolves.toMatchObject({
      kind: "resolved",
      ref: { provider, model: model.id },
    });
    expect(loadNative).toHaveBeenCalledOnce();
  } finally {
    release.resolve();
    unsubscribe();
    invocation.release();
    vi.useRealTimers();
    await work.drain();
    await Promise.allSettled([choice]);
    resolve.mockRestore();
  }
});

it.each([
  ["not listed", { entries: [] }, "is not listed"],
  [
    "rejected",
    { entries: [], outcomes: [{ provider: "private-native", status: "auth-rejected" }] },
    "Sign-in needed",
  ],
  [
    "unavailable",
    { entries: [], outcomes: [{ provider: "private-native", status: "unavailable" }] },
    "could not be loaded",
  ],
  ["failed", new Error("discovery failed"), "could not be loaded"],
  [
    "declined",
    { entries: [], isolatedLookup: { declined: "Use the stock command." } },
    "Use the stock command.",
  ],
  ["disabled", { entries: [], isolatedLookup: "runtime-unavailable" }, "disabled or not installed"],
] as const)(
  "delivers a slow %s result once without probing again",
  async (kind, outcome, message) => {
    const provider = "private-native";
    const raw = `${provider}/missing`;
    const config = nativeConfig(raw, {});
    const entered = createDeferredCore();
    const release = createDeferredCore();
    function answer(): AgentHarnessModelCatalogResult {
      if (outcome instanceof Error) {
        throw outcome;
      }
      return outcome;
    }
    const loadNative = vi
      .fn(async () => answer())
      .mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return answer();
      });
    installHarnesses({
      id: provider,
      authBootstrap: "harness",
      autoSelection: { providerIds: [provider] },
      modelCatalogProviderIds: [provider],
      isolatedModelCatalogLookup: true,
      loadModelCatalog: loadNative,
    });
    setRuntimeConfigSnapshot(config);
    await publish(config);
    const owner = readSnapshot(fixture.agentInput("pro", config))!;
    const resolve = vi.spyOn(modelResolver, "resolveModelAsync").mockResolvedValue({
      ...owner.createStores(),
      error: "The registry has no entry for this selection.",
      failureReason: "unknown-model",
    });
    const choose = (model = raw) =>
      prepareModelChoice({
        cfg: config,
        agentId: "pro",
        workspaceDir: owner.workspaceDir,
        raw: model,
        source: "automatic",
        spawn: {},
      });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const choice = choose();
    try {
      await entered.promise;
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(choice).resolves.toMatchObject({
        error: expect.stringContaining("still loading"),
      });
      const completion = owner.loadNativeModelCatalog!({
        runtime: provider,
        provider,
        modelId: "missing",
        isolatedLookup: true,
        isIsolatedLookupWaiting: () => false,
      });
      release.resolve();
      await Promise.allSettled([completion]);
      await expect(
        choose(kind === "not listed" ? `${provider}/different` : raw),
      ).resolves.toMatchObject({
        kind: "unavailable",
        error: expect.stringContaining(message),
      });
      expect(loadNative).toHaveBeenCalledTimes(1);
      await expect(choose()).resolves.toMatchObject({
        kind: "unavailable",
        error: expect.stringContaining(message),
      });
      expect(loadNative).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      await Promise.allSettled([choice]);
      vi.useRealTimers();
      resolve.mockRestore();
    }
  },
);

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

it("defers native discovery until agent catalog demand and reacquires retired observations", async () => {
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
  expect(loadNative).toHaveBeenCalledTimes(2);
  observed.clear();
  loadNative.mockResolvedValueOnce({
    entries: [native],
    outcomes: [{ provider: "demo", status: "unavailable" }],
  });
  await read();
  await read();
  expect(loadNative).toHaveBeenCalledTimes(3);
  await publish(config);
  expect(loadNative).toHaveBeenCalledTimes(3);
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
    await expect(pick(true)).rejects.toBe(failure);
    expect(loadNative).toHaveBeenCalledTimes(3);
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
    for (const plugin of [fastPlugin!, failPlugin!, sibling!]) {
      expect(plugin.retainedWorkCount).toBe(0);
      expect(plugin.ordinaryCallCount).toBe(0);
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
  async function pickerFixture(
    standalone = false,
    cold = false,
    runtimeA = "native-a",
    isolatedLookup = false,
  ) {
    const { resolveNativeModelPrimary } =
      await vi.importActual<typeof import("./agent-scope.js")>("./agent-scope.js");
    mocks.resolveNativeModelPrimary.mockImplementation(resolveNativeModelPrimary);
    const a = { provider: "provider-a", id: "model", name: "A", nativeRuntime: runtimeA };
    const b = { provider: "provider-b", id: "model", name: "B", nativeRuntime: "native-b" };
    const loadA = vi.fn<() => Promise<AgentHarnessModelCatalogResult>>(async () => [a]);
    const loadB = vi.fn<() => Promise<AgentHarnessModelCatalogResult>>(async () => [b]);
    installHarnesses(
      {
        id: a.nativeRuntime,
        loadModelCatalog: loadA,
        ...(isolatedLookup
          ? { modelCatalogProviderIds: [a.provider], isolatedModelCatalogLookup: true }
          : {}),
      },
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
  it("leaves the owner untouched on an isolation decline and shares subsequent background work", async () => {
    const model = {
      provider: "private-native",
      id: "listed",
      name: "Listed",
      nativeRuntime: "private-native",
    };
    const inspect =
      vi.fn<(input: AgentHarnessModelCatalogParams) => Promise<AgentHarnessModelCatalogResult>>();
    inspect.mockResolvedValueOnce({
      entries: [],
      isolatedLookup: { declined: "Use the stock command." },
    });
    installHarnesses({
      id: model.nativeRuntime,
      modelCatalogProviderIds: [model.provider],
      isolatedModelCatalogLookup: true,
      loadModelCatalog: inspect,
    });
    const config: OpenClawConfig = { agents: { entries: { pro: {} } } };
    const owner = await publishPreparedModelRuntimeSnapshot(
      {
        config,
        agentId: "pro",
        agentDir: fixture.state.agentDir("pro"),
      },
      { catalogMode: "static", provenance: "standalone" },
    );
    const selection = { ...nativeSelection(model), isolatedLookup: true as const };
    const before = owner.readFullModelCatalog!();
    const listener = vi.fn();
    const unsubscribe = registerPreparedModelRuntimePublicationListener(listener);
    try {
      await expect(owner.loadNativeModelCatalog!(selection)).rejects.toMatchObject({
        reason: "declined",
        remedy: "Use the stock command.",
      });
      expect(owner.readFullModelCatalog!()).toBe(before);
      expect(listener).not.toHaveBeenCalled();
      const probe = holdDiscovery(() => [model]);
      inspect.mockImplementation(probe.load);
      const background = owner.loadNativeModelCatalog!(selection);
      await probe.entered;
      const retry = owner.loadNativeModelCatalog!({
        ...selection,
        modelId: "another-unlisted-model",
      });
      probe.release();
      const [first, second] = await Promise.all([background, retry]);
      expect(second).toBe(first);
      expectCatalogModels(owner.readFullModelCatalog!()!.entries, model);
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(inspect).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agentId: "pro",
          providerIds: [model.provider],
          isolatedLookup: true,
        }),
      );
    } finally {
      unsubscribe();
    }
  });
  it("publishes an isolated success after a newer ordinary renewal fails in the same scope", async () => {
    const { owner, a, loadA } = await pickerFixture(true, true, "native-a", true);
    const ready = { provider: a.provider, status: "ready" as const };
    const probe = holdDiscovery(() => ({ entries: [a], outcomes: [ready] }));
    loadA.mockImplementationOnce(probe.load).mockRejectedValueOnce(new Error("renewal failed"));
    const probing = owner.loadNativeModelCatalog!({ ...nativeSelection(a), isolatedLookup: true });
    await probe.entered;
    try {
      await expect(
        owner.loadNativeModelCatalog!(nativeSelection(a, "renewed-model")),
      ).rejects.toThrow("renewal failed");
      expect(owner.readFullModelCatalog!()?.refreshFailures).toContainEqual({
        acquisition: "native",
        provider: a.provider,
      });
    } finally {
      probe.release();
      await probing;
    }
    const catalog = owner.readFullModelCatalog!()!;
    expectCatalogModels(catalog.routeVariants, a);
    expect(catalog.nativeProviderOutcomes?.[a.nativeRuntime]).toEqual([ready]);
    expect(catalog.refreshFailures).toBeUndefined();
    expect(catalog.refreshFailed).toBeUndefined();
  });

  it("does not publish an isolated probe after its owner retires", async () => {
    const { owner, a, loadA } = await pickerFixture(true, true, "native-a", true);
    const before = owner.readFullModelCatalog!();
    const probe = holdDiscovery(() => [a]);
    loadA.mockImplementation(probe.load);
    const probing = owner.loadNativeModelCatalog!({ ...nativeSelection(a), isolatedLookup: true });
    await probe.entered;
    const listener = vi.fn();
    const unsubscribe = registerPreparedModelRuntimePublicationListener(listener);
    try {
      invalidate();
      listener.mockClear();
      probe.release();
      await expect(probing).rejects.toThrow("superseded");
      expect(owner.isCurrent()).toBe(false);
      expect(before?.routeVariants ?? []).not.toContainEqual(a);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it.for(["ordinary", "isolated"] as const)(
    "publishes disjoint isolated and ordinary observations independently (%s finishes first)",
    async (first, { signal }) => {
      const { owner, a, b, loadA, loadB } = await pickerFixture(true, true, "native-a", true);
      const aOutcome = { provider: a.provider, status: "ready" as const };
      const bOutcome = { provider: b.provider, status: "ready" as const };
      const probe = holdDiscovery(() => ({ entries: [a], outcomes: [aOutcome] }));
      const renewal = holdDiscovery(() => ({ entries: [b], outcomes: [bOutcome] }));
      loadA.mockImplementation(probe.load);
      loadB.mockImplementation(renewal.load);
      const renewing = owner.loadNativeModelCatalog!(nativeSelection(b));
      await renewal.entered;
      const probing = owner.loadNativeModelCatalog!({
        ...nativeSelection(a),
        isolatedLookup: true,
      });
      try {
        await withinTest(probe.entered, signal);
        if (first === "ordinary") {
          renewal.release();
          expectCatalogModels((await renewing).routeVariants, b);
          probe.release();
        } else {
          probe.release();
          const catalog = await probing;
          expectCatalogModels(catalog.routeVariants, a);
          expect(catalog.pendingProviders).toEqual([b.provider]);
          renewal.release();
        }
        await Promise.all([probing, renewing]);
        const catalog = owner.readFullModelCatalog!()!;
        expectCatalogModels(catalog.routeVariants, a, b);
        expect(catalog.pendingProviders).toBeUndefined();
        expect(catalog.nativeProviderOutcomes).toEqual({
          [a.nativeRuntime]: [aOutcome],
          [b.nativeRuntime]: [bOutcome],
        });
      } finally {
        probe.release();
        renewal.release();
        await Promise.allSettled([probing, renewing]);
      }
    },
  );

  describe.each(["ready", "auth-rejected", "unavailable"] as const)(
    "an ordinary %s answer observed before the probe",
    (status) => {
      it.each(["refresh", "probe"] as const)(
        "keeps the newer probe when %s publishes first",
        async (first) => {
          const { owner, a, b, loadA, loadB } = await pickerFixture(true, true, "native-a", true);
          const ready = { provider: a.provider, status: "ready" as const };
          const sibling = { provider: b.provider, status: "ready" as const };
          const probe = holdDiscovery(() => ({ entries: [a], outcomes: [ready] }));
          const tail = holdDiscovery(() => ({ entries: [b], outcomes: [sibling] }));
          loadA
            .mockResolvedValueOnce({ entries: [], outcomes: [{ provider: a.provider, status }] })
            .mockImplementationOnce(probe.load);
          loadB.mockImplementation(tail.load);
          const refreshing = owner.loadFullModelCatalog!({ refresh: true });
          await tail.entered;
          const probing = owner.loadNativeModelCatalog!({
            ...nativeSelection(a),
            isolatedLookup: true,
          });
          try {
            await probe.entered;
            if (first === "refresh") {
              tail.release();
              await refreshing;
              probe.release();
              expectCatalogModels((await probing).routeVariants, a);
            } else {
              probe.release();
              await probing;
              tail.release();
              await refreshing;
            }
            const catalog = owner.readFullModelCatalog!()!;
            expectCatalogModels(catalog.routeVariants, a, b);
            expect(catalog.nativeProviderOutcomes).toEqual({
              [a.nativeRuntime]: [ready],
              [b.nativeRuntime]: [sibling],
            });
            expect(catalog.refreshFailures).toBeUndefined();
          } finally {
            probe.release();
            tail.release();
            await Promise.allSettled([probing, refreshing]);
          }
        },
      );
    },
  );

  it.each(["ready", "auth-rejected", "unavailable"] as const)(
    "keeps a probe answer observed after an ordinary %s answer when the refresh publishes last",
    async (status) => {
      const { owner, a, b, loadA, loadB } = await pickerFixture(true, true, "native-a", true);
      const ready = { provider: a.provider, status: "ready" as const };
      const older = holdDiscovery(() => ({
        entries: [],
        outcomes: [{ provider: a.provider, status }],
      }));
      const probe = holdDiscovery(() => ({ entries: [a], outcomes: [ready] }));
      const tail = holdDiscovery(() => [b]);
      loadA.mockImplementationOnce(older.load).mockImplementationOnce(probe.load);
      loadB.mockImplementation(tail.load);
      const refreshing = owner.loadFullModelCatalog!({ refresh: true });
      await older.entered;
      const probing = owner.loadNativeModelCatalog!({
        ...nativeSelection(a),
        isolatedLookup: true,
      });
      try {
        await probe.entered;
        older.release();
        await tail.entered;
        probe.release();
        await probing;
        tail.release();
        await refreshing;
        const catalog = owner.readFullModelCatalog!()!;
        expectCatalogModels(catalog.routeVariants, a, b);
        expect(catalog.nativeProviderOutcomes?.[a.nativeRuntime]).toEqual([ready]);
        expect(catalog.refreshFailures).toBeUndefined();
      } finally {
        older.release();
        probe.release();
        tail.release();
        await Promise.allSettled([probing, refreshing]);
      }
    },
  );

  it("keeps the recorded refresh failure when an isolated probe returns unavailable", async () => {
    const { owner, a, loadA } = await pickerFixture(true, true, "native-a", true);
    loadA.mockRejectedValueOnce(new Error("ordinary discovery failed")).mockResolvedValueOnce({
      entries: [],
      outcomes: [{ provider: a.provider, status: "unavailable" }],
    });
    const selection = nativeSelection(a);
    await expect(owner.loadNativeModelCatalog!(selection)).rejects.toThrow(
      "ordinary discovery failed",
    );
    const attempt = resolvePreparedModelRuntimeOwnerBySnapshot(owner)?.catalogAttempt;
    expect(attempt?.failedProviders.native.has(a.provider)).toBe(true);
    await owner.loadNativeModelCatalog!({ ...selection, isolatedLookup: true });
    expect(attempt?.failedProviders.native.has(a.provider)).toBe(true);
  });

  it("keeps an undelivered probe result for one waiting spawn until it expires", async () => {
    const { owner, a, loadA } = await pickerFixture(true, true, "native-a", true);
    const isolated = { ...nativeSelection(a), isolatedLookup: true as const };
    const abandoned = { ...isolated, isIsolatedLookupWaiting: () => false };
    loadA.mockResolvedValue([]);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const result = await owner.loadNativeModelCatalog!(abandoned);
      // A retry that was cancelled before it got the result must not use it up.
      expect(await owner.loadNativeModelCatalog!(abandoned)).toBe(result);
      expect(await owner.loadNativeModelCatalog!(isolated)).toBe(result);
      expect(loadA).toHaveBeenCalledTimes(1);
      await owner.loadNativeModelCatalog!(abandoned);
      expect(loadA).toHaveBeenCalledTimes(2);
      vi.setSystemTime(Date.now() + 5 * 60_000);
      await owner.loadNativeModelCatalog!(isolated);
      expect(loadA).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("replaces an undelivered probe result with a newer ordinary answer", async () => {
    const { owner, a, loadA } = await pickerFixture(true, true, "native-a", true);
    const selection = nativeSelection(a);
    const rejected = { provider: a.provider, status: "auth-rejected" as const };
    loadA.mockRejectedValueOnce(new Error("probe failed"));
    await expect(
      owner.loadNativeModelCatalog!({
        ...selection,
        isolatedLookup: true,
        isIsolatedLookupWaiting: () => false,
      }),
    ).rejects.toThrow("probe failed");
    loadA.mockResolvedValueOnce({ entries: [], outcomes: [rejected] });
    await owner.loadNativeModelCatalog!(selection);
    const catalog = await owner.loadNativeModelCatalog!({ ...selection, isolatedLookup: true });
    expect(catalog.nativeProviderOutcomes?.[a.nativeRuntime]).toEqual([rejected]);
    expect(loadA).toHaveBeenCalledTimes(2);
  });

  it.for([
    "listed",
    "not listed",
    "rejected",
    "unavailable",
    "throw",
    "decline",
    "retired",
  ] as const)(
    "handles a late %s probe after the ordinary answer settled a spawn",
    async (kind, { signal }) => {
      const { owner, a, loadA } = await pickerFixture(true, true, "native-a", true);
      const selection = { ...nativeSelection(a), isolatedLookup: true as const };
      const ready = { provider: a.provider, status: "ready" as const };
      const late = {
        provider: a.provider,
        status: kind === "rejected" ? "auth-rejected" : "ready",
      } as const;
      const probe = holdDiscovery((): AgentHarnessModelCatalogResult => {
        if (kind === "throw") {
          throw new Error("probe failed");
        }
        if (kind === "decline") {
          return { entries: [], isolatedLookup: { declined: "Use the stock command." } };
        }
        if (kind === "unavailable") {
          return { entries: [], outcomes: [{ provider: a.provider, status: "unavailable" }] };
        }
        return { entries: kind === "listed" ? [a] : [], outcomes: [late] };
      });
      const ordinaryRow = { ...a, id: "ordinary-model" };
      loadA.mockImplementationOnce(probe.load).mockResolvedValueOnce({
        entries: [ordinaryRow],
        outcomes: [ready],
      });
      const probing = owner.loadNativeModelCatalog!({
        ...selection,
        isIsolatedLookupWaiting: () => false,
      });
      await withinTest(probe.entered, signal);
      const ordinary = await owner.loadNativeModelCatalog!(nativeSelection(a, "renewal"));
      expect(await withinTest(probing, signal)).toBe(ordinary);
      const published = createDeferredCore();
      const onPublish = vi.fn(published.resolve);
      const unsubscribe = registerPreparedModelRuntimePublicationListener((event) => {
        if (event.phase === "catalog-published") {
          onPublish();
        }
      });
      try {
        if (kind === "retired") {
          invalidate();
        }
        probe.release();
        if (kind === "listed" || kind === "not listed" || kind === "rejected") {
          await withinTest(published.promise, signal);
          const catalog = owner.readFullModelCatalog!()!;
          expect(catalog.nativeProviderOutcomes?.[a.nativeRuntime]).toEqual([late]);
          if (kind === "listed") {
            expectCatalogModels(catalog.routeVariants, a);
          } else {
            expectMissing(catalog.routeVariants, a);
          }
          expect(await owner.loadNativeModelCatalog!({ ...selection, modelId: "different" })).toBe(
            catalog,
          );
        } else {
          await setImmediate();
          expect(onPublish).not.toHaveBeenCalled();
          expect(ordinary.refreshFailures).toBeUndefined();
          if (kind === "retired") {
            await expect(owner.loadNativeModelCatalog!(selection)).rejects.toThrow("superseded");
          } else {
            expect(owner.readFullModelCatalog!()).toBe(ordinary);
            expect(await owner.loadNativeModelCatalog!(selection)).toBe(ordinary);
          }
        }
        expect(loadA).toHaveBeenCalledTimes(2);
      } finally {
        unsubscribe();
      }
    },
  );

  it("keeps overlapping isolated probes independent after the first was delivered", async ({
    signal,
  }) => {
    const { owner, a, loadA } = await pickerFixture(true, true, "native-a", true);
    const selection = { ...nativeSelection(a), isolatedLookup: true as const };
    const first = holdDiscovery(() => [a]);
    const latest = { ...a, name: "Latest" };
    const second = holdDiscovery(() => [latest]);
    loadA
      .mockImplementationOnce(first.load)
      .mockResolvedValueOnce([])
      .mockImplementationOnce(second.load);
    const probing = owner.loadNativeModelCatalog!(selection);
    await withinTest(first.entered, signal);
    const ordinary = await owner.loadNativeModelCatalog!(nativeSelection(a, "renewal"));
    expect(await withinTest(probing, signal)).toBe(ordinary);
    const later = owner.loadNativeModelCatalog!({
      ...selection,
      isIsolatedLookupWaiting: () => false,
    });
    try {
      await withinTest(second.entered, signal);
      first.release();
      expectCatalogModels((await withinTest(later, signal)).routeVariants, a);
      const published = createDeferredCore();
      const unsubscribe = registerPreparedModelRuntimePublicationListener((event) => {
        if (event.phase === "catalog-published") {
          published.resolve();
        }
      });
      try {
        second.release();
        await withinTest(published.promise, signal);
        const retry = await owner.loadNativeModelCatalog!({ ...selection, modelId: "different" });
        expectCatalogModels(retry.routeVariants, latest);
        expect(loadA).toHaveBeenCalledTimes(3);
      } finally {
        unsubscribe();
      }
    } finally {
      first.release();
      second.release();
      await Promise.allSettled([later]);
    }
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
