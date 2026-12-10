import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import * as restartTrace from "../../gateway/restart-trace.js";
import type { startGatewayServer } from "../../gateway/server.js";
import type { GatewayInstallationReplacement } from "../../gateway/stale-install.js";
import { prepareChildRuntimeViability } from "../../infra/child-runtime-viability.js";
import { startDiagnosticsTimeline } from "../../infra/diagnostics-timeline.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createGatewayActiveWorkSnapshot } from "../../infra/gateway-active-work.js";
import type { GatewayBootLifecycleCompletion } from "../../infra/gateway-boot-lifecycle.js";
import { consumeGatewaySuspendHandoff } from "../../infra/gateway-suspend-coordinator.js";
import type { GatewayRestartIntent } from "../../infra/restart-intent.js";
import { findStartupMaintenanceRequiredError } from "../../infra/startup-maintenance-required.js";
import { isTailscaleServeAuthenticationRequiredError } from "../../infra/tailscale-backend-ready.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import type { GatewayDrainReason } from "../../process/gateway-work-admission.js";
import { runWithProcessCleanupBudget } from "../../process/supervisor/cleanup-budget.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { releaseOpenClawStateDatabaseCustody } from "../../state/openclaw-state-db-cache.js";
import { shouldPreserveGatewayProcessArgv } from "../gateway-run-argv.js";
import { handOffGatewayStartupSignals, registerSignalExitOwner } from "../signal-exit-barrier.js";
import { measureGatewayBootstrapStep } from "../startup-trace.js";
import { createGatewayHostLifecycle } from "./host-lifecycle.js";
import { installGatewayHostLifeline } from "./host-lifeline.js";
import { createGatewayRunCleanup } from "./run-loop-cleanup.js";
import * as loopExit from "./run-loop-exit.js";
import {
  isUpdateProcessRestartReason,
  registerGatewayRunInstallationReplacement,
  resolveGatewayRunSignalRequestUpgrade,
  sameManagedUpdateOwner,
  type GatewayRunSignalAction,
  type GatewayRunSignalContext,
  type GatewayRunSignalRequest,
} from "./run-loop-request.js";
import { resolveGatewayShutdownBudget } from "./run-loop-shutdown-budget.js";
import * as loopCompletion from "./run-loop-shutdown-format.js";
import { createGatewayRunSignals } from "./run-loop-signals.js";
import { settleGatewayStartupFailure } from "./run-loop-startup-failure.js";
import { createGatewayStartupWatchdog } from "./run-loop-startup-watchdog.js";
import {
  createGatewayRestartRecovery,
  createGatewayStartupOperations,
  prepareGatewayRestartIteration,
  prepareGatewayRunLoop,
  type GatewayRunLoopParams,
} from "./run-loop-startup.js";
import {
  createGatewayRunTerminal,
  type GatewayShutdownFailure as ShutdownFailure,
} from "./run-loop-terminal.js";
import type { ShutdownHardExitWatchdog } from "./shutdown-hard-exit.js";
import { GatewayUpdateSuccessor } from "./update-successor.js";
const gatewayLog = createSubsystemLogger("gateway");
const HARD_EXIT_WATCHDOG_GRACE_MS = 2_000;

export async function runGatewayLoop(params: GatewayRunLoopParams): Promise<number> {
  startDiagnosticsTimeline(params.ownsProcessLifecycle === true);
  // Give macOS/BSD lock readers a Gateway role when they see only process.title.
  if (process.title === "openclaw" && !shouldPreserveGatewayProcessArgv(process.argv)) {
    process.title = "openclaw-gateway";
  }
  const initial = await prepareGatewayRunLoop(params, gatewayLog);
  const {
    lifecycleRuntime: eagerLifecycleRuntime,
    supervisor,
    supervisorMode,
    restartDecision,
    startupBudget,
  } = initial;
  let lock = initial.lock;
  const cleanup = createGatewayRunCleanup(
    params.ownsProcessLifecycle,
    eagerLifecycleRuntime,
    gatewayLog,
    () => foregroundUpdateClosed,
    () => (runtimeResourcesRetained = true),
    () => finishLoop(1),
  );
  let server: Awaited<ReturnType<typeof startGatewayServer>> | null = null;
  let startupWork: Promise<unknown> | undefined;
  let terminalExitCode: number | undefined;
  let hostLifecycle: ReturnType<typeof createGatewayHostLifecycle> | undefined;
  let startupOperations = createGatewayStartupOperations();
  let runtimeResetPending = false;
  let runtimeResourcesRetained = false;
  let terminalHostedStop: ReturnType<typeof createGatewayHostLifecycle> | undefined;
  let shuttingDown = false;
  let hostExitRequested = false;
  let hostExitCode = 0;
  let hostExitReason: GatewayDrainReason | undefined;
  let releaseHostLifeline: (() => void) | undefined;
  let releaseOutputOwner: (() => void) | undefined;
  const requestWatchdogs = new Set<() => void>();
  let forcedExitStarted = false;
  let restartResolver: (() => void) | null = null;
  // The HTTP server can report ready before params.start returns its close handle.
  // Defer lifecycle signals from that window until the loop can close and advance.
  let pendingStartupRequest: GatewayRunSignalRequest | null = null;
  let activeRestartRequest: GatewayRunSignalRequest | null = null;
  const updateSuccessor = new GatewayUpdateSuccessor(gatewayLog, eagerLifecycleRuntime);
  let foregroundUpdateClosed = false;
  let forceActiveRestartExit: (() => void) | null = null;
  let installationReplacement: GatewayInstallationReplacement | undefined;
  let pendingRestartCompletion: GatewayBootLifecycleCompletion | undefined;
  let bootCompletion: Promise<void> | undefined;
  const completeBoot = (completion: GatewayBootLifecycleCompletion) => {
    pendingRestartCompletion = undefined;
    bootCompletion = Promise.resolve(
      params.completeBoot?.(
        loopCompletion.formatBootCompletionContext(completion, installationReplacement?.reason),
      ),
    );
    cleanup.retain(bootCompletion);
  };
  let startupFailedWithoutServerHandle = false;
  const restartRecovery = createGatewayRestartRecovery(params, gatewayLog, supervisor);
  const processInstanceId = randomUUID();
  const getManagedUpdateOwner = () =>
    (pendingStartupRequest ?? activeRestartRequest)?.restartIntent?.successorOwner;

  const cleanupSignals = () => {
    signals.retire();
    releaseHostLifeline?.();
    releaseHostLifeline = undefined;
    releaseOutputOwner?.();
    releaseOutputOwner = undefined;
    releaseInstallationObserver();
    releaseRuntimeRecovery();
    signals.close();
    cleanup.releaseProcessLifetime();
  };
  // Commit synchronously after the final updater authority check. The loop joins
  // the requesting job before returning; a signal job must never throw an exit.
  const finishLoop = (code: number) => {
    if (pendingRestartCompletion) {
      completeBoot(
        hostExitRequested &&
          hostExitReason &&
          pendingRestartCompletion.outcome === "planned_restart"
          ? loopCompletion.formatHostExitCompletion(false, hostExitReason)
          : pendingRestartCompletion,
      );
    }
    terminalExitCode ??= hostExitRequested && code === 0 ? hostExitCode : code;
    restartResolver?.();
  };
  const { finishLoopAfterCleanup, handleHostedStopAfterServerClose } = createGatewayRunTerminal({
    runtime: eagerLifecycleRuntime,
    logger: gatewayLog,
    updateSuccessor,
    getSignals: () => signals,
    getHost: () => hostLifecycle,
    getRequest: () => pendingStartupRequest ?? activeRestartRequest,
    isForcedExitStarted: () => forcedExitStarted,
    isForegroundUpdateClosed: () => foregroundUpdateClosed,
    getTerminalHostedStop: () => terminalHostedStop,
    setTerminalHostedStop: (owner) => {
      terminalHostedStop = owner;
    },
    setPendingRestartCompletion: (completion) => {
      pendingRestartCompletion = completion;
    },
    drainProcessResources: cleanup.drainProcessResources,
    settleResource: cleanup.settleResource,
    finishLoop,
    completeBoot,
    releaseLockIfHeld: () => releaseLockIfHeld(),
    markRestartHandoffUnavailable: () => markRestartHandoffUnavailable(),
    reacquireAndResumeInProcessRestart: (owner) => reacquireAndResumeInProcessRestart(owner),
    forceExitAfterStabilityBundle: (...args) => forceExitAfterStabilityBundle(...args),
  });
  const writeStabilityBundle = loopExit.createGatewayStabilityReporter(
    eagerLifecycleRuntime,
    gatewayLog,
  );
  const releaseLockIfHeld = async (): Promise<void> => {
    await cleanup.releaseStateCustody(lock, bootCompletion);
    lock = null;
  };
  const exitReplacedInstallation = async (replacement: GatewayInstallationReplacement) => {
    shuttingDown = true;
    const completion = restartRecovery.reportInstallationReplacement(replacement);
    pendingRestartCompletion ??= completion;
    await releaseLockIfHeld();
    await finishLoopAfterCleanup(1);
  };
  const forceExitAfterStabilityBundle = async (
    reason: string,
    exitCode = 1,
    failure?: ShutdownFailure,
  ) => {
    if (
      foregroundUpdateClosed ||
      (updateSuccessor.waitingForStop && !getManagedUpdateOwner()) ||
      forcedExitStarted
    ) {
      return;
    }
    forcedExitStarted = true;
    const retirement = hostLifecycle?.retire();
    if (retirement) {
      cleanup.retain(retirement);
    }
    let stabilityFailure: { error: unknown } | undefined;
    try {
      writeStabilityBundle(reason, failure?.error, failure?.step);
    } catch (error) {
      stabilityFailure = { error };
    }
    // Exit rescue cannot replay an issued file append; join it before final authority checks.
    // Reserve half the hard-exit grace for final shutdown bookkeeping.
    await cleanup.flushLogs(HARD_EXIT_WATCHDOG_GRACE_MS / 2);
    if (foregroundUpdateClosed) {
      return;
    }
    const owner = getManagedUpdateOwner();
    if (owner) {
      forceActiveRestartExit?.();
    }
    const restoration = await updateSuccessor.cancelHandoff(getManagedUpdateOwner, owner);
    if (restoration) {
      completeBoot({ outcome: "forced_stop", reason });
      if (restoration === "restart-after-exit") {
        await finishLoopAfterCleanup(exitCode, owner, "restore");
      } else {
        finishLoop(exitCode);
      }
    } else if (updateSuccessor.capturedStop) {
      await updateSuccessor.exit(exitCode, (code) => {
        completeBoot({ outcome: "forced_stop", reason });
        finishLoop(code);
      });
    }
    if (stabilityFailure) {
      throw stabilityFailure.error;
    }
  };
  const reacquireAndResumeInProcessRestart = async (
    alreadyCancelledOwner?: GatewayRestartIntent["successorOwner"],
  ): Promise<void> => {
    await cleanup.settleResource("restart.close.signals", () => signals.drain());
    for (;;) {
      if (forcedExitStarted || terminalExitCode !== undefined) {
        return;
      }
      if (runtimeResourcesRetained) {
        gatewayLog.warn("shutdown resources remain; refusing in-process restart and exiting");
        return finishLoopAfterCleanup(0);
      }
      if (activeRestartRequest?.restartIntent?.requireFreshProcess) {
        gatewayLog.error(
          "Fresh-process restart failed; the unsettled native worker cannot recover in-process. Exiting through the verified service owner.",
        );
        return finishLoopAfterCleanup(1);
      }
      if (foregroundUpdateClosed) {
        return finishLoopAfterCleanup(1);
      }
      const restartRequest = activeRestartRequest;
      const runtimeViability = await prepareChildRuntimeViability();
      if (forcedExitStarted || terminalExitCode !== undefined) {
        return;
      }
      if (
        activeRestartRequest !== restartRequest ||
        runtimeResourcesRetained ||
        foregroundUpdateClosed ||
        restartRequest?.restartIntent?.requireFreshProcess
      ) {
        continue;
      }
      if (!runtimeViability.publish().available) {
        gatewayLog.error(
          "Fresh-process restart failed; the unavailable child runtime cannot recover in-process. Restart through the service owner after repairing its runtime.",
        );
        return finishLoopAfterCleanup(1);
      }
      const restartOwner = restartRequest?.restartIntent?.successorOwner;
      const restoration = sameManagedUpdateOwner(restartOwner, alreadyCancelledOwner)
        ? "restored-in-process"
        : await updateSuccessor.cancelHandoff(getManagedUpdateOwner, restartOwner);
      if (!restoration || forcedExitStarted) {
        return;
      }
      if (restoration === "restart-after-exit") {
        await releaseLockIfHeld();
        return finishLoopAfterCleanup(0, restartOwner, "restore");
      }
      if (activeRestartRequest !== restartRequest) {
        continue;
      }
      if (installationReplacement) {
        // The old module graph cannot recover after its package has been replaced.
        return exitReplacedInstallation(installationReplacement);
      }
      if (!updateSuccessor.stopRequested && !hostExitRequested) {
        try {
          lock = await restartRecovery.reacquireLock();
        } catch (err) {
          if (forcedExitStarted) {
            return;
          }
          if (activeRestartRequest !== restartRequest) {
            continue;
          }
          gatewayLog.error(
            `failed to reacquire gateway lock for in-process restart: ${formatErrorMessage(err)}`,
          );
          finishLoop(1);
          return;
        }
      }
      if (updateSuccessor.stopRequested || hostExitRequested) {
        await releaseLockIfHeld();
      }
      if (installationReplacement) {
        return exitReplacedInstallation(installationReplacement);
      }
      if (!forcedExitStarted && activeRestartRequest === restartRequest) {
        while (signals.pending) {
          await signals.pending;
        }
        if (forcedExitStarted || activeRestartRequest !== restartRequest) {
          await releaseLockIfHeld();
          continue;
        }
        activeRestartRequest = null;
        if (updateSuccessor.stopRequested || hostExitRequested) {
          return restartRequest?.hostedStop
            ? handleHostedStopAfterServerClose(restartRequest.hostedStop, undefined)
            : finishLoopAfterCleanup(0);
        }
        shuttingDown = false;
        signals.sealStore();
        restartResolver?.();
        return;
      }
      await releaseLockIfHeld();
    }
  };
  const markRestartHandoffUnavailable = (reason?: string) =>
    updateSuccessor.markHandoffUnavailable(foregroundUpdateClosed, reason);
  const handleRestartAfterServerClose = async (
    expectedOwner?: GatewayRestartIntent["successorOwner"],
    initiallyCancelled = false,
    failure?: ShutdownFailure,
  ): Promise<void> => {
    await cleanup.settleResource("restart.close.signals", () => signals.drain());
    pendingRestartCompletion = loopCompletion.formatRestartCompletion(
      activeRestartRequest,
      Boolean(failure),
    );
    let cancelled = initiallyCancelled;
    const foregroundHandoff =
      expectedOwner && !cancelled && eagerLifecycleRuntime.isForegroundUpdateHandoff(expectedOwner);
    if (foregroundHandoff) {
      // Finish lazy old-runtime cleanup while activation is still fenced by the helper.
      try {
        await eagerLifecycleRuntime.stopActiveManagedProviderLocalServices();
      } catch (error) {
        gatewayLog.error(
          `foreground update cancelled after provider cleanup failed: ${formatErrorMessage(error)}`,
        );
        await markRestartHandoffUnavailable("restart-local-service-stop-failed");
        const restoration = await eagerLifecycleRuntime
          .cancelManagedServiceUpdateHandoff(expectedOwner)
          .catch(() => false);
        if (!restoration) {
          gatewayLog.error("foreground update cancellation unconfirmed; remaining draining");
          return;
        }
        if (restoration === "restart-after-exit") {
          await releaseLockIfHeld();
          return finishLoopAfterCleanup(1, expectedOwner, "restore");
        }
        // Cancellation joins the updater before lock release or reuse of unchanged code.
        cancelled = true;
      }
    }
    if (
      !cancelled &&
      pendingRestartCompletion &&
      (foregroundHandoff || isUpdateProcessRestartReason(activeRestartRequest?.restartReason))
    ) {
      completeBoot(pendingRestartCompletion);
    }
    await releaseLockIfHeld();
    if (forcedExitStarted) {
      return;
    }
    if (hostExitRequested) {
      completeBoot(loopCompletion.formatHostExitCompletion(Boolean(failure), hostExitReason));
      return finishLoopAfterCleanup(failure ? 1 : 0);
    }
    // Lock release may yield while a managed update upgrades this restart.
    const restartReason = activeRestartRequest?.restartReason;
    const isUpdateRestart = isUpdateProcessRestartReason(restartReason);

    if (cancelled) {
      return reacquireAndResumeInProcessRestart(expectedOwner);
    }
    if (activeRestartRequest?.restartIntent?.successorOwner) {
      if (!expectedOwner) {
        gatewayLog.error("managed update handoff arrived after successor parking closed");
        await markRestartHandoffUnavailable();
        return reacquireAndResumeInProcessRestart();
      }
      if (foregroundHandoff) {
        if (!sameManagedUpdateOwner(getManagedUpdateOwner(), expectedOwner)) {
          const cancelledOwner = await updateSuccessor.cancelHandoff(
            getManagedUpdateOwner,
            expectedOwner,
          );
          if (cancelledOwner === "restored-in-process") {
            return reacquireAndResumeInProcessRestart(getManagedUpdateOwner());
          }
          return;
        }
        foregroundUpdateClosed = true;
        forceActiveRestartExit?.();
        const completed = await updateSuccessor.completeForegroundHandoffAfterClose(expectedOwner);
        if (updateSuccessor.stopRequested && activeRestartRequest.hostedStop) {
          return handleHostedStopAfterServerClose(activeRestartRequest.hostedStop, undefined);
        }
        if (!completed.respawn) {
          gatewayLog.error(
            "foreground update did not authorize a fresh Gateway; leaving it stopped for recovery",
          );
          return finishLoopAfterCleanup(1);
        }
        if (updateSuccessor.stopRequested) {
          return finishLoopAfterCleanup(0);
        }
      } else {
        gatewayLog.info("restart mode: managed update handoff owns successor");
        return finishLoopAfterCleanup(0, expectedOwner);
      }
    }

    const respawnOptions = {
      decision: restartDecision,
      env: restartTrace.createGatewayRestartTraceHandoffEnv(
        restartTrace.captureGatewayRestartTraceHandoff(),
      ),
    };
    const isStandaloneUpdate = Boolean(foregroundHandoff) || (isUpdateRestart && !supervisorMode);
    if (isStandaloneUpdate) {
      await cleanup.drainProcessResources();
      await releaseOpenClawStateDatabaseCustody();
    }
    const respawn = isStandaloneUpdate
      ? eagerLifecycleRuntime.respawnGatewayProcessForUpdate(respawnOptions)
      : eagerLifecycleRuntime.restartGatewayProcessWithFreshPid(respawnOptions);
    if (respawn.mode === "spawned") {
      const accepted = await updateSuccessor.observeReadiness(respawn.child, {
        port: params.lockPort,
        host: params.healthHost,
        config: params.healthConfig,
        // Old-server cleanup must not consume the replacement's readiness window.
        beforeWait: () => forceActiveRestartExit?.(),
      });
      if (accepted || updateSuccessor.stopRequested) {
        return finishLoopAfterCleanup(0);
      }
      gatewayLog.error(
        "Gateway launcher exited before readiness. Restart it with: openclaw gateway",
      );
      return finishLoopAfterCleanup(1);
    }
    if (respawn.mode === "supervised") {
      // Native service markers belong to the resident launcher, not this child.
      if (!("supervisor" in restartDecision && restartDecision.supervisor === "launcher")) {
        restartTrace.markGatewayRestartTrace("restart.full-process-handoff", [
          ["kind", isUpdateRestart ? "update-process" : "full-process"],
          ["mode", respawn.mode],
          ["pid", "none"],
          ["supervisorMode", supervisorMode ?? "none"],
        ]);
        const handoffRequest = activeRestartRequest;
        const handoffIsCurrent = () =>
          signals.active && !forcedExitStarted && activeRestartRequest === handoffRequest;
        let handoff: Awaited<ReturnType<typeof eagerLifecycleRuntime.writeGatewayRestartHandoff>> =
          null;
        try {
          handoff = await eagerLifecycleRuntime.writeGatewayRestartHandoff(
            {
              restartKind: isUpdateRestart ? "update-process" : "full-process",
              reason: restartReason,
              processInstanceId,
              supervisorMode: supervisorMode ?? "external",
              restartTrace: restartTrace.captureGatewayRestartTraceHandoff(),
            },
            () => {
              if (!handoffIsCurrent()) {
                throw new Error("Gateway restart handoff no longer owns the shutdown request");
              }
            },
          );
        } catch (error) {
          if (handoffIsCurrent()) {
            throw error;
          }
        }
        if (forcedExitStarted || !signals.active) {
          return;
        }
        if (activeRestartRequest !== handoffRequest) {
          return handleRestartAfterServerClose();
        }
        if (supervisorMode === "external" && !handoff) {
          gatewayLog.warn(
            `external supervisor restart handoff could not be persisted; ${installationReplacement ? "the replaced runtime cannot resume" : "falling back to in-process restart"}`,
          );
          if (isUpdateRestart) {
            await markRestartHandoffUnavailable();
          }
          return reacquireAndResumeInProcessRestart();
        }
        if (supervisorMode === "launchd") {
          const spawned = await loopExit.waitForLaunchdRestartHandoff(respawn.handoffSpawned);
          if (!spawned) {
            writeStabilityBundle("gateway.restart_handoff_spawn_failed");
            gatewayLog.warn(
              `launchd restart handoff failed to spawn; ${installationReplacement ? "the replaced runtime cannot resume" : "falling back to in-process restart"}`,
            );
            if (isUpdateRestart) {
              await markRestartHandoffUnavailable();
            }
            return reacquireAndResumeInProcessRestart();
          }
        }
      }
      gatewayLog.info("restart mode: full process restart (supervisor restart)");
      updateSuccessor.commit(true);
      return finishLoopAfterCleanup(respawn.exitCode ?? 0);
    }
    if (respawn.mode === "failed") {
      if (!isStandaloneUpdate) {
        writeStabilityBundle("gateway.restart_respawn_failed");
      }
      gatewayLog.warn(
        `${isStandaloneUpdate ? "update respawn" : "full process restart"} failed (${respawn.detail ?? "unknown error"}); ${foregroundUpdateClosed ? "leaving Gateway stopped for recovery" : installationReplacement ? "the replaced runtime cannot resume" : "falling back to in-process restart"}`,
      );
      if (isUpdateRestart) {
        await markRestartHandoffUnavailable("restart-unhealthy");
      }
    } else {
      gatewayLog.info(
        `restart mode: ${foregroundUpdateClosed ? "fresh process unavailable; leaving Gateway stopped" : installationReplacement ? "replaced runtime must exit" : "in-process restart"} (${respawn.detail ?? "OPENCLAW_NO_RESPAWN"})`,
      );
    }
    if (!isUpdateRestart && isUpdateProcessRestartReason(activeRestartRequest?.restartReason)) {
      return handleRestartAfterServerClose();
    }
    return reacquireAndResumeInProcessRestart();
  };
  let reportedBudget = startupBudget;
  startupBudget.log("startup");
  const startupWatchdog = createGatewayStartupWatchdog({
    startupBudget,
    supervisorMode,
    gatewayLog,
    ownsProcessLifecycle: params.ownsProcessLifecycle,
    hardExitGraceMs: HARD_EXIT_WATCHDOG_GRACE_MS,
    retireWatchdog: cleanup.retireWatchdog,
    retainCleanup: cleanup.retain,
    hasPendingRequest: () => pendingStartupRequest !== null,
    reportBudget: (budget) => {
      reportedBudget = budget;
    },
    onTimeout: () =>
      cleanup.retain(forceExitAfterStabilityBundle("gateway.restart_startup_request_timeout")),
  });

  const runAcceptedRequest = (acceptedRequest: GatewayRunSignalRequest) => {
    const { action, restartIntent } = acceptedRequest;
    let budget = startupBudget;
    reportedBudget = budget;
    const isRestart = action !== "stop";
    const restartWithoutSupervisor = action === "restart" && restartDecision.mode === "disabled";
    const acceptedStartupOperations = startupOperations;
    if (acceptedRequest.action === "stop") {
      // A queued restart still needs startup's close handle. Only an effective
      // stop cancels preflight, including a stop overriding that queued restart.
      acceptedStartupOperations.close();
    }
    if (action === "restart") {
      activeRestartRequest = acceptedRequest;
    } else if (!isRestart) {
      restartTrace.startGatewayRestartTrace("stop.signal.received", [
        ["signal", acceptedRequest.signal],
      ]);
    }
    let forceExitTimer: ReturnType<typeof setTimeout> | null = null;
    let shutdownDeadline: number | undefined;
    let hardExitWatchdog: ShutdownHardExitWatchdog | null = null;
    let shutdownFailure: ShutdownFailure | undefined;
    const armForceExitTimer = (forceExitMs: number) => {
      const deadlineMs = restartIntent?.requireFreshProcess
        ? Math.min(forceExitMs, 10_000)
        : forceExitMs;
      if (forceExitTimer || (updateSuccessor.waitingForStop && !getManagedUpdateOwner())) {
        return;
      }
      shutdownDeadline = performance.now() + deadlineMs;
      forceExitTimer = setTimeout(() => {
        hardExitWatchdog?.reportPending();
        const exitOk = budget.nativeStopBudget && !restartWithoutSupervisor && !shutdownFailure;
        gatewayLog.warn(
          `shutdown deadline reached before ${action}; pending close steps: ${restartTrace.formatGatewayPendingCloseSteps()}; cleanup incomplete; exitCode=${exitOk ? 0 : 1}`,
        );
        cleanup.retain(
          forceExitAfterStabilityBundle(
            isRestart ? "gateway.restart_shutdown_timeout" : "gateway.stop_shutdown_timeout",
            exitOk ? 0 : 1,
            shutdownFailure,
          ),
        );
      }, deadlineMs);
      if (params.ownsProcessLifecycle === true) {
        // The process lease already retains unfinished cleanup. A future deadline must
        // not keep a failed-but-settled Gateway alive after that lease is released.
        forceExitTimer.unref();
        hardExitWatchdog = loopExit.armGatewayShutdownHardExitWatchdog(
          deadlineMs + HARD_EXIT_WATCHDOG_GRACE_MS,
          gatewayLog,
        );
      }
    };
    const clearForceExitTimer = () => {
      clearTimeout(forceExitTimer ?? undefined);
      forceExitTimer = null;
      shutdownDeadline = undefined;
      cleanup.retireWatchdog(hardExitWatchdog);
      hardExitWatchdog = null;
    };
    // Deadline paths keep their safety net until final settlement proves that
    // the late server handle and all retained shutdown work actually stopped.
    requestWatchdogs.add(clearForceExitTimer);
    if (action === "restart") {
      forceActiveRestartExit = () => {
        clearForceExitTimer();
        if (!getManagedUpdateOwner() && !updateSuccessor.waitingForStop) {
          armForceExitTimer(budget.timeoutMs);
        }
      };
    }

    const shutdownOperation = (async () => {
      if (
        action === "restart" &&
        restartIntent?.requireFreshProcess &&
        acceptedRequest.restartReason === "gateway.native-worker-unsettled"
      ) {
        // Native teardown may never finish. Persist this accepted restart before
        // watchdogs can kill the process and skip its ordinary boot completion.
        completeBoot(loopCompletion.formatRestartCompletion(acceptedRequest, false));
        await cleanup.waitForPersistence(bootCompletion);
      }
      if (process.platform === "linux" || process.platform === "darwin") {
        if (budget.nativeStopBudget && !getManagedUpdateOwner()) {
          armForceExitTimer(budget.timeoutMs);
        }
        budget = await resolveGatewayShutdownBudget(supervisorMode, gatewayLog, {
          previous: startupBudget,
          acceptedAtMs: acceptedRequest.acceptedAtMs,
        });
        if (forcedExitStarted) {
          return;
        }
        reportedBudget = budget;
        clearForceExitTimer();
      }
      budget.log("shutdown");
      let managedUpdateOwner: GatewayRestartIntent["successorOwner"];
      let managedUpdateCancellation:
        | false
        | "restored-in-process"
        | "restart-after-exit"
        | undefined;
      // Managed helpers must reach native parking before either exit watchdog can arm.
      if (!isRestart || !getManagedUpdateOwner()) {
        armForceExitTimer(budget.timeoutMs);
      }
      let shutdownStep = "restart-failure-recovery";
      let startupFailure: { error: unknown } | undefined;
      try {
        // A stop/restart cancels triage at admission and joins its existing cleanup
        // before process exit can strand an external fixing agent.
        await cleanup.settleResource("restart.close.triage", () =>
          restartRecovery.waitForCleanup(),
        );
        shutdownStep = "shutdown-admission";
        eagerLifecycleRuntime.markGatewayDraining(
          loopCompletion.formatShutdownReason(acceptedRequest),
        );
        eagerLifecycleRuntime.abortActiveCronTaskRuns();

        if (isRestart && activeRestartRequest?.restartIntent?.successorOwner) {
          const owner = activeRestartRequest.restartIntent.successorOwner;
          managedUpdateOwner = owner;
          try {
            if (
              !sameManagedUpdateOwner(getManagedUpdateOwner(), owner) ||
              !(await eagerLifecycleRuntime.requestManagedServiceUpdateHandoffPark(owner)) ||
              !(await eagerLifecycleRuntime.claimManagedServiceUpdateHandoff(owner)) ||
              !sameManagedUpdateOwner(getManagedUpdateOwner(), owner)
            ) {
              throw new Error("managed update helper lost exact ownership during service parking");
            }
          } catch (err) {
            clearForceExitTimer();
            gatewayLog.error(
              `managed update handoff could not park ${supervisorMode}: ${String(err)}`,
            );
            await markRestartHandoffUnavailable();
            managedUpdateCancellation = await updateSuccessor.cancelHandoff(
              getManagedUpdateOwner,
              owner,
            );
            if (!managedUpdateCancellation) {
              return;
            }
            if (managedUpdateCancellation === "restart-after-exit") {
              await releaseLockIfHeld();
              await finishLoopAfterCleanup(0, owner, "restore");
              return;
            }
          }
        }

        if (isRestart && !forceExitTimer) {
          armForceExitTimer(budget.timeoutMs);
        }
        if (acceptedRequest.action === "stop") {
          shutdownStep = "startup-operations";
          startupFailure = await cleanup.stopStartupOperations(
            acceptedStartupOperations,
            startupWork,
          );
        }
        shutdownStep = "restart-signal-settlement";
        await cleanup.settleResource("restart.close.signals", () => signals.settle());
        shutdownStep = "gateway-server-close";
        // An untracked handoff must not borrow a different update's coalesced ID.
        const updateRunId = managedUpdateOwner
          ? managedUpdateOwner.updateRunId
          : activeRestartRequest?.restartIntent?.updateRunId;
        // Natural exit must retire native watchers, not detach them for a forced exit.
        await runWithProcessCleanupBudget(
          budget.cleanupBudget(shutdownDeadline, HARD_EXIT_WATCHDOG_GRACE_MS),
          () =>
            server?.close({
              retainSharedState: true,
              exitAfterClose: params.ownsProcessLifecycle === true,
              reason: isRestart ? "gateway restarting" : "gateway stopping",
              restartExpectedMs: isRestart ? 1500 : null,
              ...(isRestart && !hostExitRequested && !managedUpdateCancellation && updateRunId
                ? { updateRunId }
                : {}),
            }),
        );
        if (startupFailure) {
          shutdownStep = "startup-operations";
          throw startupFailure.error;
        }
      } catch (err) {
        const error = loopCompletion.combineShutdownFailures(err, startupFailure);
        shutdownFailure = cleanup.classifyShutdownFailure(error, shutdownStep);
      } finally {
        await runWithProcessCleanupBudget(
          budget.cleanupBudget(shutdownDeadline, HARD_EXIT_WATCHDOG_GRACE_MS),
          async () => {
            await cleanup.stopOwnedProcesses();
            signals.openStore();
            const handoffClosed =
              managedUpdateCancellation !== false &&
              managedUpdateCancellation !== "restart-after-exit";
            if (handoffClosed) {
              server = null;
            }
            if (forcedExitStarted) {
              // A deadline records failure, not permission to abandon cleanup that later settles.
              // Do not overwrite its boot outcome or start a successor from the old generation.
              await cleanup.drainProcessResources();
            } else if (action === "restart") {
              if (!acceptedRequest.hostedStop) {
                await cleanup.retireHost(hostLifecycle);
              }
              if (shutdownFailure) {
                if (installationReplacement && supervisorMode && !getManagedUpdateOwner()) {
                  writeStabilityBundle(
                    "gateway.restart_close_failed",
                    shutdownFailure.error,
                    shutdownFailure.step,
                  );
                  await handleRestartAfterServerClose(undefined, false, shutdownFailure);
                } else {
                  await forceExitAfterStabilityBundle(
                    "gateway.restart_close_failed",
                    1,
                    shutdownFailure,
                  );
                }
              } else if (handoffClosed) {
                await handleRestartAfterServerClose(
                  managedUpdateOwner,
                  managedUpdateCancellation === "restored-in-process",
                );
              }
            } else if (acceptedRequest.hostedStop) {
              await handleHostedStopAfterServerClose(acceptedRequest.hostedStop, shutdownFailure);
            } else {
              await cleanup.retireHost(hostLifecycle);
              if (isRestart && shutdownFailure) {
                await forceExitAfterStabilityBundle(
                  "gateway.restart_close_failed",
                  1,
                  shutdownFailure,
                );
              } else {
                if (shutdownFailure) {
                  writeStabilityBundle(
                    "gateway.stop_close_failed",
                    shutdownFailure.error,
                    shutdownFailure.step,
                  );
                }
                completeBoot(
                  loopCompletion.formatShutdownCompletion(
                    acceptedRequest,
                    Boolean(shutdownFailure),
                    hostExitReason,
                  ),
                );
                await releaseLockIfHeld();
                await finishLoopAfterCleanup(shutdownFailure ? 1 : 0);
              }
            }
          },
        );
        // Keep deadlines through final cleanup and updater handoff, not merely
        // server close. The next iteration also joins native watchdog retirement.
        if (!forcedExitStarted && cleanup.canClearRequestWatchdogs()) {
          clearForceExitTimer();
          requestWatchdogs.delete(clearForceExitTimer);
        }
      }
    })().finally(() => {
      // A settled restart cannot transfer its deadlines to a later request.
      if (action === "restart") {
        forceActiveRestartExit = null;
      }
    });
    cleanup.retain(shutdownOperation);
    if (acceptedRequest.action === "stop") {
      acceptedStartupOperations.retainStopCompletion(shutdownOperation);
    }
  };
  const flushPendingStartupRequest = (opts: { allowMissingServer?: boolean } = {}) => {
    if (!pendingStartupRequest || !restartResolver || (!server && !opts.allowMissingServer)) {
      return;
    }
    const request = pendingStartupRequest;
    pendingStartupRequest = null;
    startupWatchdog.clear();
    startupFailedWithoutServerHandle = false;
    runAcceptedRequest(request);
  };
  const request = (
    action: GatewayRunSignalAction,
    signal: GatewayRunSignalRequest["signal"],
    restartReason?: string,
    restartIntent?: GatewayRestartIntent,
    hostedStop?: ReturnType<typeof createGatewayHostLifecycle>,
    signalContext?: GatewayRunSignalContext,
  ) => {
    if (terminalExitCode !== undefined || (hostExitRequested && action !== "stop")) {
      return;
    }
    if (hostExitRequested && action === "stop") {
      hostExitReason ??= loopCompletion.formatShutdownReason({ action, signal, restartReason });
    }
    if (
      updateSuccessor.handleSignal(
        { action, signal, restartIntent },
        foregroundUpdateClosed || (pendingStartupRequest ?? activeRestartRequest)?.foregroundUpdate,
        {
          beforeWait: () => {
            const drainReason = loopCompletion.formatShutdownReason({
              action: "stop",
              signal,
              restartReason,
            });
            eagerLifecycleRuntime.markGatewayDraining(drainReason);
            startupWatchdog.clear();
            forceActiveRestartExit?.();
          },
          onPark: (successorOwner) =>
            request("restart", signal, "update.run", { successorOwner }, hostedStop),
          onSettled: () => request("stop", signal, restartReason, undefined, hostedStop),
        },
      ) ||
      foregroundUpdateClosed
    ) {
      return;
    }
    const acceptedRequest: GatewayRunSignalRequest = {
      acceptedAtMs: signalContext?.acceptedAtMs ?? performance.now(),
      action,
      signal,
      restartReason,
      restartIntent,
      foregroundUpdate:
        action === "restart" &&
        restartIntent?.successorOwner !== undefined &&
        eagerLifecycleRuntime.isForegroundUpdateHandoff(restartIntent.successorOwner),
      hostedStop,
    };
    const trigger = action === "stop" ? (restartReason ?? signal) : signal;
    restartRecovery.abort();
    if (shuttingDown) {
      const currentRestartRequest = pendingStartupRequest ?? activeRestartRequest;
      const upgradedRequest = resolveGatewayRunSignalRequestUpgrade(
        currentRestartRequest,
        acceptedRequest,
      );
      if (upgradedRequest) {
        if (pendingStartupRequest) {
          pendingStartupRequest = upgradedRequest;
        } else {
          activeRestartRequest = upgradedRequest;
          forceActiveRestartExit?.();
        }
        gatewayLog.info(`received ${signal} during shutdown; upgrading to ${restartReason}`);
        return;
      }
      if (action === "stop" && pendingStartupRequest && !server) {
        gatewayLog.info(`received ${trigger}; overriding pending startup restart with shutdown`);
        pendingStartupRequest = null;
        startupWatchdog.clear();
        startupFailedWithoutServerHandle = false;
        const drainReason = loopCompletion.formatShutdownReason(acceptedRequest);
        eagerLifecycleRuntime.markGatewayDraining(drainReason);
        runAcceptedRequest(acceptedRequest);
        return;
      }
      if (
        action === "stop" &&
        !hostExitRequested &&
        currentRestartRequest?.action === "restart" &&
        !currentRestartRequest.restartIntent?.successorOwner
      ) {
        // A stop that lands while an in-place restart drains must not be lost:
        // the restart's continuation exits instead of starting a new iteration.
        hostExitRequested = true;
        hostExitReason ??= loopCompletion.formatShutdownReason(acceptedRequest);
      }
      gatewayLog.info(
        `received ${trigger} during shutdown; ${hostExitRequested ? "finishing shutdown without restart" : "ignoring"}`,
      );
      return;
    }
    if (action !== "restart" && signal === "SIGTERM") {
      // Transfer the exact one-shot authority before host retirement and the
      // one-way fence discard it; neither operation may precede consumption.
      const handoff =
        signalContext?.suspendHandoff ??
        consumeGatewaySuspendHandoff(hostLifecycle?.capability.externalRestart);
      if (!handoff.ok) {
        gatewayLog.warn(`external restart handoff refused: ${handoff.error}`);
      } else if (handoff.value) {
        acceptedRequest.action = "external-restart";
        acceptedRequest.restartIntent = { ...acceptedRequest.restartIntent, force: true };
      }
    }
    const isRestart = acceptedRequest.action !== "stop";
    if (hostLifecycle !== hostedStop) {
      const retirement = hostLifecycle?.retire();
      if (retirement) {
        cleanup.retain(retirement);
      }
    }
    // A restart captured during reset waits for the next close handle.
    const drainReason = loopCompletion.formatShutdownReason(acceptedRequest);
    if (action !== "restart" || !signalContext?.deferRestartDrain || (server && restartResolver)) {
      eagerLifecycleRuntime.markGatewayDraining(drainReason);
    }
    shuttingDown = true;
    gatewayLog.info(
      `received ${trigger}; ${isRestart ? "restarting" : "shutting down"}${signal === "SIGUSR2" ? `; blockers=${JSON.stringify(createGatewayActiveWorkSnapshot().blockers)}` : ""}`,
    );
    if (isRestart) {
      restartTrace.startGatewayRestartTrace("restart.signal.received", [
        ["signal", signal],
        ["reason", restartReason ?? signal],
        ["force", acceptedRequest.restartIntent?.force === true],
        ["waitMs", restartIntent?.waitMs ?? "default"],
      ]);
    }
    if (action === "stop" || (!server && restartResolver && startupFailedWithoutServerHandle)) {
      if (action !== "stop") {
        startupFailedWithoutServerHandle = false;
      }
      runAcceptedRequest(acceptedRequest);
      return;
    }
    if (!server || !restartResolver) {
      pendingStartupRequest = acceptedRequest;
      startupWatchdog.arm(acceptedRequest);
      return;
    }
    runAcceptedRequest(acceptedRequest);
  };

  const signals = createGatewayRunSignals({
    lifecycle: eagerLifecycleRuntime,
    logger: gatewayLog,
    timeoutMs: startupBudget.timeoutMs,
    getIteration: () => startupOperations,
    isTerminal: () => terminalExitCode !== undefined,
    isForcedExitStarted: () => forcedExitStarted,
    isForegroundUpdateClosed: () => foregroundUpdateClosed,
    getRequest: () => pendingStartupRequest ?? activeRestartRequest,
    isRuntimeResetPending: () => runtimeResetPending,
    isShuttingDown: () => shuttingDown,
    getExternalRestartOwner: () => hostLifecycle?.capability.externalRestart,
    publishExternalRestartReceipt: async () => lock?.publishExternalRestartReceipt?.(),
    getTerminalHostedStop: () =>
      terminalHostedStop === hostLifecycle ? terminalHostedStop : undefined,
    updateSuccessor,
    request,
  });
  // These handlers own the stop signals now; retire the startup owner in the same turn.
  handOffGatewayStartupSignals();
  const releaseRuntimeRecovery = eagerLifecycleRuntime.registerGatewayRuntimeRecovery({
    decision: restartDecision,
    ownsProcessLifecycle: params.ownsProcessLifecycle === true,
    isCurrent: () => signals.active && !shuttingDown && terminalExitCode === undefined,
  });
  const releaseInstallationObserver = registerGatewayRunInstallationReplacement({
    waitForUpdates: eagerLifecycleRuntime.waitForSystemServiceUpdateHandoffs,
    logger: gatewayLog,
    supervised: Boolean(supervisorMode),
    accept: (fact) => {
      installationReplacement = fact;
      request("restart", "SIGUSR2", fact.reason);
    },
  });
  let loopFailure: { error: unknown } | undefined;
  try {
    if (params.ownsProcessLifecycle) {
      releaseOutputOwner = registerSignalExitOwner((code, reason) => {
        hostExitCode ||= Number(code);
        // Shutdown logs can hit the broken pipe again; only the first failure requests stop.
        if (!hostExitRequested) {
          hostExitRequested = true;
          request("stop", "process exit", reason);
        }
      });
    }
    releaseHostLifeline = installGatewayHostLifeline(() => {
      hostExitRequested = true;
      request("stop", "host lifeline closed");
    });
    let isFirstIteration = true;
    let retryAfterStartupRecovery = false;
    for (;;) {
      if (terminalExitCode !== undefined) {
        break;
      }
      const isStartupRecoveryRetry = retryAfterStartupRecovery;
      retryAfterStartupRecovery = false;
      const iterationStartupOperations = isFirstIteration
        ? startupOperations
        : createGatewayStartupOperations();
      const startupSignal = iterationStartupOperations.signal;
      startupOperations = iterationStartupOperations;
      runtimeResetPending = !isFirstIteration;
      await cleanup.retireHost(hostLifecycle);
      if (terminalExitCode !== undefined || runtimeResourcesRetained) {
        break;
      }
      const iterationHost = createGatewayHostLifecycle({
        processOwner: {
          ownsProcessLifecycle: params.ownsProcessLifecycle === true,
          supervisor: supervisorMode,
        },
        isCurrent: () => hostLifecycle === iterationHost,
        isServing: () => server !== null && restartResolver !== null && !shuttingDown,
        getShutdownBudget: () => (shuttingDown ? reportedBudget : startupBudget),
        acceptStop: () =>
          request("stop", "hosted Gateway stop", undefined, undefined, iterationHost),
        commitExternalStop: () => request("stop", "SIGTERM"),
      });
      hostLifecycle = iterationHost;
      let startupFailedBeforeServerHandle = false;
      const isRestartIteration = !isFirstIteration;
      const canWaitForTailscaleServe = (error: unknown) =>
        !findStartupMaintenanceRequiredError(error) &&
        !installationReplacement &&
        !isStartupRecoveryRetry &&
        !shuttingDown &&
        terminalExitCode === undefined &&
        !runtimeResourcesRetained &&
        Boolean(supervisorMode) &&
        Boolean(params.onRestartStartupFailure) &&
        isTailscaleServeAuthenticationRequiredError(error);
      const startupFailureEndsLoop = (error: unknown) =>
        terminalExitCode !== undefined ||
        runtimeResourcesRetained ||
        Boolean(findStartupMaintenanceRequiredError(error)) ||
        (!isRestartIteration && !canWaitForTailscaleServe(error)) ||
        (isStartupRecoveryRetry && Boolean(supervisorMode));
      isFirstIteration = false;
      try {
        cleanup.beginIteration();
        if (pendingRestartCompletion) {
          completeBoot(pendingRestartCompletion);
        }
        await cleanup.waitForPersistence(bootCompletion);
        if (isRestartIteration) {
          startupWork = prepareGatewayRestartIteration(
            eagerLifecycleRuntime,
            gatewayLog,
            () => terminalExitCode === undefined,
          );
          await cleanup.waitForStartup(startupWork, startupSignal);
          startupWork = undefined;
          if (terminalExitCode !== undefined) {
            break;
          }
        }
        runtimeResetPending = false;
        signals.openStore();
        restartRecovery.throwPreparationFailure();
        if (installationReplacement) {
          await exitReplacedInstallation(installationReplacement);
          break;
        }
        if (await cleanup.waitForStop(iterationStartupOperations)) {
          break;
        }
        const startupStartedAt = Date.now();
        startupWork = measureGatewayBootstrapStep("cli.bootstrap.boot-lifecycle", () =>
          params.beginBoot?.(
            startupStartedAt,
            isRestartIteration ? undefined : lock?.previousOwner,
          ),
        );
        await cleanup.waitForStartup(startupWork, startupSignal);
        startupWork = undefined;
        if (terminalExitCode !== undefined) {
          break;
        }
        if (installationReplacement) {
          await exitReplacedInstallation(installationReplacement);
          break;
        }
        if (await cleanup.waitForStop(iterationStartupOperations)) {
          break;
        }
        const starting = params
          .start({
            ...(isRestartIteration ? {} : { processStartedAt: performance.timeOrigin }),
            startupStartedAt,
            requestHotReloadRecovery:
              eagerLifecycleRuntime.requestGatewayRestartWithSignalAdmission,
            hostLifecycle: iterationHost.capability,
            startupOperation: iterationStartupOperations.run,
            exitAfterStartupFailure: (error) =>
              params.ownsProcessLifecycle === true && startupFailureEndsLoop(error),
            gatewayStateOwner: lock ?? undefined,
          })
          .then((startedServer) => {
            server = startedServer;
            return startedServer;
          });
        startupWork = starting;
        const startedServer = await cleanup.waitForStartup(starting, startupSignal);
        server = startedServer;
        startupWork = undefined;
        iterationStartupOperations.close();
        startupFailedWithoutServerHandle = false;
        if (terminalExitCode !== undefined) {
          // Final settlement owns a late handle when no accepted Stop already does.
          break;
        }
        await new Promise<void>((resolve, reject) => {
          restartResolver = () => {
            restartResolver = null;
            resolve();
          };
          void startedServer.startupSettled.then(undefined, reject);
          flushPendingStartupRequest();
        });
      } catch (err) {
        runtimeResetPending = false;
        startupWork = undefined;
        iterationStartupOperations.close();
        signals.openStore();
        if (
          iterationStartupOperations.getStopCompletion() &&
          (iterationStartupOperations.cancelledWith(err) ||
            iterationStartupOperations.failedWith(err))
        ) {
          await cleanup.waitForStop(iterationStartupOperations);
          if (iterationStartupOperations.cancelledWith(err)) {
            break;
          }
          throw err;
        }
        await iterationHost.retire();
        const failedServer = server;
        server = null;
        const recovery = await settleGatewayStartupFailure({
          error: err,
          failedServer,
          isStartupRecoveryRetry,
          canWaitForTailscaleServe: canWaitForTailscaleServe(err),
          startupFailureEndsLoop: () => startupFailureEndsLoop(err),
          ownsProcessLifecycle: params.ownsProcessLifecycle === true,
          exitAfterDeclinedRecovery:
            isRestartIteration &&
            params.ownsProcessLifecycle === true &&
            params.onRestartStartupFailure !== undefined &&
            restartDecision.mode === "disabled" &&
            restartDecision.reason === "no-respawn",
          cleanup,
          signals,
          startupOperations: iterationStartupOperations,
          recovery: restartRecovery,
          completeBoot,
          getInstallationReplacement: () => installationReplacement,
          isTerminal: () => terminalExitCode !== undefined || runtimeResourcesRetained,
          isShuttingDown: () => shuttingDown,
          hasPendingStartupRequest: () => pendingStartupRequest !== null,
          markFailedWithoutServerHandle: () => {
            startupFailedWithoutServerHandle = true;
            startupFailedBeforeServerHandle = true;
          },
          releaseLockIfHeld,
          exitReplacedInstallation,
          writeStabilityBundle,
        });
        if (recovery === "stop") {
          break;
        }
        retryAfterStartupRecovery = recovery === "retry";
      }
      if (startupFailedBeforeServerHandle && terminalExitCode === undefined) {
        await new Promise<void>((resolve) => {
          restartResolver = () => {
            restartResolver = null;
            resolve();
          };
          flushPendingStartupRequest({ allowMissingServer: true });
          if (retryAfterStartupRecovery && !shuttingDown) {
            request("restart", "SIGUSR2", "gateway.startup_recovery_completed");
          }
        });
      }
      await cleanup.waitForCleanup();
    }
  } catch (error) {
    loopFailure = { error };
  }
  const failures = await cleanup.settleFinalResources({
    retireSignals: () => signals.retire(),
    drainSignals: () => signals.drain(),
    closeTerminalServer: async () => {
      if (server) {
        await server.close({ reason: "gateway stopping", retainSharedState: true });
        await cleanup.drainProcessResources();
      }
    },
    retireHost: () => cleanup.retireHost(hostLifecycle),
    closeSharedState: () =>
      runtimeResourcesRetained
        ? Promise.resolve()
        : drainGlobalSingletonLifecycleState("shared-state"),
    releaseLock: releaseLockIfHeld,
    clearStartupWatchdog: startupWatchdog.clear,
    clearRequestWatchdogs: () => {
      for (const clear of requestWatchdogs) {
        clear();
      }
      requestWatchdogs.clear();
    },
    cleanupSignals,
    onSettled: (outcome) =>
      params.onProcessResourcesSettled?.(runtimeResourcesRetained ? "retained" : outcome),
  });
  const code = hostExitRequested && terminalExitCode === 0 ? hostExitCode : (terminalExitCode ?? 0);
  return cleanup.finish(code, failures, loopFailure);
}
