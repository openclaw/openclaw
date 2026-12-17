import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizeCapabilityProviderId } from "../plugins/provider-registry-shared.js";
import type { WorkerProfile } from "../plugins/types.js";
import {
  resolveWorkerPlacementSessionTarget,
  type WorkerPlacementSessionRuntime,
} from "./server-worker-placement-session-target.js";
import { resolveDevicePlacementEligibility } from "./worker-environments/device-placement-eligibility.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./worker-environments/device-provider-identity.js";
import { requireDeviceId } from "./worker-environments/device-provider.js";
import { workerInferenceProfileError } from "./worker-environments/inference-placement.js";
import { resolveWorkerPlacementDestination } from "./worker-environments/placement-destination.js";
import type * as placementSessionRuntime from "./worker-environments/placement-session-runtime.js";
import type {
  WorkerPlacementMoveDestination,
  WorkerPlacementMoveRequest,
} from "./worker-environments/service-contract.js";
import { requireWorkerProfile } from "./worker-environments/service-validation.js";
import type { WorkerEnvironmentService } from "./worker-environments/service.js";

export function createGatewayWorkerPlacementMoveDestinationResolver(params: {
  environments: WorkerEnvironmentService;
  getConfig: () => OpenClawConfig;
  loadSessionRuntime: () => Promise<
    WorkerPlacementSessionRuntime &
      Pick<
        typeof placementSessionRuntime,
        "resolveWorkerPlacementCapabilities" | "resolveWorkerPlacementSessionRuntimeAsync"
      >
  >;
}) {
  return async (
    identity: Pick<WorkerPlacementMoveRequest, "sessionId" | "sessionKey" | "agentId">,
    moveTarget: WorkerPlacementMoveRequest["target"],
  ): Promise<WorkerPlacementMoveDestination | undefined> => {
    if (moveTarget.kind === "gateway") {
      return undefined;
    }
    const sessionRuntime = await params.loadSessionRuntime();
    using resolved = await resolveWorkerPlacementSessionTarget({
      sessionRuntime,
      config: params.getConfig(),
      ...identity,
      errorMessage: `Session ${identity.sessionKey} changed before placement move recovery.`,
    });
    const { config, target, entry, assertCurrent } = resolved;
    assertCurrent(params.getConfig());
    const destination = resolveWorkerPlacementDestination({
      cfg: config,
      ...(moveTarget.kind === "profile"
        ? {
            profileId: moveTarget.profileId,
            machineClass: moveTarget.machineClass,
            os: moveTarget.os,
          }
        : { deviceId: moveTarget.deviceId }),
    });
    if (!destination.ok || !destination.value) {
      throw new Error(destination.ok ? "worker move target is missing" : destination.error);
    }
    const runtime = await sessionRuntime.resolveWorkerPlacementSessionRuntimeAsync({
      cfg: config,
      entry,
      agentId: target.agentId,
      sessionKey: target.canonicalKey,
      assertCurrent: () => assertCurrent(params.getConfig()),
    });
    const { executionMode, devicePlacement } =
      sessionRuntime.resolveWorkerPlacementCapabilities(runtime);
    if (!executionMode) {
      throw new Error(`Runtime ${runtime} lacks cloud placement support`);
    }
    const checkDevice = async (deviceId: string) => {
      const eligibility = await resolveDevicePlacementEligibility({
        environmentService: params.environments,
        deviceId,
        runtimeId: runtime,
        requirement: devicePlacement,
        config,
      });
      if (!eligibility.ok) {
        throw new Error(eligibility.error);
      }
    };
    if (moveTarget.kind === "profile") {
      const inferenceError = devicePlacement?.sandboxExec
        ? (workerInferenceProfileError(config, moveTarget.profileId) ??
          params.environments.sandboxExecTargetError(
            moveTarget.profileId,
            moveTarget.machineClass,
            moveTarget.os,
          ))
        : undefined;
      if (inferenceError) {
        throw new Error(inferenceError);
      }
      if (!params.environments.supportsExecutionMode(moveTarget.profileId, executionMode)) {
        throw new Error(
          `worker profile ${moveTarget.profileId} does not support ${executionMode} placement; select a compatible worker provider`,
        );
      }
      const deviceSettings = configuredDeviceProfileSettings(config, moveTarget.profileId);
      if (deviceSettings) {
        await checkDevice(requireDeviceId(deviceSettings));
      }
    } else {
      await checkDevice(moveTarget.deviceId);
    }
    assertCurrent(params.getConfig());
    return { executionMode, ...destination.value, ...(devicePlacement ? { devicePlacement } : {}) };
  };
}

function configuredDeviceProfileSettings(
  config: OpenClawConfig,
  profileId: string,
): WorkerProfile | undefined {
  const profiles = config.cloudWorkers?.profiles;
  const profile = profiles && Object.hasOwn(profiles, profileId) ? profiles[profileId] : undefined;
  if (!profile || normalizeCapabilityProviderId(profile.provider) !== DEVICE_WORKER_PROVIDER_ID) {
    return undefined;
  }
  return requireWorkerProfile(profile.settings ?? {});
}
