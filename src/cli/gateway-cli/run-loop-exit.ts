import { spawnSync } from "node:child_process";
import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { resolveServiceManagerEnv } from "../../daemon/service-process-env.js";
import { formatGatewayPendingCloseSteps } from "../../gateway/restart-trace.js";
import { flushDiagnosticsTimeline } from "../../infra/diagnostics-timeline.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  GATEWAY_SIGNAL_REPEAT_WINDOW_MS,
  formatGatewayRepeatedSignalHint,
} from "../../infra/gateway-boot-lifecycle.js";
import type { SystemdRestartTarget } from "../../infra/systemd-stop-timeout.js";
import { flushLogger } from "../../logging/logger.js";
import type { SubsystemLogger } from "../../logging/subsystem.js";
import { sleep } from "../../utils/sleep.js";
import { armShutdownHardExitWatchdog } from "./shutdown-hard-exit.js";

export function armSystemdRestartOnExit({ scope, unit }: SystemdRestartTarget) {
  process.once("exit", (code) => {
    if (code !== 0) {
      return;
    }
    try {
      process.once("SIGTERM", () => {});
      spawnSync(
        "systemctl",
        [
          "--" + scope,
          "--no-ask-password",
          "--no-block",
          "--job-mode=fail",
          "try-restart",
          "--",
          unit,
        ],
        { env: resolveServiceManagerEnv(), stdio: "ignore", timeout: 500, killSignal: "SIGKILL" },
      );
    } catch {}
  });
}

export async function waitForLaunchdRestartHandoff(handoffSpawned?: Promise<boolean>) {
  const delay = sleep(1_500);
  const spawned = handoffSpawned
    ? await Promise.race([handoffSpawned, delay.then(() => true)])
    : false;
  await delay;
  return spawned;
}

export async function flushGatewayLogsBeforeExit(
  logger: { warn: (message: string) => void },
  timeoutMs = 4_000,
) {
  flushDiagnosticsTimeline();
  const completion = flushLogger();
  const flushed = await raceWithTimeout(
    completion.then(() => true),
    timeoutMs,
    () => false,
  );
  if (!flushed) {
    logger.warn(`log flush did not settle within ${timeoutMs}ms; waiting for accepted writes`);
    await completion;
  }
}

export function createGatewaySignalObserver(logger: Pick<SubsystemLogger, "warn">) {
  const recentSignals = new Map<NodeJS.Signals, number[]>();
  return (signal: NodeJS.Signals) => {
    const now = Date.now();
    const times = (recentSignals.get(signal) ?? []).filter(
      (time) => now - time <= GATEWAY_SIGNAL_REPEAT_WINDOW_MS,
    );
    times.push(now);
    recentSignals.set(signal, times.slice(-3));
    if (times.length === 3) {
      logger.warn(formatGatewayRepeatedSignalHint(signal, 3));
    }
  };
}

export function createGatewayStabilityReporter(
  runtime: Pick<
    typeof import("./lifecycle.runtime.js"),
    "writeDiagnosticStabilityBundleForFailureSync"
  >,
  logger: Pick<SubsystemLogger, "warn">,
) {
  return (reason: string, error?: unknown, shutdownStep?: string) => {
    const result = runtime.writeDiagnosticStabilityBundleForFailureSync(
      reason,
      error,
      ...(shutdownStep ? [{ shutdownStep }] : []),
    );
    logger.warn(result.message);
  };
}

export function armGatewayShutdownHardExitWatchdog(
  delayMs: number,
  logger: Pick<SubsystemLogger, "warn">,
) {
  return armShutdownHardExitWatchdog({
    delayMs,
    describePending: formatGatewayPendingCloseSteps,
    onError: (error) => {
      logger.warn(
        `hard-exit watchdog failed; retaining main-thread shutdown timer: ${formatErrorMessage(error)}`,
      );
    },
  });
}
