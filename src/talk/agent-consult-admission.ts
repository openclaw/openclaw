import {
  GatewayDrainingError,
  tryBeginGatewayRootWorkAdmission,
} from "../process/gateway-work-admission.js";

/** Reuse a live caller root, but never inherit a lease that has already ended. */
export async function withRealtimeVoiceConsultAdmission<T>(run: () => Promise<T>): Promise<T> {
  const admission = tryBeginGatewayRootWorkAdmission("realtime-voice-agent-consult");
  if (!admission) {
    throw new GatewayDrainingError();
  }
  try {
    return await admission.run(run);
  } finally {
    admission.release();
  }
}
