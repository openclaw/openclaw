import type { GatewayRestartSignalAdmissionLease } from "../process/gateway-work-admission.js";

export const pendingGatewayRestart: {
  timer: ReturnType<typeof setTimeout> | null;
  readonly deferralPolls: Set<ReturnType<typeof setInterval>>;
  signalAdmission: GatewayRestartSignalAdmissionLease | null;
} = {
  timer: null,
  deferralPolls: new Set(),
  signalAdmission: null,
};

export function hasPendingGatewayRestart(): boolean {
  return (
    pendingGatewayRestart.timer !== null ||
    pendingGatewayRestart.deferralPolls.size > 0 ||
    pendingGatewayRestart.signalAdmission !== null
  );
}
