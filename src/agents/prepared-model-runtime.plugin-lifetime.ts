import { formatErrorMessage } from "../infra/errors.js";
import { registerTurnObjectOwner, settleTurnObjectScope } from "../infra/turn-object-census.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  getPluginMetadataSnapshotCache,
  getPluginCacheRetirementSignal,
  retainPluginCache,
  waitForPluginCacheRetirement,
} from "../plugins/plugin-cache.js";
import {
  pluginInvocationContext,
  type PluginInstanceHandle,
} from "../plugins/plugin-instance-scope.js";
import {
  collectRegistryInvocationInstances,
  PluginInvocationScope,
} from "../plugins/plugin-invocation-scope.js";
import { withPluginRetentionOwner } from "../plugins/plugin-retention-diagnostics.js";
import { getPluginRegistryInspectionResources } from "../plugins/registry-inspection-resources.js";
import {
  bindPluginRegistryLifetime,
  capturePluginRegistryLifecycleEpoch,
  capturePluginRegistryLifecycleSignal,
  getPluginRegistryLifetime,
  getPluginRegistryGatewayOwner,
  getPluginRegistryResourceOwner,
  markPluginRegistryActive,
  isPluginRegistryRetired,
  isPluginRegistryRecordSetAdmitting,
} from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import {
  aggregatePluginRuntimeCloseErrors,
  hasRetainedPluginRuntimeCloseError,
  PluginRuntimeCloseRetainedError,
} from "../plugins/runtime-close-error.js";
import { disposePluginRegistryInstances } from "../plugins/runtime.js";
import { AsyncWorkScope } from "../shared/async-work-scope.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { captureAgentPluginRuntimeRefresh } from "./plugin-runtime-refresh.js";
import { captureTurnHandoverRequest } from "./plugin-turn-handover.js";
import type { PreparedModelRuntimeCatalogAccessParams } from "./prepared-model-runtime.catalog-contract.js";
import { PreparedModelRuntimePluginGenerationRetiredError } from "./prepared-model-runtime.errors.js";
import {
  registerPreparedPluginRetirement,
  retirePreparedModelRuntimeGeneration,
} from "./prepared-model-runtime.lifecycle.js";
import {
  closeEphemeralPreparedModelRuntimeResources,
  retainPreparedModelRuntimeSnapshotResources,
} from "./prepared-model-runtime.resources.js";
import type {
  PreparedModelRuntimeOwner,
  PreparedModelRuntimePluginGeneration,
  PreparedModelRuntimeLease,
  PreparedModelRuntimeSnapshot,
} from "./prepared-model-runtime.types.js";
import {
  createRuntimePluginWork,
  releaseRuntimePluginWork,
  retainRuntimePluginWork,
} from "./runtime-plugin-work.js";

const log = createSubsystemLogger("agents/prepared-model-runtime");
const runUnscoped = <T>(run: () => T): T => run();
type Lifetime = ReturnType<typeof createLifetime> & {
  instances?: ReadonlyMap<PluginInstanceHandle, PluginRegistry>;
  deferredCapabilities?: ReadonlySet<PluginInstanceHandle>;
};
type PreparedCatalogBuildOwner = Pick<
  PreparedModelRuntimeCatalogAccessParams,
  "pluginGeneration"
> & {
  agentFacts: Pick<PreparedModelRuntimeCatalogAccessParams["agentFacts"], "input">;
};
type PreparedPluginGenerationResources = Pick<
  PreparedModelRuntimePluginGeneration,
  "pluginMetadataSnapshot" | "pluginRegistry" | "inboundPluginRegistry"
>;
const { generations, active, retirements, publications } = resolveGlobalSingleton(
  Symbol.for("openclaw.preparedPluginLifetimes"),
  () => ({
    generations: new WeakMap<PreparedPluginGenerationResources, Lifetime>(),
    active: new Set<Lifetime>(),
    retirements: new Set<Promise<void>>(),
    publications: new WeakMap<object, { release: () => Promise<void> }>(),
  }),
);

function createLifetime(dispose: () => Promise<unknown>, retainWork?: () => () => void) {
  const cleanupWork = new AsyncWorkScope();
  const references = new Set<object>();
  let closing: Deferred | undefined;
  let disposing = false;
  const lifetime = {
    get referenced() {
      return references.size > 0;
    },
    retain(work = false) {
      if (closing) {
        throw new PreparedModelRuntimePluginGenerationRetiredError(
          "Prepared plugin generation has retired",
        );
      }
      const releaseWork = work ? retainWork?.() : undefined;
      const reference = {};
      references.add(reference);
      let releaseCompletion: Promise<void> | undefined;
      return () => {
        if (references.delete(reference)) {
          const completion = references.size === 0 ? lifetime.close() : undefined;
          releaseCompletion = releaseWork
            ? releaseRuntimePluginWork(() => completion, releaseWork)
            : completion;
        }
        return releaseCompletion;
      };
    },
    close(): Promise<void> {
      if (!closing) {
        const completion = (closing = createDeferredCore());
        retirements.add(completion.promise);
        void completion.promise.then(
          () => {
            active.delete(lifetime);
            retirements.delete(completion.promise);
          },
          (error: unknown) => {
            if (!hasRetainedPluginRuntimeCloseError(error)) {
              active.delete(lifetime);
            }
          },
        );
      }
      if (references.size === 0 && !disposing) {
        disposing = true;
        const completion = closing;
        void (async () => {
          try {
            await cleanupWork.track(dispose);
          } finally {
            await cleanupWork.run(() => cleanupWork.drain());
          }
        })().then(() => completion.resolve(), completion.reject);
      }
      return closing.promise;
    },
  };
  active.add(lifetime);
  return lifetime;
}

export function retainPreparedPluginRegistry(
  registryView: PluginRegistry,
): (() => void | Promise<void>) | undefined {
  registerPreparedPluginLifetime();
  const prepared = retainPreparedModelRuntimeSnapshotResources({ pluginRegistry: registryView });
  if (prepared) {
    return prepared.release;
  }
  const inspection = getPluginRegistryInspectionResources(registryView);
  if (inspection) {
    return inspection.retain().release;
  }
  const registry = getPluginRegistryResourceOwner(registryView);
  let lifetime = getPluginRegistryLifetime(registry);
  if (!lifetime) {
    if (capturePluginRegistryLifecycleEpoch(registry)) {
      return undefined;
    }
    if (isPluginRegistryRetired(registry) || !isPluginRegistryRecordSetAdmitting(registry)) {
      throw new PreparedModelRuntimePluginGenerationRetiredError(
        "Prepared plugin registry has retired",
      );
    }
    markPluginRegistryActive(registry);
    lifetime = createLifetime(async () => {
      try {
        return await disposePluginRegistryInstances(registry);
      } catch (error) {
        throw new PluginRuntimeCloseRetainedError(error);
      }
    });
    bindPluginRegistryLifetime(registry, lifetime);
  }
  return lifetime.retain();
}

export function registerPreparedPluginLifetime(): void {
  registerPreparedPluginRetirement(closePreparedPluginGenerations);
}

export function ownPreparedPluginGeneration(
  generation: PreparedPluginGenerationResources,
): Lifetime {
  const existing = generations.get(generation);
  if (existing) {
    return existing;
  }
  registerPreparedPluginLifetime();
  const releaseMetadata = retainPluginCache(
    getPluginMetadataSnapshotCache(generation.pluginMetadataSnapshot),
  );
  const releases: Array<() => void | Promise<void>> = [];
  const selectedRegistries = new Set(
    [generation.pluginRegistry, generation.inboundPluginRegistry].filter(
      (registry) => registry !== undefined,
    ),
  );
  let instances: Map<PluginInstanceHandle, PluginRegistry> | undefined;
  const deferredCapabilities = new Set<PluginInstanceHandle>();
  for (const registry of selectedRegistries) {
    const deferredIds = new Set(
      [...registry.hooks, ...registry.typedHooks, ...registry.providers].map(
        ({ pluginId }) => pluginId,
      ),
    );
    for (const instance of collectRegistryInvocationInstances(registry)) {
      if (!instances?.has(instance)) {
        (instances ??= new Map()).set(instance, registry);
      }
      if (deferredIds.has(instance.pluginId) && !instance.owner?.record.generationOverlap) {
        deferredCapabilities.add(instance);
      }
    }
  }
  const acquisitionFailures: unknown[] = [];
  const censusScope = registerTurnObjectOwner(
    "model_runtime_generation",
    generation,
    undefined,
    "other",
  );
  const lifetime = createLifetime(
    async () => {
      settleTurnObjectScope(censusScope);
      const results = await Promise.allSettled(releases.map(async (release) => await release()));
      releaseMetadata();
      const failures = results.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
      if (failures.length) {
        throw aggregatePluginRuntimeCloseErrors(
          [...acquisitionFailures, ...failures],
          "Prepared plugin generation cleanup failed",
        );
      }
    },
    () =>
      retainRuntimePluginWork(
        selectedRegistries,
        "prepared-generation-lease",
        captureTurnHandoverRequest(selectedRegistries),
      ),
  );
  try {
    for (const registry of selectedRegistries) {
      const release = retainPreparedPluginRegistry(registry);
      if (release) {
        releases.push(release);
      }
    }
  } catch (error) {
    acquisitionFailures.push(error);
    void lifetime.close().catch(() => {});
    throw error;
  }
  Object.assign(lifetime, { instances, deferredCapabilities });
  generations.set(generation, lifetime);
  return lifetime;
}

export function retainPreparedPluginGeneration(
  generation: PreparedModelRuntimePluginGeneration,
): () => Promise<void> {
  const release = ownPreparedPluginGeneration(generation).retain(true);
  return async () => {
    await release();
  };
}

export function runWithPreparedPluginGeneration<T>(
  { pluginGeneration: generation, agentFacts }: PreparedCatalogBuildOwner,
  build: () => Promise<T>,
): Promise<T> {
  const owner = { agentId: agentFacts.input.agentId, serviceId: "model-catalog-discovery" };
  return pluginInvocationContext.exit(() =>
    withPluginRetentionOwner(owner, async () => {
      const release = ownPreparedPluginGeneration(generation).retain();
      try {
        return await build();
      } finally {
        await release();
      }
    }),
  );
}

export function createPreparedModelRuntimeLease(
  snapshot: PreparedModelRuntimeSnapshot,
  pluginGeneration: PreparedModelRuntimePluginGeneration,
  onRelease?: () => void,
): PreparedModelRuntimeLease {
  const lifetime = ownPreparedPluginGeneration(pluginGeneration);
  const registryByInstance = lifetime.instances;
  const registry = registryByInstance?.values().next().value;
  const refresh = captureAgentPluginRuntimeRefresh();
  const canYield = (instance: PluginInstanceHandle): boolean =>
    scope?.canYieldPreparedWork(instance) === true;
  const work = createRuntimePluginWork(
    "prepared-generation-lease",
    (pluginId, yieldHold) => handover(pluginId, yieldHold),
    () => scope?.canHandOver() === true,
    canYield,
  );
  const handover = captureTurnHandoverRequest(
    new Set(registryByInstance?.values()),
    () => scope?.pendingReplacementInstances ?? [],
    canYield,
  );
  const scope =
    registryByInstance && registry
      ? new PluginInvocationScope(registry, registryByInstance.keys(), {
          retained: (instance) => instance.owner?.record.generationOverlap === true,
          work,
          parent: pluginInvocationContext.getStore(),
          canHandOver: refresh.isOwned() ? refresh.canHandOver : undefined,
          registryByInstance,
        })
      : undefined;
  let releaseGeneration: () => Promise<void>;
  try {
    for (const instance of lifetime.deferredCapabilities ?? []) {
      work.retain(instance, true);
    }
    const release = lifetime.retain();
    releaseGeneration = () => releaseRuntimePluginWork(release, work.release);
  } catch (error) {
    scope?.release();
    work.release();
    throw error;
  }
  if (!scope && !onRelease) {
    return {
      snapshot,
      pluginGeneration,
      run: runUnscoped,
      [Symbol.asyncDispose]: releaseGeneration,
    };
  }
  let closed = false;
  let disposal: Promise<void> | undefined;
  return {
    snapshot,
    pluginGeneration,
    run: scope ? <T>(run: () => T): T => scope.run(run) : runUnscoped,
    [Symbol.asyncDispose]() {
      if (!closed) {
        closed = true;
        scope?.release();
        disposal = (async () => {
          try {
            onRelease?.();
          } finally {
            await releaseGeneration();
          }
        })();
      }
      return disposal!;
    },
  };
}

export function publishPreparedPluginGeneration(
  owner: PreparedModelRuntimeOwner,
  generation: PreparedModelRuntimePluginGeneration,
): void {
  const previous = publications.get(owner);
  const instances = new Set(
    [generation.pluginRegistry, generation.inboundPluginRegistry].flatMap((registry) =>
      registry ? Array.from(collectRegistryInvocationInstances(registry)) : [],
    ),
  );
  const cacheSignal = getPluginCacheRetirementSignal(
    getPluginMetadataSnapshotCache(generation.pluginMetadataSnapshot),
  );
  const isCurrent = () =>
    !cacheSignal.aborted && [...instances].every((instance) => instance.acceptingCalls);
  if (!isCurrent()) {
    throw new PreparedModelRuntimePluginGenerationRetiredError(
      "Prepared plugin generation retired before publication",
    );
  }
  const release = ownPreparedPluginGeneration(generation).retain();
  const version = owner.generation;
  const gatewayLenders = new Set<PluginRegistry>();
  let signal: AbortSignal | undefined;
  const unsubscribe = () => signal?.removeEventListener("abort", observe);
  const observe = () => {
    unsubscribe();
    if (!isCurrent()) {
      if (owner.generation === version) {
        owner.generation++;
        retirePreparedModelRuntimeGeneration(owner);
        owner.needsRefresh = true;
        owner.refreshError = new PreparedModelRuntimePluginGenerationRetiredError(
          "Prepared model runtime plugin generation retired",
        );
        owner.pluginGeneration = undefined;
        const retiredGatewayLoan = [...instances].some((instance) => {
          const registry = instance.owner?.registry;
          return !instance.acceptingCalls && registry !== undefined && gatewayLenders.has(registry);
        });
        releasePreparedPluginPublication(owner);
        if (retiredGatewayLoan) {
          owner.onPluginGenerationRetired?.();
        }
        return;
      }
      releasePreparedPluginPublication(owner);
      return;
    }
    gatewayLenders.clear();
    signal = AbortSignal.any([
      cacheSignal,
      ...[...instances].flatMap((instance) => {
        const registry = instance.owner?.registry;
        if (registry && getPluginRegistryGatewayOwner(registry)?.current() === registry) {
          gatewayLenders.add(registry);
        }
        const current =
          registry &&
          capturePluginRegistryLifecycleSignal(
            registry,
            capturePluginRegistryLifecycleEpoch(registry),
            { scopedRuntime: true },
          );
        return current ? [current] : [];
      }),
    ]);
    signal.addEventListener("abort", observe, { once: true });
  };
  publications.set(owner, {
    release: () => {
      unsubscribe();
      return Promise.resolve(release());
    },
  });
  observe();
  void previous?.release()?.catch(() => {});
}

export function releasePreparedPluginPublication(owner: object): void {
  const previous = publications.get(owner);
  publications.delete(owner);
  void previous?.release()?.catch(() => {});
}

export async function discardPreparedPluginGeneration(
  generation: PreparedModelRuntimePluginGeneration,
): Promise<void> {
  const lifetime = generations.get(generation);
  if (lifetime && !lifetime.referenced) {
    await lifetime.close();
  }
}

async function closePreparedPluginGenerations(): Promise<void> {
  const resourcesClosed = Promise.allSettled([closeEphemeralPreparedModelRuntimeResources()]);
  const pending = new Set([...active].map((lifetime) => lifetime.close()));
  for (const completion of retirements) {
    pending.add(completion);
  }
  for (const completion of pending) {
    retirements.delete(completion);
  }
  const results = await Promise.allSettled(pending);
  results.push(...(await resourcesClosed));
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  let retained = failures.some(hasRetainedPluginRuntimeCloseError);
  try {
    await waitForPluginCacheRetirement(true);
  } catch (reason) {
    retained = true;
    failures.push(reason);
  }
  if (retained) {
    throw new AggregateError(failures, "Prepared plugin generations failed to close");
  }
  if (failures.length) {
    log.warn(
      formatErrorMessage(
        new AggregateError(failures, "Prepared plugin cleanup completed with failures"),
      ),
    );
  }
}
