import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/core";
import { MINIMAX_M3_DEFAULT_THINKING_LEVELS } from "./model-profiles/m3.generated.js";
import { MINIMAX_M31_MODEL_ID, resolveMinimaxThinkingProfile } from "./thinking.js";

export function resolveThinkingProfile(context: ProviderDefaultThinkingPolicyContext) {
  const m3Default =
    context.provider === "minimax" && context.agentRuntime === "openclaw"
      ? MINIMAX_M3_DEFAULT_THINKING_LEVELS.get(context.modelId)
      : undefined;
  const profile = resolveMinimaxThinkingProfile(context.modelId, m3Default);
  const requestedDefaultLevel = context.modelProfileDefaultThinkingLevel;
  if (
    !profile ||
    context.provider !== "minimax" ||
    context.agentRuntime !== "openclaw" ||
    requestedDefaultLevel === undefined
  ) {
    return profile;
  }
  const acceptsDefault =
    context.modelId.trim().toLowerCase() === MINIMAX_M31_MODEL_ID.toLowerCase() ||
    requestedDefaultLevel === m3Default;
  return acceptsDefault ? { ...profile, requestedDefaultLevel } : profile;
}
