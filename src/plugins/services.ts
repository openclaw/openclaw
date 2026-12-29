import { publishChangedFastModeSupport } from "../agents/fast-mode-support.js";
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
import { matchesProviderPluginRef } from "./provider-registry-shared.js";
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

export type { PluginServiceStop, PluginServicesHandle } from "./service-lifecycle.types.js";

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
    void settled.catch(() => {});
  }
}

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
            const ready = beforeStop ? beforeStop.then(() => entry.startup) : entry.startup;
            const stop = () => (ready ? ready.then(invokeStop) : Promise.resolve(invokeStop()));
            entry.stopping = entry.startupConsumer
              ? entry.startupConsumer.close(async () => {
                  await stop();
                })
              : stop();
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
            const failure = createDeferredCore();
            failure.reject(error);
            entry.stopping = failure.promise;
          }
        }
        const cleanupPromise = entry.stopping;
        void trackAsyncWork(() => cleanupPromise).catch(() => {});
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
      if (entry.cleanupErrors.includes(err)) {
        await entry.cleanupReporting;
        entry.cleanupErrors.forEach(recordFailure);
        return;
      }
      if (!entry.startup) {
        entry.health.reportFailure(err);
      }
      log.warn(
        `plugin service degraded (plugin=${entry.pluginId}, service=${entry.id}): ${formatErrorMessage(err)}`,
      );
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
        if (!strict && !oneShotTimeouts) {
          throw error;
        }
        failures?.push(error);
      }
    }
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
    await startService(entry.registration, config, undefined, true);
  };
  owner.resumeReload = (entry) => {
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
    stop: (request) => {
      const options = request && "strict" in request ? request : undefined;
      owner.closed ||= options?.pluginIds === undefined;
      for (const registration of owner.registrations) {
        if (!options?.pluginIds || options.pluginIds.has(registration.pluginId)) {
          owner.stopped.add(registration);
        }
      }
      const selected = ownedServices.filter(
        (entry) => !options?.pluginIds || options.pluginIds.has(entry.pluginId),
      );
      for (const entry of selected) {
        delete entry.pendingReload;
        beginServiceStop(entry);
      }
      const strict = options?.strict === true;
      const deadline =
        strict && options?.deadlineAtMs !== undefined
          ? performance.now() + Math.max(0, options.deadlineAtMs - Date.now())
          : undefined;
      const stopEntries = (entries: OwnedPluginService[]) =>
        Promise.resolve().then(async () => {
          const failures: unknown[] = [];
          await stopServices(entries.toReversed(), strict, failures, deadline);
          if (strict && failures.length > 0) {
            throw new AggregateError(failures, "plugin service replacement cleanup failed");
          }
          return failures.length > 0 ? { errors: failures } : undefined;
        });
      if (request && "deferDiagnosticsExporters" in request && !oneShotStopTimeouts) {
        const exporters = selected.filter((entry) => entry.diagnosticsExporter);
        if (exporters.length) {
          const producers = stopEntries(selected.filter((entry) => !entry.diagnosticsExporter));
          request.deferDiagnosticsExporters(async () => {
            await Promise.allSettled([producers]);
            return stopEntries(exporters);
          });
          return producers;
        }
      }
      return stopEntries(selected);
    },
  };
  serviceOwners.set(handle, owner);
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
      const fastModeProviders = registry.providers
        .filter(
          ({ pluginId, provider }) =>
            pluginId === entry.pluginId && provider.resolveFastModeSupport,
        )
        .map(({ provider }) => provider);
      return createPluginServiceScheduler(scheduler, (work) =>
        runScheduled(async () => {
          instance?.markServiceSchedulerCall();
          try {
            return await work();
          } finally {
            if (fastModeProviders.length > 0 && lease.isActive()) {
              publishChangedFastModeSupport(entry.pluginId, (context) =>
                fastModeProviders
                  .find((provider) => matchesProviderPluginRef(provider, context.provider))
                  ?.resolveFastModeSupport?.(context),
              );
            }
          }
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
          ownedService.startupConsumer?.release();
          ownedService.startupConsumer = undefined;
          ownedService.startup = undefined;
          settled.resolve();
        }
      };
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
        void stopService(ownedService).catch(() => {});
        return false;
      }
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
