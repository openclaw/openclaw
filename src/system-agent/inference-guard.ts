import { SystemAgentInferenceUnavailableError } from "../setup-inference/inference-error.js";
import {
  resolveSystemAgentVerifiedInferenceRoute,
  type SystemAgentVerifiedInferenceBinding,
} from "../setup-inference/verified-inference.js";

export async function requireSystemAgentPersistentApplyInference(
  params: Parameters<typeof import("../setup-inference/setup-inference.js").resolvePersistentApplyInference>[0],
  onUnavailable: (failures: readonly unknown[]) => never,
) {
  if (!params.binding) {
    throw new SystemAgentInferenceUnavailableError("conversation");
  }
  try {
    const { resolvePersistentApplyInference } = await import("../setup-inference/setup-inference.js");
    const route = await resolvePersistentApplyInference(params);
    if (route) {
      return route;
    }
  } catch (error) {
    return onUnavailable([error]);
  }
  return onUnavailable([]);
}

export async function requireSystemAgentInferenceRoute(
  binding: SystemAgentVerifiedInferenceBinding | undefined,
  stage: ConstructorParameters<typeof SystemAgentInferenceUnavailableError>[0],
  onUnavailable?: (failures: readonly unknown[]) => void,
) {
  let failures: unknown[] = [];
  if (binding) {
    try {
      const route = await resolveSystemAgentVerifiedInferenceRoute(binding);
      if (route) {
        return route;
      }
    } catch (error) {
      failures = [error];
    }
  }
  onUnavailable?.(failures);
  throw new SystemAgentInferenceUnavailableError(
    stage,
    failures,
    binding ? "route-changed" : "setup",
  );
}
