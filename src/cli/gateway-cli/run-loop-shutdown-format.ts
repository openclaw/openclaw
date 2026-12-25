import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  GATEWAY_BOOT_REASON_MAX_UTF16_CODE_UNITS,
  type GatewayBootLifecycleCompletion,
} from "../../infra/gateway-boot-lifecycle.js";
import { TailscaleBackendStoppedError } from "../../infra/tailscale-backend-stopped-error.js";
import type { GatewayDrainReason } from "../../process/gateway-work-admission.js";
import type { GatewayRunSignalRequest } from "./run-loop-request.js";

export function formatBootCompletionContext(
  completion: GatewayBootLifecycleCompletion,
  replacement?: string,
  trigger?: GatewayDrainReason,
): GatewayBootLifecycleCompletion {
  if (!replacement && !trigger) {
    return completion;
  }
  const reason = completion.reason ?? completion.outcome;
  const suffix = trigger ? `${trigger}; ${reason}` : reason;
  const prefix =
    replacement && trigger
      ? truncateUtf16Safe(replacement, GATEWAY_BOOT_REASON_MAX_UTF16_CODE_UNITS - suffix.length - 2)
      : replacement;
  return {
    ...completion,
    reason: truncateUtf16Safe(
      prefix ? `${prefix}; ${suffix}` : suffix,
      GATEWAY_BOOT_REASON_MAX_UTF16_CODE_UNITS,
    ),
  };
}

export function formatShutdownReason(
  request: Pick<GatewayRunSignalRequest, "action" | "signal" | "restartReason">,
): GatewayDrainReason {
  const { action, signal, restartReason } = request;
  const trigger =
    restartReason && restartReason !== signal
      ? (`${signal}: ${truncateUtf16Safe(restartReason.replaceAll(/\s+/g, " "), 200)}` as const)
      : signal;
  return `${action === "stop" ? "stop" : "restart"} (${trigger})`;
}

export function formatShutdownCompletion(
  request: Parameters<typeof formatShutdownReason>[0],
  failed: boolean,
  stopReason?: GatewayDrainReason,
): GatewayBootLifecycleCompletion {
  return request.action !== "stop"
    ? { outcome: "planned_restart", reason: formatShutdownReason(request) }
    : {
        outcome: failed ? "forced_stop" : "clean_stop",
        reason: failed
          ? "gateway.stop_close_failed"
          : (stopReason ?? formatShutdownReason(request)),
      };
}

export function formatRestartCompletion(
  request: Parameters<typeof formatShutdownReason>[0] | null,
  failed: boolean,
): GatewayBootLifecycleCompletion {
  return failed
    ? { outcome: "forced_stop", reason: "gateway.restart_close_failed" }
    : {
        outcome: "planned_restart",
        reason: request ? formatShutdownReason(request) : "gateway.restart",
      };
}

export function formatStartupFailureCompletion(
  error: unknown,
  startupReason?: GatewayBootLifecycleCompletion["startupReason"],
): GatewayBootLifecycleCompletion {
  const reason =
    startupReason ?? (error instanceof TailscaleBackendStoppedError ? error.code : undefined);
  return {
    outcome: "startup_failed",
    reason: truncateUtf16Safe(formatErrorMessage(error), GATEWAY_BOOT_REASON_MAX_UTF16_CODE_UNITS),
    ...(reason ? { startupReason: reason } : {}),
  };
}

export function formatHostExitCompletion(
  failed: boolean,
  reason?: GatewayDrainReason,
): GatewayBootLifecycleCompletion {
  return {
    outcome: failed ? "forced_stop" : "clean_stop",
    reason: failed ? "gateway.restart_close_failed" : (reason ?? "stop (process exit)"),
  };
}

export function combineShutdownFailures(error: unknown, startupFailure?: { error: unknown }) {
  return startupFailure && startupFailure.error !== error
    ? new AggregateError([startupFailure.error, error], "Gateway startup and close cleanup failed")
    : error;
}
