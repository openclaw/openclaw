import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/core";
import { MINIMAX_M31_MODEL_ID, resolveMinimaxThinkingProfile } from "./thinking.js";

export function resolveThinkingProfile(context: ProviderDefaultThinkingPolicyContext) {
  const profile = resolveMinimaxThinkingProfile(context.modelId);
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
    (context.modelId === "MiniMax-M3" &&
      profile.levels.some(({ id }) => id === requestedDefaultLevel));
  return acceptsDefault ? { ...profile, requestedDefaultLevel } : profile;
}
