import type { GatewayRestartSignalAdmissionLease } from "../process/gateway-work-admission.js";

export const pendingGatewayRestart: {
  timer: ReturnType<typeof setTimeout> | null;
  readonly deferralPolls: Map<ReturnType<typeof setInterval>, string | undefined>;
  signalAdmission: GatewayRestartSignalAdmissionLease | null;
} = {
  timer: null,
  deferralPolls: new Map(),
  signalAdmission: null,
};

export function isUpdateRestartReason(reason?: string): boolean {
  return reason === "update.run" || reason === "update.auto";
}

export function isUpdateRestartDeferring(): boolean {
  for (const reason of pendingGatewayRestart.deferralPolls.values()) {
    if (isUpdateRestartReason(reason)) {
      return true;
    }
  }
  return false;
}

export function hasPendingGatewayRestart(): boolean {
  return (
    pendingGatewayRestart.timer !== null ||
    pendingGatewayRestart.deferralPolls.size > 0 ||
    pendingGatewayRestart.signalAdmission !== null
  );
}
