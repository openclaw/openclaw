import { getRuntimeConfig } from "../../config/config.js";
import { normalizeCapabilityProviderId } from "../../plugins/provider-registry-shared.js";
import { repositoryChatDispatchCredentialReader } from "../repository-dispatch.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import { workerInferencePlacement } from "./inference-placement.js";
import type { WorkerDevicePlacementRequirementResolver } from "./placement-dispatch-startup.js";
import type { WorkerSessionPlacementStore } from "./placement-store.js";
import { matchesWorkerPlacementTarget } from "./placement-target.js";
import type {
  WorkerPlacementDispatchContract,
  WorkerPlacementRedispatch,
} from "./service-contract.js";
import { snapshotWorkerAllocationProfile } from "./service-validation.js";
import { canRedispatchFailedWorkerPlacement } from "./session-placement-lifecycle.js";

export function createWorkerPlacementRedispatch(params: {
  placements: Pick<WorkerSessionPlacementStore, "readProjection">;
  dispatch: WorkerPlacementDispatchContract["dispatch"];
  resolveDevicePlacementRequirement?: WorkerDevicePlacementRequirementResolver;
}): WorkerPlacementRedispatch {
  return async (placement, { assertCurrent, signal, readNativeCredential: suppliedCredential }) => {
    signal?.throwIfAborted();
    assertCurrent();
    const projection = await params.placements.readProjection([placement.sessionId], {
      current: true,
    });
    signal?.throwIfAborted();
    assertCurrent();
    const current = projection.placements.get(placement.sessionId);
    if (
      !matchesWorkerPlacementTarget(current, placement) ||
      current?.agentId !== placement.agentId ||
      current.sessionKey !== placement.sessionKey
    ) {
      throw new Error("Worker placement changed before automatic recovery");
    }
    const previousEnvironment = placement.environmentId
      ? projection.environments.get(placement.environmentId)
      : undefined;
    if (!previousEnvironment) {
      throw new Error(
        `Worker placement has no environment record: ${placement.environmentId}. Choose where the session should continue.`,
      );
    }
    if (
      placement.state === "failed" &&
      !canRedispatchFailedWorkerPlacement(placement, previousEnvironment)
    ) {
      throw new Error(`Worker recovery is not ready: ${placement.recoveryError}`);
    }
    const { profileId, providerId, nodeDeviceId } = previousEnvironment;
    let { profileSnapshot } = previousEnvironment;
    const { sessionId, sessionKey, agentId, executionMode } = placement;
    const identity = { sessionId, sessionKey, agentId, executionMode };
    let devicePlacement: Awaited<ReturnType<WorkerDevicePlacementRequirementResolver>> | undefined;
    if (nodeDeviceId) {
      if (!params.resolveDevicePlacementRequirement) {
        throw new Error("Node-backed redispatch has no authoritative runtime requirement");
      }
      devicePlacement = await params.resolveDevicePlacementRequirement(identity);
      if (
        devicePlacement.sandboxExec &&
        workerInferencePlacement(previousEnvironment) === "worker"
      ) {
        const configured = getRuntimeConfig().cloudWorkers?.profiles?.[profileId];
        const configuredDevice = configured?.settings?.device;
        const repaired =
          configured &&
          normalizeCapabilityProviderId(configured.provider) === providerId &&
          typeof configuredDevice === "string" &&
          configuredDevice.trim() === nodeDeviceId
            ? structuredClone(snapshotWorkerAllocationProfile(configured))
            : undefined;
        if (
          repaired &&
          workerInferencePlacement({ providerId, profileSnapshot: repaired }) !== "worker"
        ) {
          profileSnapshot = repaired;
        } else {
          throw new Error(
            getRuntimeConfig().cloudWorkers?.requiredProfile === profileId
              ? `This session was placed with worker-local inference, which OpenClaw sessions no longer support. Ask an operator to switch required profile "${profileId}" to Gateway inference, then retry.`
              : `This session was placed with worker-local inference, which OpenClaw sessions no longer support. Dispatch it to another cloud device or run it on the Gateway; an operator can switch profile "${profileId}" to Gateway inference.`,
          );
        }
      }
    }
    signal?.throwIfAborted();
    assertCurrent();
    const machineClass =
      typeof profileSnapshot.machineClass === "string" ? profileSnapshot.machineClass : undefined;
    const os = typeof profileSnapshot.os === "string" ? profileSnapshot.os : undefined;
    const readNativeCredential =
      suppliedCredential ??
      repositoryChatDispatchCredentialReader(
        identity,
        { profileId, providerId, profileSnapshot, executionMode },
        assertCurrent,
      );
    const requiredProfile = getRuntimeConfig().cloudWorkers?.requiredProfile;
    return await params.dispatch(
      {
        ...identity,
        machineClass,
        os,
        readNativeCredential,
        profileId,
        ...(requiredProfile ? { requiredProfile } : {}),
        expectedPlacement: {
          state: placement.state,
          generation: placement.generation,
          environmentId: placement.environmentId,
          activeOwnerEpoch: placement.activeOwnerEpoch,
        },
        ...(devicePlacement ? { devicePlacement } : {}),
        ...(providerId === DEVICE_WORKER_PROVIDER_ID && nodeDeviceId
          ? { deviceId: nodeDeviceId }
          : {}),
        inheritedProfile: { providerId, profileSnapshot },
        reusePreparedSetup: true,
      },
      undefined,
      assertCurrent,
      signal,
    );
  };
}
