import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { onAgentExecAuditEvent } from "../infra/agent-event-routing.js";
import { onAgentEvent, type AgentEventPayload } from "../infra/agent-events.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  AsyncWorkScope,
  isAsyncWorkScopeActiveHere,
  trackAsyncWork,
} from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import {
  drainGlobalSingletonLifecycleState,
  resolveGlobalSingleton,
} from "../shared/global-singleton.js";
import { createLazyRuntimeModule } from "../shared/lazy-runtime.js";
import {
  isPluginCommandExecutionActiveHere,
  waitForPluginCommandExecutions,
} from "./command-execution-lock.js";
import type {
  PluginHostCleanupResult,
  PluginHostRegistryRetirement,
  PluginHostRetirementOptions,
} from "./host-hook-cleanup.types.js";
import {
  clearPluginHostRuntimeState,
  dispatchPluginAgentEventSubscriptions,
  preparePluginRunContextCleanup,
  publishPluginSessionSchedulerJobs,
} from "./host-hook-runtime.js";
import { notifyPluginHttpRoutesChanged } from "./http-route-owner.js";
import { pluginInstanceInvocation } from "./plugin-instance-invocation.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import { clearPluginMetadataLifecycleCaches } from "./plugin-metadata-lifecycle.js";
import { settlePreparedMessageToolCatalog } from "./prepared-message-tool-catalog.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import {
  adoptPluginRegistryRecords,
  bindPluginRegistryGatewayOwner,
  getPluginRegistryResourceOwner,
  markPluginRegistryActive,
  markPluginRegistryRetired,
  preparePluginRegistryCacheShutdown,
  quiescePluginRegistry,
  supersedePluginRegistry,
} from "./registry-lifecycle.js";
import type { PluginRegistry, PluginRegistryGatewayOwner } from "./registry-types.js";
import { getActivePluginChannelRegistrySnapshotFromState } from "./runtime-channel-state.js";
import { PluginRuntimeCloseRetainedError } from "./runtime-close-error.js";
import { PLUGIN_REGISTRY_STATE, type RegistryState } from "./runtime-state.js";
import { getPluginRegistryForContext } from "./runtime/gateway-request-scope.js";
export { getPluginRegistryForContext } from "./runtime/gateway-request-scope.js";

const log = createSubsystemLogger("plugins/runtime");
const retirements = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginRegistryRetirements"),
  () => new WeakMap<PluginRegistry, PluginHostRegistryRetirement>(),
);
type PluginRegistrySnapshot = ReturnType<typeof captureActivePluginRegistrySnapshot>;
type RegistryOwnerClose = {
  preparation: Promise<readonly unknown[]>;
  promise?: Promise<{
    memoryErrors: readonly unknown[];
    pluginFailures: PluginHostCleanupResult["failures"];
  }>;
  failure?: PluginRuntimeCloseRetainedError;
};
type RegistryOwner = {
  activeRegistry: PluginRegistry;
  closing?: RegistryOwnerClose;
};
const registryOwner = resolveGlobalSingleton<{ current?: RegistryOwner }>(
  Symbol.for("openclaw.pluginRegistryOwner"),
  () => ({}),
);
const loadMemoryRuntime = createLazyRuntimeModule(() => import("./memory-runtime.js"));

const state = resolveGlobalSingleton<RegistryState>(PLUGIN_REGISTRY_STATE, () => ({
  activeRegistry: null,
  activeVersion: 0,
  key: null,
  workspaceDir: null,
  runtimeSubagentMode: "default",
  importedPluginIds: new Set<string>(),
}));

const registryVersions = (state.registryVersions ??= new WeakMap());

function registryHasPluginHostCleanupWork(registry: PluginRegistry): boolean {
  return (
    registry.plugins.some((plugin) => plugin.status === "loaded" || plugin.status === "error") ||
    registry.sessionExtensions.length > 0 ||
    registry.runtimeLifecycles.length > 0 ||
    registry.agentEventSubscriptions.length > 0 ||
    registry.sessionSchedulerJobs.length > 0
  );
}

function isRegistryLive(registry: PluginRegistry): boolean {
  return state.activeRegistry === registry || registryOwner.current?.activeRegistry === registry;
}

const loadPluginHostCleanupRuntime = createLazyRuntimeModule(
  () => import("./host-hook-cleanup.js"),
);

function completedPluginRegistryRetirement(
  result: PluginHostCleanupResult,
): PluginHostRegistryRetirement {
  return async () => ({ ...result, failures: [...result.failures] });
}

export function disposePluginRegistryInstances(
  registryView: PluginRegistry,
  retained?: PluginRegistry | (() => PluginRegistry | null),
  options?: {
    cleanupPersistentState?: boolean;
    beforeDispose?: () => Promise<void>;
    cfg?: OpenClawConfig;
    runContextCleanup?: ReturnType<typeof preparePluginRunContextCleanup>;
    superseded?: true;
  },
): Promise<PluginHostCleanupResult> {
  const registry = getPluginRegistryResourceOwner(registryView);
  let wait = retirements.get(registry);
  if (!wait) {
    const cfg = options?.cfg ?? getRuntimeConfigSnapshot() ?? undefined;
    const runContextCleanup = options?.runContextCleanup ?? preparePluginRunContextCleanup();
    const holders = options?.superseded
      ? registry.plugins.flatMap((record) => {
          const instance = getPluginInstance(record);
          return instance?.owner?.registry === registry ? [instance] : [];
        })
      : [];
    const initialize = () =>
      Promise.resolve()
        .then(() => waitForPluginCommandExecutions(registry))
        .then(() =>
          Promise.all(
            holders.map((instance) => instance.waitForAdmittedWork(instance.lifecycle.signal)),
          ),
        )
        .then(() => options?.beforeDispose?.())
        .then(loadPluginHostCleanupRuntime)
        .then(({ createPluginHostRegistryRetirement }) => {
          if (retirements.get(registry) !== wait) {
            return undefined;
          }
          if (options?.cleanupPersistentState && isRegistryLive(registry)) {
            retirements.delete(registry);
            return undefined;
          }
          markPluginRegistryRetired(
            registry,
            options?.superseded ? { settledConsumers: true } : undefined,
          );
          return createPluginHostRegistryRetirement({
            cfg,
            previousRegistry: registry,
            nextRegistry: typeof retained === "function" ? retained() : retained,
            skipPersistentSessionState: options?.cleanupPersistentState !== true,
            shouldCleanup: options?.cleanupPersistentState
              ? () => !isRegistryLive(registry)
              : undefined,
          });
        });
    const initialized = trackAsyncWork(() => runContextCleanup(initialize));
    wait = async (observation) => {
      if (observation?.deferConsumers) {
        const deferredPluginIds = holders
          .filter((instance) => instance.admittedWorkCount > 0)
          .map((instance) => instance.pluginId);
        if (deferredPluginIds.length > 0) {
          return { cleanupCount: 0, failures: [], deferredPluginIds };
        }
      }
      return (await (await initialized)?.(observation)) ?? { cleanupCount: 0, failures: [] };
    };
    retirements.set(registry, wait);
    if (options?.superseded) {
      supersedePluginRegistry(registry);
    } else {
      quiescePluginRegistry(registry);
    }
    void pluginInstanceInvocation
      .exit(wait)
      .then((result) => {
        if (retirements.get(registry) === wait) {
          retirements.set(registry, completedPluginRegistryRetirement(result));
        }
      })
      .catch((error: unknown) => log.warn(`plugin host registry cleanup failed: ${String(error)}`));
  }
  return wait();
}

function preparePluginRegistryRetirement(
  registry: PluginRegistry | null,
  retained: () => PluginRegistry | null = () => state.activeRegistry,
  cleanupPersistentState = true,
  beforeDispose?: () => Promise<void>,
) {
  if (!registry) {
    return undefined;
  }
  const work = new AsyncWorkScope();
  const completion = createDeferredCore();
  const pending = (state.retiredRegistryCleanups ??= new Map());
  pending.set(completion.promise, { registry, work });
  void completion.promise.catch(() => {});
  const release = () => {
    pending.delete(completion.promise);
    completion.resolve();
  };
  const cleanup = async () => {
    try {
      await work.track(async () => {
        if (beforeDispose || registryHasPluginHostCleanupWork(registry)) {
          await disposePluginRegistryInstances(registry, retained, {
            cleanupPersistentState,
            ...(beforeDispose ? { beforeDispose, superseded: true } : {}),
          });
        } else {
          await waitForPluginCommandExecutions(registry);
          if (!isRegistryLive(registry)) {
            markPluginRegistryRetired(registry);
          }
        }
      });
    } finally {
      await work.drain();
    }
  };
  return {
    release,
    retireIfUnused() {
      if (isRegistryLive(registry)) {
        release();
        return;
      }
      if (!beforeDispose) {
        quiescePluginRegistry(registry);
      }
      void cleanup().then(release, (error: unknown) => {
        log.warn(`plugin host registry cleanup failed: ${String(error)}`);
        completion.reject(new PluginRuntimeCloseRetainedError(error));
      });
    },
  };
}

function retirePluginRegistryIfUnused(
  registry: PluginRegistry | null,
  retained: () => PluginRegistry | null = () => state.activeRegistry,
  beforeDispose?: () => Promise<void>,
): void {
  preparePluginRegistryRetirement(registry, retained, true, beforeDispose)?.retireIfUnused();
}

export async function waitForPluginRegistryRetirement(
  registry: PluginRegistry,
  options?: PluginHostRetirementOptions,
): Promise<PluginHostCleanupResult> {
  return (
    (await retirements.get(getPluginRegistryResourceOwner(registry))?.(options)) ?? {
      cleanupCount: 0,
      failures: [],
    }
  );
}

function syncPluginAgentEventBridge(): void {
  state.agentEventBridgeUnsubscribe?.();
  state.agentEventBridgeUnsubscribe = undefined;
  const registry = state.activeRegistry;
  if (!registry) {
    return;
  }
  const version = state.activeVersion;
  const isLive = () => state.activeRegistry === registry && state.activeVersion === version;
  const deliver = (event: AgentEventPayload) => {
    if (isLive()) {
      runInDetachedAsyncContext(() =>
        dispatchPluginAgentEventSubscriptions({ registry, event, isLive }),
      );
    }
  };
  const unsubscribeEvents = onAgentEvent(deliver);
  const unsubscribeExecAudit = onAgentExecAuditEvent(deliver);
  state.agentEventBridgeUnsubscribe = () => {
    unsubscribeEvents();
    unsubscribeExecAudit();
  };
}

export function recordImportedPluginId(pluginId: string): void {
  state.importedPluginIds.add(pluginId);
}

export function setActivePluginRegistry(
  registry: PluginRegistry,
  cacheKey?: string,
  runtimeSubagentMode: "default" | "explicit" | "gateway-bindable" = "default",
  workspaceDir?: string,
) {
  installActivePluginRegistry({
    activeRegistry: registry,
    key: cacheKey ?? null,
    runtimeSubagentMode,
    workspaceDir: workspaceDir ?? null,
  });
}

export function stageActivePluginRegistry(
  registry: PluginRegistry,
  cacheKey: string | null,
  runtimeSubagentMode: RegistryState["runtimeSubagentMode"],
  workspaceDir?: string,
): number {
  return installActivePluginRegistry({
    activeRegistry: registry,
    key: cacheKey,
    runtimeSubagentMode,
    workspaceDir: workspaceDir ?? null,
    retirePrevious: false,
  });
}

export function commitStagedPluginRegistry(
  previousRegistry: PluginRegistry | null,
  registry: PluginRegistry,
): void {
  if (state.activeRegistry === registry) {
    retirePluginRegistryIfUnused(previousRegistry);
  }
}

export function captureActivePluginRegistrySnapshot() {
  return {
    activeRegistry: state.activeRegistry,
    key: state.key,
    runtimeSubagentMode: state.runtimeSubagentMode,
    workspaceDir: state.workspaceDir,
  };
}

export function restoreActivePluginRegistrySnapshot(snapshot: PluginRegistrySnapshot): void {
  installActivePluginRegistry(snapshot);
}

export function rollbackStagedPluginRegistry(
  snapshot: PluginRegistrySnapshot,
  retainedRegistry = snapshot.activeRegistry,
): number {
  const candidate = state.activeRegistry;
  const retirement =
    candidate !== snapshot.activeRegistry
      ? preparePluginRegistryRetirement(candidate, () => retainedRegistry, false)
      : undefined;
  try {
    const installedVersion = installActivePluginRegistry({
      ...snapshot,
      activateRegistry: false,
      retirePrevious: false,
    });
    adoptPluginRegistryRecords(retainedRegistry);
    return installedVersion;
  } finally {
    retirement?.retireIfUnused();
  }
}

function installActivePluginRegistry(
  params: PluginRegistrySnapshot & {
    retirePrevious?: boolean;
    activateRegistry?: boolean;
  },
): number {
  const previousSnapshot = captureActivePluginRegistrySnapshot();
  const registry = params.activeRegistry;
  const retirement =
    previousSnapshot.activeRegistry !== registry
      ? preparePluginRegistryRetirement(previousSnapshot.activeRegistry)
      : undefined;
  state.activeRegistry = registry;
  const installedVersion = ++state.activeVersion;
  if (registry) {
    registryVersions.set(registry, installedVersion);
  }
  state.key = params.key;
  state.workspaceDir = params.workspaceDir;
  state.runtimeSubagentMode = params.runtimeSubagentMode;
  if (registry && previousSnapshot.activeRegistry !== registry) {
    retirements.delete(registry);
  }
  try {
    if (params.activateRegistry !== false) {
      markPluginRegistryActive(registry);
    } else {
      adoptPluginRegistryRecords(registry);
    }
    if (registry) {
      publishPluginSessionSchedulerJobs(registry);
      settlePreparedMessageToolCatalog(registry, installedVersion);
    } else {
      settlePreparedMessageToolCatalog();
    }
    syncPluginAgentEventBridge();
    notifyPluginHttpRoutesChanged();
  } catch (error) {
    if (params.retirePrevious === false) {
      rollbackStagedPluginRegistry(previousSnapshot);
    }
    throw error;
  } finally {
    if (params.retirePrevious === false) {
      retirement?.release();
    } else {
      retirement?.retireIfUnused();
    }
  }
  return installedVersion;
}

export function createPluginRegistryOwner(registry: PluginRegistry, workspaceDir?: string) {
  void workspaceDir;
  const owner: RegistryOwner = { activeRegistry: registry };
  registryOwner.current = owner;
  const gatewayOwner: PluginRegistryGatewayOwner = {
    currentForDelivery: () => (registryOwner.current === owner ? owner.activeRegistry : undefined),
    current: () =>
      registryOwner.current === owner && !owner.closing ? owner.activeRegistry : undefined,
  };
  bindPluginRegistryGatewayOwner(registry, gatewayOwner);
  const beginClose = (): RegistryOwnerClose => {
    if (owner.closing && !owner.closing.failure) {
      return owner.closing;
    }
    const closing: RegistryOwnerClose = {
      preparation: Promise.resolve().then(async () => {
        const previous = owner.activeRegistry;
        try {
          if (
            previous.memoryBackends.length === 0 &&
            !previous.memoryCapabilities.some(
              ({ capability }) => capability.runtime || capability.providerRuntime,
            )
          ) {
            return [];
          }
          const { prepareMemoryRuntimeReload } = await loadMemoryRuntime();
          const memory = prepareMemoryRuntimeReload(previous, createEmptyPluginRegistry());
          const { errors } = await memory.close();
          memory.commit();
          return errors;
        } catch (error) {
          closing.failure = new PluginRuntimeCloseRetainedError(error);
          throw closing.failure;
        }
      }),
    };
    owner.closing = closing;
    return closing;
  };
  return {
    get registry() {
      return owner.activeRegistry;
    },
    publish(next: PluginRegistry, beforeDispose?: () => Promise<void>) {
      if (owner.closing || registryOwner.current !== owner || state.activeRegistry !== next) {
        throw new Error("Plugin registry publication requires a live owner and active candidate");
      }
      const previous = owner.activeRegistry;
      owner.activeRegistry = next;
      bindPluginRegistryGatewayOwner(next, gatewayOwner);
      notifyPluginHttpRoutesChanged();
      retirePluginRegistryIfUnused(
        previous,
        () => (registryOwner.current === owner || owner.closing ? owner.activeRegistry : null),
        beforeDispose,
      );
    },
    prepareClose() {
      return beginClose().preparation;
    },
    close(
      this: void,
      onRetirement?: (
        retire: () => Promise<PluginHostCleanupResult>,
      ) => Promise<void | PluginHostCleanupResult>,
    ) {
      const closing = beginClose();
      closing.promise ??= closing.preparation.then(async (memoryErrors) => {
        const previous = owner.activeRegistry;
        let retirement: Promise<PluginHostCleanupResult> | undefined;
        const retire = () =>
          (retirement ??= Promise.resolve().then(async () => {
            if (registryOwner.current === owner) {
              registryOwner.current = undefined;
            }
            await clearActivePluginRegistry(previous);
            return await waitForPluginRegistryRetirement(previous);
          }));
        const cleanup = await onRetirement?.(retire);
        const registryCleanup = await retire();
        return { memoryErrors, pluginFailures: (cleanup ?? registryCleanup).failures };
      });
      return closing.promise;
    },
  };
}

export function getActivePluginRegistry(): PluginRegistry | null {
  return state.activeRegistry;
}

export function getActivePluginRegistryWorkspaceDir(): string | undefined {
  return state.workspaceDir ?? undefined;
}

export function requireActivePluginRegistry(): PluginRegistry {
  const registry = getPluginRegistryForContext();
  if (registry) {
    return registry;
  }
  state.activeRegistry = createEmptyPluginRegistry();
  markPluginRegistryActive(state.activeRegistry);
  state.activeVersion += 1;
  registryVersions.set(state.activeRegistry, state.activeVersion);
  settlePreparedMessageToolCatalog(state.activeRegistry, state.activeVersion);
  syncPluginAgentEventBridge();
  return state.activeRegistry;
}

export function withPluginRegistrationContext<T>(
  registry: PluginRegistry,
  pluginId: string,
  run: () => T,
  context?: Pick<
    NonNullable<RegistryState["registrationContext"]>,
    "registerMemoryCapability" | "instance"
  >,
): T {
  const previous = state.registrationContext;
  state.registrationContext = { registry, pluginId, ...context };
  try {
    return run();
  } finally {
    state.registrationContext = previous;
  }
}

export function getPluginRegistrationContext() {
  return state.registrationContext;
}

export function resolveDirectPluginRegistrationOwner(ownerPluginId?: string): string | undefined {
  return state.registrationContext?.pluginId ?? ownerPluginId;
}

export function assertDirectPluginRegistrationReplacement(
  existingOwnerPluginId: string | undefined,
  capability: string,
): void {
  const pluginId = state.registrationContext?.pluginId;
  if (pluginId && existingOwnerPluginId !== pluginId) {
    throw new Error(`${capability} already registered by ${existingOwnerPluginId || "core"}`);
  }
}

export function getActivePluginChannelRegistry(): PluginRegistry | null {
  return getActivePluginChannelRegistrySnapshotFromState().registry as PluginRegistry | null;
}

export function getActivePluginChannelRegistryVersion(): number {
  return getActivePluginChannelRegistrySnapshotFromState().version;
}

export function requireActivePluginChannelRegistry(): PluginRegistry {
  return getActivePluginChannelRegistry() ?? requireActivePluginRegistry();
}

export function getActivePluginRegistryKey(): string | null {
  return state.key;
}

export function getActivePluginRegistryVersion(): number {
  return state.activeVersion;
}

export function listImportedRuntimePluginIds(): string[] {
  const imported = new Set(state.importedPluginIds);
  for (const plugin of state.activeRegistry?.plugins ?? []) {
    if (plugin.status === "loaded" && plugin.format !== "bundle") {
      imported.add(plugin.id);
    }
  }
  return [...imported].toSorted((left, right) => left.localeCompare(right));
}

function clearActivePluginRegistryState(): PluginRegistry | null {
  const previousRegistry = state.activeRegistry;
  state.activeRegistry = null;
  state.activeVersion += 1;
  state.key = null;
  state.workspaceDir = null;
  state.runtimeSubagentMode = "default";
  settlePreparedMessageToolCatalog();
  syncPluginAgentEventBridge();
  return previousRegistry;
}

export async function clearActivePluginRegistry(
  previousRegistry: PluginRegistry | null = state.activeRegistry,
): Promise<void> {
  const cfg = getRuntimeConfigSnapshot() ?? undefined;
  if (state.activeRegistry === previousRegistry) {
    clearActivePluginRegistryState();
  }
  const clearVersion = state.activeVersion;
  const previousTail = state.commandRegistryClearTail ?? Promise.resolve();
  const completion = previousTail
    .catch(() => undefined)
    .then(async () => {
      const cleanupWork = new AsyncWorkScope();
      try {
        if (previousRegistry) {
          await waitForPluginCommandExecutions(previousRegistry);
          if (registryHasPluginHostCleanupWork(previousRegistry)) {
            await cleanupWork.track(() =>
              disposePluginRegistryInstances(previousRegistry, () => state.activeRegistry, {
                cfg,
              }),
            );
          }
        }
      } finally {
        await cleanupWork.drain();
        while (state.retiredRegistryCleanups?.size) {
          await Promise.all(state.retiredRegistryCleanups.keys());
        }
        if (state.activeRegistry === null && state.activeVersion === clearVersion) {
          try {
            await drainGlobalSingletonLifecycleState("plugin-registry");
          } finally {
            clearPluginHostRuntimeState();
          }
        }
      }
    });
  state.commandRegistryClearTail = completion.catch((error: unknown) => {
    log.warn(`plugin registry clear failed: ${String(error)}`);
  });
  quiescePluginRegistry(previousRegistry);
  if (
    isPluginCommandExecutionActiveHere() ||
    [...(state.retiredRegistryCleanups?.values() ?? [])].some(({ work }) =>
      isAsyncWorkScopeActiveHere(work),
    )
  ) {
    return;
  }
  await completion;
}

export async function prepareActivePluginRegistryShutdown(): Promise<void> {
  await Promise.all([
    loadPluginHostCleanupRuntime(),
    loadMemoryRuntime(),
    preparePluginRegistryCacheShutdown(),
  ]);
}

export function resetPluginRuntimeStateForTest(): void {
  state.registrationContext = undefined;
  registryOwner.current = undefined;
  markPluginRegistryRetired(clearActivePluginRegistryState());
  state.importedPluginIds.clear();
  void drainGlobalSingletonLifecycleState("plugin-registry");
  clearPluginHostRuntimeState();
  clearPluginMetadataLifecycleCaches();
}

export function listFailedPluginIds(): string[] {
  return (getActivePluginRegistry()?.plugins ?? []).flatMap((plugin) =>
    plugin.status === "error" && plugin.activated === true ? [plugin.id] : [],
  );
}
