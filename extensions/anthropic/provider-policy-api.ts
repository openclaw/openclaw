/**
 * Provider-policy API for Anthropic and Claude CLI. Core calls this lightweight
 * path for config defaults and thinking profiles.
 */
import {
  resolveClaudeHaiku55ModelIdentity,
  resolveClaudeModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus55ModelIdentity,
  resolveClaudeSonnet55ModelIdentity,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/claude-model-runtime";
import type { ProviderDefaultThinkingPolicyContext } from "openclaw/plugin-sdk/plugin-entry";
import type {
  ModelProviderConfig,
  ProviderResponseModelEquivalenceContext,
} from "openclaw/plugin-sdk/provider-model-types";
import { CLAUDE_CLI_OFF_THINKING_PROFILE, CLAUDE_CLI_PROFILE_ID } from "./cli-constants.js";
import { normalizeAnthropicProviderConfigForProvider } from "./config-defaults.js";
export { applyAnthropicConfigDefaults as applyConfigDefaults } from "./config-defaults.js";
export { resolveAnthropicProactiveCadenceMs as resolveProactiveCadenceMs } from "./config-defaults.js";

export const normalizeConfig = normalizeAnthropicProviderConfigForProvider<ModelProviderConfig>;

export { resolveFastModeSupport } from "./fast-mode-policy.js";
export { resolveModelProfileClasses } from "./model-profile-policy.js";

export function isResponseModelEquivalent({
  requestedModelId,
  responseModelId,
}: ProviderResponseModelEquivalenceContext): boolean {
  return responseModelId.replace(/-\d{8}$/u, "") === requestedModelId;
}

/** Profile ids that native Claude auth has retired from OpenClaw ownership. */
export const deprecatedProfileIds = [CLAUDE_CLI_PROFILE_ID] as const;

/** Resolve Claude thinking profile for Anthropic or Claude CLI providers. */
export function resolveThinkingProfile(params: ProviderDefaultThinkingPolicyContext) {
  const modelRef = { id: params.modelId, params: params.params };
  const contractModelId = resolveClaudeModelIdentity(modelRef);
  const provider = params.provider.trim().toLowerCase();
  switch (provider) {
    case "anthropic":
    case "claude-cli": {
      if (provider === "claude-cli" && resolveClaudeMythos5ModelIdentity({ id: contractModelId })) {
        return CLAUDE_CLI_OFF_THINKING_PROFILE;
      }
      // Claude Code exposes Fable's native effort ladder. Keep subscription-
      // backed and API-backed Fable routes on one model contract. Row params
      // carry any capabilities Anthropic's model listing advertised.
      const profile = resolveClaudeThinkingProfile(contractModelId, params.params, {
        includeNativeMax: true,
      });
      const defaultLevel = params.modelProfileDefaultThinkingLevel;
      // These embedded Claude profiles consume selected defaults; ladders and wire mappings stay here.
      return provider === "anthropic" &&
        params.agentRuntime === "openclaw" &&
        defaultLevel !== undefined &&
        (resolveClaudeOpus55ModelIdentity(modelRef) !== undefined ||
          resolveClaudeSonnet55ModelIdentity(modelRef) !== undefined ||
          resolveClaudeHaiku55ModelIdentity(modelRef) !== undefined)
        ? { ...profile, requestedDefaultLevel: defaultLevel }
        : profile;
    }
    default:
      return null;
  }
}
