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
  readonly deferralPolls: Map<NodeJS.Timeout, () => boolean>;
  signalAdmission: GatewayRestartSignalAdmissionLease | null;
} = {
  timer: null,
  deferralPolls: new Map(),
  signalAdmission: null,
};

export function hasPendingGatewayRestart(options?: { includeWorkDeferrals?: boolean }): boolean {
  if (pendingGatewayRestart.timer !== null || pendingGatewayRestart.signalAdmission !== null) {
    return true;
  }
  for (const isWaitingForWork of pendingGatewayRestart.deferralPolls.values()) {
    if (options?.includeWorkDeferrals !== false || !isWaitingForWork()) {
      return true;
    }
  }
  return false;
}
