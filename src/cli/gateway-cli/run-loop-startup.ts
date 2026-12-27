import { clearRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { markGatewayRestartTrace } from "../../gateway/restart-trace.js";
import type { GatewayServerOptions, GatewayStartupOperation } from "../../gateway/server-public.js";
import type { startGatewayServer } from "../../gateway/server.js";
import type { GatewayInstallationReplacement } from "../../gateway/stale-install.js";
import { isAbortError } from "../../infra/abort-signal.js";
import { formatErrorMessage } from "../../infra/errors.js";
import type { GatewayBootLifecycleCompletion } from "../../infra/gateway-boot-lifecycle.js";
import { acquireGatewayLock } from "../../infra/gateway-lock.js";
import type { GatewayOwnerSupervisor } from "../../infra/gateway-owner-lease.types.js";
import type { GatewayRestartEmitter } from "../../infra/restart.js";
import { SqliteIntegrityWorkerInterruptedError } from "../../infra/sqlite-integrity-worker-error.js";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import { ExitError } from "../../runtime.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { drainGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { formatCliCommand } from "../command-format.js";
import { getGatewayStartupStopExitCode } from "../signal-exit-barrier.js";
import { measureGatewayBootstrapStep } from "../startup-trace.js";
import { resolveGatewayShutdownBudget } from "./run-loop-shutdown-budget.js";

const lifecycleRuntimeLoader = createLazyImportLoader(() => import("./lifecycle.runtime.js"));

function assertGatewayStartupNotStopped(): void {
  const code = getGatewayStartupStopExitCode();
  if (code !== undefined) {
    throw new ExitError(code);
  }
}

export async function prepareGatewayRunLoop(
  params: { lockPort?: number; lifecycleLockDeadlineMs?: number },
  logger: Pick<SubsystemLogger, "info" | "warn">,
) {
  assertGatewayStartupNotStopped();
  const lifecycleRuntime = await measureGatewayBootstrapStep(
    "cli.bootstrap.lifecycle-runtime",
    () => lifecycleRuntimeLoader.load(),
  );
  const supervisor = lifecycleRuntime.detectGatewayRespawnSupervisorIdentity();
  const supervisorMode = supervisor?.kind ?? null;
  const restartDecision = lifecycleRuntime.resolveGatewayRestartDecision();
  const startupBudget = await resolveGatewayShutdownBudget(supervisorMode, logger);
  let lock: Awaited<ReturnType<typeof acquireGatewayLock>>;
  try {
    lock = await measureGatewayBootstrapStep("cli.bootstrap.gateway-lock", () =>
      acquireGatewayLock({
        port: params.lockPort,
        listenerMode: supervisorMode ? "supervised" : "foreground",
        supervisor,
        ...(params.lifecycleLockDeadlineMs !== undefined
          ? { lifecycleDeadlineMs: params.lifecycleLockDeadlineMs }
          : {}),
        assertCurrent: assertGatewayStartupNotStopped,
      }),
    );
  } catch (error) {
    assertGatewayStartupNotStopped();
    throw error;
  }
  if (getGatewayStartupStopExitCode() !== undefined) {
    await lock?.release();
    logger.info("released Gateway state ownership after a stop during startup");
    assertGatewayStartupNotStopped();
  }
  return { lifecycleRuntime, supervisor, supervisorMode, restartDecision, startupBudget, lock };
}

type GatewayRunLoopStartOptions = Pick<
  GatewayServerOptions,
  | "processStartedAt"
  | "startupStartedAt"
  | "hostLifecycle"
  | "startupOperation"
  | "exitAfterStartupFailure"
  | "gatewayStateOwner"
> & { requestHotReloadRecovery?: GatewayRestartEmitter };

type GatewayRestartStartupFailureHandler = (
  error: unknown,
  signal: AbortSignal,
) => Promise<"completed" | "failed" | void>;

export type GatewayRunLoopParams = {
  start: (
    params?: GatewayRunLoopStartOptions,
  ) => Promise<Awaited<ReturnType<typeof startGatewayServer>>>;
  ownsProcessLifecycle?: boolean;
  lockPort?: number;
  resolveRestartPort?: () => Promise<number>;
  lifecycleLockDeadlineMs?: number;
  healthHost?: string;
  healthConfig?: OpenClawConfig;
  beginBoot?: (
    startedAtMs: number,
    previousOwner?: { pid: number; heartbeatAt?: number },
  ) => void | Promise<void>;
  completeBoot?: (completion: GatewayBootLifecycleCompletion) => void | Promise<void>;
  onProcessResourcesSettled?: (outcome: "drained" | "retained") => void;
  onRestartStartupFailure?: GatewayRestartStartupFailureHandler;
};

export function createGatewayRestartRecovery(
  params: Pick<GatewayRunLoopParams, "onRestartStartupFailure" | "resolveRestartPort" | "lockPort">,
  logger: Pick<SubsystemLogger, "info" | "error">,
  supervisor: GatewayOwnerSupervisor | null,
) {
  const onFailure = params.onRestartStartupFailure;
  let preparationFailure: { error: unknown } | undefined;
  let work:
    | { controller: AbortController; settled: ReturnType<GatewayRestartStartupFailureHandler> }
    | undefined;
  return {
    async reacquireLock() {
      preparationFailure = undefined;
      let port: number | undefined;
      try {
        port = (await params.resolveRestartPort?.()) ?? params.lockPort;
      } catch (error) {
        preparationFailure = { error };
        return null;
      }
      return acquireGatewayLock({
        port,
        listenerMode: supervisor ? "supervised" : "foreground",
        supervisor,
      });
    },
    throwPreparationFailure() {
      if (preparationFailure) {
        const failure = preparationFailure;
        preparationFailure = undefined;
        throw failure.error;
      }
    },
    reportInstallationReplacement(
      replacement: GatewayInstallationReplacement,
    ): GatewayBootLifecycleCompletion {
      logger.error(
        `${replacement.message} Cannot continue in this process. Run: ${formatCliCommand(supervisor ? "openclaw gateway restart" : "openclaw gateway run")}`,
      );
      return { outcome: "planned_restart", reason: "gateway.installation_replaced" };
    },
    reportStartupFailure(error: unknown, retryFailed: boolean) {
      const stack = error instanceof Error && error.stack ? `\n${error.stack}` : "";
      logger.error(
        `gateway startup failed: ${formatErrorMessage(error)}. ` +
          `${onFailure && !retryFailed ? "Attempting automatic startup recovery." : "Automatic recovery is unavailable."}${stack}`,
      );
    },
    reportManualRecovery() {
      const resume =
        supervisor?.kind === "external"
          ? "use your external supervisor to restart the Gateway"
          : process.platform === "win32"
            ? supervisor
              ? `restart with: ${formatCliCommand("openclaw gateway restart")}`
              : "press Ctrl+C, then rerun your original Gateway command"
            : `reload with: kill -USR2 ${process.pid}`;
      logger.error(
        `Process will stay alive for manual recovery. Fix the startup refusal above, run ${formatCliCommand("openclaw doctor --fix")}, then ${resume}`,
      );
    },
    abort() {
      work?.controller.abort();
    },
    async waitForCleanup() {
      await work?.settled;
    },
    async attempt(error: unknown): Promise<boolean> {
      if (!onFailure) {
        return false;
      }
      const controller = new AbortController();
      const settled = Promise.resolve()
        .then(() => onFailure(error, controller.signal))
        .catch((recoveryError: unknown) => {
          if (controller.signal.aborted && isAbortError(recoveryError)) {
            return undefined;
          }
          throw recoveryError;
        });
      work = {
        controller,
        settled,
      };
      try {
        const completion = await work.settled;
        if (controller.signal.aborted) {
          return false;
        }
        if (completion === "failed") {
          throw error;
        }
        if (completion !== "completed") {
          logger.info("Automatic startup recovery did not complete; awaiting manual recovery.");
          return false;
        }
        logger.info("Automatic startup recovery completed; retrying Gateway startup once.");
        return true;
      } catch (recoveryError) {
        logger.error(`Automatic startup recovery failed: ${formatErrorMessage(recoveryError)}`);
        if (supervisor) {
          throw recoveryError;
        }
        return false;
      } finally {
        work = undefined;
      }
    },
  };
}

export function createGatewayStartupOperations(): {
  signal: AbortSignal;
  run: GatewayStartupOperation;
  close(): void;
  cancelledWith(error: unknown): boolean;
  failedWith(error: unknown): boolean;
  acknowledgeHandledFailure(error: unknown): void;
  getStopCompletion(): Promise<void> | undefined;
  retainStopCompletion(completion: Promise<void>): void;
  drain(): Promise<void>;
} {
  const scope = new AsyncWorkScope();
  let stopCompletion: Promise<void> | undefined;
  const failures = new Set<unknown>();
  const cancelledWith = (error: unknown) =>
    scope.signal.aborted &&
    (error === scope.signal.reason ||
      (error instanceof SqliteIntegrityWorkerInterruptedError &&
        (error.signal === "SIGTERM" || error.signal === "SIGINT" || error.signal === "SIGHUP")));
  const run: GatewayStartupOperation = async (operation) => {
    if (scope.isClosing) {
      throw scope.signal.reason;
    }
    return await scope.track(async () => {
      try {
        return await operation(scope.signal);
      } catch (error) {
        if (!cancelledWith(error)) {
          failures.add(error);
        }
        throw error;
      }
    });
  };
  return {
    run,
    signal: scope.signal,
    getStopCompletion: () => stopCompletion,
    retainStopCompletion: (completion: Promise<void>) => {
      stopCompletion = completion;
    },
    close: () => scope.beginClose(),
    cancelledWith,
    failedWith: (error: unknown) => failures.has(error),
    acknowledgeHandledFailure: (error: unknown) => {
      failures.delete(error);
    },
    async drain() {
      await scope.drain();
      if (failures.size > 0) {
        throw failures.values().next().value;
      }
    },
  };
}

export async function prepareGatewayRestartIteration(
  runtime: typeof import("./lifecycle.runtime.js"),
  logger: Pick<SubsystemLogger, "warn">,
  isCurrent: () => boolean,
): Promise<void> {
  const {
    abortActiveCronTaskRuns,
    advanceCronActiveJobGeneration,
    retireActiveCronTaskRunTracking,
    resetCronActiveJobs,
    resetAllLanes,
    resetGatewayRestartStateForInProcessRestart,
    resetGatewaySuspendCoordinatorForLifecycleRestart,
    rotateAgentEventLifecycleGeneration,
    waitForActiveCronJobs,
    waitForActiveCronTaskRuns,
  } = runtime;
  rotateAgentEventLifecycleGeneration();
  advanceCronActiveJobGeneration();
  abortActiveCronTaskRuns();
  const cronTaskDrain = await waitForActiveCronTaskRuns(
    resolveTimeoutMs("cli.run-loop-startup.wait-for-active-cron-task-runs", 1_000),
  );
  const cronDrain = await waitForActiveCronJobs(
    resolveTimeoutMs("cli.run-loop-startup.wait-for-active-cron-jobs", 1_000),
  );
  if (!isCurrent()) {
    return;
  }
  if (!cronTaskDrain.drained || !cronDrain.drained) {
    logger.warn(
      `cron run drain timed out during restart lifecycle reset after retiring old cron admission; ${cronTaskDrain.active} task handle(s) and ${cronDrain.active} active marker(s) remain after aborting old cron runs`,
    );
  }
  retireActiveCronTaskRunTracking();
  resetCronActiveJobs();
  resetGatewaySuspendCoordinatorForLifecycleRestart();
  resetAllLanes();
  clearRuntimeConfigSnapshot();
  resetGatewayRestartStateForInProcessRestart();
  try {
    await drainGlobalSingletonLifecycleState("restart");
  } catch (error) {
    logger.warn(`failed to reset ambient runtime state: ${formatErrorMessage(error)}`);
  }
  if (isCurrent()) {
    markGatewayRestartTrace("restart.next-start");
  }
}
