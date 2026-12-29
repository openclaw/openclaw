import { normalizeOptionalAgentRuntimeId } from "../agents/agent-runtime-id.js";
import { captureRuntimeConfigAsyncReader } from "../config/io.runtime.js";
import { getRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { cleanupPluginHostSessionStore } from "../config/sessions/session-accessor.js";
import { resolveAllAgentSessionStoreTargetsAsync } from "../config/sessions/targets-runtime.js";
import {
  isConfiguredSessionStoreAgentId,
  type SessionStoreTarget,
} from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readAgentDatabaseAdmissionRefusal } from "../state/agent-database-admission.js";
import { listRetainedDeletedAgentIdsForCleanup } from "../state/agent-deletion-discovery.js";
import { appendPluginInstanceCleanupFailures } from "./host-hook-cleanup-result.js";
import { withPluginHostCleanupTimeout } from "./host-hook-cleanup-timeout.js";
import type {
  PluginHostCleanupFailure,
  PluginHostCleanupResult,
  PluginHostRegistryRetirement,
} from "./host-hook-cleanup.types.js";
import {
  cleanupPluginSessionSchedulerJobs,
  clearPluginRunContext,
  makePluginSessionSchedulerJobKey,
} from "./host-hook-runtime.js";
import type { PluginHostCleanupReason } from "./host-hooks.js";
import { getPluginInstance, runPluginCleanup } from "./plugin-instance-scope.js";
import type { PluginInstanceDisposalResult } from "./plugin-instance.types.js";
import { getPluginRecordRegistry } from "./registry-lifecycle.js";
import type { PluginRegistry } from "./registry-types.js";
import { getActivePluginRegistry } from "./runtime.js";
import { getPluginRuntimeLoadContext } from "./runtime/load-context.js";

const log = createSubsystemLogger("plugins/cleanup");

type ResolveCleanupSessionStoreTargets = () => Promise<readonly SessionStoreTarget[]>;

function shouldCleanPlugin(pluginId: string, filterPluginId?: string): boolean {
  return !filterPluginId || pluginId === filterPluginId;
}

async function clearPluginSessionStores(params: {
  cfg: OpenClawConfig;
  mode: "plugin-owned-state" | "promoted-slots";
  pluginId?: string;
  sessionKey?: string;
  sessionEntrySlotKeys?: ReadonlySet<string>;
  preserveLockedHarnessIds?: ReadonlySet<string>;
  storeTargets?: readonly SessionStoreTarget[];
  resolveStoreTargets?: ResolveCleanupSessionStoreTargets;
  shouldCleanup?: () => boolean;
  failures: PluginHostCleanupFailure[];
}): Promise<number> {
  if (
    (!params.pluginId && !params.sessionKey) ||
    (params.mode === "promoted-slots" && params.sessionEntrySlotKeys?.size === 0)
  ) {
    return 0;
  }
  const storeTargets =
    params.storeTargets ??
    (await params.resolveStoreTargets?.()) ??
    (await resolveAllAgentSessionStoreTargetsAsync(params.cfg));
  let retainedAgentIds: ReadonlySet<string> = new Set();
  if (storeTargets.some((target) => !isConfiguredSessionStoreAgentId(params.cfg, target.agentId))) {
    try {
      retainedAgentIds = await listRetainedDeletedAgentIdsForCleanup(process.env);
    } catch {}
  }
  let cleared = 0;
  for (const target of storeTargets) {
    if (params.shouldCleanup && !params.shouldCleanup()) {
      break;
    }
    try {
      if (readAgentDatabaseAdmissionRefusal(target.agentId)) {
        continue;
      }
      if (
        !isConfiguredSessionStoreAgentId(params.cfg, target.agentId) &&
        retainedAgentIds.has(target.agentId)
      ) {
        continue;
      }
      cleared += await cleanupPluginHostSessionStore({
        agentId: target.agentId,
        storePath: target.storePath,
        mode: params.mode,
        pluginId: params.pluginId,
        sessionKey: params.sessionKey,
        sessionEntrySlotKeys: params.sessionEntrySlotKeys,
        preserveLockedHarnessIds: params.preserveLockedHarnessIds,
        shouldCleanup: params.shouldCleanup,
      });
    } catch (error) {
      params.failures.push({
        pluginId: params.pluginId ?? "plugin-host",
        hookId: "session-store",
        error: new Error(
          `Cleanup incomplete for agent ${target.agentId}: ${formatErrorMessage(error)}`,
          { cause: error },
        ),
      });
    }
  }
  return cleared;
}

function collectSessionEntrySlotKeys(
  registry: PluginRegistry | null | undefined,
  pluginId?: string,
): Set<string> {
  const slotKeys = new Set<string>();
  for (const registration of registry?.sessionExtensions ?? []) {
    if (!shouldCleanPlugin(registration.pluginId, pluginId)) {
      continue;
    }
    const slotKey = registration.extension.sessionEntrySlotKey;
    if (slotKey === undefined) {
      continue;
    }
    slotKeys.add(slotKey);
  }
  return slotKeys;
}

function collectAgentHarnessIds(
  registry: PluginRegistry | null | undefined,
  pluginId?: string,
): Set<string> {
  const harnessIds = new Set<string>();
  for (const registration of registry?.agentHarnesses ?? []) {
    if (!shouldCleanPlugin(registration.pluginId, pluginId)) {
      continue;
    }
    const harnessId = normalizeOptionalAgentRuntimeId(registration.harness.id);
    if (harnessId) {
      harnessIds.add(harnessId);
    }
  }
  return harnessIds;
}

export async function retirePluginBuilds(params: {
  previous: PluginRegistry;
  next?: PluginRegistry;
  pluginIds: ReadonlySet<string>;
}): Promise<PluginHostCleanupResult> {
  const failures: PluginHostCleanupFailure[] = [];
  let cleanupCount = 0;
  for (const { pluginId, lifecycle } of (params.next ?? params.previous).runtimeLifecycles) {
    if (!params.pluginIds.has(pluginId) || !lifecycle.retireBuild) {
      continue;
    }
    const previous = params.previous.plugins.find(
      (record) => record.id === pluginId && record.status === "loaded",
    );
    const packageVersion = previous?.packageVersion;
    if (!packageVersion) {
      continue;
    }
    if (params.next) {
      const next = params.next.plugins.find(
        (record) => record.id === pluginId && record.status === "loaded",
      );
      if (
        !next?.packageVersion ||
        !previous.packageName?.trim() ||
        next.packageName !== previous.packageName ||
        next.packageVersion === packageVersion
      ) {
        continue;
      }
    }
    const retire = lifecycle.retireBuild;
    const hookId = `build:${lifecycle.id}`;
    const retirement: NonNullable<PluginHostCleanupFailure["retirement"]> = {
      version: packageVersion,
      state: "pending",
    };
    try {
      await withPluginHostCleanupTimeout(hookId, async () => {
        try {
          await runPluginCleanup(retire, () => retire({ packageVersion }));
          retirement.state = "retired";
        } catch (error) {
          retirement.state = "failed";
          throw error;
        } finally {
          const notify = retirement.onSettled;
          delete retirement.onSettled;
          notify?.();
        }
      });
      cleanupCount++;
    } catch (cause) {
      const message =
        retirement.state === "pending"
          ? `Plugin ${pluginId} ${packageVersion} is still retiring. Retry the reload after cleanup finishes.`
          : `Could not retire plugin ${pluginId} ${packageVersion}. Restart the Gateway before using this plugin. ${formatErrorMessage(cause)}`;
      failures.push({ pluginId, hookId, error: new Error(message, { cause }), retirement });
    }
  }
  return { cleanupCount, failures };
}

export async function runPluginHostLifecycleCleanup(params: {
  registry: PluginRegistry;
  pluginId?: string;
  reason: PluginHostCleanupReason;
  sessionKey?: string;
  shouldCleanup?: () => boolean;
}): Promise<PluginHostCleanupResult> {
  const failures: PluginHostCleanupFailure[] = [];
  let cleanupCount = 0;
  const context = { reason: params.reason, sessionKey: params.sessionKey };
  const cleanups = [
    ...params.registry.sessionExtensions.map(({ pluginId, extension }) => ({
      pluginId,
      hookId: `session:${extension.namespace}`,
      cleanup: extension.cleanup,
      context,
    })),
    ...params.registry.runtimeLifecycles.map(({ pluginId, lifecycle }) => ({
      pluginId,
      hookId: `runtime:${lifecycle.id}`,
      cleanup: lifecycle.cleanup,
      context: { ...context, runId: undefined },
    })),
  ];
  for (const { pluginId, hookId, cleanup, context: cleanupContext } of cleanups) {
    if (params.shouldCleanup?.() === false) {
      break;
    }
    if (!cleanup || !shouldCleanPlugin(pluginId, params.pluginId)) {
      continue;
    }
    try {
      await withPluginHostCleanupTimeout(hookId, () =>
        runPluginCleanup(cleanup, () => cleanup(cleanupContext)),
      );
      cleanupCount += 1;
    } catch (error) {
      failures.push({ pluginId, hookId, error });
    }
  }
  if (params.reason === "disable" && params.pluginId && params.shouldCleanup?.() !== false) {
    const builds = await retirePluginBuilds({
      previous: params.registry,
      pluginIds: new Set([params.pluginId]),
    });
    cleanupCount += builds.cleanupCount;
    failures.push(...builds.failures);
  }
  return { cleanupCount, failures };
}

export async function runPluginHostCleanup(params: {
  cfg?: OpenClawConfig;
  registry?: PluginRegistry | null;
  pluginId?: string;
  reason: PluginHostCleanupReason;
  sessionKey?: string;
  preserveSchedulerJobIds?: ReadonlySet<string>;
  shouldCleanup?: () => boolean;
  restartPromotedSessionEntrySlotKeys?: ReadonlySet<string>;
  preserveSchedulerOwnerRegistry?: PluginRegistry | null;
  sessionStoreTargets?: readonly SessionStoreTarget[];
  resolveSessionStoreTargets?: ResolveCleanupSessionStoreTargets;
  skipPersistentSessionState?: boolean;
}): Promise<PluginHostCleanupResult> {
  const failures: PluginHostCleanupFailure[] = [];
  const shouldCleanup = params.shouldCleanup ?? (() => true);
  if (!shouldCleanup()) {
    return { cleanupCount: 0, failures };
  }
  const result = await (async () => {
    const registry = params.registry;
    const cleanupRegistry = registry ?? getActivePluginRegistry();
    const sessionEntrySlotKeys = collectSessionEntrySlotKeys(cleanupRegistry, params.pluginId);
    const preserveLockedHarnessIds =
      params.reason === "disable"
        ? collectAgentHarnessIds(cleanupRegistry, params.pluginId)
        : undefined;
    const restartPromotedSessionEntrySlotKeys =
      params.restartPromotedSessionEntrySlotKeys ?? sessionEntrySlotKeys;
    let cleanupCount = 0;
    if (!params.skipPersistentSessionState && shouldCleanup()) {
      try {
        cleanupCount = await clearPluginSessionStores({
          cfg: params.cfg ?? (await captureRuntimeConfigAsyncReader()()),
          mode: params.reason === "restart" ? "promoted-slots" : "plugin-owned-state",
          pluginId: params.pluginId,
          sessionKey: params.sessionKey,
          sessionEntrySlotKeys:
            params.reason === "restart"
              ? restartPromotedSessionEntrySlotKeys
              : sessionEntrySlotKeys,
          preserveLockedHarnessIds,
          storeTargets: params.sessionStoreTargets,
          resolveStoreTargets: params.resolveSessionStoreTargets,
          shouldCleanup,
          failures,
        });
      } catch (error) {
        failures.push({
          pluginId: params.pluginId ?? "plugin-host",
          hookId: "session-store",
          error,
        });
      }
    }
    if (registry) {
      const lifecycle = await runPluginHostLifecycleCleanup({ ...params, registry });
      cleanupCount += lifecycle.cleanupCount;
      failures.push(...lifecycle.failures);
      if (!shouldCleanup()) {
        return { cleanupCount, failures };
      }
      const schedulerFailures = await cleanupPluginSessionSchedulerJobs({
        pluginId: params.pluginId,
        reason: params.reason,
        sessionKey: params.sessionKey,
        records: registry.sessionSchedulerJobs,
        preserveJobIds: params.preserveSchedulerJobIds,
        cleanupOwnerRegistry: registry,
        preserveOwnerRegistry: params.preserveSchedulerOwnerRegistry,
        shouldCleanup,
      });
      failures.push(...schedulerFailures);
    }
    if (params.reason !== "restart" && shouldCleanup()) {
      const registrySchedulerJobKeys = new Set(
        (registry?.sessionSchedulerJobs ?? [])
          .filter((record) => !params.pluginId || record.pluginId === params.pluginId)
          .map((record) => makePluginSessionSchedulerJobKey(record.pluginId, record.job.id)),
      );
      const runtimeSchedulerFailures = await cleanupPluginSessionSchedulerJobs({
        pluginId: params.pluginId,
        reason: params.reason,
        sessionKey: params.sessionKey,
        preserveJobIds: params.preserveSchedulerJobIds,
        excludeJobKeys: registrySchedulerJobKeys,
        cleanupOwnerRegistry: registry ?? undefined,
        shouldCleanup,
      });
      failures.push(...runtimeSchedulerFailures);
    }
    if (shouldCleanup() && params.pluginId && params.reason !== "restart") {
      clearPluginRunContext(params);
    }
    return { cleanupCount, failures };
  })();
  if (params.reason === "reset" || params.reason === "delete") {
    for (const { pluginId, hookId, error } of result.failures) {
      log.warn(
        `Plugin host cleanup failed during session ${params.reason}; check the reported cleanup error and retry.`,
        { pluginId, hookId, error: String(error) },
      );
    }
  }
  return result;
}

function collectHostHookPluginIds(registry: PluginRegistry): string[] {
  return [
    ...registry.sessionExtensions,
    ...registry.runtimeLifecycles,
    ...registry.agentEventSubscriptions,
    ...registry.sessionSchedulerJobs,
  ].map((registration) => registration.pluginId);
}

function collectLoadedPluginIds(registry: PluginRegistry): Set<string> {
  return new Set(
    registry.plugins.filter((plugin) => plugin.status === "loaded").map((plugin) => plugin.id),
  );
}

function collectSchedulerJobIds(
  registry: PluginRegistry | null | undefined,
  pluginId: string,
): Set<string> {
  return new Set(
    (registry?.sessionSchedulerJobs ?? [])
      .filter((registration) => registration.pluginId === pluginId)
      .map((registration) => registration.job.id),
  );
}

function collectRestartPromotedSessionEntrySlotKeys(
  previousRegistry: PluginRegistry,
  nextRegistry: PluginRegistry | null | undefined,
  pluginId: string,
): Set<string> {
  const staleSlotKeys = collectSessionEntrySlotKeys(previousRegistry, pluginId);
  const preservedSlotKeys = collectSessionEntrySlotKeys(nextRegistry, pluginId);
  for (const slotKey of preservedSlotKeys) {
    staleSlotKeys.delete(slotKey);
  }
  return staleSlotKeys;
}

function createPluginHostRetirementObserver(
  waits: readonly PluginHostRegistryRetirement[],
): PluginHostRegistryRetirement {
  return async (options) => {
    const results = await Promise.all(waits.map((wait) => wait(options)));
    const deferredPluginIds = results.flatMap((result) => result.deferredPluginIds ?? []);
    return {
      cleanupCount: results.reduce((count, result) => count + result.cleanupCount, 0),
      failures: results.flatMap((result) => result.failures),
      ...(deferredPluginIds.length ? { deferredPluginIds } : {}),
    };
  };
}

export function createPluginHostRegistryRetirement(params: {
  cfg?: OpenClawConfig;
  previousRegistry?: PluginRegistry | null;
  nextRegistry?: PluginRegistry | null;
  shouldCleanup?: () => boolean;
  skipPersistentSessionState?: boolean;
}): PluginHostRegistryRetirement {
  const previousRegistry = params.previousRegistry;
  const shouldCleanup = params.shouldCleanup ?? (() => true);
  if (!previousRegistry || previousRegistry === params.nextRegistry || !shouldCleanup()) {
    return async () => ({ cleanupCount: 0, failures: [] });
  }
  const cfg =
    params.cfg ??
    getPluginRuntimeLoadContext(previousRegistry)?.config ??
    getRuntimeConfigSnapshot() ??
    undefined;
  const readConfig = captureRuntimeConfigAsyncReader();
  const nextPluginIds = params.nextRegistry
    ? collectLoadedPluginIds(params.nextRegistry)
    : new Set();
  const hostPluginIds = new Set([
    ...collectLoadedPluginIds(previousRegistry),
    ...collectHostHookPluginIds(previousRegistry),
  ]);
  const previousPluginIds = new Set([
    ...previousRegistry.plugins.map((record) => record.id),
    ...hostPluginIds,
  ]);
  let sessionStoreTargets: Promise<readonly SessionStoreTarget[]> | undefined;
  const resolveSessionStoreTargets = async () =>
    (sessionStoreTargets ??= resolveAllAgentSessionStoreTargetsAsync(cfg ?? (await readConfig())));
  const waits: PluginHostRegistryRetirement[] = [];
  for (const pluginId of previousPluginIds) {
    const record = previousRegistry.plugins.find((entry) => entry.id === pluginId);
    if (
      record &&
      (getPluginRecordRegistry(previousRegistry, record) !== previousRegistry ||
        params.nextRegistry?.plugins.includes(record))
    ) {
      continue;
    }
    const instance = record ? getPluginInstance(record) : undefined;
    const restarted = params.skipPersistentSessionState || nextPluginIds.has(pluginId);
    let result: PluginHostCleanupResult = { cleanupCount: 0, failures: [] };
    const cleanup = hostPluginIds.has(pluginId)
      ? async () => {
          result = await runPluginHostCleanup({
            cfg: params.skipPersistentSessionState ? cfg : (cfg ?? (await readConfig())),
            registry: previousRegistry,
            pluginId,
            reason: restarted ? "restart" : "disable",
            preserveSchedulerJobIds: restarted
              ? collectSchedulerJobIds(params.nextRegistry, pluginId)
              : undefined,
            shouldCleanup,
            restartPromotedSessionEntrySlotKeys: restarted
              ? collectRestartPromotedSessionEntrySlotKeys(
                  previousRegistry,
                  params.nextRegistry,
                  pluginId,
                )
              : undefined,
            preserveSchedulerOwnerRegistry: restarted ? params.nextRegistry : undefined,
            resolveSessionStoreTargets,
            skipPersistentSessionState: params.skipPersistentSessionState,
          });
          for (const failure of result.failures) {
            const message = `Plugin ${failure.pluginId} cleanup failed (${failure.hookId}): ${formatErrorMessage(failure.error)}`;
            if (failure.hookId === "session-store") {
              log.error(message);
            } else {
              log.warn(message);
            }
          }
        }
      : undefined;
    const completion: Promise<PluginInstanceDisposalResult> = instance
      ? instance.dispose(instance.disposing ? undefined : cleanup)
      : Promise.resolve()
          .then(cleanup)
          .then(() => ({ errors: [] }));
    void completion.catch(() => {});
    waits.push(async (options) => {
      if (options?.deferConsumers && instance?.hasRetainedConsumers) {
        return { ...result, deferredPluginIds: [pluginId] };
      }
      const disposed = await (instance ? instance.dispose() : completion);
      const failures = [...result.failures];
      appendPluginInstanceCleanupFailures(failures, pluginId, disposed);
      return {
        cleanupCount: result.cleanupCount,
        failures,
      };
    });
  }
  return createPluginHostRetirementObserver(waits);
}
