import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { EXEC_HOST_RESPONSE_GRACE_MS } from "../infra/exec-host-timeout.js";
import { isOneShotRunSessionKey } from "../sessions/session-key-utils.js";
import { addSafeTimeoutDelayGraceMs } from "../utils/timer-delay.js";
import { MAX_EXEC_YIELD_MS } from "./bash-tools.exec-output.js";
import { resolveRequestedExecTarget } from "./bash-tools.exec-target.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { clampWithDefault, readEnvInt } from "./bash-tools.shared.js";

const DEFAULT_EXEC_YIELD_MS = 10_000;

export function resolveExecDefaultBackgroundMs(backgroundMs?: number) {
  return clampWithDefault(
    backgroundMs ?? readEnvInt("OPENCLAW_BASH_YIELD_MS", "PI_BASH_YIELD_MS"),
    DEFAULT_EXEC_YIELD_MS,
    10,
    MAX_EXEC_YIELD_MS,
  );
}

function resolveExecDefaultTimeoutSec(timeoutSec?: number): number {
  return timeoutSec && timeoutSec > 0 ? timeoutSec : 1800;
}

export function resolveExecTimeoutDefaults(
  defaults?: Pick<
    ExecToolDefaults,
    | "timeoutSec"
    | "sessionsYieldAvailabilityRef"
    | "notifySessionKey"
    | "runSessionKey"
    | "sessionKey"
  >,
): [number, (hiddenSubagent: boolean) => number | null] {
  const timeoutSec = defaults?.timeoutSec;
  const defaultTimeoutSec = resolveExecDefaultTimeoutSec(timeoutSec);
  const runKey = defaults?.notifySessionKey ?? defaults?.runSessionKey ?? defaults?.sessionKey;
  const oneShotKey = isOneShotRunSessionKey(runKey);
  return [
    defaultTimeoutSec,
    (hiddenSubagent) =>
      (hiddenSubagent || oneShotKey) && defaults?.sessionsYieldAvailabilityRef?.value === true
        ? defaultTimeoutSec
        : timeoutSec && timeoutSec > 0
          ? timeoutSec
          : null,
  ];
}

export function resolveExecLifetime<D extends number | null>(
  timeoutSec: number | null | undefined,
  defaultTimeoutSec: D,
  canReturnHandle: boolean,
): { killAfterSec: number | D; returnAfterMs?: number } {
  if (typeof timeoutSec !== "number" || !Number.isFinite(timeoutSec)) {
    return { killAfterSec: defaultTimeoutSec };
  }
  if (
    canReturnHandle &&
    defaultTimeoutSec !== null &&
    timeoutSec > 0 &&
    timeoutSec < defaultTimeoutSec
  ) {
    return { killAfterSec: defaultTimeoutSec, returnAfterMs: timeoutSec * 1000 };
  }
  return { killAfterSec: timeoutSec };
}

export function resolveNodeExecTimeouts(
  timeoutSec: number | null | undefined,
  defaultTimeoutSec: number,
  execHost?: "app",
): { runTimeoutMs: number; invokeDeadlineMs: number; invokeWaitMs: number } {
  const runTimeoutSec = resolveExecLifetime(timeoutSec, defaultTimeoutSec, false).killAfterSec;
  const baseTimeoutSec =
    Number.isFinite(runTimeoutSec) && runTimeoutSec > 0 ? runTimeoutSec : defaultTimeoutSec;
  const invokeGraceMs =
    5_000 + (execHost === "app" && runTimeoutSec > 0 ? EXEC_HOST_RESPONSE_GRACE_MS : 0);
  const invokeDeadlineMs =
    !Number.isFinite(baseTimeoutSec) || baseTimeoutSec <= 0
      ? 10_000
      : Math.max(10_000, addSafeTimeoutDelayGraceMs(baseTimeoutSec * 1000, invokeGraceMs));
  return {
    runTimeoutMs:
      Number.isFinite(runTimeoutSec) && runTimeoutSec > 0
        ? addSafeTimeoutDelayGraceMs(runTimeoutSec * 1000, 0, { minMs: 0 })
        : 0,
    invokeDeadlineMs,
    invokeWaitMs: addSafeTimeoutDelayGraceMs(invokeDeadlineMs, 5_000),
  };
}

export function createExecToolExecutionTimeoutResolver(
  defaults?: Pick<
    ExecToolDefaults,
    "host" | "backgroundMs" | "timeoutSec" | "allowBackground" | "processToolAvailabilityRef"
  >,
): (args: unknown) => number | undefined {
  const defaultTimeoutSec = resolveExecDefaultTimeoutSec(defaults?.timeoutSec);
  const defaultHost = defaults?.host;
  const defaultBackgroundMs = resolveExecDefaultBackgroundMs(defaults?.backgroundMs);
  return (args) => {
    const params = asNonArrayRecord(args);
    const requestedHost = resolveRequestedExecTarget(params);
    const host = requestedHost && requestedHost !== "auto" ? requestedHost : defaultHost;
    if (host !== "node") {
      if (params.timeoutSeconds != null || params.timeoutMs != null) {
        return undefined;
      }
      const processAvailable = defaults?.processToolAvailabilityRef?.value !== false;
      if (params.background === true && processAvailable) {
        return undefined;
      }
      const timeoutMs = defaultTimeoutSec * 1_000;
      if (
        !processAvailable ||
        params.awaitResults === true ||
        defaults?.allowBackground === false
      ) {
        return timeoutMs;
      }
      const yieldMs = clampWithDefault(
        typeof params.yieldMs === "number" ? params.yieldMs : undefined,
        defaultBackgroundMs,
        10,
        MAX_EXEC_YIELD_MS,
      );
      return yieldMs > DEFAULT_EXEC_YIELD_MS ? Math.min(timeoutMs, yieldMs) : undefined;
    }
    return resolveNodeExecTimeouts(
      typeof params.timeoutSeconds === "number" ? params.timeoutSeconds : undefined,
      defaultTimeoutSec,
      "app",
    ).invokeWaitMs;
  };
}
