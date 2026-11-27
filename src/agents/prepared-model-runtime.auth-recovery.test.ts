// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "./prepared-model-runtime.test-harness.js";
import { describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { modelsHandlers } from "../gateway/server-methods/models.js";
import { registerGatewayModelCatalogPrivateAccess } from "../gateway/server-model-catalog-auth.js";
import {
  loadGatewayModelCatalogSnapshot,
  loadPreparedGatewayModelCatalogSnapshot,
  readPreparedGatewayModelCatalogOwnerSnapshot,
} from "../gateway/server-model-catalog.js";
import { createGatewayRequestContext } from "../gateway/server-request-context.js";
import { makeContextParams } from "../gateway/server-request-context.test-support.js";
import {
  bindPluginMetadataSnapshotCache,
  createPluginCache,
  getPluginCache,
  retirePluginCache,
  withPluginCache,
} from "../plugins/plugin-cache.js";
import { PluginInstanceUnavailableError } from "../plugins/plugin-instance-error.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { resolveEffectiveThinkingProfile } from "../plugins/provider-thinking.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  bindPluginRegistryGatewayOwner,
  markPluginRecordBorrowed,
  markPluginRegistryActive,
  isPluginRegistryRetired,
  quiescePluginRegistry,
} from "../plugins/registry-lifecycle.js";
import {
  captureActivePluginRegistrySnapshot,
  createPluginRegistryOwner,
  disposePluginRegistryInstances,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import {
  getPluginRuntimeGenerationRegistry,
  withPluginRuntimeGenerationScope,
} from "../plugins/runtime/generation-scope.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { AsyncWorkScope, isAsyncWorkScopeActiveHere } from "../shared/async-work-scope.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./auth-profiles/path-resolve.native.js";
import type { RuntimeAuthProfileStore } from "./auth-profiles/types.js";
import { PreparedModelRuntimeAuthPublicationOwner } from "./prepared-model-runtime-auth-publication.js";
import {
  getPreparedModelRuntimePluginGeneration,
  withPreparedModelRuntimePluginGenerationScope,
} from "./prepared-model-runtime-generation-scope.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import {
  acquireAgentRunPreparedModelRuntime,
  advancePreparedModelRuntimeConfig,
  loadPublishedGatewayReplyDispatchRuntime,
  markPreparedModelRuntimeSnapshotsStale,
  prepareModelRuntimeSnapshot,
  publishPreparedModelRuntimeSnapshot,
  refreshPreparedModelRuntimeSnapshots,
  registerPreparedModelRuntimePublicationListener,
  type PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.js";
import {
  ownerKey,
  resolvePreparedModelRuntimeOwnerBySnapshot,
} from "./prepared-model-runtime.owner.js";
import { retainPreparedPluginGeneration } from "./prepared-model-runtime.plugin-lifetime.js";
import * as pluginLifetime from "./prepared-model-runtime.plugin-lifetime.js";

const fixture = usePreparedModelRuntimeHarness({ label: "auth-generation-recovery" });
const { mocks } = fixture;

async function publishOwner(
  agentIds = ["default"],
  registry = createEmptyPluginRegistry(),
  config: OpenClawConfig = {},
) {
  mocks.configuredAgentIds = agentIds;
  mocks.loadAgentRuntimePluginRegistryHandle.mockReturnValue(registry);
  await refreshPreparedModelRuntimeSnapshots(config, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
  const input = fixture.agentInput("default", config);
  const snapshot = await prepareModelRuntimeSnapshot(input);
  return { config, input, snapshot, registry };
}

async function retiredGenerationFailure(snapshot: PreparedModelRuntimeSnapshot) {
  const generation = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!.pluginGeneration!;
  const retired = { ...generation, pluginRegistry: undefined, inboundPluginRegistry: undefined };
  await retainPreparedPluginGeneration(retired)();
  try {
    await retainPreparedPluginGeneration(retired)();
  } catch (error) {
    expect(error).toMatchObject({ message: "Prepared plugin generation has retired" });
    return error;
  }
  throw new Error("Fixture generation was not retired");
}

async function listModels(config: OpenClawConfig) {
  const getConfig = () => config;
  const loader = () => loadGatewayModelCatalogSnapshot({ getConfig });
  registerGatewayModelCatalogPrivateAccess(loader, {
    loadDeferred: (params) => loadPreparedGatewayModelCatalogSnapshot({ ...params, getConfig }),
    readPrepared: (params) =>
      readPreparedGatewayModelCatalogOwnerSnapshot({ ...params, getConfig }),
  });
  const respond = vi.fn();
  const handler = modelsHandlers["models.list"]!;
  await handler({
    req: { type: "req", id: "auth-recovery", method: "models.list" },
    params: { agentId: "default" },
    client: null,
    isWebchatConnect: () => false,
    context: {
      ...createGatewayRequestContext(
        makeContextParams({ loadGatewayModelCatalogSnapshot: loader }),
      ),
      getRuntimeConfig: getConfig,
      getCommittedRuntimeConfig: getConfig,
    },
    respond,
  });
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ models: [] }), undefined);
}

describe("configured plugin generation recovery", () => {
  it.each([true])(
    "retains exact thinking policy until registry replacement (borrowed Gateway registry=%s)",
    async (borrowed) => {
      const provider = "stale-policy-fixture";
      const entry = { provider, id: "reasoner", name: "Reasoner", reasoning: true };
      const registry = createEmptyPluginRegistry();
      const record = createPluginRecord({ id: provider });
      registry.plugins.push(record);
      const instance = new PluginInstance(record.id, { record, registry });
      registry.providers.push({
        pluginId: record.id,
        source: "test",
        provider: instance.wrap({
          id: provider,
          label: "Captured policy",
          auth: [],
          resolveThinkingProfile: () => ({
            levels: [{ id: "off" as const }, { id: "low" as const }],
            defaultLevel: "low" as const,
          }),
        }),
      });
      // An activated Gateway registry has no prepared-owned disposal lifetime.
      const gateway = borrowed ? createPluginRegistryOwner(registry) : undefined;
      if (gateway) {
        markPluginRegistryActive(registry);
      }
      const { snapshot } = await publishOwner(["default"], registry, {
        models: {
          providers: {
            [provider]: {
              baseUrl: "https://policy.invalid/v1",
              models: [
                {
                  ...entry,
                  input: ["text"],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  contextWindow: 8_192,
                  maxTokens: 1_024,
                },
              ],
            },
          },
        },
      });
      const generation = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!.pluginGeneration!;
      const release = retainPreparedPluginGeneration(generation);
      const ambient = createEmptyPluginRegistry();
      ambient.providers.push({
        pluginId: "ambient-policy",
        source: "test",
        provider: {
          id: provider,
          label: "Ambient policy",
          auth: [],
          resolveThinkingProfile: () => ({
            levels: [{ id: "off" }, { id: "high" }],
            defaultLevel: "high",
          }),
        },
      });
      const previousActive = captureActivePluginRegistrySnapshot();
      setActivePluginRegistry(ambient);
      const readThinking = () =>
        resolveEffectiveThinkingProfile({
          provider,
          context: { provider, modelId: entry.id, reasoning: true },
          catalogEntry: snapshot.modelCatalog.entries.find((row) => row.id === entry.id),
        });
      try {
        expect(readThinking()?.defaultLevel).toBe("low");
        markPreparedModelRuntimeSnapshotsStale("scoped policy refresh", {
          agentIds: new Set(["default"]),
          waitForReplacement: true,
        });
        expect(snapshot.isCurrent()).toBe(false);
        expect(isPluginRegistryRetired(registry)).toBe(false);
        expect(readThinking()?.defaultLevel).toBe("low");
        if (gateway) {
          // Committing the Gateway successor, not staling the catalog, closes the lender.
          gateway.publish(ambient);
          expect(isPluginRegistryRetired(registry)).toBe(true);
          expect(readThinking).toThrow(PluginInstanceUnavailableError);
          await disposePluginRegistryInstances(registry);
        }
      } finally {
        await release();
        await gateway?.close();
        restoreActivePluginRegistrySnapshot(previousActive);
      }
    },
  );

  it.each(["admitted registry", "metadata cache"] as const)(
    "does not republish independent retirement of %s",
    async (source) => {
      const originalMetadata = mocks.pluginMetadataSnapshot;
      await using cache = createPluginCache();
      mocks.pluginMetadataSnapshot = { ...originalMetadata };
      bindPluginMetadataSnapshotCache(mocks.pluginMetadataSnapshot, cache);
      const registry = createEmptyPluginRegistry();
      const record = createPluginRecord({ id: "owned-retirement" });
      registry.plugins.push(record);
      const instance = new PluginInstance(record.id, { record, registry });
      if (source === "admitted registry") {
        // An admitting Gateway link does not make this prepared instance its loan.
        const gatewayRegistry = createEmptyPluginRegistry();
        bindPluginRegistryGatewayOwner(registry, { current: () => gatewayRegistry });
      }
      const { input, snapshot } = await publishOwner(["default"], registry);
      mocks.loadAgentRuntimePluginRegistryHandle.mockClear();
      const events = vi.fn();
      const unregister = registerPreparedModelRuntimePublicationListener(events);
      try {
        if (source === "metadata cache") {
          await retirePluginCache(cache);
        } else {
          quiescePluginRegistry(registry);
        }
        expect(snapshot.isCurrent()).toBe(false);
        expect(instance.acceptingCalls).toBe(false);
        await expect(prepareModelRuntimeSnapshot(input)).rejects.toThrow(
          "Prepared model runtime plugin generation retired",
        );
        expect(events).not.toHaveBeenCalled();
        expect(mocks.loadAgentRuntimePluginRegistryHandle).not.toHaveBeenCalled();
      } finally {
        unregister();
        mocks.pluginMetadataSnapshot = originalMetadata;
      }
    },
  );

  it.each([
    { borrowed: true, fails: false },
    { borrowed: false, fails: true },
  ])(
    "republishes retired Gateway facts once (borrowed=$borrowed, failure=$fails)",
    async ({ borrowed, fails }) => {
      const originalMetadata = mocks.pluginMetadataSnapshot;
      const currentCache = getPluginCache();
      const cache = createPluginCache();
      mocks.pluginMetadataSnapshot = { ...originalMetadata };
      bindPluginMetadataSnapshotCache(mocks.pluginMetadataSnapshot, cache);
      const lender = createEmptyPluginRegistry();
      const record = createPluginRecord({ id: "gateway-lender" });
      lender.plugins.push(record);
      const instance = new PluginInstance(record.id, { record, registry: lender });
      markPluginRegistryActive(lender);
      const gateway = createPluginRegistryOwner(lender);
      const selectedRegistry = borrowed ? createEmptyPluginRegistry() : lender;
      if (borrowed) {
        selectedRegistry.plugins.push(record);
        markPluginRecordBorrowed(selectedRegistry, record);
      }
      const { config, input, snapshot, registry } = await publishOwner(
        ["default"],
        selectedRegistry,
      );
      expect(instance.owner?.registry).toBe(lender);
      const generation = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!.pluginGeneration!;
      const nextRegistry = createEmptyPluginRegistry();
      const failure = new Error("fresh registry acquisition failed");
      const closingScope = new AsyncWorkScope();
      mocks.pluginMetadataSnapshot = { ...originalMetadata };
      bindPluginMetadataSnapshotCache(mocks.pluginMetadataSnapshot, currentCache);
      mocks.loadAgentRuntimePluginRegistryHandle.mockClear().mockImplementation(() => {
        expect(getPluginRuntimeGenerationRegistry()).toBeUndefined();
        expect(getPreparedModelRuntimePluginGeneration()).toBeUndefined();
        expect(getPluginCache()).toBe(currentCache);
        expect(isAsyncWorkScopeActiveHere(closingScope)).toBe(false);
        if (fails) {
          throw failure;
        }
        return nextRegistry;
      });
      let retirement: Promise<unknown> | undefined;
      try {
        retirement = closingScope.run(() => {
          closingScope.beginClose();
          return withPluginCache(cache, () =>
            withPreparedModelRuntimePluginGenerationScope(generation, () =>
              withPluginRuntimeGenerationScope(
                { metadataSnapshot: snapshot.metadataSnapshot, pluginRegistry: registry },
                () => {
                  quiescePluginRegistry(lender);
                  return retirePluginCache(cache);
                },
              ),
            ),
          );
        });
        const currentConfig: OpenClawConfig = fails
          ? config
          : { ...config, agents: { defaults: { heartbeat: { every: "0m" } } } };
        advancePreparedModelRuntimeConfig(currentConfig);
        const dispatch = loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" });
        if (fails) {
          await expect(dispatch).rejects.toBe(failure);
          await expect(prepareModelRuntimeSnapshot(input)).rejects.toBe(failure);
          expect(mocks.loadAgentRuntimePluginRegistryHandle).toHaveBeenCalledTimes(1);
          expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining("fresh registry acquisition failed"),
          );
        } else {
          await expect(dispatch).resolves.toBeDefined();
          const replacement = await prepareModelRuntimeSnapshot(input);
          expect(replacement.pluginRegistry).toBe(nextRegistry);
          expect(replacement.isCurrent()).toBe(true);
          expect(snapshot.isCurrent()).toBe(false);
          expect(replacement.config).toEqual(currentConfig);
          await listModels(currentConfig);
          expect(mocks.warn).not.toHaveBeenCalled();
        }
      } finally {
        mocks.pluginMetadataSnapshot = originalMetadata;
        await retirement;
        await closingScope.drain();
        await gateway.close();
      }
    },
  );
});

describe("auth publication generation recovery", () => {
  it("preserves the retirement reason when an auth gate settles after its owner retires", async () => {
    const { snapshot } = await publishOwner();
    const owner = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!;
    const publication = new PreparedModelRuntimeAuthPublicationOwner();
    publication.enqueue([owner]);
    const pending = expect(owner.pending).rejects.toBeInstanceOf(
      PreparedModelRuntimePublicationSupersededError,
    );
    const retirement = new Error("Prepared plugin registry retired before auth settlement");
    await publication.drain({
      owners: new Map([[ownerKey(owner.input), owner]]),
      publish: async () => {
        owner.needsRefresh = true;
        owner.refreshError = retirement;
      },
      publishOwners: vi.fn(),
    });
    await pending;
    expect(owner.refreshError).toBe(retirement);
    expect(owner.pending).toBeUndefined();
  });

  it.each([
    ["generation lifetime retirement", retiredGenerationFailure],
    [
      "publication supersession",
      () => new PreparedModelRuntimePublicationSupersededError("retired"),
    ],
    ["retirement observer clearing the reused generation", undefined],
  ] as const)("republishes after %s without another trigger", async (_name, failure) => {
    const metadataSnapshot = mocks.pluginMetadataSnapshot;
    const currentCache = getPluginCache();
    const cache = failure ? undefined : createPluginCache();
    if (cache) {
      mocks.pluginMetadataSnapshot = { ...metadataSnapshot };
      bindPluginMetadataSnapshotCache(mocks.pluginMetadataSnapshot, cache);
    }
    const { config, input, snapshot, registry } = await publishOwner();
    const currentRegistry = createEmptyPluginRegistry();
    mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation((params) => {
      if (params.reusableRegistry) {
        return params.reusableRegistry;
      }
      expect(getPluginRuntimeGenerationRegistry()).toBeUndefined();
      return currentRegistry;
    });
    const phases: string[] = [];
    const unregister = registerPreparedModelRuntimePublicationListener(({ phase }) =>
      phases.push(phase),
    );
    let retirement: Promise<unknown> | undefined;
    const publish = pluginLifetime.publishPreparedPluginGeneration;
    const publication = cache
      ? vi
          .spyOn(pluginLifetime, "publishPreparedPluginGeneration")
          .mockImplementationOnce((owner, generation) => {
            publish(owner, generation);
            retirement = retirePluginCache(cache);
            expect(owner.pluginGeneration).toBeUndefined();
            bindPluginMetadataSnapshotCache(mocks.pluginMetadataSnapshot, currentCache);
            throw new PreparedModelRuntimePublicationSupersededError("plugin generation retired");
          })
      : undefined;
    try {
      const mutate = () =>
        mocks.mutationListener?.({ agentDir: input.agentDir, affectsInheritedStores: false });
      if (failure) {
        const error = await failure(snapshot);
        mocks.resolveAmbientCredentials.mockImplementationOnce(() => {
          throw error;
        });
        withPluginRuntimeGenerationScope(
          { metadataSnapshot: snapshot.metadataSnapshot, pluginRegistry: registry },
          mutate,
        );
      } else {
        mutate();
      }
      await expect(
        loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" }),
      ).resolves.toBeDefined();
      const replacement = await prepareModelRuntimeSnapshot(input);
      expect(replacement.pluginRegistry).toBe(currentRegistry);
      expect(replacement.isCurrent()).toBe(true);
      await listModels(config);
      expect(phases).toContain("published");
      expect(phases).not.toContain("failed");
      expect(mocks.warn).not.toHaveBeenCalled();
    } finally {
      unregister();
      publication?.mockRestore();
      mocks.pluginMetadataSnapshot = metadataSnapshot;
      await retirement;
    }
  });

  it("refreshes owners merged into an already queued recovery component", async () => {
    const { config, registry } = await publishOwner(["default", "worker"]);
    const currentRegistry = createEmptyPluginRegistry();
    mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(
      (params) => params.reusableRegistry ?? currentRegistry,
    );
    const started = createDeferred();
    const finish = createDeferred();
    let first = true;
    mocks.resolveAmbientCredentials.mockImplementation(async () => {
      if (first) {
        first = false;
        started.resolve();
        await finish.promise;
        throw new PluginInstanceUnavailableError("synthetic");
      }
      if (getPluginRuntimeGenerationRegistry() === registry) {
        throw new PluginInstanceUnavailableError("synthetic");
      }
      return {};
    });
    mocks.mutationListener?.({
      agentDir: fixture.state.agentDir("worker"),
      affectsInheritedStores: false,
    });
    const waiting = loadPublishedGatewayReplyDispatchRuntime({ agentId: "worker" });
    void waiting.catch(() => {});
    try {
      await started.promise;
      mocks.mutationListener?.({ affectsInheritedStores: true });
      finish.resolve();
      await expect(waiting).resolves.toBeDefined();
      for (const agentId of ["default", "worker"]) {
        const published = await prepareModelRuntimeSnapshot(fixture.agentInput(agentId, config));
        expect(published.pluginRegistry).toBe(currentRegistry);
        expect(published.isCurrent()).toBe(true);
      }
      await listModels(config);
      expect(mocks.warn).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await waiting.catch(() => {});
    }
  });

  it("records one failed fresh-generation retry and settles readers", async () => {
    const { input, snapshot } = await publishOwner();
    const owner = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!;
    const failure = new PluginInstanceUnavailableError("synthetic");
    const failed = createDeferred<Error>();
    const phases: string[] = [];
    const unregister = registerPreparedModelRuntimePublicationListener((event) => {
      phases.push(event.phase);
      if (event.phase === "failed") {
        failed.resolve(event.error);
      }
    });
    mocks.resolveAmbientCredentials.mockClear().mockImplementation(() => {
      throw failure;
    });
    const currentRegistry = createEmptyPluginRegistry();
    mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(
      (params) => params.reusableRegistry ?? currentRegistry,
    );
    try {
      mocks.mutationListener?.({ agentDir: input.agentDir, affectsInheritedStores: false });
      const waiting = loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" });
      const rejected = expect(waiting).rejects.toThrow("after 1 fresh-generation retry");
      const recorded = await failed.promise;
      await rejected;
      expect(recorded.cause).toBe(failure);
      expect(owner.refreshError).toBe(recorded);
      expect(owner.pending).toBeUndefined();
      expect(owner.needsRefresh).toBe(true);
      await expect(prepareModelRuntimeSnapshot(input)).rejects.toBe(recorded);
      expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(2);
      expect(phases.filter((phase) => phase === "failed")).toHaveLength(1);
      expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining("after 1 fresh-generation retry"),
      );
    } finally {
      unregister();
    }
  });
  it.for([false, true])(
    "re-prepares superseded fresh auth generations with a bound (exhausted: %s)",
    async (exhausted) => {
      const { input, snapshot } = await publishOwner();
      const owner = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!;
      mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(
        (params) => params.reusableRegistry ?? createEmptyPluginRegistry(),
      );
      const superseded = new PreparedModelRuntimePublicationSupersededError(
        "Accepted model catalog changed during runtime preparation",
      );
      mocks.resolveAmbientCredentials
        .mockClear()
        .mockImplementationOnce(() => {
          throw superseded;
        })
        .mockImplementationOnce(() => {
          throw superseded;
        })
        .mockImplementation(() => {
          if (exhausted) {
            throw superseded;
          }
          return {};
        });
      const mutate = () =>
        mocks.mutationListener?.({ agentDir: input.agentDir, affectsInheritedStores: false });
      mutate();
      if (exhausted) {
        const result = await loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" }).catch(
          (error: unknown) => error,
        );
        expect(result).toBeInstanceOf(PreparedModelRuntimePublicationSupersededError);
        expect(result).toMatchObject({
          message: expect.stringContaining("after 2 fresh-generation retries"),
        });
        expect(owner.refreshError).toBeInstanceOf(PreparedModelRuntimePublicationSupersededError);
        expect(owner.catalogRecovery?.error).toBe(owner.refreshError);
        expect(mocks.warn).toHaveBeenCalledOnce();
      } else {
        await expect(
          loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" }),
        ).resolves.toMatchObject({ agentId: "default" });
        expect((await prepareModelRuntimeSnapshot(input)).isCurrent()).toBe(true);
        expect(mocks.warn).not.toHaveBeenCalled();
      }
      expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(3);
      mocks.resolveAmbientCredentials.mockImplementation(() => ({}));
      await expect(
        loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" }),
      ).resolves.toMatchObject({ agentId: "default" });
      expect((await prepareModelRuntimeSnapshot(input)).isCurrent()).toBe(true);
    },
  );

  it.for(["default", "worker"] as const)(
    "recovers a %s owner stranded by an exhausted auth refresh at run admission",
    async (agentId) => {
      // `worker` inherits `default` credentials, so one default-store write invalidates both.
      const { config, snapshot } = await publishOwner(["default", "worker"]);
      const owner = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!;
      mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(
        (params) => params.reusableRegistry ?? createEmptyPluginRegistry(),
      );
      const failed = createDeferred<Error>();
      using _ = {
        [Symbol.dispose]: registerPreparedModelRuntimePublicationListener((event) => {
          if (event.phase === "failed") {
            failed.resolve(event.error);
          }
        }),
      };
      mocks.resolveAmbientCredentials.mockClear().mockImplementation(() => {
        throw new PreparedModelRuntimePublicationSupersededError("synthetic superseded");
      });
      mocks.mutationListener?.({ agentDir: owner.input.agentDir, affectsInheritedStores: false });
      await expect(failed.promise).resolves.toMatchObject({
        message: expect.stringContaining("after 2 fresh-generation retries"),
      });
      mocks.resolveAmbientCredentials.mockClear().mockImplementation(() => ({}));
      // No reply dispatch runs first: OpenAI-compatible and worker turns admit runs directly.
      const acquire = () =>
        acquireAgentRunPreparedModelRuntime(fixture.agentInput(agentId, config), {
          catalogMode: "static",
        });
      const first = await acquire();
      try {
        expect(first.snapshot.isCurrent()).toBe(true);
        expect(first.snapshot.agentId).toBe(agentId);
      } finally {
        await first[Symbol.asyncDispose]();
      }
      const recoveryBuilds = mocks.resolveAmbientCredentials.mock.calls.length;
      expect(recoveryBuilds).toBeGreaterThan(0);
      // Once recovered, later turns reuse the committed generation instead of rebuilding.
      await (await acquire())[Symbol.asyncDispose]();
      expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(recoveryBuilds);
    },
  );

  it.for([false, true])(
    "joins a publication superseding the fresh auth retry (fails: %s)",
    async (fails, { signal }) => {
      const { snapshot, config } = await publishOwner();
      const owner = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!;
      const retryStarted = createDeferred();
      const releaseRetry = createDeferred();
      const successorStarted = createDeferred();
      const releaseSuccessor = createDeferred();
      const failure = new Error("successor credential acquisition failed");
      mocks.resolveAmbientCredentials
        .mockClear()
        .mockImplementationOnce(() => {
          throw new PluginInstanceUnavailableError("synthetic retired generation");
        })
        .mockImplementationOnce(async () => {
          retryStarted.resolve();
          await releaseRetry.promise;
          return {};
        })
        .mockImplementationOnce(async () => {
          successorStarted.resolve();
          await releaseSuccessor.promise;
          if (fails) {
            throw failure;
          }
          return {};
        });
      mocks.mutationListener?.({ agentDir: owner.input.agentDir, affectsInheritedStores: false });
      const reader = prepareModelRuntimeSnapshot(owner.input);
      const dispatch = loadPublishedGatewayReplyDispatchRuntime({ agentId: "default" });
      void reader.catch(() => {});
      void dispatch.catch(() => {});
      let successor: ReturnType<typeof publishPreparedModelRuntimeSnapshot> | undefined;
      try {
        await withinTest(retryStarted.promise, signal);
        successor = publishPreparedModelRuntimeSnapshot(owner.input, {
          force: true,
          provenance: "configured",
          catalogMode: "static",
        });
        void successor.catch(() => {});
        releaseRetry.resolve();
        await withinTest(successorStarted.promise, signal);
        releaseSuccessor.resolve();
        if (fails) {
          await expect(successor).rejects.toBe(failure);
          await expect(reader).rejects.toThrow(failure.message);
          await expect(dispatch).rejects.toThrow(failure.message);
        } else {
          const latest = await successor;
          await expect(reader).resolves.toBe(latest);
          await expect(dispatch).resolves.toMatchObject({ agentId: "default", config });
          expect(latest.isCurrent()).toBe(true);
          await listModels(config);
          expect(mocks.warn).not.toHaveBeenCalled();
        }
        expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(3);
      } finally {
        releaseRetry.resolve();
        releaseSuccessor.resolve();
        await Promise.allSettled([reader, dispatch, successor]);
      }
    },
  );
});

describe("prepared model auth publication", () => {
  it("retains the prepared owner on bookkeeping and availability, but refreshes on credentials", async () => {
    const snapshots = await vi.importActual<typeof import("./auth-profiles/runtime-snapshots.js")>(
      "./auth-profiles/runtime-snapshots.js",
    );
    const agentDir = fixture.state.agentDir("usage-publication");
    const input = { config: {}, agentDir };
    const store: RuntimeAuthProfileStore = {
      version: 1,
      profiles: { "test:primary": { type: "token", provider: "test", token: "synthetic-token" } },
    };
    prepareSharedAuthStoreOwnershipForNative(fixture.state.env);
    snapshots.setRuntimeAuthProfileStoreSnapshot(store, agentDir);
    const initial = await publishPreparedModelRuntimeSnapshot(input);
    const events = vi.fn();
    const unregisterEvents = registerPreparedModelRuntimePublicationListener(events);
    const unregisterAuth = snapshots.registerRuntimeAuthProfileStoreMutationListener((event) => {
      mocks.mutationListener?.(event);
    });
    try {
      snapshots.updateRuntimeAuthProfileStoreSnapshot(
        {
          ...store,
          runtimeInheritsMainState: true,
          usageStats: {
            "test:primary": { lastUsed: 2, errorCount: 1, failureCounts: { timeout: 1 } },
          },
        },
        agentDir,
      );
      expect(await prepareModelRuntimeSnapshot(input)).toBe(initial);
      expect(events).not.toHaveBeenCalled();
      expect(mocks.ensureOpenClawModelsJson).toHaveBeenCalledOnce();

      snapshots.updateRuntimeAuthProfileStoreSnapshot(
        {
          ...store,
          usageStats: { "test:primary": { cooldownUntil: Date.now() + 60_000 } },
        },
        agentDir,
      );
      expect(await prepareModelRuntimeSnapshot(input)).toBe(initial);
      expect(events).not.toHaveBeenCalled();
      expect(mocks.ensureOpenClawModelsJson).toHaveBeenCalledOnce();
      snapshots.updateRuntimeAuthProfileStoreSnapshot(
        {
          ...store,
          profiles: {
            "test:primary": { type: "token", provider: "test", token: "rotated-synthetic-token" },
          },
        },
        agentDir,
      );
      expect(await prepareModelRuntimeSnapshot(input)).not.toBe(initial);
      expect(events).toHaveBeenCalledWith({ phase: "invalidated" });
      expect(mocks.ensureOpenClawModelsJson).toHaveBeenCalledTimes(2);
    } finally {
      unregisterAuth();
      unregisterEvents();
      snapshots.clearRuntimeAuthProfileStoreSnapshotCore(agentDir);
    }
  });
});
