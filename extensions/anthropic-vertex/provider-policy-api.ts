import {
  resolveClaudeOpusSonnet56ModelIdentity,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/claude-model-runtime";
import type { ProviderFastModePolicyContext } from "openclaw/plugin-sdk/provider-model-types";
import { resolveAnthropicVertexRegionFromBaseUrl } from "./region-endpoint.js";

export function supportsVertexFastMode(model: {
  id: string;
  params?: Record<string, unknown>;
  baseUrl?: string;
}) {
  if (resolveClaudeOpusSonnet56ModelIdentity(model) !== "claude-opus-5-6") {
    return false;
  }
  const region = resolveAnthropicVertexRegionFromBaseUrl(model.baseUrl);
  return region === "global" || region === "us" || region === "eu";
}

export function resolveFastModeSupport(ctx: ProviderFastModePolicyContext) {
  return (
    ctx.provider === "anthropic-vertex" &&
    ctx.api === "anthropic-messages" &&
    supportsVertexFastMode({ id: ctx.modelId, params: ctx.modelParams, baseUrl: ctx.baseUrl })
  );
}

export function resolveThinkingProfile(params: {
  provider: string;
  modelId: string;
  params?: Record<string, unknown>;
}) {
  if (params.provider.trim().toLowerCase() !== "anthropic-vertex") {
    return null;
  }
  return resolveClaudeThinkingProfile(params.modelId, params.params, {
    includeNativeMax: true,
  });
}
