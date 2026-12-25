import { supportsCurrentWorkerLaunch } from "../../worker/worker-build-identity.js";
import type { WorkerEnvironmentRecord } from "./environment-record.js";
import type { WorkerSessionPlacementRecord } from "./placement-record.js";
import { isWorkerRetainedWindowOpen } from "./retained-work-window.js";

export type WorkerPlacementCancellationTarget = Readonly<
  Pick<WorkerSessionPlacementRecord, "state" | "generation" | "environmentId" | "activeOwnerEpoch">
>;

export function matchesWorkerPlacementTarget(
  current: WorkerPlacementCancellationTarget | undefined,
  expected: WorkerPlacementCancellationTarget | undefined,
): boolean {
  return (
    current?.state === expected?.state &&
    current?.generation === expected?.generation &&
    current?.environmentId === expected?.environmentId &&
    current?.activeOwnerEpoch === expected?.activeOwnerEpoch
  );
}

export function isExactAttachedEnvironment(
  environment: WorkerEnvironmentRecord | undefined,
  placement: Extract<WorkerSessionPlacementRecord, { state: "active" | "draining" | "failed" }>,
): boolean {
  return Boolean(
    environment &&
    environment.environmentId === placement.environmentId &&
    environment.state === "attached" &&
    environment.destroyRequestedAtMs === null &&
    isWorkerEnvironmentAttachedTo(environment, placement),
  );
}

export function isWorkerEnvironmentAttachedTo<
  Environment extends Pick<WorkerEnvironmentRecord, "state" | "ownerEpoch"> & {
    attachedSessionIds: readonly string[];
  },
>(
  environment: Environment | undefined,
  placement: Pick<WorkerSessionPlacementRecord, "sessionId" | "activeOwnerEpoch">,
): environment is Environment {
  return (
    environment?.state === "attached" &&
    environment.ownerEpoch === placement.activeOwnerEpoch &&
    environment.attachedSessionIds.length === 1 &&
    environment.attachedSessionIds[0] === placement.sessionId
  );
}

export function assertWorkerSandboxEnvironment(
  environment: WorkerEnvironmentRecord | undefined,
  placement: Pick<WorkerSessionPlacementRecord, "sessionId" | "activeOwnerEpoch" | "environmentId">,
  sandbox: { backendId: string; placementNodeId?: string },
): void {
  if (
    !isWorkerEnvironmentAttachedTo(environment, placement) ||
    !isWorkerRetainedWindowOpen(environment) ||
    environment.environmentId !== placement.environmentId ||
    (sandbox.backendId === "node" && environment.nodeDeviceId !== sandbox.placementNodeId)
  ) {
    throw new Error("Remote-exec environment changed while preparing its sandbox");
  }
}

export function isCurrentActiveWorkerEnvironment(
  placement: Extract<WorkerSessionPlacementRecord, { state: "active" | "draining" }>,
  environment: WorkerEnvironmentRecord | undefined,
): boolean {
  return (
    isExactAttachedEnvironment(environment, placement) &&
    isWorkerRetainedWindowOpen(environment) &&
    environment?.bootstrapReceipt?.bundleHash === placement.workerBundleHash &&
    // A persisted bundle hash can still match a worker using an older launch shape.
    // Recovery may reuse only the currently admitted execution-context dialect.
    supportsCurrentWorkerLaunch(environment?.bootstrapReceipt)
  );
}

export function isFailedWorkerPlacementEnvironmentGone(params: {
  environmentService:
    | {
        get(environmentId: string): Pick<WorkerEnvironmentRecord, "state" | "leaseId"> | undefined;
      }
    | undefined;
  placement: Extract<WorkerSessionPlacementRecord, { state: "failed" }>;
}): boolean {
  if (params.placement.environmentId === null) {
    return true;
  }
  // Provisioning persists deterministic allocation intent first; only the configured service
  // can prove that the corresponding durable environment row was never created or is gone.
  if (!params.environmentService) {
    return false;
  }
  try {
    const environment = params.environmentService.get(params.placement.environmentId);
    return (
      environment === undefined ||
      environment.state === "destroyed" ||
      (environment.state === "failed" && environment.leaseId === null)
    );
  } catch {
    return false;
  }
}
