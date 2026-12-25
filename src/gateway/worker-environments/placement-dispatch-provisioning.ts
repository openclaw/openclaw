import { supportsCurrentWorkerLaunch } from "../../worker/worker-build-identity.js";
import { usesGatewayWorkerBundle } from "./device-provider-identity.js";
import type { WorkerDispatchEnvironmentService } from "./placement-dispatch-failure.js";
import type { WorkerPlacementDispatchRequest } from "./service-contract.js";
import type { WorkerEnvironmentService } from "./service.js";

export function requireProvisionedEnvironment(
  environment: Awaited<ReturnType<WorkerEnvironmentService["createWithRequest"]>>,
  expectedEnvironmentId: string,
  executionMode: WorkerPlacementDispatchRequest["executionMode"],
  environments: Pick<WorkerDispatchEnvironmentService, "supportsProviderExecutionMode">,
): { environmentId: string; ownerEpoch: number; bundleHash: string } {
  if (
    (environment.state !== "ready" && environment.state !== "idle") ||
    environment.environmentId !== expectedEnvironmentId ||
    environment.destroyRequestedAtMs !== null ||
    !environment.bootstrapReceipt ||
    (usesGatewayWorkerBundle(environment) &&
      !supportsCurrentWorkerLaunch(environment.bootstrapReceipt))
  ) {
    throw new Error(
      `Worker environment is not dispatchable with the current worker launch contract: ${environment.state}`,
    );
  }
  if (
    (environment.profileSnapshot.executionMode !== undefined &&
      environment.profileSnapshot.executionMode !== executionMode) ||
    (executionMode === "worker-turn" &&
      environment.profileSnapshot.executionMode !== undefined &&
      !environment.nodeDeviceId) ||
    !environments.supportsProviderExecutionMode(environment.providerId, executionMode)
  ) {
    throw new Error("Worker environment does not support the placement's exact execution mode");
  }
  return {
    environmentId: environment.environmentId,
    ownerEpoch: environment.ownerEpoch,
    bundleHash: environment.bootstrapReceipt.bundleHash,
  };
}
