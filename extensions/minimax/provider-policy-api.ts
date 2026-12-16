// MiniMax policy module exposes static provider policy before runtime registration.
import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/core";
import { MINIMAX_M31_MODEL_ID, resolveMinimaxThinkingProfile } from "./thinking.js";

export function resolveThinkingProfile(context: ProviderDefaultThinkingPolicyContext) {
  const profile = resolveMinimaxThinkingProfile(context.modelId);
  const requestedDefaultLevel = context.modelProfileDefaultThinkingLevel;
  if (
    !profile ||
    context.provider !== "minimax" ||
    context.agentRuntime !== "openclaw" ||
    context.modelId.trim().toLowerCase() !== MINIMAX_M31_MODEL_ID.toLowerCase() ||
    requestedDefaultLevel === undefined
  ) {
    return profile;
  }
  return { ...profile, requestedDefaultLevel };
}
