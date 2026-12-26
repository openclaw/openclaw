import type { GatewayRestartSignalAdmissionLease } from "../process/gateway-work-admission.js";

const preparingUpdates = new Set<{ signal?: AbortSignal }>();

export function beginGatewayUpdatePreparation(signal?: AbortSignal) {
  const preparation = { signal };
  preparingUpdates.add(preparation);
  return {
    [Symbol.dispose]() {
      preparingUpdates.delete(preparation);
    },
  };
}

export function isGatewayUpdatePreparing(): boolean {
  for (const preparation of preparingUpdates) {
    if (!preparation.signal?.aborted) {
      return true;
    }
  }
  return false;
}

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
