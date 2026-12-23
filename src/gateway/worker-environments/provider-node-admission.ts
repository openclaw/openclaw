import { gatewaySubsystems } from "../../infra/gateway-subsystems.js";
import { WorkerProviderError, type WorkerProvider } from "../../plugins/types.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import { requiresWorkerNodeLease } from "./service-validation.js";

export function nodeLeasePaused(record: { nodeDeviceId: string | null }): boolean {
  return !gatewaySubsystems.nodes && record.nodeDeviceId !== null;
}

export function nodeWorkerPaused(
  provider: WorkerProvider | undefined,
  executionMode?: unknown,
): boolean {
  return (
    !gatewaySubsystems.nodes &&
    (provider?.id === DEVICE_WORKER_PROVIDER_ID ||
      provider?.requiresNodeEnrollment === true ||
      requiresWorkerNodeLease(provider, executionMode))
  );
}

export function assertWorkerProviderEnabled(
  provider: WorkerProvider | undefined,
  executionMode?: unknown,
) {
  if (nodeWorkerPaused(provider, executionMode)) {
    throw new WorkerProviderError("Paired nodes disabled by gateway operator");
  }
}
