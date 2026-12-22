import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/core";
import type { ProviderResponseModelEquivalenceContext } from "openclaw/plugin-sdk/provider-model-types";
import { resolveCopilotThinkingLevelMap } from "./model-metadata.js";

/**
 * Copilot serves this fast selector from the base model's priority tier and reports the base id.
 * Match only the confirmed pair: a `-fast` suffix alone does not prove that ids are equivalent.
 */
export function isResponseModelEquivalent(params: ProviderResponseModelEquivalenceContext) {
  return (
    params.provider.trim().toLowerCase() === "github-copilot" &&
    params.requestedModelId === "gpt-5.6-sol-fast" &&
    params.responseModelId === "gpt-5.6-sol"
  );
}

export function resolveThinkingProfile(context: ProviderDefaultThinkingPolicyContext) {
  if (context.provider.trim().toLowerCase() !== "github-copilot") {
    return null;
  }
  const thinkingLevelMap = resolveCopilotThinkingLevelMap(
    context.modelId,
    context.compat,
    context.api,
    context.params,
  );
  const extendedLevels = (["xhigh", "max"] as const).filter((id) => thinkingLevelMap?.[id]);

  return {
    levels: [
      { id: "off" as const },
      { id: "minimal" as const },
      { id: "low" as const },
      { id: "medium" as const },
      { id: "high" as const },
      ...extendedLevels.map((id) => ({ id })),
    ],
  };
}
