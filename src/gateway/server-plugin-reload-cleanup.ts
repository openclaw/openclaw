import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { formatErrorMessage } from "../infra/errors.js";
import type { createSubsystemLogger } from "../logging/subsystem.js";
import type { PluginHookGatewayCronService } from "../plugins/hook-gateway.types.js";
import { createHookRunner } from "../plugins/hooks.js";
import {
  PluginHostCleanupTimeoutError,
  withPluginHostCleanupTimeout,
} from "../plugins/host-hook-cleanup-timeout.js";
import type { PluginHostCleanupResult } from "../plugins/host-hook-cleanup.types.js";
import { withPluginHttpRouteRegistry } from "../plugins/http-registry.js";
import { PluginInstanceDrainTimeoutError } from "../plugins/plugin-instance-error.js";
import {
  getPluginInstance,
  pluginInvocationContext,
  type PluginInstanceHandle,
} from "../plugins/plugin-instance-scope.js";
import { pluginHandsOverTurns } from "../plugins/plugin-turn-handover-eligibility.js";
import { getPluginRegistryGatewayOwner } from "../plugins/registry-lifecycle.js";
import type { PluginRegistry } from "../plugins/registry-types.js";
import { getRetiringPluginRegistries } from "../plugins/runtime-state.js";
import {
  disposePluginRegistryInstances,
  waitForPluginRegistryRetirement,
} from "../plugins/runtime.js";
import {
  PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS,
  getPluginServiceCleanupSettlement,
  type PluginServicesHandle,
} from "../plugins/services.js";
import { formatPluginReloadDrainReason } from "./plugin-reload-drain-reason.js";
import type { GatewayPluginReloadStatus } from "./server-plugin-reload-status.types.js";

export const pluginRetryTimeouts = new WeakMap<PluginInstanceHandle, number>();
const PLUGIN_RELOAD_EXTENDED_WAIT_MS = 10 * 60_000;
const PLUGIN_RELOAD_RECOVERY_TIMEOUT_MS = 60_000;

function logRetainedReferences(
  instances: readonly PluginInstanceHandle[],
  phase: "queued" | "timeout",
  log: Pick<ReturnType<typeof createSubsystemLogger>, "info" | "warn">,
): void {
  const selected = instances
    .slice(0, 8)
    .map((instance) => instance.retentionSnapshot({ limit: 8 }));
  log[phase === "timeout" ? "warn" : "info"](
    `Plugin retained references (${phase}); a turn awaiting its own retained work cannot drain.`,
    { instances: selected, omittedInstances: Math.max(0, instances.length - selected.length) },
  );
}

export class PluginAdmittedWorkDeferredError extends Error {
  constructor(
    message: string,
    readonly instances: readonly PluginInstanceHandle[],
    options?: ErrorOptions,
    readonly retirements: readonly Promise<unknown>[] = [],
  ) {
    super(message, options);
  }
}

export class PluginAdmittedWorkTimeoutError extends PluginAdmittedWorkDeferredError {
  constructor(
    pluginIds: ReadonlySet<string>,
    instances: readonly PluginInstanceHandle[],
    cause: PluginHostCleanupTimeoutError,
    timeoutMs: number,
    readonly blockingInstances: readonly PluginInstanceHandle[] = instances,
  ) {
    const ids = [...pluginIds].join(", ");
    super(
      `plugin ${ids} admitted work did not settle within ${timeoutMs / 1_000}s; the previous plugin generation stays active, and new versions or config changes apply once that work finishes. For edited source at the same version, retry after that work or use \`openclaw plugins reload ${[...pluginIds].join(" ")} --wait\` for a bounded 10-minute drain that blocks new agent runs. If an agent turn holds this plugin, end that turn first or use the plugins tool with action reloadAndResume; waiting inside the same turn cannot make progress.`,
      instances,
      { cause },
    );
  }
}

export class PluginSelfTurnReloadDeferredError extends PluginAdmittedWorkDeferredError {
  constructor(instance: PluginInstanceHandle) {
    super(
      `Plugin ${instance.pluginId} cannot replace itself from its own active turn; retry after the turn finishes.`,
      [instance],
    );
  }
}

export function createPluginReloadCleanup({
  previousRegistry,
  changedPluginIds,
  port,
  pluginWorkspaceDir,
  getCron,
  abortSignal,
  log,
  recordCleanup,
  recordWarning,
  retainRetirement,
  replacementOperation,
  waitForDrain = false,
}: {
  replacementOperation?: import("../plugins/plugin-instance.js").PluginReplacementOperation;
  waitForDrain?: boolean;
  previousRegistry: PluginRegistry;
  changedPluginIds: Set<string>;
  port: number;
  pluginWorkspaceDir: string | undefined;
  getCron: () => PluginHookGatewayCronService;
  abortSignal: AbortSignal;
  log: ReturnType<typeof createSubsystemLogger>;
  recordCleanup: (result: PluginHostCleanupResult) => void;
  recordWarning: (warning: string) => void;
  retainRetirement: (retire: () => Promise<PluginHostCleanupResult>) => void;
}) {
  let pendingServiceCleanup: ReturnType<typeof getPluginServiceCleanupSettlement>;
  let admittedWorkTimeoutMs = waitForDrain
    ? PLUGIN_RELOAD_EXTENDED_WAIT_MS
    : resolveTimeoutMs("gateway.plugin-drain", 20_000);
  let admittedWorkDeadlineAtMs: number | undefined;
  let retainedWorkQueued = false;
  const quiescedInstances: PluginInstanceHandle[] = [];
  const attempt = async (errors: unknown[], run: () => void | Promise<void>) => {
    try {
      await run();
    } catch (error) {
      errors.push(error);
    }
  };
  const drainInstances = async (
    registry: PluginRegistry,
    pluginIds: ReadonlySet<string>,
    signal?: AbortSignal,
  ) => {
    for (const record of registry.plugins) {
      if (!pluginIds.has(record.id)) {
        continue;
      }
      signal?.throwIfAborted();
      const drain = () => getPluginInstance(record)?.drain({ includeConsumers: true, signal });
      const result = signal
        ? await drain()
        : await withPluginHostCleanupTimeout(`plugin ${record.id} admitted work`, drain);
      if (result?.errors.length) {
        throw new AggregateError(result.errors, `Plugin ${record.id} work did not drain`);
      }
    }
  };
  const admittedWorkDeadline = () =>
    (admittedWorkDeadlineAtMs ??= performance.now() + admittedWorkTimeoutMs);
  const wallClockDeadline = (deadlineAtMs: number) => Date.now() + deadlineAtMs - performance.now();
  const observeDrain = async (
    label: string,
    signal: AbortSignal,
    deadlineAtMs: number,
    run: (signal: AbortSignal) => Promise<unknown>,
  ) => {
    const observation = new AbortController();
    const currentSignal = AbortSignal.any([signal, observation.signal]);
    try {
      await withPluginHostCleanupTimeout(
        label,
        () => run(currentSignal),
        Math.max(0, deadlineAtMs - performance.now()),
      );
    } finally {
      observation.abort();
    }
  };
  const drainForRecovery = async (
    signal: AbortSignal,
    reportStatus: (status: GatewayPluginReloadStatus) => void,
  ) => {
    const deadlineAtMs = performance.now() + PLUGIN_RELOAD_RECOVERY_TIMEOUT_MS;
    reportStatus({
      phase: "recovering",
      pluginIds: [...changedPluginIds],
      deadlineAtMs: wallClockDeadline(deadlineAtMs),
      reason: "Waiting for cleanup and admitted work before restoring the previous plugin runtime.",
    });
    try {
      await observeDrain("previous plugin admitted work", signal, deadlineAtMs, async (current) => {
        if (pendingServiceCleanup) {
          await racePromiseWithAbortSignal(pendingServiceCleanup.settled, current);
        }
        await drainInstances(previousRegistry, changedPluginIds, current);
      });
    } catch (error) {
      if (error instanceof PluginHostCleanupTimeoutError) {
        throw new Error("Previous plugin work did not settle before the recovery deadline", {
          cause: error,
        });
      }
      throw error;
    }
  };
  const disposeInstances = async (registry: PluginRegistry, pluginIds: ReadonlySet<string>) => {
    const failures: unknown[] = [];
    for (const record of registry.plugins) {
      if (!pluginIds.has(record.id)) {
        continue;
      }
      await attempt(failures, async () => {
        const errors = await withPluginHostCleanupTimeout(
          `plugin ${record.id} resources`,
          async () => {
            const instance = getPluginInstance(record);
            const result = await instance?.dispose(
              instance.disposing
                ? undefined
                : async () => {
                    const { runPluginHostLifecycleCleanup } =
                      await import("../plugins/host-hook-cleanup.js");
                    const host = await runPluginHostLifecycleCleanup({
                      registry,
                      pluginId: record.id,
                      reason: "restart",
                    });
                    recordCleanup(host);
                    if (host.failures.length) {
                      throw new AggregateError(
                        host.failures.map(({ error }) => error),
                        `Plugin ${record.id} lifecycle cleanup failed`,
                      );
                    }
                  },
            );
            return collectResourceFailures(result?.errors ?? []);
          },
        );
        failures.push(...errors);
      });
    }
    if (failures.length) {
      throw new AggregateError(failures, "Plugin resource cleanup failed");
    }
  };
  const runLifecycleHooks = async (
    registry: PluginRegistry,
    start: boolean,
    config: OpenClawConfig,
    pluginIds: ReadonlySet<string> = changedPluginIds,
  ) => {
    const hooks = createHookRunner(
      {
        ...registry,
        typedHooks: registry.typedHooks.filter((hook) => pluginIds.has(hook.pluginId)),
      },
      {
        logger: log,
        catchErrors: false,
        voidHookTimeoutMsByHook: {
          gateway_start: PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS,
          gateway_stop: PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS,
        },
      },
    );
    const context = {
      port,
      config,
      workspaceDir: pluginWorkspaceDir,
      getCron,
      ...(start ? { abortSignal } : {}),
    };
    await withPluginHttpRouteRegistry(registry, () =>
      start
        ? hooks.runGatewayStart({ port }, context)
        : pluginInvocationContext.exit(() =>
            hooks.runGatewayStop({ reason: "plugin replacement" }, context),
          ),
    );
  };
  const prepareRegistrationFailureCleanup =
    (config: OpenClawConfig) =>
    (registry: PluginRegistry, record: PluginRegistry["plugins"][number]) => {
      const stopHooks = registry.typedHooks.filter(
        (hook) => hook.pluginId === record.id && hook.hookName === "gateway_stop",
      );
      if (stopHooks.length) {
        const cleanupRegistry = { ...registry, typedHooks: stopHooks };
        getPluginInstance(record)?.lifecycle.onDispose(() =>
          runLifecycleHooks(cleanupRegistry, false, config),
        );
      }
    };
  const retireUnpublished = async (
    registry: PluginRegistry,
    config: OpenClawConfig,
    services: PluginServicesHandle | undefined,
  ) => {
    const errors: unknown[] = [];
    retainRetirement(async () => {
      const failures: unknown[] = [];
      await attempt(failures, async () => {
        await services?.stop({ strict: true, pluginIds: changedPluginIds });
      });
      const result = await disposePluginRegistryInstances(registry, previousRegistry);
      for (const { error, hookId } of result.failures) {
        failures.push(
          ...(hookId === "instance" ? await collectResourceFailures([error]) : [error]),
        );
      }
      if (failures.length) {
        throw new AggregateError(failures, "Unpublished plugin resource cleanup failed");
      }
      return result;
    });
    for (const record of registry.plugins) {
      if (!previousRegistry.plugins.includes(record)) {
        const instance = getPluginInstance(record);
        if (!instance?.disposing) {
          prepareRegistrationFailureCleanup(config)(registry, record);
          instance?.quiesce();
        }
      }
    }
    await attempt(errors, async () => {
      await services?.stop({
        strict: true,
        deadlineAtMs: Date.now() + PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS,
        pluginIds: changedPluginIds,
      });
    });
    await attempt(errors, async () => {
      const result = await withPluginHostCleanupTimeout("unpublished plugin resources", () =>
        disposePluginRegistryInstances(registry, previousRegistry),
      );
      recordCleanup(result);
      errors.push(...result.failures.map((entry) => entry.error));
    });
    if (errors.length) {
      throw new AggregateError(errors, "Unpublished plugin resource cleanup failed");
    }
  };
  const previousInstances = (pluginIds: ReadonlySet<string>) =>
    previousRegistry.plugins.flatMap((record) => {
      const instance = pluginIds.has(record.id) && getPluginInstance(record);
      return instance ? [instance] : [];
    });
  const pendingPredecessors = () => {
    const gatewayOwner = getPluginRegistryGatewayOwner(previousRegistry);
    return getRetiringPluginRegistries().flatMap((registry) => {
      if (!gatewayOwner || getPluginRegistryGatewayOwner(registry) !== gatewayOwner) {
        return [];
      }
      const instances = registry.plugins.flatMap((record) => {
        const instance = getPluginInstance(record);
        return instance?.owner?.registry === registry ? [instance] : [];
      });
      return instances.some((instance) => changedPluginIds.has(instance.pluginId))
        ? [{ registry, instances }]
        : [];
    });
  };
  const drainRetainedWork = async (
    pluginIds: ReadonlySet<string>,
    signal: AbortSignal,
    reportStatus: (status: GatewayPluginReloadStatus) => void,
    { includeConsumers = false, includeCalls = false } = {},
  ) => {
    const instances = previousInstances(pluginIds);
    const predecessors = pendingPredecessors();
    const observedInstances = [...instances, ...predecessors.flatMap((owner) => owner.instances)];
    const holds = instances.map((instance) => ({
      pluginId: instance.pluginId,
      count: instance.retainedWorkCount + (includeCalls ? instance.ordinaryCallCount : 0),
      turnHandover: pluginHandsOverTurns(instance.owner?.record),
    }));
    const count = observedInstances.reduce(
      (total, instance) =>
        total + instance.retainedWorkCount + (includeCalls ? instance.ordinaryCallCount : 0),
      0,
    );
    if (!predecessors.length && (!instances.length || (!count && !includeConsumers))) {
      return;
    }
    retainedWorkQueued ||= count > 0;
    const deadlineAtMs = admittedWorkDeadline();
    const reason = predecessors.length
      ? "Waiting for predecessor plugin generations to retire before replacement."
      : count
        ? formatPluginReloadDrainReason({
            holds,
            includeCalls,
            drainBudgetSeconds: admittedWorkTimeoutMs / 1_000,
            cancellable: waitForDrain,
          })
        : "Waiting for admitted plugin cleanup before replacing it.";
    reportStatus({
      phase: "reloading",
      pluginIds: [...changedPluginIds],
      deadlineAtMs: wallClockDeadline(deadlineAtMs),
      reason,
    });
    log.info(reason);
    logRetainedReferences(observedInstances, "queued", log);
    const pendingInstances = new Set(observedInstances);
    try {
      await observeDrain("retained plugin work", signal, deadlineAtMs, (current) =>
        Promise.all([
          ...instances.map(async (instance) => {
            await (includeConsumers
              ? instance.waitForIdle(current)
              : instance.waitForRetainedWork(current, { includeConsumers: false, includeCalls }));
            pendingInstances.delete(instance);
          }),
          ...predecessors.map(async ({ registry, instances: retiring }) => {
            const result = await racePromiseWithAbortSignal(
              waitForPluginRegistryRetirement(registry),
              current,
            );
            retiring.forEach((instance) => pendingInstances.delete(instance));
            recordCleanup(result);
            if (result.failures.length) {
              throw new AggregateError(
                result.failures.map(({ error }) => error),
                "Predecessor plugin cleanup failed",
              );
            }
          }),
        ]),
      );
    } catch (error) {
      if (error instanceof PluginHostCleanupTimeoutError) {
        logRetainedReferences(observedInstances, "timeout", log);
        throw new PluginAdmittedWorkTimeoutError(
          pluginIds,
          observedInstances,
          error,
          admittedWorkTimeoutMs,
          [...pendingInstances],
        );
      }
      throw error;
    }
  };
  return {
    attempt,
    canOverlap: (
      nextRegistry: PluginRegistry,
      hasChannelHandoff: boolean,
      restartServiceIds?: ReadonlySet<string>,
    ) => {
      if (
        hasChannelHandoff ||
        !previousRegistry.plugins.some(
          (record) => changedPluginIds.has(record.id) && getPluginInstance(record),
        )
      ) {
        return false;
      }
      const registries = [previousRegistry, nextRegistry];
      if (
        registries.some((registry) =>
          registry.services.some(
            (entry) => changedPluginIds.has(entry.pluginId) && restartServiceIds?.has(entry.id),
          ),
        )
      ) {
        return false;
      }
      if (
        registries.some((registry) =>
          registry.plugins.some(
            (record) =>
              changedPluginIds.has(record.id) &&
              record.enabled &&
              record.status === "loaded" &&
              record.generationOverlap !== true,
          ),
        )
      ) {
        return false;
      }
      return !registries.some((registry) =>
        [
          ...registry.channels,
          ...registry.embeddingProviders,
          ...registry.decisionProviders,
          ...registry.transcriptSourceProviders,
          ...registry.nodeHostCommands,
          ...registry.gatewayDiscoveryServices,
        ].some((entry) => changedPluginIds.has(entry.pluginId)),
      );
    },
    drainRetainedWork,
    stopPreviousServices: async (
      services: PluginServicesHandle | null,
      strict: boolean,
      pluginIds: ReadonlySet<string> = changedPluginIds,
    ) => {
      try {
        await services?.stop({
          strict: true,
          deadlineAtMs: Date.now() + PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS,
          pluginIds,
        });
      } catch (error) {
        pendingServiceCleanup = strict ? getPluginServiceCleanupSettlement(error) : undefined;
        throw error;
      }
    },
    busyReloadGroups: (groups: readonly (readonly string[])[]) => {
      const busy = new Set<string>();
      for (const instance of previousInstances(changedPluginIds)) {
        const record = instance.owner?.record;
        if (
          instance.ordinaryCallCount ||
          (instance.retainedWorkCount && !pluginHandsOverTurns(record)) ||
          (record?.generationOverlap && instance.hasRetainedConsumers)
        ) {
          busy.add(instance.pluginId);
        }
      }
      return groups.filter((ids) => ids.some((id) => busy.has(id)));
    },
    selectResourceHandoff: (nextRegistry: PluginRegistry, requestedIds: ReadonlySet<string>) => {
      const retainedRecords = new Set(nextRegistry.plugins);
      changedPluginIds.clear();
      for (const pluginId of [
        ...requestedIds,
        ...previousRegistry.plugins
          .filter((record) => !retainedRecords.has(record))
          .map((record) => record.id),
        ...nextRegistry.plugins
          .filter((record) => !previousRegistry.plugins.includes(record))
          .map((record) => record.id),
      ]) {
        changedPluginIds.add(pluginId);
      }
      return new Set(
        nextRegistry.plugins
          .filter(
            (record) =>
              changedPluginIds.has(record.id) &&
              record.enabled &&
              record.status === "loaded" &&
              record.format !== "bundle" &&
              previousRegistry.plugins.some(
                (previous) => previous.id === record.id && getPluginInstance(previous),
              ),
          )
          .map((record) => record.id),
      );
    },
    isBlockingStopError: (error: unknown) =>
      !pendingServiceCleanup || error !== pendingServiceCleanup.error,
    rethrowServiceStopTimeout: () => {
      if (pendingServiceCleanup) {
        throw pendingServiceCleanup.error;
      }
    },
    includeServiceStopFailure: (error: unknown) =>
      pendingServiceCleanup && pendingServiceCleanup.error !== error
        ? new AggregateError([pendingServiceCleanup.error, error], "Previous plugin cleanup failed")
        : error,
    assertResourceHandoff: (
      pluginIds: ReadonlySet<string>,
      automatic = false,
      drainedPluginInstances?: ReadonlySet<PluginInstanceHandle>,
      runWithInvokerPluginScope?: <T>(run: () => T) => T,
    ) => {
      const releases: Array<() => void> = [];
      const predecessors = pendingPredecessors();
      const instances = [
        ...previousInstances(pluginIds),
        ...predecessors.flatMap((owner) => owner.instances),
      ];
      if (
        automatic &&
        (predecessors.length ||
          instances.some((instance) =>
            drainedPluginInstances?.has(instance) && pluginHandsOverTurns(instance.owner?.record)
              ? instance.pinnedWorkCount
              : instance.retainedWorkCount || instance.ordinaryCallCount,
          ))
      ) {
        throw new PluginAdmittedWorkDeferredError(
          `Plugin ${[...pluginIds].join(", ")} reload is waiting for retained work, calls, or previous-generation cleanup; the previous plugin configuration remains active.`,
          instances,
          undefined,
          predecessors.map(({ registry }) => waitForPluginRegistryRetirement(registry)),
        );
      }
      const inInvokerScope = runWithInvokerPluginScope ?? (<T>(run: () => T) => run());
      inInvokerScope(() => {
        const caller = pluginInvocationContext.getStore();
        const heldInstances = new Set(caller?.retainedInstances);
        for (const instance of instances) {
          if (instance.hasActiveCall) {
            throw new Error(
              `Plugin ${instance.pluginId} cannot replace itself from its own active call; retry after the call finishes.`,
            );
          }
          if (
            heldInstances.has(instance) &&
            !(
              caller?.canYieldPreparedWork?.(instance) &&
              pluginHandsOverTurns(instance.owner?.record)
            )
          ) {
            throw new PluginSelfTurnReloadDeferredError(instance);
          }
        }
      });
      const waitForTurns =
        automatic &&
        !waitForDrain &&
        instances.some(
          (instance) =>
            drainedPluginInstances?.has(instance) &&
            pluginHandsOverTurns(instance.owner?.record) &&
            (pluginRetryTimeouts.get(instance) ?? 0) >= 2,
        );
      if (waitForTurns) {
        admittedWorkTimeoutMs = resolveTimeoutMs("gateway.plugin-retry-drain", 45_000);
        log.info(
          `Plugin update still waiting for running work; drain budget is ${admittedWorkTimeoutMs / 1_000}s.`,
        );
      }
      try {
        for (const instance of previousInstances(pluginIds)) {
          releases.push(instance.reserveReplacement(replacementOperation));
        }
      } catch (error) {
        releases.forEach((release) => release());
        throw error;
      }
      return () => releases.forEach((release) => release());
    },
    drainInstances,
    drainMemory: async (drain: () => Promise<{ errors: readonly unknown[] }>) => {
      try {
        const result = await drain();
        for (const error of result.errors) {
          const warning = `Memory cleanup failed: ${formatErrorMessage(error)}`;
          log.warn(warning);
          recordWarning(warning);
        }
      } catch (error) {
        if (!(error instanceof PluginHostCleanupTimeoutError)) {
          throw error;
        }
        log.warn(error.message);
        recordWarning(error.message);
      }
    },
    quiesceInstances: () => {
      for (const record of previousRegistry.plugins) {
        const instance = changedPluginIds.has(record.id) && getPluginInstance(record);
        if (instance && instance.quiesce()) {
          quiescedInstances.push(instance);
        }
      }
    },
    drainBeforeReplacement: async (
      pluginIds: ReadonlySet<string>,
      signal: AbortSignal,
      reportStatus: (status: GatewayPluginReloadStatus) => void,
    ) => {
      await drainRetainedWork(pluginIds, signal, reportStatus, {
        includeConsumers: true,
        includeCalls: true,
      });
      if (retainedWorkQueued) {
        recordWarning("Plugin replacement waited for retained work to finish.");
      }
    },
    resumeInstances: () => quiescedInstances.forEach((instance) => instance.resume()),
    drainForRecovery,
    disposeInstances,
    runLifecycleHooks,
    prepareRegistrationFailureCleanup,
    retireUnpublished,
  };
}

async function collectResourceFailures(errors: readonly unknown[]): Promise<unknown[]> {
  const failures: unknown[] = [];
  for (const error of errors) {
    if (error instanceof PluginInstanceDrainTimeoutError) {
      await error.settled;
    } else {
      failures.push(error);
    }
  }
  return failures;
}

export function createPluginReloadDiagnostics(log: ReturnType<typeof createSubsystemLogger>) {
  const warnings = new Set<string>();
  const recordWarning = (warning: string) => {
    if (warnings.size < 8) {
      warnings.add(truncateUtf16Safe(warning, 240));
    } else {
      warnings.add("Additional plugin cleanup warnings were recorded in the Gateway log.");
    }
  };
  const recordCleanup = (result: PluginHostCleanupResult) => {
    for (const pluginId of result.deferredPluginIds ?? []) {
      const warning = `Plugin ${pluginId} cleanup is deferred until its admitted work finishes.`;
      log.info(warning);
      recordWarning(warning);
    }
    for (const failure of result.failures) {
      recordWarning(
        `Plugin ${failure.pluginId} cleanup failed (${failure.hookId}): ${formatErrorMessage(failure.error)}`,
      );
    }
  };
  const cleanup = async (label: string, run: () => void | Promise<void>) => {
    try {
      await run();
    } catch (error) {
      const warning = `${label}: ${formatErrorMessage(error)}`;
      log.warn(warning);
      recordWarning(warning);
    }
  };
  return { warnings, recordWarning, recordCleanup, cleanup };
}
