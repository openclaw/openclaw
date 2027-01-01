import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { EXEC_HOST_INVOKE_GRACE_MS, NODE_INVOKE_GRACE_MS } from "../infra/exec-host-timeout.js";
import { isOneShotRunSessionKey } from "../sessions/session-key-utils.js";
import { addSafeTimeoutDelayGraceMs } from "../utils/timer-delay.js";
import { resolveRequestedExecTarget } from "./bash-tools.exec-target.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";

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

export function resolveNodePrepareTimeoutMs(): number {
  return resolveTimeoutMs("exec.node-prepare", 15_000);
}

export function resolveNodeExecTimeouts(
  timeoutSec: number | null | undefined,
  defaultTimeoutSec: number,
  execHost?: "app",
  companionProbeMs = 0,
): {
  runTimeoutMs: number;
  invokeDeadlineMs: number;
  invokeWaitMs: number;
  companionInvokeReserveMs?: number;
} {
  const runTimeoutSec = resolveExecLifetime(timeoutSec, defaultTimeoutSec, false).killAfterSec;
  const baseTimeoutSec =
    Number.isFinite(runTimeoutSec) && runTimeoutSec > 0 ? runTimeoutSec : defaultTimeoutSec;
  const invokeGraceMs =
    execHost === "app" && runTimeoutSec > 0 ? EXEC_HOST_INVOKE_GRACE_MS : NODE_INVOKE_GRACE_MS;
  const baseInvokeMs =
    !Number.isFinite(baseTimeoutSec) || baseTimeoutSec <= 0
      ? 10_000
      : Math.max(10_000, addSafeTimeoutDelayGraceMs(baseTimeoutSec * 1000, invokeGraceMs));
  const recheck = execHost === "app" && companionProbeMs > 0;
  const invokeDeadlineMs = recheck
    ? addSafeTimeoutDelayGraceMs(baseInvokeMs, companionProbeMs)
    : baseInvokeMs;
  return {
    runTimeoutMs:
      Number.isFinite(runTimeoutSec) && runTimeoutSec > 0
        ? addSafeTimeoutDelayGraceMs(runTimeoutSec * 1000, 0, { minMs: 0 })
        : 0,
    invokeDeadlineMs,
    invokeWaitMs: addSafeTimeoutDelayGraceMs(invokeDeadlineMs, 5_000),
    ...(recheck && runTimeoutSec <= 0 ? { companionInvokeReserveMs: baseInvokeMs } : {}),
  };
}

export function createExecToolExecutionTimeoutResolver(
  defaults?: Pick<ExecToolDefaults, "host" | "timeoutSec">,
): (args: unknown) => number | undefined {
  const defaultTimeoutSec = resolveExecDefaultTimeoutSec(defaults?.timeoutSec);
  const defaultHost = defaults?.host;
  return (args) => {
    const params = asNonArrayRecord(args);
    const requestedHost = resolveRequestedExecTarget(params);
    const host = requestedHost && requestedHost !== "auto" ? requestedHost : defaultHost;
    if (host !== "node") {
      return undefined;
    }
    const prepareTimeoutMs = resolveNodePrepareTimeoutMs();
    const { invokeWaitMs } = resolveNodeExecTimeouts(
      typeof params.timeoutSeconds === "number" ? params.timeoutSeconds : undefined,
      defaultTimeoutSec,
      "app",
      prepareTimeoutMs,
    );
    return addSafeTimeoutDelayGraceMs(invokeWaitMs, prepareTimeoutMs);
  };
}
