export const GATEWAY_RESTART_UNAVAILABLE_REASON = "gateway-restarting";
export const GATEWAY_SUSPEND_UNAVAILABLE_REASON = "gateway-suspending";
export const GATEWAY_SUSPEND_IDENTITY_RETRY_AFTER_MS = 60_000;

export function isGatewayRestartUnavailableError(error: unknown): boolean {
  return hasUnavailableReason(error, GATEWAY_RESTART_UNAVAILABLE_REASON);
}

export function isGatewaySuspendUnavailableError(error: unknown): boolean {
  return hasUnavailableReason(error, GATEWAY_SUSPEND_UNAVAILABLE_REASON);
}

function hasUnavailableReason(error: unknown, reason: string): boolean {
  if (!error || typeof error !== "object" || !("details" in error)) {
    return false;
  }
  const details = error.details;
  return (
    typeof details === "object" &&
    details !== null &&
    "reason" in details &&
    details.reason === reason
  );
}
