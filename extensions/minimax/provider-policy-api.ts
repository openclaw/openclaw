// MiniMax policy module exposes static provider policy before runtime registration.
import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/core";
import { resolveMinimaxFastModelId } from "openclaw/plugin-sdk/provider-model-metadata";
import type { ProviderFastModePolicyContext } from "openclaw/plugin-sdk/provider-model-types";
import { MINIMAX_M31_MODEL_ID, resolveMinimaxThinkingProfile } from "./thinking.js";

export function resolveFastModeSupport(ctx: ProviderFastModePolicyContext): boolean | undefined {
  if (!ctx.api || ctx.runtimeId !== "openclaw") {
    return undefined;
  }
  return (
    resolveMinimaxFastModelId({ id: ctx.modelId, provider: ctx.provider, api: ctx.api }) !==
    undefined
  );
}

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
