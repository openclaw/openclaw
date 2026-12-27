import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeCloudRepo } from "../../config/cloud-worker-project-profiles.js";
import { assertRequiredWorkerSelection } from "../../config/required-worker-profile.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeCapabilityProviderId } from "../../plugins/provider-registry-shared.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";
import type { WorkerPlacementDispatchRequest } from "./service-contract.js";
import type { WorkerSessionWorkspace } from "./session-workspace.js";

export function isPairedDeviceDestination(
  cfg: Pick<OpenClawConfig, "cloudWorkers">,
  target:
    | { deviceId?: string; profileId?: string; inheritedProfile?: { providerId: string } }
    | undefined,
): boolean {
  return (
    target?.deviceId !== undefined ||
    normalizeCapabilityProviderId(
      target?.inheritedProfile?.providerId ??
        (target?.profileId !== undefined
          ? cfg.cloudWorkers?.profiles?.[target.profileId]?.provider
          : undefined),
    ) === DEVICE_WORKER_PROVIDER_ID
  );
}

export function requiredSandboxDevicePlacementError(
  sandbox: SessionEntry["sandbox"],
  pairedDevice: boolean,
  requiredProfile?: string,
): string | undefined {
  if (sandbox !== "required" || !pairedDevice) {
    return undefined;
  }
  const recovery = requiredProfile
    ? "Ask the Gateway operator to provide a sandbox-compatible worker for this session."
    : "Keep it on the Gateway or choose a cloud worker.";
  return `This session requires a sandbox, and a paired device runs its tools outside one. ${recovery}`;
}

const PROJECT_ORIGIN_TIMEOUT_MS = 4_000;

class CloudWorkerProjectProfileError extends Error {
  readonly code = "invalid_profile";
}

export async function resolveProjectProfileDestination(params: {
  cfg: Pick<OpenClawConfig, "cloudWorkers">;
  workspace: WorkerSessionWorkspace;
}) {
  let originUrl = params.workspace.kind === "repository" ? params.workspace.repository.url : "";
  if (params.workspace.kind === "local") {
    try {
      const result = await runCommandWithTimeout(
        ["git", "-C", params.workspace.path, "config", "--get", "remote.origin.url"],
        {
          timeoutMs: resolveTimeoutMs("gateway.project-origin", PROJECT_ORIGIN_TIMEOUT_MS),
          env: { GIT_NO_LAZY_FETCH: "1" },
        },
      );
      if (result.code !== 0) {
        return undefined;
      }
      originUrl = result.stdout.trim();
    } catch {
      return undefined;
    }
  }
  const projectKey = normalizeCloudRepo(originUrl);
  if (!projectKey) {
    return undefined;
  }
  const profileId = params.cfg.cloudWorkers?.projectProfiles?.[projectKey];
  if (!profileId) {
    return undefined;
  }
  if (!Object.hasOwn(params.cfg.cloudWorkers?.profiles ?? {}, profileId)) {
    throw new CloudWorkerProjectProfileError(
      `cloudWorkers.projectProfiles mapping ${projectKey} references unconfigured profile ${profileId}`,
    );
  }
  return { profileId };
}

type WorkerPlacementDestination =
  | {
      profileId: string;
      deviceId?: undefined;
      machineClass?: string;
      os?: string;
      inheritedProfile?: undefined;
    }
  | {
      profileId: string;
      deviceId: string;
      inheritedProfile: NonNullable<WorkerPlacementDispatchRequest["inheritedProfile"]>;
    };

export function resolveWorkerPlacementDestination(params: {
  cfg: Pick<OpenClawConfig, "cloudWorkers">;
  profileId?: string;
  deviceId?: string;
  machineClass?: string;
  os?: string;
}): Result<WorkerPlacementDestination | undefined, string> {
  try {
    assertRequiredWorkerSelection(params.cfg, params);
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
  const profileId =
    params.cfg.cloudWorkers?.requiredProfile ?? normalizeOptionalString(params.profileId);
  if (profileId) {
    if (!Object.hasOwn(params.cfg.cloudWorkers?.profiles ?? {}, profileId)) {
      return err(`cloud worker profile is not configured: ${profileId}`);
    }
    const machineClass = normalizeOptionalString(params.machineClass);
    if (params.machineClass !== undefined && !machineClass) {
      return err("cloud worker machine class must be non-empty");
    }
    const os = normalizeOptionalString(params.os);
    if (params.os !== undefined && !os) {
      return err("cloud worker operating system must be non-empty");
    }
    return ok({ profileId, ...(machineClass ? { machineClass } : {}), ...(os ? { os } : {}) });
  }
  if (params.os !== undefined || params.machineClass !== undefined) {
    return err("cloud worker machine class and operating system require a profile id");
  }
  const deviceId = normalizeOptionalString(params.deviceId);
  if (!deviceId) {
    return ok(undefined);
  }
  return ok({
    profileId: `device:${deviceId}`,
    deviceId,
    inheritedProfile: {
      providerId: DEVICE_WORKER_PROVIDER_ID,
      profileSnapshot: { install: "bundle", settings: { device: deviceId } },
    },
  });
}
