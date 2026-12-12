// Starts delayed maintenance, cron, recovery, and pricing refresh work.
import { getRuntimeConfig } from "../config/config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { CronStoreSelectionRequiredError } from "../cron/store/selection-error.js";
import { outboundDeliveryNotifications } from "../infra/delivery-queue-cache.js";
import {
  captureDeliveryQueueStateContext,
  resolveDeliveryQueueStateEnv,
  type DeliveryQueueStateContext,
} from "../infra/delivery-queue-sqlite.js";
import { computeBackoffMs } from "../infra/delivery-recovery.shared.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { isMemoryPressureHigh } from "../infra/host-memory.js";
import type { DeliverOutboundPayloadsParams } from "../infra/outbound/deliver.js";
import {
  schedulePendingSessionDeliveries,
  startSessionDeliveryRuntime,
} from "../infra/session-delivery-queue-runtime.js";
import { getQueueSize } from "../process/command-queue.js";
import {
  getActiveGatewayRootWorkCount,
  isGatewayRestartDrainError,
  isGatewayWorkAdmissionClosed,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { CommandLane } from "../process/lanes.js";
import {
  startAgentExecCgroupCleanup,
  sweepAgentExecCgroups,
} from "../process/linux-exec-cgroup.js";
import { startSessionUpstreamMonitor } from "../sessions/session-upstream-monitor.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { withAuthorizedQueuedConversationDelivery } from "./conversation-route-ownership.js";
import {
  createScheduledGatewayRunner,
  fenceScheduledGatewayContextResolver,
} from "./scheduled-run-gateway-context.js";
import type { GatewayCronState } from "./server-cron-contract.js";
import type { GatewayCronReconciliation } from "./server-cron-reconciled.js";
import { scheduleGatewayIdleTask } from "./server-idle-task.js";
import {
  clearGatewayMaintenanceHandles,
  type GatewayMaintenanceHandles,
} from "./server-maintenance-lifecycle.js";
import type { GatewayContextResolver } from "./server-methods/types.js";
import type { GatewayRuntimeServiceLogger } from "./server-runtime-service-shared.js";
import type { GatewaySessionFactsBackfillScheduler } from "./server-startup-session-migration.js";
import { measureStartup } from "./server-startup-trace.js";
import { reportSessionAutomationSourceLoadFailed } from "./session-automation-index.js";
export { scheduleGatewayIdleTask, type GatewayIdleTaskHandle } from "./server-idle-task.js";
export { startGatewayChannelHealthMonitor } from "./server-runtime-startup-services.js";

type StartupMaintenanceParams = Parameters<
  typeof import("./server-startup-plugins.js").runGatewayPostReadyStartupMaintenance
>[0];
type GatewayStartupMaintenance = {
  startupSessionDatabases: StartupMaintenanceParams["databases"];
  pluginRuntime: { registry: ReturnType<StartupMaintenanceParams["getPluginRegistry"]> };
  pluginMetadataSnapshot?: StartupMaintenanceParams["pluginMetadataSnapshot"];
  startupTrace?: StartupMaintenanceParams["startupTrace"];
};
type GatewayPostReadyLogger = StartupMaintenanceParams["log"];

/** Starts cron without making the surrounding startup or reload transaction wait. */
export function startGatewayCronWithLogging(params: {
  cronState: GatewayCronState;
  cronReconciliation: GatewayCronReconciliation;
  reason: "startup" | "reload";
  config: OpenClawConfig;
  onStartError?: (error: unknown) => void;
  logCron: { error: (message: string) => void };
}): void {
  const reconciliation = params.cronReconciliation.arm({
    reason: params.reason,
    config: params.config,
    cronState: params.cronState,
  });
  void runInDetachedAsyncContext(() =>
    runWithGatewayIndependentRootWorkAdmission(async () => {
      try {
        await params.cronState.cron.start();
        await reconciliation.complete();
      } catch (err) {
        params.logCron.error(`failed to start: ${String(err)}`);
        reportSessionAutomationSourceLoadFailed(err);
        if (err instanceof CronStoreSelectionRequiredError) {
          return;
        }
        // Recovery callbacks must run before this independent root releases its
        // admission fence; restart and suspension cannot race past this point.
        params.onStartError?.(err);
      }
    }, "runtime:cron-start").catch((err: unknown) => {
      if (!isGatewayRestartDrainError(err)) {
        params.logCron.error(`failed to enter start root: ${String(err)}`);
      }
    }),
  );
}

/** Schedules post-ready maintenance and cleans up if shutdown wins the race. */
export function scheduleGatewayPostReadyMaintenance(params: {
  scheduler: GatewayScheduler;
  signal: AbortSignal;
  delayMs: number;
  isClosing: () => boolean;
  waitForPostReadyWork: () => Promise<void>;
  scheduleSessionFactsBackfill?: GatewaySessionFactsBackfillScheduler;
  startupMaintenance: GatewayStartupMaintenance;
  startMaintenance: () => Promise<GatewayMaintenanceHandles | null>;
  applyMaintenance: (maintenance: GatewayMaintenanceHandles) => Promise<void> | void;
  shouldStartCron: () => boolean;
  markCronStartHandled: () => void;
  cronState: GatewayCronState;
  cronReconciliation: GatewayCronReconciliation;
  cronConfig: OpenClawConfig;
  logCron: { error: (message: string) => void };
  log: GatewayPostReadyLogger;
  recordPostReadyMemory: () => void;
}): void {
  const isRecovering = () =>
    getQueueSize(CommandLane.Background) > 0 ||
    getQueueSize(CommandLane.RestartRecovery) > 0 ||
    getActiveGatewayRootWorkCount({ excludeCurrent: true }) > 0;
  const idle = {
    scheduler: params.scheduler,
    delayMs: params.delayMs,
    retryDelayMs: Math.max(1_000, params.delayMs),
    isClosing: () => params.signal.aborted || params.isClosing(),
    isBusy: () => isRecovering() || isMemoryPressureHigh(),
    waitForReady: params.waitForPostReadyWork,
    log: params.log,
  };
  if (process.platform === "linux") {
    startAgentExecCgroupCleanup(
      AbortSignal.any([params.signal, params.scheduler.signal]),
      params.log,
    );
    scheduleGatewayIdleTask({
      ...idle,
      id: "database:page-cache",
      // Reclaim remains useful under memory pressure; defer the warmer's import below.
      isBusy: isRecovering,
      repeatDelayMs: 15 * 60 * 1000,
      errorMessage: "database page-cache probe failed",
      run: async (signal) => {
        void sweepAgentExecCgroups();
        if (isMemoryPressureHigh()) {
          return;
        }
        try {
          const { warmGatewayDatabasePageCache } = await import("./server-database-page-cache.js");
          signal.throwIfAborted();
          await warmGatewayDatabasePageCache({
            databases: params.startupMaintenance.startupSessionDatabases,
            signal,
            startupTrace: params.startupMaintenance.startupTrace,
            log: params.log,
          });
        } catch (error) {
          if (!signal.aborted && !params.isClosing()) {
            params.log.warn(`database page-cache probe failed: ${String(error)}`);
          }
        }
      },
    });
  }
  scheduleGatewayIdleTask({
    ...idle,
    id: "startup:database-maintenance",
    errorMessage: "Gateway post-ready startup maintenance failed",
    run: async (signal) => {
      await measureStartup(
        params.startupMaintenance.startupTrace,
        "post-ready.startup-maintenance",
        async () => {
          const { runGatewayPostReadyStartupMaintenance } =
            await import("./server-startup-plugins.js");
          signal.throwIfAborted();
          await runGatewayPostReadyStartupMaintenance({
            getConfig: getRuntimeConfig,
            getPluginRegistry: () => params.startupMaintenance.pluginRuntime.registry,
            pluginMetadataSnapshot: params.startupMaintenance.pluginMetadataSnapshot,
            databases: params.startupMaintenance.startupSessionDatabases,
            startupTrace: params.startupMaintenance.startupTrace,
            signal,
            log: params.log,
          });
        },
      );
    },
  });
  params.scheduler.schedule({
    id: "startup:maintenance",
    delayMs: params.delayMs,
    run: async () => {
      if (params.isClosing()) {
        return undefined;
      }
      // Wait outside admission: a root held here would keep lean's post-ready release busy.
      await params.waitForPostReadyWork();
      if (params.isClosing() || params.signal.aborted) {
        return undefined;
      }
      return runWithGatewayIndependentRootWorkAdmission(
        async () => {
          if (params.isClosing() || params.signal.aborted) {
            return;
          }
          try {
            // Registration must not wait for optional globally idle maintenance.
            params.scheduleSessionFactsBackfill?.(
              params.startupMaintenance.startupSessionDatabases,
            );
            if (!params.isClosing()) {
              const maintenance = await params.startMaintenance();
              if (params.isClosing()) {
                // Startup may publish maintenance after shutdown has already fenced new work.
                await clearGatewayMaintenanceHandles(maintenance);
              } else if (maintenance) {
                await params.applyMaintenance(maintenance);
              }
            }
          } catch (err) {
            params.log.warn(`gateway post-ready maintenance startup failed: ${String(err)}`);
          }
          if (!params.isClosing() && params.shouldStartCron()) {
            params.markCronStartHandled();
            startGatewayCronWithLogging({
              cronState: params.cronState,
              cronReconciliation: params.cronReconciliation,
              reason: "startup",
              config: params.cronConfig,
              logCron: params.logCron,
            });
          }
          if (!params.isClosing()) {
            params.recordPostReadyMemory();
          }
        },
        "runtime:maintenance",
        params.signal,
      ).catch((err: unknown) => {
        const ownedCancellation =
          params.signal.aborted &&
          (err === params.signal.reason ||
            (err instanceof Error && err.cause === params.signal.reason));
        if (!ownedCancellation) {
          params.log.warn(`gateway post-ready maintenance deferred task failed: ${String(err)}`);
        }
      });
    },
  });
}

const RECOVERY_SHUTDOWN_STILL_PENDING_WARN_MS = 5_000;

function startPendingOutboundDeliveryRecovery(params: {
  scheduler: GatewayScheduler;
  cfg: OpenClawConfig;
  log: GatewayRuntimeServiceLogger;
}): () => Promise<void> {
  const recoveryContext = captureDeliveryQueueStateContext();
  const scheduler = params.scheduler.scope();
  const { signal } = scheduler;
  let initialPass = true;
  let pending = false;
  let pendingNextAttemptAtMs: number | undefined;
  let inFlight: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;
  let logRecovery: ReturnType<GatewayRuntimeServiceLogger["child"]> | undefined;

  const recover = (): Promise<void> | undefined => {
    if (signal.aborted || inFlight) {
      return undefined;
    }
    pending = false;
    const recovery = runWithGatewayIndependentRootWorkAdmission(async () => {
      if (signal.aborted) {
        return;
      }
      const { drainPendingDeliveriesCore, recoverPendingDeliveries } =
        await import("../infra/outbound/delivery-queue-recovery.js");
      const { deliverOutboundPayloadsInternal } = await import("../infra/outbound/deliver.js");
      if (signal.aborted) {
        return;
      }
      const deliver = (
        deliveryParams: DeliverOutboundPayloadsParams,
        stateContext?: DeliveryQueueStateContext,
      ) => {
        const completion = deliveryParams.deliveryCompletion;
        const attemptAuthority =
          completion?.kind === "conversation"
            ? completion
            : deliveryParams.conversationDeliveryAttemptAuthority;
        if (!attemptAuthority) {
          return deliverOutboundPayloadsInternal(deliveryParams, stateContext);
        }
        return deliverOutboundPayloadsInternal(
          {
            ...deliveryParams,
            withDirectAdapterHandoff: (initiate) =>
              withAuthorizedQueuedConversationDelivery(
                {
                  readCurrentConfig: getRuntimeConfig,
                  operationId: attemptAuthority.operationId,
                  routeFingerprint: attemptAuthority.routeFingerprint ?? "",
                },
                {
                  agentId: attemptAuthority.agentId,
                  ...(attemptAuthority.storePath ? { storePath: attemptAuthority.storePath } : {}),
                  env: resolveDeliveryQueueStateEnv(
                    deliveryParams.deliveryQueueStateDir,
                    stateContext,
                  ),
                },
                initiate,
              ),
          },
          stateContext,
        );
      };
      const recoveryLog = (logRecovery ??= params.log.child("delivery-recovery"));
      const options = {
        deliver,
        log: recoveryLog,
        cfg: initialPass ? params.cfg : getRuntimeConfig(),
        shouldContinue: () => !signal.aborted,
        onPending: schedule,
      };
      if (initialPass) {
        initialPass = false;
        const { countPendingDeliveryQueueEntries } =
          await import("../infra/delivery-queue-sqlite.js");
        const {
          LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
          OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
          OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
        } = await import("../infra/outbound/delivery-queue-namespaces.js");
        const diagnoseLegacy = async () => {
          const remaining = await countPendingDeliveryQueueEntries(
            [
              LEGACY_OUTBOUND_DELIVERY_QUEUE_NAME,
              OUTBOUND_LEGACY_PREPARATION_QUEUE_NAME,
              OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
            ],
            undefined,
            recoveryContext,
          );
          if (!signal.aborted && remaining > 0) {
            recoveryLog.warn(
              `${remaining} legacy outbound deliveries need repair. Stop the Gateway and run openclaw doctor --fix.`,
            );
          }
        };
        const settled = await Promise.allSettled([
          diagnoseLegacy(),
          recoverPendingDeliveries(options, deliver, recoveryContext),
        ]);
        for (const result of settled) {
          if (result.status === "rejected") {
            schedule();
            params.log.error(`Delivery recovery failed: ${String(result.reason)}`);
          }
        }
        return;
      }
      await drainPendingDeliveriesCore(
        {
          ...options,
          drainKey: "gateway:outbound",
          logLabel: "Outbound delivery retry",
          selectEntry: () => ({ match: true, bypassBackoff: false }),
        },
        deliver,
        recoveryContext,
      );
    }, "runtime:delivery-recovery").catch((err: unknown) => {
      pending = true;
      params.log.error(`Delivery recovery failed: ${String(err)}`);
    });
    const settled: Promise<void> = recovery.finally(() => {
      inFlight = null;
      if (pending) {
        armScheduledRecovery();
      }
    });
    inFlight = settled;
    return settled;
  };

  const schedule = (nextAttemptAtMs?: number) => {
    // Keep enqueues arriving during a scan for its successor, even if that scan was empty.
    pending = true;
    pendingNextAttemptAtMs =
      nextAttemptAtMs === undefined
        ? pendingNextAttemptAtMs
        : Math.min(pendingNextAttemptAtMs ?? nextAttemptAtMs, nextAttemptAtMs);
    if (!inFlight) {
      armScheduledRecovery();
    }
  };

  const armScheduledRecovery = () => {
    // Wake when the queue owner reports the earliest actionable row instead of
    // re-scanning the whole backoff window every base interval. The owner reports
    // wall-clock instants, so convert through this scheduler scope's clock.
    const nextAttemptAtMs = pendingNextAttemptAtMs;
    pendingNextAttemptAtMs = undefined;
    const delayMs =
      nextAttemptAtMs === undefined
        ? computeBackoffMs(1)
        : Math.max(0, nextAttemptAtMs - scheduler.now());
    scheduler.schedule({
      id: "delivery:outbound-recovery",
      delayMs,
      mode: "earliest",
      run: () =>
        // A suspension makes the reported boundary stale; resume on the base cadence.
        // Return the scan so the scheduler keeps its completion and arms the successor.
        isGatewayWorkAdmissionClosed() ? schedule() : recover(),
    });
  };
  outboundDeliveryNotifications.onEnqueued = (stateDir) => {
    if (stateDir === recoveryContext.stateDir) {
      runInDetachedAsyncContext(schedule);
    }
  };
  void (isGatewayWorkAdmissionClosed() ? schedule() : recover());
  return () => {
    if (stopPromise) {
      return stopPromise;
    }
    outboundDeliveryNotifications.onEnqueued = () => {};
    const scheduled = scheduler.stop();
    const recovery = inFlight;
    if (!recovery) {
      return (stopPromise = scheduled);
    }
    const stillPendingTimer = setTimeout(() => {
      (logRecovery ??= params.log.child("delivery-recovery")).warn(
        `delivery recovery is still pending after ${RECOVERY_SHUTDOWN_STILL_PENDING_WARN_MS}ms; waiting before runtime teardown`,
      );
    }, RECOVERY_SHUTDOWN_STILL_PENDING_WARN_MS);
    stillPendingTimer.unref?.();
    // Provider dispatch is not generically cancellable. Keep its runtime alive
    // until the admitted recovery settles; the process watchdog owns forced exit.
    stopPromise = Promise.all([scheduled, recovery])
      .then(() => {})
      .finally(() => {
        clearTimeout(stillPendingTimer);
      });
    return stopPromise;
  };
}

function startPendingSessionDeliveryRuntime(params: {
  scheduler: GatewayScheduler;
  deps: import("../cli/deps.types.js").CliDeps;
  log: GatewayRuntimeServiceLogger;
  maxEnqueuedAt: number;
  resolveGatewayContext?: GatewayContextResolver;
}): () => Promise<void> {
  const queueContext = captureOpenClawStateWorkerContext();
  const scheduler = params.scheduler.scope();
  const { signal } = scheduler;
  const runDelivery = createScheduledGatewayRunner(
    fenceScheduledGatewayContextResolver(params.resolveGatewayContext),
  );
  let stopPromise: Promise<void> | undefined;
  let stopRuntime: (() => Promise<void>) | undefined;
  // Publish ready state before draining already-produced media delivery.
  scheduler.schedule({
    id: "delivery:session-recovery",
    delayMs: 1_250,
    run: () =>
      runWithGatewayIndependentRootWorkAdmission(
        async () => {
          const {
            deliverQueuedSessionDelivery,
            recoverPendingProducedSessionDeliveries,
            settleQueuedSessionDelivery,
          } = await import("./server-restart-sentinel.js");
          if (signal.aborted) {
            return;
          }
          const logRecovery = params.log.child("session-delivery-recovery");
          stopRuntime = startSessionDeliveryRuntime({
            scheduler: params.scheduler,
            queueContext,
            deliver: (entry, { queueContext: deliveryContext }) =>
              runDelivery(() =>
                deliverQueuedSessionDelivery({
                  deps: params.deps,
                  entry,
                  queueContext: deliveryContext,
                  resolveGatewayContext: params.resolveGatewayContext,
                }),
              ),
            log: logRecovery,
            onSettled: settleQueuedSessionDelivery,
          });
          try {
            await runDelivery(() =>
              recoverPendingProducedSessionDeliveries({
                deps: params.deps,
                queueContext,
                log: logRecovery,
                maxEnqueuedAt: params.maxEnqueuedAt,
                resolveGatewayContext: params.resolveGatewayContext,
              }),
            );
          } finally {
            // Recovery and scheduling are independent safeguards. A transient
            // recovery failure must not leave persisted rows without timers.
            if (!signal.aborted) {
              await schedulePendingSessionDeliveries();
            }
          }
        },
        "runtime:session-delivery-recovery",
        signal,
      ).catch((err: unknown) => {
        const ownedCancellation =
          signal.aborted &&
          (err === signal.reason || (err instanceof Error && err.cause === signal.reason));
        if (!ownedCancellation && !isGatewayRestartDrainError(err)) {
          params.log.error(`Session delivery recovery failed: ${String(err)}`);
        }
      }),
  });
  return () => {
    // Cancel queued admission, but join imports and work already admitted before their runtime closes.
    stopPromise ??= Promise.all([scheduler.stop(), stopRuntime?.()]).then(() => {});
    return stopPromise;
  };
}

/** Activates background gateway services after core runtime startup is ready. */
export function activateGatewayScheduledServices(params: {
  scheduler: GatewayScheduler;
  minimalTestGateway: boolean;
  cfgAtStart: OpenClawConfig;
  deps: import("../cli/deps.types.js").CliDeps;
  sessionDeliveryRecoveryMaxEnqueuedAt: number;
  log: GatewayRuntimeServiceLogger;
  resolveGatewayContext?: GatewayContextResolver;
}): { stopScheduledServices: () => Promise<void>; stopDeliveryRecovery: () => Promise<void> } {
  if (params.minimalTestGateway) {
    // Minimal gateways keep handles callable but inert so tests can share shutdown paths with
    // production starts without launching background loops.
    return {
      stopScheduledServices: async () => {},
      stopDeliveryRecovery: async () => {},
    };
  }
  const { scheduler } = params;
  const sessionUpstreamMonitor = startSessionUpstreamMonitor({ scheduler });
  const stopSessionDeliveryRuntime = startPendingSessionDeliveryRuntime({
    scheduler,
    deps: params.deps,
    log: params.log,
    maxEnqueuedAt: params.sessionDeliveryRecoveryMaxEnqueuedAt,
    ...(params.resolveGatewayContext
      ? { resolveGatewayContext: params.resolveGatewayContext }
      : {}),
  });
  const stopOutboundDeliveryRecovery = startPendingOutboundDeliveryRecovery({
    scheduler,
    cfg: params.cfgAtStart,
    log: params.log,
  });
  let deliveryRecoveryStopPromise: Promise<void> | undefined;
  const stopDeliveryRecovery = () => {
    // Both owners fence synchronously before the close prelude awaits either.
    deliveryRecoveryStopPromise ??= Promise.all([
      stopOutboundDeliveryRecovery(),
      stopSessionDeliveryRuntime(),
    ]).then(() => {});
    return deliveryRecoveryStopPromise;
  };
  let scheduledServicesStopPromise: Promise<void> | undefined;
  const stopScheduledServices = () => {
    scheduledServicesStopPromise ??= Promise.all([
      stopDeliveryRecovery(),
      sessionUpstreamMonitor.stop(),
    ]).then(() => {});
    return scheduledServicesStopPromise;
  };
  return {
    stopScheduledServices,
    stopDeliveryRecovery,
  };
}
