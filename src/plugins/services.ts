import { STATE_DIR } from "../config/paths.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { runOutsideOperatorToolGatewayAuthority } from "../gateway/operator-tool-gateway-authority.js";
import { createScheduledGatewayRunner } from "../gateway/scheduled-run-gateway-context.js";
import { waitForDiagnosticEventsDrained } from "../infra/diagnostic-events.js";
import { formatErrorMessage } from "../infra/errors.js";
import { readOnlyWorkerScope } from "../infra/sqlite-readonly-worker-context.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  captureGatewayRootWorkAdmissionContinuationScope,
  isInsideGatewayShutdownCleanupChain,
} from "../process/gateway-work-admission.js";
import { trackAsyncWork } from "../shared/async-work-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { settlesWithin } from "../shared/settle-within.js";
import { createPluginRuntimeCapabilityLease } from "./capability-lease.js";
import { createPluginServiceGatewayEvents } from "./gateway-events.js";
import { withPluginHttpRouteRegistry } from "./http-registry.js";
import { pluginInstanceInvocation } from "./plugin-instance-invocation.js";
import {
  getPluginInstance,
  pluginInvocationContext,
  runPluginCleanup,
} from "./plugin-instance-scope.js";
import { withPluginRetentionOwner } from "./plugin-retention-diagnostics.js";
import { resolvePluginReturnPromise } from "./plugin-return-value.js";
import { getPluginRecordRegistry } from "./registry-lifecycle.js";
import { getPluginRegistryRuntime } from "./registry-runtime-binding.js";
import type { PluginServiceRegistration } from "./registry-types.js";
import { getGatewayContextResolver } from "./runtime/gateway-request-scope.js";
import { runOutsidePluginRuntimeGenerationScope } from "./runtime/generation-scope.js";
import { pluginRuntimeLoaderLogger } from "./runtime/load-context.js";
import { createPluginServiceAutomationCapabilities } from "./service-automation-capabilities.js";
import { createPluginServiceCatalogExports } from "./service-catalog-exports.js";
import { createPluginServiceControlUiIngress } from "./service-control-ui-ingress.js";
import { createPluginServiceDiagnostics } from "./service-diagnostics.js";
import { createPluginServiceHealthReporter } from "./service-health.js";
import { preparePluginServicesOwner } from "./service-lifecycle-owner.js";
import type {
  OwnedPluginService,
  PluginServicesHandle,
  PluginServicesOwner,
  PreparedPluginServicesParams,
  StartPluginServicesParams,
} from "./service-lifecycle.types.js";
import { createPluginServiceNodeInvoker } from "./service-nodes.js";
import { withPluginServiceScheduler } from "./service-scheduler-binding.js";
import { createPluginServiceSchedulerRunner } from "./service-scheduler-context.js";
import { createPluginServiceScheduler } from "./service-scheduler.js";
import { encodeStartupTraceSegment } from "./startup-trace-segment.js";
import type { OpenClawPluginServiceContextV3 } from "./types.js";

export type { PluginServicesHandle } from "./service-lifecycle.types.js";

const log = createSubsystemLogger("plugins");
export const PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS = 5_000;

class PluginServiceTimeoutError extends Error {}

class PluginServiceStopPendingError extends Error {
  constructor(
    message: string,
    readonly settled: Promise<void>,
    cause: unknown,
  ) {
    super(message, { cause });
    // The original stop remains owned even when no recovery observer is admitted.
    void settled.catch(() => {});
  }
}

/** Observe only an issued service stop; mixed or permanent failures remain barriers. */
export function getPluginServiceCleanupSettlement(
  error: unknown,
): { error: AggregateError; settled: Promise<void> } | undefined {
  if (
    !(error instanceof AggregateError) ||
    error.errors.length === 0 ||
    !error.errors.every((failure) => failure instanceof PluginServiceStopPendingError)
  ) {
    return undefined;
  }
  const settled = Promise.all(
    error.errors.map((failure: PluginServiceStopPendingError) => failure.settled),
  ).then(() => {});
  void settled.catch(() => {});
  return { error, settled };
}

const serviceOwners = new WeakMap<PluginServicesHandle, PluginServicesOwner>();

// Long-lived callbacks must not capture the startup-only predecessor and publication callback.
export function startPluginServices({
  previous,
  onHandle,
  ...params
}: StartPluginServicesParams): Promise<PluginServicesHandle> {
  return startPreparedPluginServices({
    ...params,
    owner: preparePluginServicesOwner(
      params.registry,
      previous ? serviceOwners.get(previous) : undefined,
    ),
    publication: { callback: onHandle },
  });
}

async function startPreparedPluginServices({
  scheduler,
  registry,
  config: initialConfig,
  workspaceDir,
  startupTrace,
  broadcastPluginEvent,
  getCronService,
  oneShotStopTimeouts,
  deferStartForPluginIds,
  throwOnStartError,
  owner,
  publication,
}: PreparedPluginServicesParams): Promise<PluginServicesHandle> {
  const { services: ownedServices } = owner;
  for (const entry of ownedServices) {
    if (entry.pendingReload) {
      entry.pendingReload = initialConfig;
    }
  }
  const canStart = (registration: PluginServiceRegistration) =>
    !owner.closed && owner.registrations.has(registration) && !owner.stopped.has(registration);
  const runBeforeDeadline = async (
    run: () => unknown,
    deadline: number | undefined,
    label: string,
    serviceOwner?: string,
  ): Promise<unknown> => {
    const operation = Promise.resolve(run());
    if (deadline === undefined) {
      return operation;
    }
    const remaining = deadline - performance.now();
    const timeoutError = () =>
      new PluginServiceTimeoutError(
        `${label} timed out after ${Math.max(0, remaining)}ms${serviceOwner ? ` (${serviceOwner})` : ""}`,
      );
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        operation,
        remaining <= 0
          ? Promise.reject(timeoutError())
          : new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(timeoutError()), remaining);
              timer.unref?.();
            }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return undefined;
  };
  const beginServiceStop = (entry: OwnedPluginService) => {
    entry.stopRequested = true;
    entry.scheduling.scheduler.beginClose();
    entry.stopNodeInvocations?.();
    void entry.stopControlUiIngress?.();
  };
  const stopService = async (
    entry: OwnedPluginService,
    failures?: unknown[],
    deadline?: number,
    beforeStop?: Promise<unknown>,
  ) => {
    beginServiceStop(entry);
    const recordFailure = (error: unknown) => {
      if (!failures) {
        return;
      }
      if (deadline === undefined) {
        failures.push(error);
        return;
      }
      const message = `plugin service stop failed (plugin=${entry.pluginId}, service=${entry.id}): ${
        error instanceof PluginServiceTimeoutError
          ? error.message
          : `rejected: ${formatErrorMessage(error)}`
      }`;
      if (error instanceof PluginServiceTimeoutError) {
        // Name the plugin/service that blocked shutdown (S-552: close held to watchdog SIGKILL).
        log.warn(message);
      }
      failures.push(
        error instanceof PluginServiceTimeoutError && entry.stopping
          ? new PluginServiceStopPendingError(
              message,
              entry.stopping.then(async () => {
                await entry.cleanupReporting;
                if (entry.cleanupErrors.length) {
                  throw new AggregateError(entry.cleanupErrors, message);
                }
              }),
              error,
            )
          : new Error(message, { cause: error }),
      );
    };
    try {
      const invokeStop = () => {
        const record = entry.registry.plugins.find((candidate) => candidate.id === entry.pluginId);
        const stopRegistry = record
          ? getPluginRecordRegistry(entry.registry, record)
          : entry.registry;
        const scheduled = entry.scheduling.close();
        const ingress = entry.stopControlUiIngress?.();
        const cleanup = () =>
          withPluginHttpRouteRegistry(stopRegistry, () => entry.stop?.(), entry.lease);
        // Cleanup releases transports needed by scheduled callbacks, so invoke it before joining.
        // The scheduler records callback failures; its join only observes physical settlement.
        // An idle scope must preserve the hook's raw result for zero-budget deadlines.
        return scheduled || ingress
          ? Promise.resolve().then(async () => {
              try {
                return await cleanup();
              } finally {
                await scheduled;
                await ingress;
              }
            })
          : cleanup();
      };
      const cleanup = () => {
        if (!entry.stopping) {
          try {
            // A caller can stop waiting, but raw startup must finish before the one final cleanup.
            const ready = beforeStop ? beforeStop.then(() => entry.startup) : entry.startup;
            const stop = () => (ready ? ready.then(invokeStop) : Promise.resolve(invokeStop()));
            // A timed-out start loses execution authority now, but still owns its final stop.
            entry.stopping = entry.startupConsumer
              ? entry.startupConsumer.close(async () => {
                  await stop();
                })
              : stop();
            // Completion follows the attempt across handoff, independently of an observer's deadline.
            void entry.stopping.then(
              () => {
                entry.cleaned = entry.cleanupErrors.length === 0;
                if (entry.cleaned && entry.pendingReload) {
                  entry.owner.resumeReload?.(entry);
                }
              },
              () => {},
            );
          } catch (error) {
            // Cache the exact rejection, including non-Error values thrown by plugin hooks.
            const failure = createDeferredCore();
            failure.reject(error);
            entry.stopping = failure.promise;
          }
        }
        const cleanupPromise = entry.stopping;
        // Track custody separately: an async wrapper can change a zero-budget deadline race.
        // The deadline path already reports the original cleanup rejection.
        // A deadline-bounded stop must not leave its custody pending past that deadline, or a
        // stalled plugin cleanup would keep a shutdown work scope (e.g. the Gateway close scope)
        // from draining and hang close until the hard-exit watchdog SIGKILLs the process (S-552).
        void trackAsyncWork(() =>
          deadline === undefined
            ? cleanupPromise
            : settlesWithin(cleanupPromise, Math.max(0, deadline - performance.now())).then(
                () => {},
                () => {},
              ),
        ).catch(() => {});
        return cleanupPromise;
      };
      await runBeforeDeadline(
        cleanup,
        deadline,
        entry.startup ? "plugin service startup settlement" : "plugin service stop",
      );
      await entry.cleanupReporting;
      entry.cleanupErrors.forEach(recordFailure);
    } catch (err) {
      // Only this issued callback can record its rejection; host admission stays exceptional.
      if (entry.cleanupErrors.includes(err)) {
        await entry.cleanupReporting;
        entry.cleanupErrors.forEach(recordFailure);
        return;
      }
      // A startup observer timeout is not a failure reported by the still-running service.
      if (!entry.startup) {
        entry.health.reportFailure(err);
      }
      log.warn(
        `plugin service degraded (plugin=${entry.pluginId}, service=${entry.id}): ${formatErrorMessage(err)}`,
      );
      // Callback failures are recorded inside their admission; other host failures stay exceptional.
      if (!(err instanceof PluginServiceTimeoutError)) {
        throw err;
      }
      recordFailure(err);
    } finally {
      entry.lease.revoke();
    }
  };
  const stopServices = async (
    reversed: OwnedPluginService[],
    strict: boolean,
    failures: unknown[] | undefined,
    deadline?: number | (() => number),
  ) => {
    const resolveDeadline = () => (typeof deadline === "function" ? deadline() : deadline);
    const oneShotTimeouts = deadline === undefined ? oneShotStopTimeouts : undefined;
    // One-shot registries are already scoped; every cleanup follows the drain, without changing grants.
    const afterDrain = oneShotTimeouts
      ? reversed
      : reversed.filter((entry) => entry.diagnosticsExporter);
    const producers = oneShotTimeouts ? [] : reversed.filter((entry) => !entry.diagnosticsExporter);
    for (const entry of producers) {
      await stopService(entry, failures, resolveDeadline());
    }
    let exporterReady: Promise<unknown> | undefined;
    if (afterDrain.length > 0) {
      const owners = afterDrain
        .map((entry) => `plugin=${entry.pluginId}, service=${entry.id}`)
        .join("; ");
      // Final exporter cleanup follows actual producer cleanup, even after an observer times out.
      const draining = Promise.allSettled([
        ...afterDrain.map((entry) => entry.startup),
        ...producers.map((entry) => entry.stopping),
      ]).then(() =>
        runBeforeDeadline(
          waitForDiagnosticEventsDrained,
          oneShotTimeouts ? performance.now() + oneShotTimeouts.eventDrainMs : resolveDeadline(),
          "plugin diagnostic event drain",
          owners,
        ),
      );
      // A bounded drain failure must not prevent the exporter's final stop from running.
      exporterReady = draining.catch(() => {});
      try {
        await runBeforeDeadline(
          () => draining,
          resolveDeadline(),
          "plugin diagnostic event drain",
          owners,
        );
      } catch (error) {
        log.warn(`plugin diagnostic event drain failed (${owners}): ${formatErrorMessage(error)}`);
        // An unbounded caller still owns the drain rejection; a bounded stop records it and continues.
        if (!strict && !oneShotTimeouts && deadline === undefined) {
          throw error;
        }
        failures?.push(error);
      }
    }
    // Fresh one-shot flush budgets start after drain; absolute replacement deadlines span all phases.
    const stopDeadline = oneShotTimeouts && performance.now() + oneShotTimeouts.serviceStopMs;
    for (const entry of afterDrain) {
      await stopService(entry, failures, stopDeadline ?? resolveDeadline(), exporterReady);
    }
  };
  let reloadTail = Promise.resolve();
  const restartService = async (entry: OwnedPluginService, deferred = false) => {
    const config = entry.pendingReload;
    if (
      !config ||
      !entry.cleaned ||
      !canStart(entry.registration) ||
      deferStartForPluginIds?.has(entry.pluginId)
    ) {
      return;
    }
    delete entry.pendingReload;
    if (deferred) {
      log.warn(
        `plugin service cleanup completed; restarting deferred reload (plugin=${entry.pluginId}, service=${entry.id})`,
      );
    }
    // Config-only restarts need the same startup budget and cleanup custody as replacement candidates.
    await startService(entry.registration, config, undefined, true);
  };
  owner.resumeReload = (entry) => {
    // Follow current ownership and serialize with newer reloads; stop clears the pending intent.
    const resuming = reloadTail.then(async () => {
      await startupSettled;
      await restartService(entry, true);
    });
    reloadTail = resuming.catch((error: unknown) => {
      log.warn(
        `plugin service deferred reload failed (plugin=${entry.pluginId}, service=${entry.id}): ${formatErrorMessage(error)}`,
      );
    });
  };
  const handle: PluginServicesHandle = {
    reload: (config, serviceIds) => {
      const reloading = reloadTail.then(async () => {
        await startupSettled;
        if (owner.closed) {
          throw new Error("Plugin services are stopping");
        }
        const selected = ownedServices.filter((entry) => serviceIds.has(entry.id));
        if (selected.some((entry) => owner.stopped.has(entry.registration))) {
          throw new Error("Plugin services are stopping");
        }
        for (const entry of selected) {
          entry.reloading = reloading;
          entry.pendingReload = config;
          beginServiceStop(entry);
        }
        try {
          await stopServices(
            selected.toReversed(),
            true,
            undefined,
            () => performance.now() + PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS,
          );
          for (const entry of selected) {
            // A timed-out stop retains its resources and pending restart until actual cleanup.
            if (!entry.cleaned && entry.cleanupErrors.length === 0 && entry.pendingReload) {
              log.warn(
                `plugin service restart deferred until cleanup completes (plugin=${entry.pluginId}, service=${entry.id})`,
              );
            }
            await restartService(entry);
          }
        } finally {
          for (const entry of selected) {
            if (entry.reloading === reloading) {
              delete entry.reloading;
            }
          }
        }
      });
      reloadTail = reloading.catch(() => {});
      return reloading;
    },
    stop: (options) => {
      owner.closed ||= options?.pluginIds === undefined;
      for (const registration of owner.registrations) {
        if (!options?.pluginIds || options.pluginIds.has(registration.pluginId)) {
          owner.stopped.add(registration);
        }
      }
      // Stop retains its issued selection even if another handle takes the registrations.
      const selected = ownedServices.filter(
        (entry) => !options?.pluginIds || options.pluginIds.has(entry.pluginId),
      );
      for (const entry of selected) {
        delete entry.pendingReload;
        beginServiceStop(entry);
      }
      const strict = options?.strict === true;
      // A caller-supplied deadline bounds the stop even when it is not strict, so the Gateway
      // close can cap plugin-service shutdown instead of hanging until the watchdog (S-552).
      const deadline =
        options?.deadlineAtMs !== undefined
          ? performance.now() + Math.max(0, options.deadlineAtMs - Date.now())
          : undefined;
      return Promise.resolve().then(async () => {
        const failures: unknown[] = [];
        await stopServices(selected.toReversed(), strict, failures, deadline);
        if (strict && failures.length > 0) {
          throw new AggregateError(failures, "plugin service replacement cleanup failed");
        }
        return failures.length > 0 ? { errors: failures } : undefined;
      });
    },
  };
  serviceOwners.set(handle, owner);
  // The issued handle keeps retained services and failed cleanup even when startup rejects.
  publication.callback?.(handle);
  publication.callback = undefined;

  const startService = async (
    entry: PluginServiceRegistration,
    config: OpenClawConfig,
    failures?: unknown[],
    candidate = false,
  ): Promise<boolean> => {
    const { service, id } = entry;
    const record = registry.plugins.find((plugin) => plugin.id === entry.pluginId);
    const instance = record && getPluginInstance(record);
    // Standalone work keeps its host bindings, but never borrows a caller's reusable readers.
    const runInServiceContext =
      instance?.lifecycle.runInBackgroundContext ??
      (<T>(run: () => T) => readOnlyWorkerScope.exit(run));
    const runServiceCleanup = <T>(run: () => T): T => {
      const shutdownCleanup = isInsideGatewayShutdownCleanupChain()
        ? captureGatewayRootWorkAdmissionContinuationScope()
        : null;
      return pluginInvocationContext.exit(() => {
        const cleanup = () =>
          withPluginRetentionOwner({ serviceId: id }, () =>
            shutdownCleanup ? shutdownCleanup.runSync(run) : run(),
          );
        return instance
          ? instance.runCleanup(() => runInServiceContext(cleanup))
          : runPluginCleanup(service, cleanup);
      });
    };
    const traceName = `sidecars.plugin-services.${encodeStartupTraceSegment(entry.pluginId)}.${encodeStartupTraceSegment(entry.id)}`;
    const lease = createPluginRuntimeCapabilityLease("plugin service");
    const gatewayEvents = createPluginServiceGatewayEvents({
      pluginId: entry.pluginId,
      broadcast: broadcastPluginEvent,
      lease,
    });
    const { health, revoke } = createPluginServiceHealthReporter(entry);
    lease.retain(revoke);
    const runtime = getPluginRegistryRuntime(registry);
    const scheduling = runInServiceContext(() => {
      const runScheduled = createPluginServiceSchedulerRunner({
        registry,
        record,
        instance,
        lease,
      });
      return createPluginServiceScheduler(scheduler, (work) =>
        runScheduled(() => {
          instance?.markServiceSchedulerCall();
          return work();
        }),
      );
    });
    const resolveGatewayContext = runtime ? getGatewayContextResolver(runtime) : undefined;
    const runServiceStart = runInServiceContext(() =>
      createScheduledGatewayRunner(resolveGatewayContext),
    );
    const { getCron, mcpEvents, sessionWork } = createPluginServiceAutomationCapabilities({
      pluginId: entry.pluginId,
      serviceId: entry.id,
      registry,
      signal: scheduling.scheduler.signal,
      lease,
      getCronService,
      resolveGatewayContext,
      isStopping: () => ownedService.owner.closed || ownedService.stopRequested,
    });
    const nodeInvoker = record
      ? createPluginServiceNodeInvoker({
          registry,
          record,
          lease,
          isStopping: () => ownedService.owner.closed || ownedService.stopRequested,
        })
      : undefined;
    const internalDiagnostics = createPluginServiceDiagnostics(entry, lease);
    const controlUiIngress = record
      ? createPluginServiceControlUiIngress({
          registry,
          record,
          lease,
          isStopping: () => ownedService.owner.closed || ownedService.stopRequested,
        })
      : undefined;

    const scopeTraceName = (name: string) =>
      `${traceName}.${name.split(".").map(encodeStartupTraceSegment).join(".")}`;
    const serviceContext: OpenClawPluginServiceContextV3 = {
      sessionWork,
      ...(service.catalogExports && {
        catalogExports: createPluginServiceCatalogExports({
          pluginId: entry.pluginId,
          configPath: service.catalogExports.allowlistPath,
          registry,
          signal: scheduling.scheduler.signal,
          getConfig: () => resolveGatewayContext?.()?.getRuntimeConfig(),
          assertActive: () => {
            lease.assertActive("catalog export");
            if (ownedService.owner.closed || ownedService.stopRequested) {
              throw new Error("Plugin service catalog export stopped");
            }
          },
        }),
      }),
      scheduler: scheduling.scheduler,
      config,
      workspaceDir,
      stateDir: STATE_DIR,
      logger: pluginRuntimeLoaderLogger,
      serviceHealth: health,
      ...(getCron ? { getCron } : {}),
      ...(mcpEvents ? { mcpEvents } : {}),
      ...(nodeInvoker
        ? { invokeNode: nodeInvoker.invoke, openNodeDuplex: nodeInvoker.openDuplex }
        : {}),
      ...(gatewayEvents ? { gatewayEvents } : {}),
      ...(controlUiIngress ? { controlUiIngress: controlUiIngress.factory } : {}),
      ...(startupTrace && {
        startupTrace: {
          measure: (name, run) => startupTrace.measure(scopeTraceName(name), run),
          ...(startupTrace.detail && {
            detail: (name, metrics) => startupTrace.detail?.(scopeTraceName(name), metrics),
          }),
        },
      }),
      ...(internalDiagnostics ? { internalDiagnostics } : {}),
    };
    const recordCleanupFailure = (error: unknown) => {
      ownedService.cleanupErrors.push(error);
      health.reportFailure(error);
      log.warn(
        `plugin service degraded (plugin=${entry.pluginId}, service=${id}): ${formatErrorMessage(error)}`,
      );
    };
    const ownedService: OwnedPluginService = {
      owner,
      cleaned: false,
      cleanupErrors: [],
      id,
      pluginId: entry.pluginId,
      registration: entry,
      registry,
      stopRequested: false,
      stopNodeInvocations: nodeInvoker?.stop,
      stopControlUiIngress: controlUiIngress?.stop,
      diagnosticsExporter: serviceContext.internalDiagnostics !== undefined,
      stop: service.stop
        ? () =>
            runServiceCleanup(() => {
              try {
                const result = withPluginServiceScheduler(scheduling.scheduler, () =>
                  service.stop?.(serviceContext),
                );
                const completion = resolvePluginReturnPromise(result);
                if (!completion) {
                  return result;
                }
                // Keep the original completion for deadlines; join reporting only after settlement.
                ownedService.cleanupReporting = completion.catch(recordCleanupFailure);
                void ownedService.cleanupReporting.catch(() => {});
                return completion;
              } catch (error) {
                return recordCleanupFailure(error);
              }
            })
        : undefined,
      health,
      lease,
      scheduling,
    };
    // Retry in place. A new registration is inserted before retained later declarations,
    // so transfer cannot reorder a dependency behind its already-running consumer.
    const existingIndex = ownedServices.findIndex((current) => current.registration === entry);
    if (existingIndex >= 0) {
      ownedServices[existingIndex] = ownedService;
    } else {
      const declarationIndex = registry.services.indexOf(entry);
      const following = ownedServices.findIndex(
        (current) => registry.services.indexOf(current.registration) > declarationIndex,
      );
      ownedServices.splice(following < 0 ? ownedServices.length : following, 0, ownedService);
    }
    owner.attempts.set(entry, ownedService);
    try {
      const invokeStart = async () => {
        const settled = createDeferredCore();
        ownedService.startup = settled.promise;
        try {
          ownedService.startupConsumer = instance?.retainConsumer(undefined, registry, "work", {
            reason: "service-start",
            owner: { serviceId: id },
          });
          const start = () =>
            withPluginRetentionOwner({ serviceId: id }, () =>
              withPluginServiceScheduler(scheduling.scheduler, () => service.start(serviceContext)),
            );
          // Reload may originate in an RPC or tool; background work captures
          // service-owned Gateway/worker context, never that caller's authority or generation.
          await runOutsideOperatorToolGatewayAuthority(() =>
            runOutsidePluginRuntimeGenerationScope(() =>
              pluginInvocationContext.exit(() =>
                pluginInstanceInvocation.exit(() =>
                  runServiceStart(async () =>
                    withPluginHttpRouteRegistry(
                      registry,
                      () =>
                        ownedService.startupConsumer
                          ? ownedService.startupConsumer.run(start)
                          : start(),
                      lease,
                    ),
                  ),
                ),
              ),
            ),
          );
        } finally {
          // Failed-start rollback waits on raw work, never on the rollback that follows it.
          ownedService.startupConsumer?.release();
          ownedService.startupConsumer = undefined;
          ownedService.startup = undefined;
          settled.resolve();
        }
      };
      // Bound candidate observation only; raw completion remains owned by the entry.
      await runBeforeDeadline(
        () => (startupTrace ? startupTrace.measure(traceName, invokeStart) : invokeStart()),
        candidate ? performance.now() + PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS : undefined,
        "plugin service startup",
        `${entry.pluginId}/${id}`,
      );
    } catch (err) {
      failures?.push(err);
      serviceContext.serviceHealth?.reportFailure(err);
      log.error(
        `plugin service failed (${id}, plugin=${entry.pluginId}, root=${entry.rootDir ?? "unknown"}): ${formatErrorMessage(err)}`,
      );
      if (candidate && err instanceof PluginServiceTimeoutError) {
        ownedService.owner.stopped.add(entry);
        ownedService.lease.revoke();
        // Detached cleanup already logs failures; its original entry.stopping
        // rejection remains owned by every later awaited stop.
        void stopService(ownedService).catch(() => {});
        return false;
      }
      // A failed start can already own resources; revoke events only after its cleanup runs.
      // Bound the cleanup: callers await startPluginServices without a timeout, so a hung
      // stop here would wedge plugin reload/startup forever.
      await stopService(
        ownedService,
        failures,
        performance.now() + PLUGIN_SERVICE_REPLACEMENT_STOP_TIMEOUT_MS,
      );
      return false;
    }
    return true;
  };
  let failedCount = 0;
  const startupSettled = (async () => {
    // The previous owner's completion clears every marker, including later retained services.
    const reloads = new Map(ownedServices.map((entry) => [entry.registration, entry.reloading]));
    for (const entry of registry.services) {
      if (owner.closed) {
        break;
      }
      if (deferStartForPluginIds?.has(entry.pluginId)) {
        continue;
      }
      if (!canStart(entry)) {
        if (throwOnStartError && owner.stopped.has(entry)) {
          throw new Error(
            `Previous plugin service cleanup remains pending (${entry.pluginId}/${entry.id})`,
          );
        }
        continue;
      }
      const retained = ownedServices.find((service) => service.registration === entry);
      if (retained) {
        const reloading = reloads.get(entry);
        if (!reloading && !retained.pendingReload) {
          continue;
        }
        await reloading;
        if (!retained.cleaned || !canStart(entry)) {
          continue;
        }
        delete retained.pendingReload;
      }
      const failures: unknown[] = [];
      if (!(await startService(entry, initialConfig, failures, throwOnStartError === true))) {
        failedCount += 1;
        if (throwOnStartError) {
          throw new AggregateError(failures, "plugin services failed to start");
        }
      }
    }
  })();
  await startupSettled;
  startupTrace?.detail?.("sidecars.plugin-services.summary", [
    ["serviceCount", registry.services.length],
    ["startedCount", ownedServices.length - failedCount],
    ["failedCount", failedCount],
  ]);
  return handle;
}
