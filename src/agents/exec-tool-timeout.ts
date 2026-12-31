import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { DEFAULT_EXEC_APPROVAL_TIMEOUT_MS } from "../infra/exec-approvals-core.js";
import { EXEC_HOST_INVOKE_GRACE_MS, NODE_INVOKE_GRACE_MS } from "../infra/exec-host-timeout.js";
import { isOneShotRunSessionKey } from "../sessions/session-key-utils.js";
import { addSafeTimeoutDelayGraceMs } from "../utils/timer-delay.js";
import { coerceToolExecutionArguments } from "./agent-tools.execution-validation.js";
import { MAX_EXEC_YIELD_MS } from "./bash-tools.exec-output.js";
import { resolveExecHost } from "./bash-tools.exec-target.js";
import type { ExecToolDefaults } from "./bash-tools.exec-types.js";
import { execSchema } from "./bash-tools.schemas.js";
import { clampWithDefault, readEnvInt } from "./bash-tools.shared.js";
import {
  resolveExecReviewerDefaults,
  resolveExecReviewerTimeoutMs,
} from "./exec-reviewer-config.js";

const DEFAULT_EXEC_YIELD_MS = 10_000;

export function resolveExecDefaultBackgroundMs(backgroundMs?: number) {
  return clampWithDefault(
    backgroundMs ?? readEnvInt("OPENCLAW_BASH_YIELD_MS", "PI_BASH_YIELD_MS"),
    DEFAULT_EXEC_YIELD_MS,
    10,
    MAX_EXEC_YIELD_MS,
  );
}

export function resolveExecWait(
  params: Record<string, unknown>,
  host: ExecToolDefaults["host"],
  defaults: Pick<ExecToolDefaults, "allowBackground" | "processToolAvailabilityRef"> | undefined,
  defaultBackgroundMs: number,
) {
  const processAvailable = defaults?.processToolAvailabilityRef?.value !== false;
  const backgroundAvailable = defaults?.allowBackground !== false && processAvailable;
  const startsService = params.background === true && host !== "node" && processAvailable;
  const required = params.awaitResults === true;
  const requestedYieldMs =
    !required && typeof params.yieldMs === "number" ? params.yieldMs : undefined;
  const yieldWindow = startsService
    ? 0
    : !backgroundAvailable
      ? null
      : required
        ? MAX_EXEC_YIELD_MS
        : clampWithDefault(requestedYieldMs, defaultBackgroundMs, 10, MAX_EXEC_YIELD_MS);
  return { backgroundAvailable, startsService, required, requestedYieldMs, yieldWindow };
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

function resolveExecPrelaunchMs(host: "gateway" | "sandbox", defaults?: ExecToolDefaults) {
  const paired =
    host === "sandbox" && defaults?.sandbox?.placement && defaults.sandbox.placementNodeId;
  if (host !== "gateway" && !paired) {
    return 0;
  }
  const prepareMs = paired ? resolveNodePrepareTimeoutMs() : 0;
  const reviewerMs =
    defaults?.mode === "auto"
      ? resolveExecReviewerTimeoutMs(
          resolveExecReviewerDefaults({ defaults, agentId: defaults.agentId })?.timeoutMs,
        )
      : 0;
  return prepareMs + reviewerMs * 2 + DEFAULT_EXEC_APPROVAL_TIMEOUT_MS;
}

export function createExecToolExecutionTimeoutResolver(
  defaults?: ExecToolDefaults,
): (args: unknown) => number | undefined {
  const defaultTimeoutSec = resolveExecDefaultTimeoutSec(defaults?.timeoutSec);
  const defaultBackgroundMs = resolveExecDefaultBackgroundMs(defaults?.backgroundMs);
  return (args) => {
    const params = asNonArrayRecord(
      coerceToolExecutionArguments({ name: "exec" }, execSchema, args),
    );
    let host;
    try {
      host = resolveExecHost(params, defaults);
    } catch {
      return undefined;
    }
    if (host !== "node") {
      if (params.timeoutSeconds != null || params.timeoutMs != null) {
        return undefined;
      }
      const { required, yieldWindow } = resolveExecWait(
        params,
        host,
        defaults,
        defaultBackgroundMs,
      );
      const timeoutMs = defaultTimeoutSec * 1_000;
      const prelaunchMs = resolveExecPrelaunchMs(host, defaults);
      if (
        !prelaunchMs &&
        !required &&
        yieldWindow !== null &&
        yieldWindow <= DEFAULT_EXEC_YIELD_MS
      ) {
        return undefined;
      }
      const waitMs =
        required || yieldWindow === null ? timeoutMs : Math.min(timeoutMs, yieldWindow);
      return addSafeTimeoutDelayGraceMs(waitMs, prelaunchMs);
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
