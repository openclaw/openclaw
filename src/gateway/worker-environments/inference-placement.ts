import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { WorkerProviderError } from "../../plugins/capability-provider.types.js";
import { normalizeCapabilityProviderId } from "../../plugins/provider-registry-shared.js";
import { DEVICE_WORKER_PROVIDER_ID } from "./device-provider-identity.js";

type WorkerInferenceProfile = {
  providerId: string;
  profileSnapshot: { settings?: unknown };
};

export function workerInferencePlacement(
  environment: WorkerInferenceProfile,
): "gateway" | "worker" {
  if (normalizeCapabilityProviderId(environment.providerId) !== DEVICE_WORKER_PROVIDER_ID) {
    return "gateway";
  }
  const settings = environment.profileSnapshot.settings;
  const placement = isRecord(settings) ? settings.inference : undefined;
  if (placement === undefined || placement === "gateway") {
    return "gateway";
  }
  if (placement !== "worker") {
    throw new WorkerProviderError(
      'Invalid device worker profile: cloudWorkers.profiles.<id>.settings.inference must be "gateway" or "worker".',
    );
  }
  return "worker";
}

export function workerInferenceMetadata(environment: WorkerInferenceProfile): {
  inference?: "worker";
} {
  const settings = environment.profileSnapshot.settings;
  try {
    return workerInferencePlacement(environment) === "worker" &&
      isRecord(settings) &&
      typeof settings.device === "string" &&
      settings.device.trim()
      ? { inference: "worker" }
      : {};
  } catch {
    return {};
  }
}

export function workerInferenceProfileError(
  config: OpenClawConfig,
  profileId: string,
  required = false,
): string | undefined {
  const profile = config.cloudWorkers?.profiles?.[profileId];
  if (!profile) {
    return undefined;
  }
  try {
    if (
      workerInferencePlacement({
        providerId: profile.provider,
        profileSnapshot: { settings: profile.settings },
      }) !== "worker"
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return required
    ? `Required profile "${profileId}" uses worker-local inference, which OpenClaw sessions no longer support. Ask an operator to switch it to Gateway inference, then retry.`
    : `Profile "${profileId}" uses worker-local inference, which OpenClaw sessions no longer support. Choose another cloud device or run the session on the Gateway; an operator can switch this profile to Gateway inference.`;
}
