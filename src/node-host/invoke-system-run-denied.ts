import type { NodePermissionDetails } from "../../packages/gateway-protocol/src/node-permissions.js";
import type { ExecEventPayload } from "./invoke-types.js";

export type SystemRunInvokeResult = {
  ok: boolean;
  payloadJSON?: string | null;
  error?: { code?: string; message?: string; details?: NodePermissionDetails } | null;
};

export type SystemRunDeniedReason =
  | "security=deny"
  | "approval-required"
  | "auto-review-denied"
  | "approval-state-write-failed"
  | "approval-read-failed"
  | "approval-store-unavailable"
  | "allowlist-miss"
  | "execution-plan-miss"
  | "companion-unavailable"
  | "timeout"
  | "response-lost"
  | "too-large"
  | "cwd-unavailable"
  | "permission:screenRecording";

export const APPROVAL_READ_FAILED_PREFIX = "APPROVAL_READ_FAILED: ";

const transportErrorCodes: Partial<Record<SystemRunDeniedReason, string>> = {
  "companion-unavailable": "UNAVAILABLE",
  timeout: "TIMEOUT",
  "response-lost": "UNKNOWN",
  "too-large": "INVALID_REQUEST",
};

export function normalizeDeniedReason(reason: string | null | undefined): SystemRunDeniedReason {
  switch (reason) {
    case "security=deny":
    case "approval-required":
    case "approval-read-failed":
    case "approval-store-unavailable":
    case "allowlist-miss":
    case "execution-plan-miss":
    case "companion-unavailable":
    case "timeout":
    case "response-lost":
    case "too-large":
    case "cwd-unavailable":
    case "permission:screenRecording":
      return reason;
    default:
      return "approval-required";
  }
}

export async function sendSystemRunDenied(
  opts: {
    sendNodeEvent?: (event: string, payload: ExecEventPayload) => Promise<void>;
    sendInvokeResult: (result: SystemRunInvokeResult) => Promise<void>;
  },
  execution: Pick<ExecEventPayload, "sessionKey" | "runId" | "suppressNotifyOnExit"> & {
    commandText: string;
  },
  message: string,
  reason: SystemRunDeniedReason = "approval-required",
  permissionDetails?: NodePermissionDetails,
): Promise<null> {
  await opts.sendNodeEvent?.("exec.denied", {
    sessionKey: execution.sessionKey,
    runId: execution.runId,
    host: "node",
    command: execution.commandText,
    reason,
    suppressNotifyOnExit: execution.suppressNotifyOnExit,
  });
  await opts.sendInvokeResult({
    ok: false,
    error: {
      code: permissionDetails
        ? "PERMISSION_MISSING"
        : (transportErrorCodes[reason] ?? "SYSTEM_RUN_DENIED"),
      message: reason === "approval-read-failed" ? APPROVAL_READ_FAILED_PREFIX + message : message,
      ...(permissionDetails ? { details: permissionDetails } : {}),
    },
  });
  return null;
}
