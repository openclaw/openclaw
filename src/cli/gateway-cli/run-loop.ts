import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import * as restartTrace from "../../gateway/restart-trace.js";
import type { GatewayServer } from "../../gateway/server-public.js";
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
import { followForegroundUpdateLauncher } from "../../update/foreground-launcher-terminal.js";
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
  const ownsProcessLifecycle = params.ownsProcessLifecycle === true;
  startDiagnosticsTimeline(ownsProcessLifecycle);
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
    ownsProcessLifecycle,
    eagerLifecycleRuntime,
    gatewayLog,
    () => foregroundUpdateClosed,
    () => (runtimeResourcesRetained = true),
    () => finishLoop(1),
  );
  let server: GatewayServer | null = null;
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
  let pendingStartupRequest: GatewayRunSignalRequest | null = null;
  let activeRestartRequest: GatewayRunSignalRequest | null = null;
  const updateSuccessor = new GatewayUpdateSuccessor(gatewayLog, eagerLifecycleRuntime);
  let foregroundUpdateClosed = false;
  let foregroundLauncher: ChildProcess | undefined;
  let foregroundTerminal: ReturnType<typeof followForegroundUpdateLauncher> | undefined;
  let forceActiveRestartExit: (() => void) | null = null;
  let installationReplacement: GatewayInstallationReplacement | undefined;
  let pendingRestartCompletion: GatewayBootLifecycleCompletion | undefined;
  let bootCompletion: Promise<void> | undefined;
  let shutdownReason: GatewayDrainReason | undefined;
  const completeBoot = (completion: GatewayBootLifecycleCompletion) => {
    pendingRestartCompletion = undefined;
    bootCompletion = Promise.resolve(
      params.completeBoot?.(
        loopCompletion.formatBootCompletionContext(
          completion,
          installationReplacement?.reason,
          completion.outcome === "forced_stop" ? (hostExitReason ?? shutdownReason) : undefined,
        ),
      ),
    );
    cleanup.retain(bootCompletion);
  };
  let startupFailedWithoutServerHandle = false;
  const restartRecovery = createGatewayRestartRecovery(params, gatewayLog, supervisor);
  const processInstanceId = randomUUID();
  const getRequest = () => pendingStartupRequest ?? activeRestartRequest;
  const getManagedUpdateOwner = () => getRequest()?.restartIntent?.successorOwner;
  const stopRequested = () => updateSuccessor.stopRequested || hostExitRequested;
  const startupIsTerminal = () => terminalExitCode !== undefined || runtimeResourcesRetained;
  const retainHostRetirement = () => {
    const retirement = hostLifecycle?.retire();
    if (retirement) {
      cleanup.retain(retirement);
    }
  };

  const cleanupSignals = () => {
    releaseHostLifeline?.();
    releaseHostLifeline = undefined;
    releaseOutputOwner?.();
    releaseOutputOwner = undefined;
    releaseInstallationObserver();
    releaseRuntimeRecovery();
    signals.close();
    cleanup.releaseProcessLifetime();
  };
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
    if (terminalExitCode === undefined) {
      terminalExitCode = code;
      if (code === 0 && foregroundLauncher && !updateSuccessor.stopRequested) {
        foregroundTerminal = followForegroundUpdateLauncher(foregroundLauncher);
      }
    }
    restartResolver?.();
  };
  const { finishLoopAfterCleanup, handleHostedStopAfterServerClose } = createGatewayRunTerminal({
    runtime: eagerLifecycleRuntime,
    logger: gatewayLog,
    updateSuccessor,
    getSignals: () => signals,
    getHost: () => hostLifecycle,
    getRequest,
    isForcedExitStarted: () => forcedExitStarted,
    isForegroundUpdateClosed: () =>
      foregroundUpdateClosed || (foregroundLauncher !== undefined && updateSuccessor.stopRequested),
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
    // The boot write settles under the request deadline before the short bound; a planned
    // restart writes it after the drain, so it keeps the request deadline throughout.
    boundTeardown: () => {
      if (!lock && !pendingRestartCompletion) {
        const arm = () => cleanup.boundTeardownAfterCustodyRelease();
        if (bootCompletion) {
          void bootCompletion.then(arm, arm);
        } else {
          arm();
        }
      }
    },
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
    if (terminalExitCode !== undefined) {
      cleanup.boundTeardownAfterCustodyRelease();
    }
  };
  const finishRestoredUpdate = async (
    code: number,
    owner: GatewayRestartIntent["successorOwner"],
  ) => {
    await releaseLockIfHeld();
    return finishLoopAfterCleanup(code, owner, "restore");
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
    retainHostRetirement();
    let stabilityFailure: { error: unknown } | undefined;
    try {
      writeStabilityBundle(reason, failure?.error, failure?.step);
    } catch (error) {
      stabilityFailure = { error };
    }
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
        foregroundUpdateClosed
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
        return finishRestoredUpdate(0, restartOwner);
      }
      if (activeRestartRequest !== restartRequest) {
        continue;
      }
      if (installationReplacement) {
        return exitReplacedInstallation(installationReplacement);
      }
      if (!stopRequested()) {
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
      if (stopRequested()) {
        await releaseLockIfHeld();
      }
      if (installationReplacement) {
        return exitReplacedInstallation(installationReplacement);
      }
      const stillRestarting = () => !forcedExitStarted && activeRestartRequest === restartRequest;
      if (stillRestarting()) {
        while (signals.pending) {
          await signals.pending;
        }
      }
      if (!stillRestarting()) {
        await releaseLockIfHeld();
        continue;
      }
      activeRestartRequest = null;
      if (stopRequested()) {
        return restartRequest?.hostedStop
          ? handleHostedStopAfterServerClose(restartRequest.hostedStop, undefined)
          : finishLoopAfterCleanup(0);
      }
      shuttingDown = false;
      signals.sealStore();
      restartResolver?.();
      return;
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
          return finishRestoredUpdate(1, expectedOwner);
        }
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
    const ownsUpdateTerminal =
      isStandaloneUpdate &&
      ownsProcessLifecycle &&
      !supervisorMode &&
      restartDecision.mode === "disabled" &&
      restartDecision.reason === "unmanaged" &&
      process.platform !== "win32" &&
      (process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY);
    if (isStandaloneUpdate) {
      await cleanup.drainProcessResources();
      await releaseOpenClawStateDatabaseCustody();
      if (ownsUpdateTerminal && stopRequested()) {
        if (activeRestartRequest?.hostedStop) {
          return handleHostedStopAfterServerClose(activeRestartRequest.hostedStop, undefined);
        }
        if (hostExitRequested) {
          completeBoot(loopCompletion.formatHostExitCompletion(Boolean(failure), hostExitReason));
        }
        return finishLoopAfterCleanup(failure ? 1 : 0);
      }
    }
    const respawn = isStandaloneUpdate
      ? eagerLifecycleRuntime.respawnGatewayProcessForUpdate(respawnOptions)
      : eagerLifecycleRuntime.restartGatewayProcessWithFreshPid(respawnOptions);
    if (respawn.mode === "spawned") {
      if (ownsUpdateTerminal) {
        foregroundLauncher = respawn.child;
      }
      const accepted = await updateSuccessor.observeReadiness(respawn.child, {
        port: params.lockPort,
        host: params.healthHost,
        config: params.healthConfig,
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
      if (!("supervisor" in restartDecision && restartDecision.supervisor === "launcher")) {
        const restartKind = isUpdateRestart ? "update-process" : "full-process";
        restartTrace.markGatewayRestartTrace("restart.full-process-handoff", [
          ["kind", restartKind],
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
              restartKind,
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
        let handoffFailure: string | undefined;
        if (supervisorMode === "external" && !handoff) {
          handoffFailure = "external supervisor restart handoff could not be persisted";
        } else if (
          supervisorMode === "launchd" &&
          !(await loopExit.waitForLaunchdRestartHandoff(respawn.handoffSpawned))
        ) {
          writeStabilityBundle("gateway.restart_handoff_spawn_failed");
          handoffFailure = "launchd restart handoff failed to spawn";
        }
        if (handoffFailure) {
          gatewayLog.warn(
            `${handoffFailure}; ${installationReplacement ? "the replaced runtime cannot resume" : "falling back to in-process restart"}`,
          );
          if (isUpdateRestart) {
            await markRestartHandoffUnavailable();
          }
          return reacquireAndResumeInProcessRestart();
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
    ownsProcessLifecycle,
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
    if (action === "restart") {
      activeRestartRequest = acceptedRequest;
    } else if (!isRestart) {
      acceptedStartupOperations.close();
      restartTrace.startGatewayRestartTrace("stop.signal.received", [
        ["signal", acceptedRequest.signal],
      ]);
    }
    let forceExitTimer: ReturnType<typeof setTimeout> | null = null;
    let shutdownDeadline: number | undefined;
    let hardExitWatchdog: ShutdownHardExitWatchdog | null = null;
    let shutdownFailure: ShutdownFailure | undefined;
    const armForceExitTimer = (phase: "admission" | "shutdown") => {
      if (
        forceExitTimer ||
        (getManagedUpdateOwner() ? phase === "admission" : updateSuccessor.waitingForStop)
      ) {
        return;
      }
      const deadlineMs = restartIntent?.requireFreshProcess
        ? Math.min(budget.timeoutMs, 10_000)
        : budget.timeoutMs;
      shutdownDeadline = performance.now() + deadlineMs;
      forceExitTimer = setTimeout(() => {
        hardExitWatchdog?.reportPending();
        const exitCode =
          budget.nativeStopBudget && !restartWithoutSupervisor && !shutdownFailure ? 0 : 1;
        gatewayLog.warn(
          `shutdown deadline reached before ${action}; pending close steps: ${restartTrace.formatGatewayPendingCloseSteps()}; cleanup incomplete; exitCode=${exitCode}`,
        );
        cleanup.retain(
          forceExitAfterStabilityBundle(
            isRestart ? "gateway.restart_shutdown_timeout" : "gateway.stop_shutdown_timeout",
            exitCode,
            shutdownFailure,
          ),
        );
      }, deadlineMs);
      if (ownsProcessLifecycle) {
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
    requestWatchdogs.add(clearForceExitTimer);
    if (action === "restart") {
      forceActiveRestartExit = () => {
        clearForceExitTimer();
        armForceExitTimer("admission");
      };
    }

    const shutdownOperation = (async () => {
      if (
        action === "restart" &&
        restartIntent?.requireFreshProcess &&
        acceptedRequest.restartReason === "gateway.native-worker-unsettled"
      ) {
        completeBoot(loopCompletion.formatRestartCompletion(acceptedRequest, false));
        await cleanup.waitForPersistence(bootCompletion);
      }
      if (process.platform === "linux" || process.platform === "darwin") {
        if (budget.nativeStopBudget) {
          armForceExitTimer("admission");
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
      armForceExitTimer("admission");
      let shutdownStep = "restart-failure-recovery";
      let startupFailure: { error: unknown } | undefined;
      try {
        await cleanup.settleResource("restart.close.triage", () =>
          restartRecovery.waitForCleanup(),
        );
        shutdownStep = "shutdown-admission";
        eagerLifecycleRuntime.markGatewayDraining(
          loopCompletion.formatShutdownReason(acceptedRequest),
        );
        eagerLifecycleRuntime.abortActiveCronTaskRuns();

        managedUpdateOwner = getManagedUpdateOwner();
        if (managedUpdateOwner) {
          const owner = managedUpdateOwner;
          try {
            if (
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
              await finishRestoredUpdate(0, owner);
              return;
            }
          }
        }

        if (isRestart) {
          armForceExitTimer("shutdown");
        } else {
          shutdownStep = "startup-operations";
          startupFailure = await cleanup.stopStartupOperations(
            acceptedStartupOperations,
            startupWork,
          );
        }
        shutdownStep = "restart-signal-settlement";
        await cleanup.settleResource("restart.close.signals", () => signals.settle());
        shutdownStep = "gateway-server-close";
        const updateRunId = managedUpdateOwner
          ? managedUpdateOwner.updateRunId
          : activeRestartRequest?.restartIntent?.updateRunId;
        const localUpdate =
          !managedUpdateOwner &&
          updateRunId === undefined &&
          activeRestartRequest?.restartReason === "update.run";
        if (isRestart && updateRunId !== null && (updateRunId || localUpdate)) {
          await eagerLifecycleRuntime.recordUpdateRestartFence(
            updateRunId,
            Date.now() - (performance.now() - acceptedRequest.acceptedAtMs),
          );
        }
        await runWithProcessCleanupBudget(
          budget.cleanupBudget(shutdownDeadline, HARD_EXIT_WATCHDOG_GRACE_MS),
          () =>
            server?.close({
              retainSharedState: true,
              exitAfterClose: ownsProcessLifecycle,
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
              await cleanup.drainProcessResources();
              return;
            }
            if (!acceptedRequest.hostedStop) {
              await cleanup.retireHost(hostLifecycle);
            } else if (action !== "restart") {
              await handleHostedStopAfterServerClose(acceptedRequest.hostedStop, shutdownFailure);
              return;
            }
            if (isRestart && shutdownFailure) {
              if (
                action === "restart" &&
                installationReplacement &&
                supervisorMode &&
                !getManagedUpdateOwner()
              ) {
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
            } else if (action === "restart") {
              if (handoffClosed) {
                await handleRestartAfterServerClose(
                  managedUpdateOwner,
                  managedUpdateCancellation === "restored-in-process",
                );
              }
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
          },
        );
        if (!forcedExitStarted && cleanup.canClearRequestWatchdogs()) {
          const clearRequestWatchdog = () => {
            clearForceExitTimer();
            requestWatchdogs.delete(clearForceExitTimer);
          };
          // The request deadline also bounds a planned restart's boot write, started by finishLoop.
          if (bootCompletion) {
            void bootCompletion.then(clearRequestWatchdog, clearRequestWatchdog);
          } else {
            clearRequestWatchdog();
          }
        }
      }
    })().finally(() => {
      if (action === "restart") {
        forceActiveRestartExit = null;
      }
    });
    cleanup.retain(shutdownOperation);
    if (!isRestart) {
      acceptedStartupOperations.retainStopCompletion(shutdownOperation);
    }
  };
  const clearPendingStartupRequest = () => {
    pendingStartupRequest = null;
    startupWatchdog.clear();
    startupFailedWithoutServerHandle = false;
  };
  const waitForRestart = (startedServer: GatewayServer | null, retry = false) =>
    new Promise<void>((resolve, reject) => {
      restartResolver = () => {
        restartResolver = null;
        resolve();
      };
      void startedServer?.startupSettled.then(undefined, reject);
      if (pendingStartupRequest) {
        const pending = pendingStartupRequest;
        clearPendingStartupRequest();
        runAcceptedRequest(pending);
      } else if (retry && !shuttingDown) {
        request("restart", "SIGUSR2", "gateway.startup_recovery_completed");
      }
    });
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
    if (hostExitRequested) {
      hostExitReason ??= loopCompletion.formatShutdownReason({ action, signal, restartReason });
    }
    if (
      updateSuccessor.handleSignal(
        { action, signal, restartIntent },
        foregroundUpdateClosed ||
          foregroundLauncher !== undefined ||
          getRequest()?.foregroundUpdate,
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
      foregroundUpdateClosed ||
      foregroundLauncher !== undefined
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
      const currentRestartRequest = getRequest();
      const upgradedRequest = resolveGatewayRunSignalRequestUpgrade(
        currentRestartRequest,
        acceptedRequest,
      );
      if (upgradedRequest) {
        shutdownReason = loopCompletion.formatShutdownReason(upgradedRequest);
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
        clearPendingStartupRequest();
        shutdownReason = loopCompletion.formatShutdownReason(acceptedRequest);
        eagerLifecycleRuntime.markGatewayDraining(shutdownReason);
        runAcceptedRequest(acceptedRequest);
        return;
      }
      if (
        action === "stop" &&
        currentRestartRequest?.action === "restart" &&
        !currentRestartRequest.restartIntent?.successorOwner
      ) {
        hostExitRequested = true;
        hostExitReason ??= loopCompletion.formatShutdownReason(acceptedRequest);
      }
      gatewayLog.info(
        `received ${trigger} during shutdown; ${hostExitRequested ? "finishing shutdown without restart" : "ignoring"}`,
      );
      return;
    }
    if (action !== "restart" && signal === "SIGTERM") {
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
      retainHostRetirement();
    }
    const drainReason = loopCompletion.formatShutdownReason(acceptedRequest);
    shutdownReason =
      installationReplacement && restartReason === installationReplacement.reason
        ? loopCompletion.formatShutdownReason({ action, signal })
        : drainReason;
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
    if (action !== "stop" && (!restartResolver || (!server && !startupFailedWithoutServerHandle))) {
      pendingStartupRequest = acceptedRequest;
      startupWatchdog.arm(acceptedRequest);
      return;
    }
    startupFailedWithoutServerHandle = false;
    runAcceptedRequest(acceptedRequest);
  };

  const signals = createGatewayRunSignals({
    lifecycle: eagerLifecycleRuntime,
    logger: gatewayLog,
    timeoutMs: startupBudget.timeoutMs,
    getIteration: () => startupOperations,
    isTerminal: () => terminalExitCode !== undefined,
    isForcedExitStarted: () => forcedExitStarted,
    isForegroundUpdateClosed: () => foregroundUpdateClosed || foregroundLauncher !== undefined,
    getRequest,
    isRuntimeResetPending: () => runtimeResetPending,
    isShuttingDown: () => shuttingDown,
    getExternalRestartOwner: () => hostLifecycle?.capability.externalRestart,
    publishExternalRestartReceipt: async () => lock?.publishExternalRestartReceipt?.(),
    getTerminalHostedStop: () =>
      terminalHostedStop === hostLifecycle ? terminalHostedStop : undefined,
    updateSuccessor,
    request,
  });
  handOffGatewayStartupSignals();
  const releaseRuntimeRecovery = eagerLifecycleRuntime.registerGatewayRuntimeRecovery({
    decision: restartDecision,
    ownsProcessLifecycle,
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
    if (ownsProcessLifecycle) {
      releaseOutputOwner = registerSignalExitOwner((code, reason) => {
        hostExitCode ||= Number(code);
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
      if (startupIsTerminal()) {
        break;
      }
      const iterationHost = createGatewayHostLifecycle({
        processOwner: {
          ownsProcessLifecycle,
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
      const isRestartIteration = !isFirstIteration;
      const canRecoverStartup = (error: unknown) =>
        !startupIsTerminal() && !findStartupMaintenanceRequiredError(error);
      const canWaitForTailscaleServe = (error: unknown) =>
        canRecoverStartup(error) &&
        !installationReplacement &&
        !isStartupRecoveryRetry &&
        !shuttingDown &&
        Boolean(supervisorMode) &&
        Boolean(params.onRestartStartupFailure) &&
        isTailscaleServeAuthenticationRequiredError(error);
      const startupFailureEndsLoop = (error: unknown) =>
        isRestartIteration
          ? !canRecoverStartup(error) || (isStartupRecoveryRetry && Boolean(supervisorMode))
          : !canWaitForTailscaleServe(error);
      const shouldStopStartup = () =>
        installationReplacement
          ? exitReplacedInstallation(installationReplacement).then(() => true)
          : cleanup.waitForStop(iterationStartupOperations);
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
        if (await shouldStopStartup()) {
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
        if (terminalExitCode !== undefined || (await shouldStopStartup())) {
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
              ownsProcessLifecycle && startupFailureEndsLoop(error),
            gatewayStateOwner: lock ?? undefined,
          })
          .then((startedServer) => {
            server = startedServer;
            return startedServer;
          });
        startupWork = starting;
        const startedServer = await cleanup.waitForStartup(starting, startupSignal);
        startupWork = undefined;
        iterationStartupOperations.close();
        startupFailedWithoutServerHandle = false;
        if (terminalExitCode !== undefined) {
          break;
        }
        await waitForRestart(startedServer);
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
          ownsProcessLifecycle,
          cleanup,
          signals,
          startupOperations: iterationStartupOperations,
          recovery: restartRecovery,
          completeBoot,
          getInstallationReplacement: () => installationReplacement,
          isTerminal: startupIsTerminal,
          isShuttingDown: () => shuttingDown,
          hasPendingStartupRequest: () => pendingStartupRequest !== null,
          markFailedWithoutServerHandle: () => {
            startupFailedWithoutServerHandle = true;
          },
          releaseLockIfHeld,
          exitReplacedInstallation,
          writeStabilityBundle,
        });
        if (recovery === "stop") {
          break;
        }
        retryAfterStartupRecovery = recovery === "retry";
        if (terminalExitCode === undefined) {
          await waitForRestart(null, retryAfterStartupRecovery);
        }
      }
      await cleanup.waitForCleanup();
    }
  } catch (error) {
    loopFailure = { error };
  }
  const failures = await cleanup.settleFinalResources({
    retireSignals: signals.retire,
    drainSignals: signals.drain,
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
    onSettled: (outcome) => params.onProcessResourcesSettled?.(outcome),
  });
  const code = terminalExitCode === 0 ? hostExitCode : (terminalExitCode ?? 0);
  return cleanup.finish(code, failures, loopFailure, foregroundTerminal);
}
