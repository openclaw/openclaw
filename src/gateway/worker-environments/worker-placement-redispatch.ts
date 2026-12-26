import { getRuntimeConfig } from "../../config/config.js";
import { repositoryChatDispatchCredentialReader } from "../repository-dispatch.js";
import { DevicePlacementUnavailableError } from "./device-placement-eligibility.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import type { WorkerDevicePlacementRequirementResolver } from "./placement-dispatch-startup.js";
import type { WorkerSessionPlacementStore } from "./placement-store.js";
import { matchesWorkerPlacementTarget } from "./placement-target.js";
import type {
  WorkerPlacementDispatchContract,
  WorkerPlacementRedispatch,
} from "./service-contract.js";
import { resolveWorkerRetryProfile } from "./service-validation.js";
import { canRedispatchFailedWorkerPlacement } from "./session-placement-lifecycle.js";
import { WorkerRunnerUnavailableError } from "./tunnel-contract.js";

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
    const { sessionId, sessionKey, agentId, executionMode } = placement;
    const identity = { sessionId, sessionKey, agentId, executionMode };
    let devicePlacement: Awaited<ReturnType<WorkerDevicePlacementRequirementResolver>> | undefined;
    if (nodeDeviceId) {
      if (!params.resolveDevicePlacementRequirement) {
        throw new Error("Node-backed redispatch has no authoritative runtime requirement");
      }
      devicePlacement = await params.resolveDevicePlacementRequirement(identity);
    }
    const workers = getRuntimeConfig().cloudWorkers;
    const profileSnapshot = resolveWorkerRetryProfile(previousEnvironment, {
      configured: workers?.profiles?.[profileId],
      requiredProfile: workers?.requiredProfile,
      sandboxExec: devicePlacement?.sandboxExec,
    });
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
    const requiredProfile = workers?.requiredProfile;
    return await params
      .dispatch(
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
      )
      .catch((error: unknown) => {
        if (!(error instanceof DevicePlacementUnavailableError && error.offline)) {
          throw error;
        }
        const unavailable = new WorkerRunnerUnavailableError();
        unavailable.providerDispatchStarted = false;
        throw unavailable;
      });
  };
}
