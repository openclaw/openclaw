import { AsyncLocalStorage } from "node:async_hooks";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createLazyRuntimeNamedExport } from "../shared/lazy-runtime.js";
import { summarizePluginRetirementResults } from "./host-hook-cleanup-result.js";
import { PluginLoaderCacheState } from "./loader-cache-state.js";
import {
  getPluginCache,
  releasePluginCacheInstance,
  retainPluginCacheInstance,
  type PluginCache,
} from "./plugin-cache.js";
import {
  getPluginInstance,
  getPluginInstanceOwner,
  pluginInstanceState,
  resolvePluginInstanceOwner,
  type PluginInstanceOwner,
} from "./plugin-instance-scope.js";
import { pluginHandsOverTurns } from "./plugin-turn-handover-eligibility.js";
import type {
  PluginChannelRegistration,
  PluginRecord,
  PluginRegistry,
  PluginRegistryGatewayOwner,
} from "./registry-types.js";
import { getPluginRegistryState } from "./runtime-state.js";
import { getPluginRuntimeLoadContextState } from "./runtime/load-context-state.js";

type GatewayChannelAdmission = Pick<PluginChannelRegistration, "pluginId" | "plugin"> & {
  config: OpenClawConfig | undefined;
};

type PluginRegistryLifecycleState = {
  epoch?: PluginRegistryLifecycleEpoch;
  controller?: AbortController;
};

type PluginRegistryLifetime = { retain: () => () => void | Promise<void> };

type PluginRegistryLifecycleStore = {
  loadRegistryDisposer?: () => Promise<
    typeof import("./runtime.js").disposePluginRegistryInstances
  >;
  retiredRegistries: WeakSet<PluginRegistry>;
  activatedRegistries: WeakSet<PluginRegistry>;
  registryEpochs: WeakMap<PluginRegistry, PluginRegistryLifecycleState>;
  preparation?: AsyncLocalStorage<{ registry: PluginRegistry | undefined; active: boolean }>;
  loaderCaches?: WeakMap<PluginRegistry, Set<PluginLoaderCacheState<PluginRegistry>>>;
  registryLoads?: WeakMap<PluginCache, PluginLoaderCacheState<PluginRegistry>>;
  registryResourceOwners?: WeakMap<PluginRegistry, PluginRegistry>;
  registryLifetimes?: WeakMap<PluginRegistry, PluginRegistryLifetime>;
  gatewayOwners?: WeakMap<PluginRegistry, PluginRegistryGatewayOwner | null>;
  gatewayPublications?: WeakSet<PluginRegistry>;
  gatewayChannels?: WeakMap<PluginRegistry, ReadonlyMap<string, GatewayChannelAdmission>>;
  borrowedRecords?: WeakMap<PluginRegistry, WeakSet<PluginRecord>>;
};

const lifecycle = resolveGlobalSingleton<PluginRegistryLifecycleStore>(
  Symbol.for("openclaw.pluginRegistryLifecycle"),
  () => ({
    retiredRegistries: new WeakSet(),
    activatedRegistries: new WeakSet(),
    registryEpochs: new WeakMap(),
  }),
);
const { retiredRegistries, activatedRegistries, registryEpochs } = lifecycle;
const preparation = (lifecycle.preparation ??= new AsyncLocalStorage());
const loaderCaches = (lifecycle.loaderCaches ??= new WeakMap());
const registryLoads = (lifecycle.registryLoads ??= new WeakMap());
const registryResourceOwners = (lifecycle.registryResourceOwners ??= new WeakMap());
const registryLifetimes = (lifecycle.registryLifetimes ??= new WeakMap());
const gatewayOwners = (lifecycle.gatewayOwners ??= new WeakMap());
const gatewayPublications = (lifecycle.gatewayPublications ??= new WeakSet());
const gatewayChannels = (lifecycle.gatewayChannels ??= new WeakMap());
const borrowedRecords = (lifecycle.borrowedRecords ??= new WeakMap());
const loadRegistryDisposer = (lifecycle.loadRegistryDisposer ??= createLazyRuntimeNamedExport(
  () => import("./runtime.js"),
  "disposePluginRegistryInstances",
));

export async function preparePluginRegistryCacheShutdown(): Promise<void> {
  await loadRegistryDisposer();
}

export function bindPluginRegistryResourceOwner(
  view: PluginRegistry,
  source: PluginRegistry,
): PluginRegistry {
  const owner = getPluginRegistryResourceOwner(source);
  if (view !== owner) {
    registryResourceOwners.set(view, owner);
  }
  return view;
}

export function getPluginRegistryResourceOwner(registry: PluginRegistry): PluginRegistry {
  return registryResourceOwners.get(registry) ?? registry;
}

export function bindPluginRegistryGatewayOwner(
  registry: PluginRegistry,
  owner: PluginRegistryGatewayOwner,
  admittedFrom?: PluginRegistry,
): void {
  const key = getPluginRegistryResourceOwner(registry);
  const existing = gatewayOwners.get(key);
  if (!admittedFrom) {
    gatewayPublications.add(key);
  }
  if (existing === undefined) {
    const inherited =
      admittedFrom && getPluginRegistryGatewayOwner(admittedFrom) === owner
        ? gatewayChannels.get(getPluginRegistryResourceOwner(admittedFrom))
        : undefined;
    if (admittedFrom) {
      if (inherited) {
        gatewayChannels.set(key, inherited);
      }
    } else {
      const config = getPluginRuntimeLoadContextState(registry)?.rawConfig;
      gatewayChannels.set(
        key,
        new Map(
          registry.channels.map(({ pluginId, plugin }) => [
            plugin.id,
            { pluginId, plugin, config },
          ]),
        ),
      );
    }
  }
  gatewayOwners.set(key, existing === undefined || existing === owner ? owner : null);
}

export function getPluginRegistryGatewayOwner(
  registry: PluginRegistry,
): PluginRegistryGatewayOwner | undefined {
  return gatewayOwners.get(getPluginRegistryResourceOwner(registry)) ?? undefined;
}

export function releasePluginInstanceRegistry(owner: PluginInstanceOwner): void {
  if (!owner.revoked) {
    throw new Error("Cannot release an active plugin instance registry");
  }
  owner.registry = undefined;
}

export function isPluginRegistryGatewayViewOf(
  registry: PluginRegistry,
  published: PluginRegistry,
): boolean {
  const owner = getPluginRegistryGatewayOwner(registry);
  const admitted = gatewayChannels.get(getPluginRegistryResourceOwner(registry));
  return (
    owner !== undefined &&
    admitted !== undefined &&
    admitted === gatewayChannels.get(getPluginRegistryResourceOwner(published)) &&
    owner === getPluginRegistryGatewayOwner(published)
  );
}

export function getPluginRegistrySuccessor(registry: PluginRegistry): PluginRegistry | undefined {
  const publication = getPluginRegistryResourceOwner(registry);
  const current = getPluginRegistryGatewayOwner(publication)?.current();
  return current !== publication && gatewayPublications.has(publication) ? current : undefined;
}

export function capturePluginRegistrySelection(
  registry: PluginRegistry,
): () => PluginRegistry | undefined {
  const publication = getPluginRegistryResourceOwner(registry);
  const owner = gatewayPublications.has(publication) && getPluginRegistryGatewayOwner(publication);
  return owner ? owner.current : () => registry;
}

export function getPluginRegistryGatewayChannelRegistration(
  registry: PluginRegistry,
  channel: string,
): GatewayChannelAdmission | undefined {
  return gatewayChannels.get(getPluginRegistryResourceOwner(registry))?.get(channel);
}

export function getPluginRegistryLifetime(registry: PluginRegistry) {
  return registryLifetimes.get(getPluginRegistryResourceOwner(registry));
}

export function bindPluginRegistryLifetime(
  registry: PluginRegistry,
  lifetime: PluginRegistryLifetime,
): void {
  registryLifetimes.set(getPluginRegistryResourceOwner(registry), lifetime);
}

function isRetiredWithPluginCache(registry: PluginRegistry, record: PluginRecord): boolean {
  return (
    !isPluginRecordActive(registry, record) && registryEpochs.get(registry)?.epoch === undefined
  );
}

export function listPluginCacheRetiringRegistries(cache: PluginCache): PluginRegistry[] {
  const registries = new Set<PluginRegistry>();
  for (const instance of cache.instances) {
    const owner = getPluginInstanceOwner(instance);
    if (owner?.registry && isRetiredWithPluginCache(owner.registry, owner.record)) {
      registries.add(owner.registry);
    }
  }
  return [...registries];
}

export function getPluginLoaderCacheState(cache = getPluginCache()) {
  const cached = registryLoads.get(cache);
  if (cached) {
    return cached;
  }
  const loads = new PluginLoaderCacheState<PluginRegistry>(128, (registry) => {
    let owners = loaderCaches.get(registry);
    if (!owners) {
      loaderCaches.set(registry, (owners = new Set()));
    }
    owners.add(loads);
    for (const record of registry.plugins) {
      const instance = getPluginInstance(record);
      if (instance) {
        retainPluginCacheInstance(instance, cache);
      }
    }
  });
  registryLoads.set(cache, loads);
  cache.retireRegistryLoads = async () => {
    loads.clearCachedRegistries();
    const registries = new Set<PluginRegistry>();
    for (const instance of cache.instances) {
      const owner = getPluginInstanceOwner(instance);
      if (!owner?.registry) {
        continue;
      }
      if (isPluginRecordActive(owner.registry, owner.record)) {
        releasePluginCacheInstance(instance, cache);
      } else if (isRetiredWithPluginCache(owner.registry, owner.record)) {
        instance.quiesce();
        registries.add(owner.registry);
      }
    }
    for (const registry of registries) {
      quiescePluginRegistry(registry);
    }
    if (registries.size === 0) {
      return { cleanupCount: 0, failures: [] };
    }
    const disposePluginRegistryInstances = await loadRegistryDisposer();
    const results = await Promise.allSettled(
      [...registries].map((registry) => disposePluginRegistryInstances(registry)),
    );
    return summarizePluginRetirementResults(results, "Plugin cached registry cleanup failed");
  };
  return loads;
}

export type PluginRegistryLifecycleEpoch = object;

export function markPluginRecordBorrowed(registry: PluginRegistry, record: PluginRecord): void {
  let records = borrowedRecords.get(registry);
  if (!records) {
    borrowedRecords.set(registry, (records = new WeakSet()));
  }
  records.add(record);
}

export function isPluginRecordBorrowed(registry: PluginRegistry, record: PluginRecord): boolean {
  return borrowedRecords.get(getPluginRegistryResourceOwner(registry))?.has(record) === true;
}

export function adoptPluginRegistryRecords(registryView: PluginRegistry | null | undefined): void {
  const registry = registryView && getPluginRegistryResourceOwner(registryView);
  if (!registry || retiredRegistries.has(registry)) {
    return;
  }
  for (const record of registry.plugins) {
    const owner = resolvePluginInstanceOwner(record, registry);
    if (!owner.revoked && !borrowedRecords.get(registry)?.has(record)) {
      owner.registry = registry;
    }
  }
}

function closePluginRegistryAdmissions(
  registries: Iterable<PluginRegistry>,
  revokeRecords: boolean,
  settledConsumers = false,
): void {
  const instances = new Set<NonNullable<ReturnType<typeof getPluginInstance>>>();
  const controllers: AbortController[] = [];
  for (const registryView of registries) {
    const registry = getPluginRegistryResourceOwner(registryView);
    const previous = registryEpochs.get(registry);
    retiredRegistries.add(registry);
    registryEpochs.delete(registry);
    if (previous?.controller) {
      controllers.push(previous.controller);
    }
    for (const record of registry.plugins) {
      const owner = resolvePluginInstanceOwner(record, registry);
      if (owner.registry === registry) {
        if (revokeRecords || !owner.instance) {
          owner.revoked = true;
        }
        if (owner.instance) {
          for (const entry of registry.decisionProviders) {
            if (!settledConsumers) {
              entry.host.cancelConsumer(record.id);
            }
            if (entry.pluginId === record.id) {
              entry.host.retire();
            }
          }
          instances.add(owner.instance);
        }
      }
    }
    for (const cache of loaderCaches.get(registry) ?? []) {
      cache.deleteValue(registry);
    }
    loaderCaches.delete(registry);
  }
  for (const instance of instances) {
    instance.quiesce();
  }
  for (const controller of controllers) {
    controller.abort();
  }
}

export function quiescePluginRegistry(registry: PluginRegistry | null | undefined): void {
  closePluginRegistryAdmissions(registry ? [registry] : [], false);
}

export function supersedePluginRegistry(registryView: PluginRegistry): void {
  const registry = getPluginRegistryResourceOwner(registryView);
  const previous = registryEpochs.get(registry);
  registryEpochs.delete(registry);
  for (const record of registry.plugins) {
    const owner = resolvePluginInstanceOwner(record, registry);
    if (owner.registry === registry) {
      owner.instance?.quiesce();
    }
  }
  for (const cache of loaderCaches.get(registry) ?? []) {
    cache.deleteValue(registry);
  }
  loaderCaches.delete(registry);
  previous?.controller?.abort();
}

export function markPluginRegistryRetired(
  registry: PluginRegistry | null | undefined,
  options?: { settledConsumers?: true },
): void {
  closePluginRegistryAdmissions(registry ? [registry] : [], true, options?.settledConsumers);
}

export function markPluginRegistriesRetired(registries: Iterable<PluginRegistry>): void {
  closePluginRegistryAdmissions(registries, true);
}

export function markPluginRegistryActive(registryView: PluginRegistry | null | undefined): void {
  if (!registryView) {
    return;
  }
  const registry = getPluginRegistryResourceOwner(registryView);
  const previous = registryEpochs.get(registry);
  activatedRegistries.add(registry);
  retiredRegistries.delete(registry);
  registryEpochs.set(registry, { epoch: Object.freeze({}), controller: new AbortController() });
  adoptPluginRegistryRecords(registry);
  previous?.controller?.abort();
}

export function capturePluginRegistryLifecycleEpoch(
  registryView: PluginRegistry,
): PluginRegistryLifecycleEpoch | undefined {
  const registry = getPluginRegistryResourceOwner(registryView);
  return retiredRegistries.has(registry) ? undefined : registryEpochs.get(registry)?.epoch;
}

export function capturePluginRegistryLifecycleSignal(
  registryView: PluginRegistry,
  epoch: PluginRegistryLifecycleEpoch | undefined,
  options?: { scopedRuntime?: boolean },
): AbortSignal | undefined {
  const registry = getPluginRegistryResourceOwner(registryView);
  let current = registryEpochs.get(registry);
  if (
    retiredRegistries.has(registry) ||
    (epoch === undefined && options?.scopedRuntime !== true) ||
    current?.epoch !== epoch
  ) {
    return undefined;
  }
  if (!current) {
    current = { epoch: undefined, controller: new AbortController() };
    registryEpochs.set(registry, current);
  }
  return current.controller?.signal;
}

export function isPluginRegistryLifecycleEpochActive(
  registryView: PluginRegistry,
  epoch: PluginRegistryLifecycleEpoch,
): boolean {
  const registry = getPluginRegistryResourceOwner(registryView);
  return !retiredRegistries.has(registry) && registryEpochs.get(registry)?.epoch === epoch;
}

export function getPluginRecordRegistry(
  registry: PluginRegistry,
  record: PluginRecord,
): PluginRegistry {
  return getPluginRegistryResourceOwner(
    pluginInstanceState.records.get(record)?.registry ?? registry,
  );
}

export function isPluginRecordActive(registry: PluginRegistry, record: PluginRecord): boolean {
  const owner = getPluginRecordRegistry(registry, record);
  return (
    !pluginInstanceState.records.get(record)?.revoked &&
    getPluginInstance(record)?.acceptingCalls !== false &&
    registryEpochs.get(owner)?.epoch !== undefined &&
    owner.plugins.includes(record) &&
    record.enabled &&
    record.status === "loaded"
  );
}

const isPluginRecordAdmitting = (r: PluginRecord) =>
  !r.enabled ||
  r.status !== "loaded" ||
  (!pluginInstanceState.records.get(r)?.revoked && getPluginInstance(r)?.acceptingCalls !== false);

export function isPluginRegistryRecordSetAdmitting(registryView: PluginRegistry): boolean {
  return getPluginRegistryResourceOwner(registryView).plugins.every(isPluginRecordAdmitting);
}

export function resolveReplacedBorrowedRegistry(registryView: PluginRegistry) {
  const owner = getPluginRegistryResourceOwner(registryView);
  // Hook getters run on every dispatch. Only a borrowing registry can outlive its lender.
  const borrowed = borrowedRecords.get(owner);
  if (!borrowed) {
    return null;
  }
  const published = getPluginRegistryGatewayOwner(registryView)?.current();
  if (!published || getPluginRegistryResourceOwner(published) === owner) {
    return null;
  }
  const isReady = (next: PluginRecord) =>
    next.enabled && next.status === "loaded" && isPluginRecordAdmitting(next);
  let replaced: Set<string> | undefined;
  for (const record of owner.plugins) {
    if (!borrowed.has(record) || !pluginHandsOverTurns(record) || isPluginRecordAdmitting(record)) {
      continue;
    }
    if (
      published.plugins.some((next) => next.id === record.id && next !== record && isReady(next))
    ) {
      (replaced ??= new Set()).add(record.id);
    }
  }
  return replaced ? { published, replaced } : null;
}

export function revokePluginRecord(registry: PluginRegistry, record: PluginRecord): void {
  resolvePluginInstanceOwner(record, registry).revoked = true;
}

export function isPluginRegistryPreparing(registryView: PluginRegistry): boolean {
  const registry = getPluginRegistryResourceOwner(registryView);
  const scope = preparation.getStore();
  return scope?.active === true && scope.registry === registry && !retiredRegistries.has(registry);
}

export function withPluginRegistryPreparationScope<T>(
  registryView: PluginRegistry,
  run: () => T,
): T {
  const registry = getPluginRegistryResourceOwner(registryView);
  if (retiredRegistries.has(registry)) {
    throw new Error("Cannot prepare a retired plugin registry");
  }
  const scope: { registry: PluginRegistry | undefined; active: boolean } = {
    registry,
    active: true,
  };
  return preparation.run(scope, () => {
    let pending = false;
    try {
      const result = run();
      if (isPromiseLike(result)) {
        pending = true;
        return Promise.resolve(result).finally(() => {
          scope.active = false;
          scope.registry = undefined;
        }) as T; // SAFETY: Preserves the callback's resolved value and async shape.
      }
      return result;
    } finally {
      if (!pending) {
        scope.active = false;
        scope.registry = undefined;
      }
    }
  });
}

export function isPluginRegistryActivated(registryView: PluginRegistry): boolean {
  return activatedRegistries.has(getPluginRegistryResourceOwner(registryView));
}

export function isPluginRegistryRetired(registryView: PluginRegistry): boolean {
  const registry = getPluginRegistryResourceOwner(registryView);
  return retiredRegistries.has(registry);
}

export function capturePluginToolInvocation(
  registry: PluginRegistry,
  pluginId: string,
  refuse: () => never,
) {
  const record = registry.plugins.find((candidate) => candidate.id === pluginId);
  const instance = record && getPluginInstance(record);
  const scoped = capturePluginLifecycleAuthority(registry, record, { scopedRuntime: true });
  const admitted =
    instance && capturePluginLifecycleAuthority(registry, record, { admittedRuntime: true });
  return <T>(run: () => T): T => {
    const invoke = (retained: boolean) =>
      scoped?.() || (retained && admitted?.()) ? run() : refuse();
    return instance ? instance.runToolCallback(registry, invoke) : invoke(false);
  };
}

export function capturePluginLifecycleAuthority(
  registryView: PluginRegistry,
  record?: PluginRecord,
  options?: { scopedRuntime?: boolean; registration?: boolean; admittedRuntime?: boolean },
): (() => boolean) | undefined {
  const registry = getPluginRegistryResourceOwner(registryView);
  if (record && borrowedRecords.get(registry)?.has(record)) {
    const owner = pluginInstanceState.records.get(record);
    if (!owner || owner.revoked) {
      return undefined;
    }
    const lent = capturePluginLifecycleAuthority(owner.registry, record, options);
    return lent && (() => !retiredRegistries.has(registry) && lent());
  }
  if (record) {
    const owner = resolvePluginInstanceOwner(record, registry);
    const usable = () => {
      const registration = options?.registration
        ? getPluginRegistryState()?.registrationContext
        : undefined;
      return (
        !owner.revoked &&
        record.enabled &&
        record.status === "loaded" &&
        ((options?.admittedRuntime === true &&
          owner.registry.plugins.includes(record) &&
          owner.instance?.hasActiveCall === true) ||
          isPluginRecordActive(registry, record) ||
          (isPluginRegistryPreparing(registry) && registry.plugins.includes(record)) ||
          (registration?.registry === registry &&
            registration.pluginId === record.id &&
            registration.instance === owner.instance &&
            owner.instance?.hasActiveCall === true) ||
          (options?.scopedRuntime === true &&
            registryEpochs.get(owner.registry)?.epoch === undefined &&
            !retiredRegistries.has(owner.registry) &&
            owner.registry.plugins.includes(record)))
      );
    };
    return owner.registry === registry && usable() ? usable : undefined;
  }
  const epoch = registryEpochs.get(registry)?.epoch;
  if ((!epoch && !options?.scopedRuntime) || retiredRegistries.has(registry)) {
    return undefined;
  }
  return () => registryEpochs.get(registry)?.epoch === epoch && !retiredRegistries.has(registry);
}
