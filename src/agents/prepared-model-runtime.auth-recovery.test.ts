// oxfmt-ignore
import {
  getPreparedModelRuntimeMocks,
  getPreparedModelRuntimeTestApi,
  usePreparedModelRuntimeHarness,
} from "./prepared-model-runtime.test-harness.js";
import { setImmediate as nextTurn } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  bindPluginMetadataSnapshotCache,
  createPluginCache,
  getPluginCache,
  retirePluginCache,
  withPluginCache,
} from "../plugins/plugin-cache.js";
import { PluginInstanceUnavailableError } from "../plugins/plugin-instance-error.js";
import { PluginInstance } from "../plugins/plugin-instance.js";
import { PluginInvocationScope } from "../plugins/plugin-invocation-scope.js";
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
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { getPluginRuntimeGenerationRegistry } from "../plugins/runtime/generation-state.js";
import { createPluginRecord } from "../plugins/status.test-helpers.js";
import { AsyncWorkScope, isAsyncWorkScopeActiveHere } from "../shared/async-work-scope.js";
import { forceFullGc } from "../test-utils/retention.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "./auth-profiles/oauth-refresh-marker.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./auth-profiles/path-resolve.native.js";
import type { OAuthCredential, RuntimeAuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage-state.js";
import { createEnteredGate } from "./entered-gate.test-support.js";
import { modelDefinition, providerConfig } from "./model-auth.fixtures.test-support.js";
import {
  PreparedModelRuntimeOwnerNotPublishedError,
  PreparedModelRuntimeRecoveryError,
} from "./prepared-model-runtime-admission-errors.js";
import { PreparedModelRuntimeAuthPublicationOwner } from "./prepared-model-runtime-auth-publication.js";
import { getPreparedModelRuntimeAuthStore } from "./prepared-model-runtime-auth.js";
import {
  getPreparedModelRuntimePluginGeneration,
  withPreparedModelRuntimePluginGenerationScope,
} from "./prepared-model-runtime-generation-scope.js";
import { PreparedModelRuntimePublicationSupersededError } from "./prepared-model-runtime.errors.js";
import {
  acquireAgentRunPreparedModelRuntime,
  advancePreparedModelRuntimeConfig,
  beginPreparedModelRuntimePluginDrain,
  loadPublishedGatewayReplyDispatchRuntime as loadPublishedDispatch,
  markPreparedModelRuntimeSnapshotsStale as markStale,
  prepareModelRuntimeSnapshot as prepare,
  publishPreparedModelRuntimeSnapshot as publish,
  recoverPreparedModelRuntimeCatalogWorker as recoverCatalogWorker,
  refreshPreparedModelRuntimeSnapshots as refresh,
  registerPreparedModelRuntimePublicationListener,
  type PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.js";
import { notifyPreparedModelRuntimeHostThaw } from "./prepared-model-runtime.lifecycle.js";
import {
  ownerKey,
  resolvePreparedModelRuntimeOwnerBySnapshot,
} from "./prepared-model-runtime.owner.js";
import * as pluginLifetime from "./prepared-model-runtime.plugin-lifetime.js";
import { updateOwnersForScopedRefresh } from "./prepared-model-runtime.refresh-scope.js";
import { observeSettlement } from "./promise-settlement.test-support.js";

vi.mock("../logging/subsystem.js", async (importOriginal) => {
  const { createMockSubsystemLogger } = await import("../../test/helpers/mock-subsystem-logger.js");
  return {
    ...(await importOriginal<typeof import("../logging/subsystem.js")>()),
    createSubsystemLogger: (subsystem: string) =>
      createMockSubsystemLogger(subsystem, {
        warn: (...args) => getPreparedModelRuntimeMocks().warn(...args),
      }),
  };
});

const fixture = usePreparedModelRuntimeHarness({ label: "auth-generation-recovery" });
const { mocks } = fixture;
const loadDispatch = () => loadPublishedDispatch({ agentId: "default" });

function registeredInstance(id: string) {
  const registry = createEmptyPluginRegistry();
  const record = createPluginRecord({ id });
  registry.plugins.push(record);
  return { registry, record, instance: new PluginInstance(id, { record, registry }) };
}

async function publishOwner(
  agentIds = ["default"],
  registry = createEmptyPluginRegistry(),
  config: OpenClawConfig = {},
) {
  mocks.configuredAgentIds = agentIds;
  mocks.loadAgentRuntimePluginRegistryHandle.mockReturnValue(registry);
  await refresh(config, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
  const input = fixture.agentInput("default", config);
  const snapshot = await prepare(input);
  return { config, input, snapshot, registry };
}

async function retiredGenerationFailure(snapshot: PreparedModelRuntimeSnapshot) {
  const generation = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!.pluginGeneration!;
  const retired = { ...generation, pluginRegistry: undefined, inboundPluginRegistry: undefined };
  await pluginLifetime.retainPreparedPluginGeneration(retired)();
  try {
    await pluginLifetime.retainPreparedPluginGeneration(retired)();
  } catch (error) {
    expect(error).toMatchObject({ message: "Prepared plugin generation has retired" });
    return error;
  }
  throw new Error("Fixture generation was not retired");
}

describe("configured plugin generation recovery", () => {
  it("retains exact thinking policy until borrowed Gateway registry replacement", async () => {
    const provider = "stale-policy-fixture";
    const entry = { provider, id: "reasoner", name: "Reasoner", reasoning: true };
    const policy = (label: string, defaultLevel: "low" | "high") => ({
      id: provider,
      label,
      auth: [],
      resolveThinkingProfile: () => ({
        levels: [{ id: "off" as const }, { id: defaultLevel }],
        defaultLevel,
      }),
    });
    const { registry, record, instance } = registeredInstance(provider);
    registry.providers.push({
      pluginId: record.id,
      source: "test",
      provider: instance.wrap(policy("Captured policy", "low")),
    });
    const gateway = createPluginRegistryOwner(registry);
    markPluginRegistryActive(registry);
    const { snapshot } = await publishOwner(
      ["default"],
      registry,
      providerConfig(provider, {
        baseUrl: "https://policy.invalid/v1",
        models: [modelDefinition(entry.id, { ...entry, contextWindow: 8_192, maxTokens: 1_024 })],
      }),
    );
    const generation = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!.pluginGeneration!;
    const release = pluginLifetime.retainPreparedPluginGeneration(generation);
    const ambient = createEmptyPluginRegistry();
    ambient.providers.push({
      pluginId: "ambient-policy",
      source: "test",
      provider: policy("Ambient policy", "high"),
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
      markStale("scoped policy refresh", {
        agentIds: new Set(["default"]),
        waitForReplacement: true,
      });
      expect(snapshot.isCurrent()).toBe(false);
      expect(isPluginRegistryRetired(registry)).toBe(false);
      expect(readThinking()?.defaultLevel).toBe("low");
      gateway.publish(ambient);
      expect(isPluginRegistryRetired(registry)).toBe(true);
      expect(readThinking).toThrow(PluginInstanceUnavailableError);
      await disposePluginRegistryInstances(registry);
    } finally {
      await release();
      await gateway.close();
      restoreActivePluginRegistrySnapshot(previousActive);
    }
  });

  it.each(["admitted registry", "metadata cache"] as const)(
    "does not republish independent retirement of %s",
    async (source) => {
      const originalMetadata = mocks.pluginMetadataSnapshot;
      await using cache = createPluginCache();
      mocks.pluginMetadataSnapshot = { ...originalMetadata };
      bindPluginMetadataSnapshotCache(mocks.pluginMetadataSnapshot, cache);
      const { registry, instance } = registeredInstance("owned-retirement");
      if (source === "admitted registry") {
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
        await expect(prepare(input)).rejects.toThrow(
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
      const { registry: lender, record, instance } = registeredInstance("gateway-lender");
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
        const dispatch = loadDispatch();
        if (fails) {
          await expect(dispatch).rejects.toBe(failure);
          await expect(prepare(input)).rejects.toMatchObject({
            message: failure.message,
            stack: failure.stack,
          });
          expect(mocks.loadAgentRuntimePluginRegistryHandle).toHaveBeenCalledTimes(1);
          expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
            expect.stringContaining("fresh registry acquisition failed"),
          );
        } else {
          await expect(dispatch).resolves.toBeDefined();
          const replacement = await prepare(input);
          expect(replacement.pluginRegistry).toBe(nextRegistry);
          expect(replacement.isCurrent()).toBe(true);
          expect(snapshot.isCurrent()).toBe(false);
          expect(replacement.config).toEqual(currentConfig);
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
  it("publishes auth after the triggering plugin invocation closes", async () => {
    const { registry, instance } = registeredInstance("auth-scope");
    const { input, snapshot } = await publishOwner(["default"], registry);
    const generation = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!.pluginGeneration;
    const scope = new PluginInvocationScope(registry, [instance]);
    const drain = beginPreparedModelRuntimePluginDrain();
    const credentials = { custom: { type: "api_key" as const, key: "updated" } };
    mocks.authStorage.getAll.mockReturnValue(credentials);
    mocks.resolveAmbientCredentials.mockImplementation(() => instance.run(() => ({})));
    try {
      scope.run(() => {
        mocks.mutationListener?.({ agentDir: input.agentDir, affectsInheritedStores: false });
      });
      scope.release();
      drain.release();
      const current = await prepare(input);
      expect(current.isCurrent()).toBe(true);
      expect(current.pluginRegistry).toBe(registry);
      expect(resolvePreparedModelRuntimeOwnerBySnapshot(current)!.pluginGeneration).toBe(
        generation,
      );
      expect(current.createStores().authStorage.getAll()).toEqual(credentials);
      expect(snapshot.isCurrent()).toBe(false);
      expect(mocks.warn).not.toHaveBeenCalled();
    } finally {
      scope.release();
      drain.release();
    }
  });

  it.each(["auth failure", "superseded replacement"] as const)(
    "releases failed build graphs while keeping %s diagnostics for recovery",
    async (mode) => {
      const { input, snapshot } = await publishOwner();
      const owner = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!;
      const owners = new Map([[ownerKey(owner.input), owner]]);
      const publication = new PreparedModelRuntimeAuthPublicationOwner();
      async function failPublication() {
        const build = { registry: createEmptyPluginRegistry() };
        const failure = Object.assign(
          mode === "auth failure"
            ? new Error("refresh failed", { cause: build })
            : new PreparedModelRuntimePublicationSupersededError("refresh superseded", {
                cause: build,
                admissionBlocked: true,
              }),
          { code: "PLUGIN_REFRESH_FAILED", build },
        );
        Object.defineProperties(failure, {
          name: { value: { build, toString: () => "RefreshFailure" } },
          message: { value: { build, toString: () => "refresh failed" } },
        });
        const reference = new WeakRef(build);
        let observedOriginal = true;
        if (mode === "auth failure") {
          publication.enqueue([owner]);
          const pending = owner.pending!.catch((error: unknown) => {
            observedOriginal = error === failure;
          });
          await publication.drain({
            owners,
            publish: async () => {
              throw failure;
            },
            publishOwners: () => {},
          });
          await pending;
        } else {
          updateOwnersForScopedRefresh(owners, undefined, failure);
        }
        return {
          reference,
          observedOriginal,
          diagnostic: owner.refreshError,
          expected: {
            message: "refresh failed",
            name: "RefreshFailure",
            stack: failure.stack,
            code: failure.code,
          },
        };
      }
      const completed = [];
      for (let generation = 0; generation < 25; generation++) {
        completed.push(await failPublication());
      }
      const control = new WeakRef({});
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          forceFullGc();
          resolve();
        }, 0);
      });
      expect(control.deref()).toBeUndefined();
      expect(completed.filter(({ reference }) => reference.deref()).length).toBeLessThanOrEqual(1);
      for (const { observedOriginal, diagnostic, expected } of completed) {
        expect(observedOriginal).toBe(true);
        expect(diagnostic).toMatchObject(expected);
        expect(diagnostic?.cause).toBeUndefined();
        if (mode === "superseded replacement") {
          expect(diagnostic).toBeInstanceOf(PreparedModelRuntimePublicationSupersededError);
          expect(diagnostic).toMatchObject({ admissionBlocked: true });
        }
      }
      expect(owner.needsRefresh).toBe(true);
      await expect(prepare(input)).rejects.toBe(owner.refreshError);
      if (mode === "auth failure") {
        expect(owner.catalogRecovery?.error).toBe(owner.refreshError);
      }
    },
  );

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
    const { input, snapshot, registry } = await publishOwner();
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
    const publishGeneration = pluginLifetime.publishPreparedPluginGeneration;
    const publication = cache
      ? vi
          .spyOn(pluginLifetime, "publishPreparedPluginGeneration")
          .mockImplementationOnce((owner, generation) => {
            publishGeneration(owner, generation);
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
      await expect(loadDispatch()).resolves.toBeDefined();
      const replacement = await prepare(input);
      expect(replacement.pluginRegistry).toBe(currentRegistry);
      expect(replacement.isCurrent()).toBe(true);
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

  it.for(["before", "after", "worker-only"] as const)(
    "keeps workspace plugins and publishes current credentials across overlapping updates (%s)",
    async (phase, { signal }) => {
      const agents =
        phase === "worker-only" ? ["default", "middle", "worker"] : ["default", "worker"];
      const config = {};
      mocks.configuredAgentIds = agents;
      await refresh(config, { gatewayLifecycle: true, catalogMode: "static" });
      const inputs = agents.map((id) => fixture.agentInput(id, config));
      const before = await Promise.all(inputs.map((input) => prepare(input)));
      const capture = createEnteredGate();
      expect(before[0]?.pluginRegistry).not.toBe(before[1]?.pluginRegistry);
      mocks.resolveAmbientCredentials.mockClear();
      if (phase === "after") {
        mocks.resolveAmbientCredentials.mockImplementationOnce(() => ({}));
      }
      mocks.resolveAmbientCredentials.mockImplementationOnce(async () => {
        await capture.wait();
        return {};
      });
      const mutate = () => mocks.mutationListener?.({ affectsInheritedStores: true });
      mutate();
      const waiting = Promise.all(inputs.map((input) => prepare(input)));
      const latest = { custom: { type: "api_key" as const, key: "latest" } };
      try {
        await withinTest(capture.entered, signal);
        mocks.authStorage.getAll.mockReturnValue(latest);
        if (phase === "worker-only") {
          mocks.mutationListener?.({
            agentDir: fixture.state.agentDir("worker"),
            affectsInheritedStores: false,
          });
        } else {
          mutate();
        }
      } finally {
        capture.release();
      }
      const current = await waiting;
      if (phase === "worker-only") {
        expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(agents.length + 1);
      }
      for (const [i, snapshot] of current.entries()) {
        expect(snapshot.isCurrent()).toBe(true);
        expect(before[i]?.isCurrent()).toBe(false);
        expect(snapshot.pluginRegistry).toBe(before[i]?.pluginRegistry);
        expect(
          getPreparedModelRuntimeAuthStore(snapshot)?.profiles["custom:default"],
        ).toMatchObject(latest.custom);
      }
    },
  );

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
    const waiting = loadPublishedDispatch({ agentId: "worker" });
    void waiting.catch(() => {});
    try {
      await started.promise;
      mocks.mutationListener?.({ affectsInheritedStores: true });
      finish.resolve();
      await expect(waiting).resolves.toBeDefined();
      for (const agentId of ["default", "worker"]) {
        const published = await prepare(fixture.agentInput(agentId, config));
        expect(published.pluginRegistry).toBe(currentRegistry);
        expect(published.isCurrent()).toBe(true);
      }
      expect(mocks.warn).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await waiting.catch(() => {});
    }
  });

  it("does not revive a plugin registry retired while auth publication waits", async () => {
    const { registry, instance } = registeredInstance("retired-auth-scope");
    const { input } = await publishOwner(["default"], registry);
    const scope = new PluginInvocationScope(registry, [instance]);
    const drain = beginPreparedModelRuntimePluginDrain();
    try {
      scope.run(() => {
        mocks.mutationListener?.({ agentDir: input.agentDir, affectsInheritedStores: false });
      });
      scope.release();
      quiescePluginRegistry(registry);
      expect(instance.acceptingCalls).toBe(false);
      drain.release();
      await expect(prepare(input)).rejects.toThrow("Prepared plugin generation has retired");
      expect(instance.acceptingCalls).toBe(false);
    } finally {
      scope.release();
      drain.release();
    }
  });

  it("records one failed fresh-generation retry and settles readers", async () => {
    const { input, snapshot } = await publishOwner();
    const owner = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!;
    const failure = new PluginInstanceUnavailableError("synthetic");
    const failed = createDeferred<Error>();
    const phases: string[] = [];
    using _ = {
      [Symbol.dispose]: registerPreparedModelRuntimePublicationListener((event) => {
        phases.push(event.phase);
        if (event.phase === "failed") {
          failed.resolve(event.error);
        }
      }),
    };
    mocks.resolveAmbientCredentials.mockClear().mockImplementation(() => {
      throw failure;
    });
    const currentRegistry = createEmptyPluginRegistry();
    mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(
      (params) => params.reusableRegistry ?? currentRegistry,
    );
    mocks.mutationListener?.({ agentDir: input.agentDir, affectsInheritedStores: false });
    const waiting = loadDispatch();
    const rejected = expect(waiting).rejects.toThrow("after 1 fresh-generation retry");
    const recorded = await failed.promise;
    await rejected;
    expect(recorded.cause).toBe(failure);
    expect(owner.refreshError).not.toBe(recorded);
    expect(owner.refreshError).toMatchObject({ message: recorded.message, stack: recorded.stack });
    expect(owner.refreshError?.cause).toBeUndefined();
    expect(owner).toMatchObject({ pending: undefined, needsRefresh: true });
    await expect(prepare(input)).rejects.toBe(owner.refreshError);
    expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(2);
    expect(phases.filter((phase) => phase === "failed")).toHaveLength(1);
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("after 1 fresh-generation retry"),
    );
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
        const result = await loadDispatch().catch((error: unknown) => error);
        expect(result).toBeInstanceOf(PreparedModelRuntimePublicationSupersededError);
        expect(result).toMatchObject({
          message: expect.stringContaining("after 2 fresh-generation retries"),
        });
        expect(owner.refreshError).toBeInstanceOf(PreparedModelRuntimePublicationSupersededError);
        expect(owner.catalogRecovery?.error).toBe(owner.refreshError);
        expect(mocks.warn).toHaveBeenCalledOnce();
      } else {
        await expect(loadDispatch()).resolves.toMatchObject({ agentId: "default" });
        expect((await prepare(input)).isCurrent()).toBe(true);
        expect(mocks.warn).not.toHaveBeenCalled();
      }
      expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(3);
      mocks.resolveAmbientCredentials.mockImplementation(() => ({}));
      await expect(loadDispatch()).resolves.toMatchObject({ agentId: "default" });
      expect((await prepare(input)).isCurrent()).toBe(true);
    },
  );

  it.for(["default", "worker"] as const)(
    "recovers a %s owner stranded by an exhausted auth refresh at run admission",
    async (agentId) => {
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
      await (await acquire())[Symbol.asyncDispose]();
      expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(recoveryBuilds);
    },
  );

  it.for([false, true])(
    "joins a publication superseding the fresh auth retry (fails: %s)",
    async (fails, { signal }) => {
      const { snapshot, config } = await publishOwner();
      const owner = resolvePreparedModelRuntimeOwnerBySnapshot(snapshot)!;
      const retry = createEnteredGate();
      const nextPublication = createEnteredGate();
      const failure = new Error("successor credential acquisition failed");
      mocks.resolveAmbientCredentials
        .mockClear()
        .mockImplementationOnce(() => {
          throw new PluginInstanceUnavailableError("synthetic retired generation");
        })
        .mockImplementationOnce(async () => {
          await retry.wait();
          return {};
        })
        .mockImplementationOnce(async () => {
          await nextPublication.wait();
          if (fails) {
            throw failure;
          }
          return {};
        });
      mocks.mutationListener?.({ agentDir: owner.input.agentDir, affectsInheritedStores: false });
      const reader = prepare(owner.input);
      const dispatch = loadDispatch();
      void reader.catch(() => {});
      void dispatch.catch(() => {});
      let successor: ReturnType<typeof publish> | undefined;
      try {
        await withinTest(retry.entered, signal);
        successor = publish(owner.input, {
          force: true,
          provenance: "configured",
          catalogMode: "static",
        });
        void successor.catch(() => {});
        retry.release();
        await withinTest(nextPublication.entered, signal);
        nextPublication.release();
        if (fails) {
          await expect(successor).rejects.toBe(failure);
          await expect(reader).rejects.toThrow(failure.message);
          await expect(dispatch).rejects.toThrow(failure.message);
        } else {
          const latest = await successor;
          await expect(reader).resolves.toBe(latest);
          await expect(dispatch).resolves.toMatchObject({ agentId: "default", config });
          expect(latest.isCurrent()).toBe(true);
          expect(mocks.warn).not.toHaveBeenCalled();
        }
        expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(3);
      } finally {
        retry.release();
        nextPublication.release();
        await Promise.allSettled([reader, dispatch, successor]);
      }
    },
  );
});

describe("prepared model auth publication", () => {
  it("retains the prepared generation through 100 concurrent availability publications", async () => {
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
    mocks.preparedAuthStore = store;
    const initial = await publish(input);
    const events = vi.fn();
    const unregisterEvents = registerPreparedModelRuntimePublicationListener(events);
    const unregisterAuth = snapshots.registerRuntimeAuthProfileStoreMutationListener((event) => {
      mocks.mutationListener?.(event);
    });
    try {
      const owner = resolvePreparedModelRuntimeOwnerBySnapshot(initial)!;
      const generation = owner.pluginGeneration;
      const publications: Promise<PreparedModelRuntimeSnapshot>[] = [];
      const preparations = mocks.loadAgentRuntimePluginRegistryHandle.mock.calls.length;
      for (let index = 0; index < 100; index += 1) {
        snapshots.updateRuntimeAuthProfileStoreSnapshot(
          {
            ...store,
            usageStats: {
              "test:primary": index % 2 === 0 ? { cooldownUntil: Date.now() + 60_000 } : {},
            },
          },
          agentDir,
        );
        expect(
          isProfileInCooldown(getPreparedModelRuntimeAuthStore(initial)!, "test:primary"),
        ).toBe(index % 2 === 0);
        publications.push(publish(input));
        await Promise.resolve();
      }
      expect((await Promise.all(publications)).every((snapshot) => snapshot === initial)).toBe(
        true,
      );
      expect(owner.pluginGeneration).toBe(generation);
      expect(initial.isCurrent()).toBe(true);
      expect(mocks.loadAgentRuntimePluginRegistryHandle).toHaveBeenCalledTimes(preparations);
      expect(events).not.toHaveBeenCalled();
      expect(mocks.ensureOpenClawModelsJson).toHaveBeenCalledTimes(1);

      const credentialChanges: RuntimeAuthProfileStore["profiles"][] = [
        {
          "test:primary": {
            type: "token" as const,
            provider: "test",
            token: "changed-synthetic-token",
          },
        },
        {
          ...store.profiles,
          "test:secondary": {
            type: "token" as const,
            provider: "test",
            token: "second-synthetic-token",
          },
        },
      ];
      for (const profiles of credentialChanges) {
        const previous = await prepare(input);
        const changedStore = { ...store, profiles };
        mocks.preparedAuthStore = changedStore;
        snapshots.updateRuntimeAuthProfileStoreSnapshot(changedStore, agentDir);
        expect(previous.isCurrent()).toBe(false);
        const replacement = await prepare(input);
        expect(replacement).not.toBe(previous);
        expect(getPreparedModelRuntimeAuthStore(replacement)?.profiles).toEqual(profiles);
        expect(events).toHaveBeenCalledWith({ phase: "invalidated" });
      }
    } finally {
      unregisterAuth();
      unregisterEvents();
      snapshots.clearRuntimeAuthProfileStoreSnapshotCore(agentDir);
    }
  });

  async function publishOAuthOwner() {
    const snapshots = await vi.importActual<typeof import("./auth-profiles/runtime-snapshots.js")>(
      "./auth-profiles/runtime-snapshots.js",
    );
    const agentDir = fixture.agentInput("default", {}).agentDir;
    const oauth = (index: number, accountId = "account-1") => ({
      type: "oauth" as const,
      provider: "test",
      accountId,
      access: `synthetic-access-${index}`,
      refresh: `synthetic-refresh-${index}`,
      expires: Date.now() + 3_600_000 + index,
    });
    const publishStore = (credential?: OAuthCredential, oauthRenewal?: "pending" | "settled") => {
      const store: RuntimeAuthProfileStore = {
        version: 1,
        profiles: credential ? { "test:primary": credential } : {},
      };
      mocks.preparedAuthStore = store;
      const current = snapshots
        .listOwnedRuntimeAuthProfileStoreSnapshots()
        .find((entry) => entry.agentDir === agentDir);
      if (!oauthRenewal || current?.owner.kind !== "resolved") {
        snapshots.setRuntimeAuthProfileStoreSnapshot(store, agentDir);
        return;
      }
      snapshots.setRuntimeAuthProfileStoreSnapshotAtDatabasePath(
        store,
        current.databasePath,
        agentDir,
        { ...current.owner, databasePath: current.databasePath },
        current.legacyCandidates,
        { oauthRenewal },
      );
    };
    prepareSharedAuthStoreOwnershipForNative(fixture.state.env);
    publishStore(oauth(0));
    const { input, snapshot: initial } = await publishOwner();
    const unregisterAuth = snapshots.registerRuntimeAuthProfileStoreMutationListener((event) => {
      mocks.mutationListener?.(event);
    });
    return {
      input,
      initial,
      oauth,
      publishStore,
      profile: async () =>
        getPreparedModelRuntimeAuthStore(await prepare(input))?.profiles["test:primary"],
      cleanup: () => {
        unregisterAuth();
        snapshots.clearRuntimeAuthProfileStoreSnapshotCore(agentDir);
      },
    };
  }

  it("serves replies while an identified OAuth account renews its token", async ({ signal }) => {
    const { input, initial, oauth, publishStore, profile, cleanup } = await publishOAuthOwner();
    const build = createEnteredGate();
    try {
      const builds = mocks.resolveAmbientCredentials.mock.calls.length;
      const fence = createOAuthRefreshFence({ profileId: "test:primary", credential: oauth(0) });
      publishStore(fence, "pending");
      expect(initial.isCurrent()).toBe(true);
      expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(builds);

      mocks.resolveAmbientCredentials.mockImplementationOnce(async () => {
        await build.wait();
        return {};
      });
      const renewed = oauth(1);
      publishStore(renewed, "settled");
      await withinTest(build.entered, signal);
      await expect(withinTest(loadDispatch(), signal)).resolves.toMatchObject({
        agentId: "default",
      });
      expect(initial.isCurrent()).toBe(true);

      build.release();
      await vi.waitFor(async () => expect(await profile()).toEqual(renewed));
      const replacement = await prepare(input);
      await expect(loadDispatch()).resolves.toMatchObject({ agentId: "default" });

      publishStore(
        createFailedOAuthRefreshFence(
          createOAuthRefreshFence({ profileId: "test:primary", credential: renewed }),
        ),
        "settled",
      );
      expect(replacement.isCurrent()).toBe(false);
      publishStore(oauth(2), "settled");
      const recovered = await prepare(input);
      publishStore(oauth(3, "account-2"), "settled");
      expect(recovered.isCurrent()).toBe(false);
    } finally {
      build.release();
      cleanup();
    }
  });

  it("applies a sign-out at once while a renewed runtime is still building", async ({ signal }) => {
    const { initial, oauth, publishStore, profile, cleanup } = await publishOAuthOwner();
    const build = createEnteredGate();
    try {
      mocks.resolveAmbientCredentials.mockImplementationOnce(async () => {
        await build.wait();
        return {};
      });
      publishStore(oauth(1), "settled");
      await withinTest(build.entered, signal);
      publishStore();
      expect(initial.isCurrent()).toBe(false);
      build.release();
      await expect(profile()).resolves.toBeUndefined();
    } finally {
      build.release();
      cleanup();
    }
  });

  it.each([
    [
      "an OIDC client without an account",
      { accountId: undefined, issuer: "https://issuer.example", clientId: "client" },
      "settled",
    ],
    ["no identity", { accountId: undefined }, "settled"],
    ["the same account but no confirmed refresh", {}, undefined],
  ] as const)("treats a new token with %s as a new login", async (_label, identity, renewal) => {
    const { oauth, publishStore, input, cleanup } = await publishOAuthOwner();
    try {
      const login = (index: number) => ({ ...oauth(index), ...identity });
      publishStore(login(1));
      const signedIn = await prepare(input);
      publishStore(login(2), renewal);
      expect(signedIn.isCurrent()).toBe(false);
    } finally {
      cleanup();
    }
  });

  it("rebuilds in the foreground when the renewed runtime fails to build", async () => {
    const { initial, oauth, publishStore, profile, cleanup } = await publishOAuthOwner();
    try {
      const builds = mocks.resolveAmbientCredentials.mock.calls.length;
      mocks.resolveAmbientCredentials.mockImplementationOnce(() => {
        throw new Error("renewal build failed");
      });
      const renewed = oauth(1);
      publishStore(renewed, "settled");
      await vi.waitFor(() => expect(initial.isCurrent()).toBe(false));
      await expect(profile()).resolves.toEqual(renewed);
      expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(builds + 2);
    } finally {
      cleanup();
    }
  });
});

describe("startup auth admission publication", () => {
  function barrier() {
    const entered = createDeferred();
    const finish = createDeferred();
    return {
      entered: entered.promise,
      ...finish,
      wait: async () => {
        entered.resolve();
        await finish.promise;
      },
    };
  }
  it("keeps auth admission pending when startup degrades during an adopted refresh", async () => {
    mocks.configuredAgentIds = ["first", "last"];
    const firstAuth = barrier();
    const secondAuth = barrier();
    const mutateAuth = () =>
      mocks.mutationListener?.({
        agentDir: fixture.state.agentDir("first"),
        affectsInheritedStores: false,
      });
    let initial = true;
    mocks.prepareStaticCatalog.mockImplementation(async (options) => {
      if (initial && (options as { workspaceDir: string }).workspaceDir === "/tmp/workspace-last") {
        initial = false;
        mutateAuth();
      }
      return { entries: [] };
    });
    mocks.resolveAmbientCredentials
      .mockImplementationOnce(() => ({}))
      .mockImplementationOnce(() => ({}))
      .mockImplementationOnce(async () => {
        await firstAuth.wait();
        return {};
      })
      .mockImplementationOnce(async () => {
        await secondAuth.wait();
        return {};
      });
    mocks.warn.mockImplementation((message: string) => {
      if (message.includes("startup degraded")) {
        mutateAuth();
      }
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const publication = refresh(
      {},
      { gatewayLifecycle: true, catalogMode: "static", startup: true },
    );
    let admission: ReturnType<typeof loadPublishedDispatch> | undefined;
    try {
      await firstAuth.entered;
      admission = loadPublishedDispatch({ agentId: "first" });
      const settled = observeSettlement(admission);
      await vi.advanceTimersByTimeAsync(120_000);
      await publication;
      firstAuth.resolve();
      await secondAuth.entered;
      await nextTurn();
      expect(settled()).toBe(false);
      secondAuth.resolve();
      await expect(admission).resolves.toMatchObject({ agentId: "first" });
    } finally {
      firstAuth.resolve();
      secondAuth.resolve();
      await Promise.allSettled([publication, admission]);
      await getPreparedModelRuntimeTestApi().resetPreparedModelRuntimeSnapshotsForTest();
      vi.useRealTimers();
    }
  });
});

describe("scheduled catalog recovery across host thaw", () => {
  async function failCatalogRecovery(config: OpenClawConfig = {}) {
    mocks.loadAgentRuntimePluginRegistryHandle.mockImplementation(() =>
      createEmptyPluginRegistry(),
    );
    mocks.configuredAgentIds = ["default"];
    await refresh(config, {
      gatewayLifecycle: true,
      catalogMode: "static",
      allowGatewaySubagentBinding: true,
    });
    const input = { ...fixture.agentInput("default", config), allowGatewaySubagentBinding: true };
    const snapshot = await prepare(input);
    mocks.resolveAmbientCredentials.mockClear().mockImplementation(() => {
      throw new Error("catalog recovery timed out across sleep");
    });
    await expect(
      recoverCatalogWorker([{ agentDir: input.agentDir, isCurrent: snapshot.isCurrent }]),
    ).rejects.toThrow("catalog recovery timed out across sleep");
    mocks.resolveAmbientCredentials.mockClear();
    return { input, snapshot };
  }

  it("keeps scheduled recovery capped to one attempt until host thaw resets the epoch", async () => {
    const { input } = await failCatalogRecovery();
    mocks.resolveAmbientCredentials.mockImplementation(() => {
      throw new Error("transient failure during sleep");
    });

    await expect(
      loadPublishedDispatch({ agentId: "default", demand: "scheduled" }),
    ).rejects.toBeInstanceOf(PreparedModelRuntimeRecoveryError);
    expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(1);

    mocks.resolveAmbientCredentials.mockImplementation(() => ({}));
    const skipped = await loadPublishedDispatch({
      agentId: "default",
      demand: "scheduled",
    }).catch((error: unknown) => error);
    expect(skipped).toBeInstanceOf(PreparedModelRuntimeOwnerNotPublishedError);
    expect(skipped).not.toBeInstanceOf(PreparedModelRuntimeRecoveryError);
    expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(1);

    notifyPreparedModelRuntimeHostThaw();
    await expect(
      loadPublishedDispatch({ agentId: "default", demand: "scheduled" }),
    ).resolves.toMatchObject({ agentId: "default" });
    expect((await prepare(input)).isCurrent()).toBe(true);
    expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(2);
  });

  it.for(["after-settlement", "concurrent", "concurrent-scheduled"] as const)(
    "recovers after a host thaw fires while a scheduled recovery attempt is in flight (%s)",
    async (waiterTiming, { signal }) => {
      const { input } = await failCatalogRecovery();
      const attempt = createEnteredGate();
      mocks.resolveAmbientCredentials
        .mockImplementationOnce(async () => {
          await attempt.wait();
          throw new Error("pre-thaw publication timed out");
        })
        .mockImplementation(() => ({}));

      const first = loadPublishedDispatch({ agentId: "default", demand: "scheduled" });
      void first.catch(() => {});
      let waiter: ReturnType<typeof loadPublishedDispatch> | undefined;
      try {
        await withinTest(attempt.entered, signal);
        notifyPreparedModelRuntimeHostThaw();
        if (waiterTiming !== "after-settlement") {
          waiter = loadPublishedDispatch({
            agentId: "default",
            demand: "scheduled",
            waitForReplacement:
              waiterTiming === "concurrent-scheduled" ? (pending) => pending : undefined,
          });
        }
        attempt.release();
        const firstError = await first.catch((error: unknown) => error);
        expect(firstError).toBeInstanceOf(PreparedModelRuntimeRecoveryError);
        expect(firstError).toMatchObject({ reason: "attempt-failed" });
        if (waiter) {
          await expect(waiter).resolves.toMatchObject({ agentId: "default" });
        } else {
          await expect(
            loadPublishedDispatch({ agentId: "default", demand: "scheduled" }),
          ).resolves.toMatchObject({ agentId: "default" });
        }
        expect((await prepare(input)).isCurrent()).toBe(true);
        expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(2);
      } finally {
        attempt.release();
        await Promise.allSettled([first, waiter]);
      }
    },
  );

  it("preserves the interactive cooldown across host wake while letting scheduled demand recover", async ({
    signal,
  }) => {
    const { input } = await failCatalogRecovery();
    const attempt = createEnteredGate();
    mocks.resolveAmbientCredentials
      .mockImplementationOnce(async () => {
        await attempt.wait();
        throw new Error("pre-thaw interactive failure");
      })
      .mockImplementation(() => ({}));

    const first = loadPublishedDispatch({ agentId: "default", demand: "interactive" });
    void first.catch(() => {});
    try {
      await withinTest(attempt.entered, signal);
      notifyPreparedModelRuntimeHostThaw();
      const beforeRelease = Date.now();
      attempt.release();

      const firstError = await first.catch((error: unknown) => error);
      expect(firstError).toBeInstanceOf(PreparedModelRuntimeRecoveryError);
      expect(firstError).toMatchObject({ reason: "attempt-failed" });
      expect((firstError as PreparedModelRuntimeRecoveryError).nextEligibleAt).toBeGreaterThan(
        beforeRelease,
      );

      const backoffError = await loadPublishedDispatch({
        agentId: "default",
        demand: "interactive",
      }).catch((error: unknown) => error);
      expect(backoffError).toBeInstanceOf(PreparedModelRuntimeRecoveryError);
      expect(backoffError).toMatchObject({
        reason: "backoff",
        nextEligibleAt: (firstError as PreparedModelRuntimeRecoveryError).nextEligibleAt,
      });
      expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(1);

      await expect(
        loadPublishedDispatch({ agentId: "default", demand: "scheduled" }),
      ).resolves.toMatchObject({ agentId: "default" });
      expect((await prepare(input)).isCurrent()).toBe(true);
      expect(mocks.resolveAmbientCredentials).toHaveBeenCalledTimes(2);
    } finally {
      attempt.release();
      await Promise.allSettled([first]);
    }
  });
});
