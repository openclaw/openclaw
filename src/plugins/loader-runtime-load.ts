import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate as nextTurn } from "node:timers/promises";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import { createExternalAuthRuntime } from "../agents/auth-profiles/external-auth.js";
import { resolveAuthProfileOrder } from "../agents/auth-profiles/order.js";
import { listProfilesForProvider } from "../agents/auth-profiles/profile-list.js";
import { createAuthProfileStoreRuntime } from "../agents/auth-profiles/store.js";
import { resolveModelRuntimePolicy } from "../agents/model-runtime-policy.js";
import { resolveDefaultModelForAgent } from "../agents/model-selection-config.js";
import { resolveAllowedModelRefCore } from "../agents/model-selection-resolve.js";
import { resolveProviderIdForAuth } from "../agents/provider-auth-aliases.js";
import {
  createProviderHttpError,
  readProviderJsonResponse,
  readProviderTextResponse,
} from "../agents/provider-http-errors.js";
import { resolveProviderRequestHeaders } from "../agents/provider-request-config.js";
import { warn } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { fetchWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { redactSensitiveText } from "../logging/redact.js";
import { createDebugProxyWebSocketAgent, resolveDebugProxySettings } from "../proxy-capture/env.js";
import { captureWsEvent, captureWsEventAsync } from "../proxy-capture/runtime.js";
import { createRealtimeTranscriptionWebSocketSession } from "../realtime-transcription/websocket-session.js";
import { createDeferredCore, type Deferred } from "../shared/deferred.js";
import { createLazyRuntimeMethod, createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import { resolveCompatibleRuntimePluginRegistry } from "./active-runtime-registry.js";
import type { PluginCapabilityCatalogHostContext } from "./capability-catalog-context.types.js";
import { withPluginMetadataSnapshotScope } from "./current-plugin-metadata-snapshot.js";
import { isCachedPluginRegistryLoad, isPluginRegistryLoadInFlight } from "./loader-cache.js";
import {
  type PluginLoadCacheContext,
  resolvePluginLoadCacheContext,
} from "./loader-load-context.js";
import {
  bindBorrowedCachedRegistryView,
  loadOpenClawPluginsSteps,
  type InternalPluginLoadOverrides,
  type NativePluginLoadBindings,
} from "./loader-runtime-core.js";
import { maybeThrowOnPluginLoadError } from "./loader-shared.js";
import type { PluginLoadOptions } from "./loader-types.js";
import {
  createPluginCache,
  getPluginCache,
  releasePluginCacheInstance,
  retainPluginCache,
  retirePluginCache,
  withPluginCache,
} from "./plugin-cache.js";
import { getPluginInstance, getPluginInstanceOwner } from "./plugin-instance-scope.js";
import { inheritPluginNativeAdmissions } from "./plugin-native-admission-state.js";
import { createProviderAuthAvailability } from "./provider-auth-availability-core.js";
import { createProviderExternalAuthResolver } from "./provider-external-auth-core.js";
import { createProviderHookRuntime } from "./provider-hook-runtime-core.js";
import { createProviderRegistryResolver } from "./providers.runtime-core.js";
import { PluginRegistryInspectionResources } from "./registry-inspection-resources.js";
import { getPluginLoaderCacheState } from "./registry-lifecycle.js";
import type { PluginRegistry } from "./registry-types.js";
import { PluginRuntimeCloseRetainedError } from "./runtime-close-error.js";
import type { PluginRuntime } from "./runtime/types.js";

const loadModelAuthRuntime = createLazyRuntimeModule(
  () => import("./runtime/runtime-model-auth.runtime.js"),
);

export function resolveRuntimePluginRegistry(
  options?: PluginLoadOptions,
): PluginRegistry | undefined {
  const activeRegistry = resolveCompatibleRuntimePluginRegistry(options);
  if (activeRegistry) {
    return activeRegistry;
  }
  return isPluginRegistryLoadInFlight(options)
    ? undefined
    : loadOpenClawPlugins({ ...options, activate: false });
}
const providerRegistry = Object.freeze(
  createProviderRegistryResolver({
    loadOpenClawPlugins,
    acquirePluginRegistryForInspection,
    resolveRuntimePluginRegistry,
    isPluginRegistryLoadInFlight,
  }),
);
const providerHooks = Object.freeze(createProviderHookRuntime(providerRegistry));
const externalProfiles = Object.freeze(createProviderExternalAuthResolver(providerHooks));
const externalAuth = Object.freeze(
  createExternalAuthRuntime(
    externalProfiles.resolveExternalAuthProfilesWithPlugins,
    externalProfiles.withPreparedExternalAuthProfiles,
  ),
);
const authStore = Object.freeze(createAuthProfileStoreRuntime(externalAuth));
const authAvailability = Object.freeze(
  createProviderAuthAvailability(authStore, providerHooks.resolveProviderRuntimePlugin),
);
let modelAuth: NativePluginLoadBindings["modelAuth"] | undefined;
let modelConfig: NativePluginLoadBindings["modelConfig"] | undefined;
let capabilityCatalogContext: NativePluginLoadBindings["capabilityCatalogContext"] | undefined;
const loaderBindings: NativePluginLoadBindings = {
  get modelAuth() {
    if (!modelAuth) {
      const getApiKeyForModel = createLazyRuntimeMethod(
        loadModelAuthRuntime,
        (runtime) => runtime.getApiKeyForModel,
      );
      const getRuntimeAuthForModel = createLazyRuntimeMethod(
        loadModelAuthRuntime,
        (runtime) => runtime.getRuntimeAuthForModelCore,
      );
      const resolveApiKeyForProvider = createLazyRuntimeMethod(
        loadModelAuthRuntime,
        (runtime) => runtime.resolveProviderRuntimeApiKey,
      );
      modelAuth = {
        resolveProviderIdForAuth,
        ensureAuthProfileStore: authStore.ensureAuthProfileStore,
        ensureAuthProfileStoreAsync: authStore.ensureAuthProfileStoreAsync,
        resolveAuthProfileOrder,
        listProfilesForProvider,
        isProviderApiKeyConfigured: authAvailability.isProviderApiKeyConfigured,
        isProviderApiKeyConfiguredAsync: authAvailability.isProviderApiKeyConfiguredAsync,
        getApiKeyForModel: (params) =>
          getApiKeyForModel({
            model: params.model,
            cfg: params.cfg,
            workspaceDir: params.workspaceDir,
          }),
        getRuntimeAuthForModel: (params) =>
          getRuntimeAuthForModel({
            model: params.model,
            cfg: params.cfg,
            workspaceDir: params.workspaceDir,
          }),
        resolveApiKeyForProvider: (params) =>
          resolveApiKeyForProvider({
            provider: params.provider,
            cfg: params.cfg,
            workspaceDir: params.workspaceDir,
          }),
      };
    }
    return modelAuth;
  },
  get modelConfig() {
    return (modelConfig ??= {
      resolveDefaultModelForAgent,
      resolveAllowedModelRef: resolveAllowedModelRefCore,
      resolveModelRuntimePolicy,
    });
  },
  get capabilityCatalogContext() {
    return (capabilityCatalogContext ??= Object.freeze({
      isProviderApiKeyConfigured: authAvailability.isProviderApiKeyConfigured,
      isProviderApiKeyConfiguredAsync: authAvailability.isProviderApiKeyConfiguredAsync,
      isProviderAuthProfileConfigured: authAvailability.isProviderAuthProfileConfigured,
      isProviderAuthProfileConfiguredAsync: authAvailability.isProviderAuthProfileConfiguredAsync,
      resolveAgentDir,
      createRealtimeTranscriptionWebSocketSession,
      resolveProviderRequestHeaders,
      resolveProviderAuthProfileApiKey: authAvailability.resolveProviderAuthProfileApiKey,
      resolveApiKeyForProvider: async (
        params: Parameters<PluginCapabilityCatalogHostContext["resolveApiKeyForProvider"]>[0],
      ) =>
        (await import("./runtime/runtime-model-auth.runtime.js")).resolveProviderRuntimeApiKey(
          params,
        ),
      captureWsEvent,
      captureWsEventAsync,
      createDebugProxyWebSocketAgent,
      resolveDebugProxySettings,
      fetchWithSsrFGuard,
      createProviderHttpError,
      readProviderJsonResponse,
      readProviderTextResponse,
      formatErrorMessage,
      warn,
      redactSensitiveText,
    }));
  },
};

export const nativePluginBindings = Object.freeze({
  providerRegistry,
  providerHooks,
  externalProfiles,
  externalAuth,
  authStore,
  authAvailability,
});

export function resolvePluginCapabilityCatalogContext() {
  return loaderBindings.capabilityCatalogContext;
}

type LoadSteps = ReturnType<typeof loadOpenClawPluginsSteps>;

function runPluginLoadStepsSync(steps: LoadSteps): PluginRegistry {
  let step = steps.next();
  while (!step.done) {
    step = steps.next();
  }
  return step.value;
}

export function loadOpenClawPlugins(options: PluginLoadOptions = {}): PluginRegistry {
  let preparedContext: PluginLoadCacheContext | undefined;
  if (options.toolDiscovery && canShareAsyncPluginLoad(options)) {
    const pending = pendingCachedLoads.get(getPluginLoaderCacheState());
    if (pending?.size) {
      preparedContext = resolvePluginLoadCacheContext(options);
      const finish = pending.get(preparedContext.cacheKey)?.toolLoad?.finish;
      if (finish) {
        const registry = finish();
        maybeThrowOnPluginLoadError(registry, options.throwOnLoadError);
        return bindBorrowedCachedRegistryView(registry, options, preparedContext);
      }
    }
  }
  return runPluginLoadStepsSync(
    loadOpenClawPluginsSteps(options, loaderBindings, { preparedContext }),
  );
}

type SuspendedToolLoad = {
  registration?: Deferred<PluginRegistry>;
  stopJoining: () => void;
  finish?: () => PluginRegistry;
  result?: PromiseSettledResult<PluginRegistry>;
  release?: () => void;
};
type PendingCachedLoad = {
  promise: Promise<PluginRegistry>;
  strict: boolean;
  toolLoad?: SuspendedToolLoad;
};
const pendingCachedLoads = new WeakMap<object, Map<string, PendingCachedLoad>>();

function canShareAsyncPluginLoad(options: PluginLoadOptions): boolean {
  return options.activate === false && isCachedPluginRegistryLoad(options);
}

export function isAsyncPluginRegistryLoadBlocked(options: PluginLoadOptions): boolean {
  const { cacheState, cacheKey } = resolvePluginLoadCacheContext(options);
  return (
    cacheState.isLoadInFlight(cacheKey) &&
    !(canShareAsyncPluginLoad(options) && pendingCachedLoads.get(cacheState)?.has(cacheKey))
  );
}

export async function loadOpenClawPluginsAsync(
  options: PluginLoadOptions = {},
  retainCachedRegistry?: (registry: PluginRegistry) => void,
): Promise<PluginRegistry> {
  if (!canShareAsyncPluginLoad(options)) {
    return runPluginLoadStepsAsync(loadOpenClawPluginsSteps(options, loaderBindings));
  }
  const cacheContext = resolvePluginLoadCacheContext(options);
  let preparedContext: PluginLoadCacheContext | undefined = cacheContext;
  const { cacheState, cacheKey, onlyPluginIds } = cacheContext;
  let pending = pendingCachedLoads.get(cacheState);
  if (!pending) {
    pending = new Map();
    pendingCachedLoads.set(cacheState, pending);
  }
  const strict = options.throwOnLoadError === true;
  for (let joined = pending.get(cacheKey); joined; joined = pending.get(cacheKey)) {
    if (!joined.strict) {
      const { toolLoad } = joined;
      if (toolLoad && !toolLoad.registration) {
        // A synchronous caller can finish registration before the discarded worker settles.
        // Without that handoff, joiners share the original load's outcome.
        const registration = createDeferredCore<PluginRegistry>();
        toolLoad.registration = registration;
        void joined.promise.then(registration.resolve, registration.reject);
      }
      const registry = await (toolLoad?.registration?.promise ?? joined.promise);
      maybeThrowOnPluginLoadError(registry, options.throwOnLoadError);
      return bindBorrowedCachedRegistryView(registry, options, cacheContext);
    }
    if (strict) {
      return bindBorrowedCachedRegistryView(await joined.promise, options, cacheContext);
    }
    try {
      return bindBorrowedCachedRegistryView(await joined.promise, options, cacheContext);
    } catch {
      preparedContext = undefined;
      if (pending.get(cacheKey) === joined) {
        pending.delete(cacheKey);
      }
    }
  }
  const steps = loadOpenClawPluginsSteps(options, loaderBindings, { preparedContext });
  const first = steps.next();
  if (first.done && onlyPluginIds?.length !== 0) {
    retainCachedRegistry?.(first.value);
    return first.value;
  }
  const stopJoining = () => {
    if (pending.get(cacheKey) === entry) {
      pending.delete(cacheKey);
    }
  };
  const toolLoad: SuspendedToolLoad | undefined =
    options.toolDiscovery && !strict ? { stopJoining } : undefined;
  const entry = { promise: runPluginLoadStepsAsync(steps, first, toolLoad), strict, toolLoad };
  pending.set(cacheKey, entry);
  try {
    return await entry.promise;
  } finally {
    toolLoad?.release?.();
    stopJoining();
  }
}

async function runPluginLoadStepsAsync(
  steps: LoadSteps,
  first = steps.next(),
  toolLoad?: SuspendedToolLoad,
): Promise<PluginRegistry> {
  // Only a suspended tool discovery can be completed by a synchronous caller.
  // Keep the initiating context and remove the handoff during registration so
  // a recursive load still trips the loader's reentry guard.
  const finish =
    toolLoad &&
    AsyncLocalStorage.bind(() => {
      toolLoad.finish = undefined;
      // A synchronous result can outlive the caller that started preparation.
      // Keep late worker results owned until the async driver has joined them.
      toolLoad.release = retainPluginCache(getPluginCache());
      try {
        const value = runPluginLoadStepsSync(steps);
        toolLoad.result = { status: "fulfilled", value };
        toolLoad.registration?.resolve(value);
        return value;
      } catch (reason) {
        toolLoad.result = { status: "rejected", reason };
        toolLoad.registration?.reject(reason);
        throw reason;
      } finally {
        // Later callers must check the cache again. Only the original load
        // still owns the worker and any error from disposing its unused result.
        toolLoad.stopJoining();
      }
    });
  let step = first;
  while (!step.done) {
    if (toolLoad) {
      toolLoad.finish = finish;
    }
    await nextTurn();
    try {
      if (!toolLoad?.result) {
        await step.value?.();
      }
    } catch (error) {
      if (toolLoad) {
        toolLoad.finish = undefined;
        if (toolLoad.result?.status === "rejected") {
          throw new AggregateError(
            [toolLoad.result.reason, error],
            "Plugin load and preparation failed",
            { cause: error },
          );
        }
        if (toolLoad.result) {
          throw error;
        }
      }
      step = steps.throw(error);
      continue;
    }
    if (toolLoad) {
      toolLoad.finish = undefined;
      if (toolLoad.result) {
        if (toolLoad.result.status === "rejected") {
          throw toolLoad.result.reason;
        }
        return toolLoad.result.value;
      }
    }
    step = steps.next();
  }
  return step.value;
}

export async function loadAndActivateRootPluginRegistry(
  options: PluginLoadOptions = {},
): Promise<PluginRegistry> {
  const cleanup: Promise<void>[] = [];
  try {
    return await runPluginLoadStepsAsync(
      loadOpenClawPluginsSteps({ ...options, activate: true }, loaderBindings, {
        trackActivationCleanup: (completion) => cleanup.push(completion),
      }),
    );
  } finally {
    await Promise.allSettled(cleanup);
  }
}

export async function acquirePluginRegistryForInspection(
  options: Omit<PluginLoadOptions, "activate" | "cache"> = {},
): Promise<{ registry: PluginRegistry; release: () => Promise<void> }> {
  return acquireRegistryResources(
    (resources) =>
      runPluginLoadStepsAsync(
        loadOpenClawPluginsSteps({ ...options, activate: false, cache: false }, loaderBindings, {
          inspectionResources: resources,
        }),
      ),
    options,
  );
}

async function acquireRegistryResources(
  load: (resources: PluginRegistryInspectionResources) => PluginRegistry | Promise<PluginRegistry>,
  options: Pick<PluginLoadOptions, "metadataSnapshot" | "env">,
): Promise<{ registry: PluginRegistry; release: () => Promise<void> }> {
  const cache = createPluginCache();
  const resources = new PluginRegistryInspectionResources(async (registry, rollbackInstances) => {
    const instances = new Set(cache.instances);
    for (const record of registry?.plugins ?? []) {
      const instance = getPluginInstance(record);
      if (instance && instance.owner?.registry === registry) {
        instances.add(instance);
      }
    }
    const results = await Promise.allSettled(
      [...instances]
        .filter((instance) => {
          const owner = getPluginInstanceOwner(instance);
          return !owner || owner.registry === registry;
        })
        .map(async (instance) => {
          const result = await instance.dispose(undefined, { waitForSettlement: true });
          return rollbackInstances.has(instance) ? { errors: [] } : result;
        }),
    );
    const failures: unknown[] = results.flatMap((result) =>
      result.status === "rejected"
        ? [new PluginRuntimeCloseRetainedError(result.reason)]
        : result.value.errors,
    );
    for (const instance of instances) {
      releasePluginCacheInstance(instance, cache);
    }
    try {
      const retired = await retirePluginCache(cache, undefined, { waitForSettlement: true });
      failures.push(...retired.failures.map((failure) => failure.error));
    } catch (reason) {
      failures.push(new PluginRuntimeCloseRetainedError(reason));
    }
    if (failures.length) {
      throw new AggregateError(failures, "Plugin inspection instances failed to retire");
    }
  });
  try {
    inheritPluginNativeAdmissions(getPluginCache(), cache);
    const loadRegistry = () => load(resources);
    const registry = await (options.metadataSnapshot
      ? withPluginMetadataSnapshotScope(options.metadataSnapshot, loadRegistry, {
          cache,
          env: options.env,
        })
      : withPluginCache(cache, loadRegistry));
    return { registry, release: resources.release.bind(resources) };
  } catch (error) {
    try {
      await resources.release();
    } catch (disposalError) {
      throw new AggregateError(
        [error, disposalError],
        "Plugin inspection failed and its resources could not be disposed",
        { cause: disposalError },
      );
    }
    throw error;
  }
}

type ScopedRuntimeOverrides = Omit<InternalPluginLoadOverrides, "runtime"> & {
  runtime: Pick<PluginRuntime, "config"> &
    Partial<Pick<PluginRuntime, "modelAuth" | "modelConfig">>;
};

export function loadOpenClawPluginsWithInternalOverrides(
  options: PluginLoadOptions & { cache: false },
  overrides: ScopedRuntimeOverrides,
): PluginRegistry {
  return runPluginLoadStepsSync(loadRegistryWithInternalOverridesSteps(options, overrides));
}

export function acquirePluginRegistryWithInternalOverrides(
  options: PluginLoadOptions & { cache: false; activate: false },
  overrides: ScopedRuntimeOverrides,
): Promise<{ registry: PluginRegistry; release: () => Promise<void> }> {
  return acquireRegistryResources(
    (resources) =>
      runPluginLoadStepsAsync(
        loadRegistryWithInternalOverridesSteps(options, overrides, resources),
      ),
    options,
  );
}

function loadRegistryWithInternalOverridesSteps(
  options: PluginLoadOptions & { cache: false },
  overrides: ScopedRuntimeOverrides,
  resources?: PluginRegistryInspectionResources,
): ReturnType<typeof loadOpenClawPluginsSteps> {
  const runtimeModelAuth = overrides.runtime.modelAuth ??
    options.runtimeOptions?.modelAuth ?? { ...loaderBindings.modelAuth };
  const runtimeModelConfig = overrides.runtime.modelConfig ??
    options.runtimeOptions?.modelConfig ?? { ...loaderBindings.modelConfig };
  const runtime = {
    config: overrides.runtime.config,
    get modelAuth() {
      return runtimeModelAuth;
    },
    get modelConfig() {
      return runtimeModelConfig;
    },
  };
  const runtimeDescriptors = Object.getOwnPropertyDescriptors(overrides.runtime);
  delete runtimeDescriptors.modelAuth;
  delete runtimeDescriptors.modelConfig;
  Object.defineProperties(runtime, runtimeDescriptors);
  return loadOpenClawPluginsSteps(options, loaderBindings, {
    overrides: { ...overrides, runtime },
    inspectionResources: resources,
  });
}

export function resolveNativePluginModelAuth(): PluginRuntime["modelAuth"] {
  return { ...loaderBindings.modelAuth };
}
export function resolveNativePluginModelConfig(): PluginRuntime["modelConfig"] {
  return { ...loaderBindings.modelConfig };
}
