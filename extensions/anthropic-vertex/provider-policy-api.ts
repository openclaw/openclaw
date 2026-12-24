import {
  resolveClaudeOpusSonnet56ModelIdentity,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/claude-model-runtime";
import { resolveGoogleVertexOrigin } from "openclaw/plugin-sdk/provider-http";
import type {
  ProviderFastModePolicyContext,
  ProviderNativeWebSearchPolicyContext,
} from "openclaw/plugin-sdk/provider-model-types";
import { resolveAnthropicVertexRegionFromBaseUrl } from "./region-endpoint.js";

const multiRegionSearchModels = new Set([
  "claude-fable-5",
  "claude-fable-5-1",
  "claude-fable-5-2",
  "claude-haiku-5-5",
  "claude-opus-4-7",
  "claude-opus-4-8",
  "claude-opus-5",
  "claude-opus-5-5",
  "claude-opus-5-6",
  "claude-sonnet-5",
  "claude-sonnet-5-5",
  "claude-sonnet-5-6",
]);
const regionalSearchModels = new Set([
  "claude-opus-4-6",
  "claude-sonnet-4-6",
  "claude-haiku-4-5",
  "claude-haiku-4-5@20251001",
  "claude-opus-4-5",
  "claude-opus-4-5@20251101",
]);

function supportsSearchLocation(model: string, region: string): boolean {
  if (multiRegionSearchModels.has(model)) {
    return region === "global" || region === "us" || region === "eu";
  }
  return (
    regionalSearchModels.has(model) &&
    (region === "global" ||
      region === "us-east5" ||
      region === "europe-west1" ||
      (region === "asia-southeast1" && !model.startsWith("claude-haiku-")))
  );
}

export const vertexSearchGrant = Symbol.for("openclaw.anthropic-vertex.web-search-grant");
export function vertexModelResource(project: string, region: string, modelId: string): string {
  return `projects/${project}/locations/${region}/publishers/anthropic/models/${modelId}`;
}

export function resolveVertexTargetResource(
  ctx: ProviderNativeWebSearchPolicyContext,
): string | undefined {
  const project = ctx.modelParams?.vertexWebSearchProject;
  if (
    ctx.provider !== "anthropic-vertex" ||
    ctx.api !== "anthropic-messages" ||
    !ctx.modelId ||
    typeof project !== "string" ||
    !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project) ||
    project !== process.env.ANTHROPIC_VERTEX_PROJECT_ID ||
    !ctx.config?.models?.providers?.["anthropic-vertex"]?.models?.some(
      (m) => m.id === ctx.modelId && m.params?.vertexWebSearchProject === project,
    )
  ) {
    return undefined;
  }
  const region = resolveAnthropicVertexRegionFromBaseUrl(ctx.baseUrl);
  if (!region || !supportsSearchLocation(ctx.modelId, region)) {
    return undefined;
  }
  const origin = resolveGoogleVertexOrigin(region);
  const url = ctx.baseUrl?.replace(/\/+$/, "");
  return url === origin || url === origin + "/v1"
    ? vertexModelResource(project, region, ctx.modelId)
    : undefined;
}

export function resolveNativeWebSearch(ctx: ProviderNativeWebSearchPolicyContext): boolean {
  return resolveVertexSearchResource(ctx) !== undefined;
}

export function resolveVertexSearchResource(
  ctx: ProviderNativeWebSearchPolicyContext,
): string | undefined {
  const search = ctx.config?.tools?.web?.search;
  return search?.enabled === false || (search?.provider && search.provider !== "auto")
    ? undefined
    : resolveVertexTargetResource(ctx);
}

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
