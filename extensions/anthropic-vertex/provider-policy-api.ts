/**
 * Provider-policy API for Anthropic Vertex. Core asks for thinking profiles
 * without importing the provider entry or stream runtime.
 */
import {
  resolveClaudeModelIdentity,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/claude-model-runtime";
import { resolveProviderEndpoint } from "openclaw/plugin-sdk/provider-http";
import type { ProviderFastModePolicyContext } from "openclaw/plugin-sdk/provider-model-types";

export function supportsVertexFastMode(model: {
  id: string;
  params?: Record<string, unknown>;
  baseUrl?: string;
}) {
  if (!/^claude-opus-5-6(?=$|[^a-z0-9])/.test(resolveClaudeModelIdentity(model))) {
    return false;
  }
  const endpoint = resolveProviderEndpoint(model.baseUrl);
  const region =
    endpoint.endpointClass === "google-vertex" ? endpoint.googleVertexRegion : undefined;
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
