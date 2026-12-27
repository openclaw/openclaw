import { performance } from "node:perf_hooks";
import { getCliParentPid } from "../../../cli-parent-lifetime.mjs";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS } from "../../daemon/launchd-plist.js";
import {
  GATEWAY_SERVICE_STOP_TIMEOUT_MS,
  GATEWAY_SHUTDOWN_TIMEOUT_MS,
  RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS,
  resolveLauncherStopTimeoutMs,
  resolveShutdownReserveMs,
  resolveSupervisorExitMarginMs,
} from "../../infra/gateway-shutdown-budget.js";
import { readLaunchdStopTimeout } from "../../infra/launchd-stop-timeout.js";
import { readSystemdStopTimeout } from "../../infra/systemd-stop-timeout.js";

function readLinuxLauncherEscalationMs(): number | undefined {
  if (process.platform !== "linux" || getCliParentPid() !== process.ppid) {
    return undefined;
  }
  return (
    resolveLauncherStopTimeoutMs({ platform: process.platform, foreground: true }) -
    RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS
  );
}

async function readNativeStopTimeout(stopping: boolean) {
  if (process.platform === "linux") {
    const systemd = await readSystemdStopTimeout();
    return {
      stop: systemd,
      warning: systemd?.warning,
      inconclusive: !systemd || Boolean(systemd.warning),
    };
  }
  if (process.platform === "darwin" && stopping) {
    const read = await readLaunchdStopTimeout();
    return { ...read, inconclusive: read.stop === null && read.warning !== undefined };
  }
  return { stop: null, inconclusive: false };
}

export async function resolveGatewayShutdownBudget(
  supervisor: string | null,
  logger: { info(message: string): void; warn(message: string): void },
  refresh?: {
    previous: { timeoutMs: number; nativeStopBudget: boolean };
    acceptedAtMs: number;
  },
) {
  const native = await readNativeStopTimeout(refresh !== undefined);
  const nativeStop = native.stop;
  const retainedStartupBudget =
    refresh?.previous.nativeStopBudget && native.inconclusive ? refresh.previous : undefined;
  if (native.warning) {
    logger.warn(native.warning);
  }
  if (retainedStartupBudget) {
    logger.warn(
      `Retaining the startup shutdown budget of ${retainedStartupBudget.timeoutMs}ms because the current supervisor stop timeout could not be confirmed.`,
    );
  }
  const stop = nativeStop ?? {
    timeoutMs:
      supervisor === "launchd"
        ? LAUNCH_AGENT_EXIT_TIMEOUT_SECONDS * 1_000
        : resolveTimeoutMs("gateway.service-stop", GATEWAY_SERVICE_STOP_TIMEOUT_MS),
    source: supervisor === "launchd" ? "launchd ExitTimeOut" : "Gateway stop policy",
  };
  let exitMarginMs = resolveSupervisorExitMarginMs(stop.timeoutMs);
  let source = retainedStartupBudget
    ? `startup shutdown budget=${retainedStartupBudget.timeoutMs}ms`
    : `${stop.source}=${stop.timeoutMs}ms`;
  let limitMs =
    retainedStartupBudget?.timeoutMs ??
    Math.min(
      resolveTimeoutMs("gateway.shutdown", GATEWAY_SHUTDOWN_TIMEOUT_MS),
      stop.timeoutMs - exitMarginMs,
    );
  const launcherMs = readLinuxLauncherEscalationMs();
  const launcherLimitsStop = launcherMs !== undefined && launcherMs < limitMs;
  if (launcherLimitsStop) {
    limitMs = launcherMs;
    exitMarginMs = RESPAWN_SIGNAL_FORCE_KILL_GRACE_MS;
    source = `Node recovery launcher SIGKILL=${limitMs + exitMarginMs}ms`;
  }
  const nativeStopBudget = nativeStop
    ? Number.isFinite(nativeStop.timeoutMs) || launcherLimitsStop
    : supervisor === "launchd" || Boolean(retainedStartupBudget);
  const elapsedMs =
    refresh && (nativeStopBudget || launcherMs !== undefined)
      ? Math.max(0, Math.ceil(performance.now() - refresh.acceptedAtMs))
      : 0;
  const timeoutMs = Math.max(0, limitMs - elapsedMs);
  const reserveMs = resolveShutdownReserveMs(timeoutMs);
  return {
    nativeStopBudget,
    timeoutMs,
    reserveMs,
    cleanupBudget: (deadline: number | undefined, hardExitGraceMs: number) =>
      deadline === undefined
        ? undefined
        : {
            deadline:
              deadline -
              Math.min(hardExitGraceMs / 2, Math.max(0, deadline - performance.now()) / 2),
            warn: (message: string) => logger.warn(message),
          },
    log: (phase: "startup" | "shutdown") => {
      logger.info(
        `shutdown budget at ${phase}: drain=${Math.max(0, timeoutMs - reserveMs)}ms shutdown=${timeoutMs}ms reserve=${reserveMs}ms exitMargin=${exitMarginMs}ms; source=${source}`,
      );
    },
  };
}
