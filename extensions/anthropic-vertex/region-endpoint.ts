import {
  resolveGoogleVertexOrigin,
  resolveProviderEndpoint,
} from "openclaw/plugin-sdk/provider-http";
import { resolveAnthropicVertexRegion } from "./region.js";

export function resolveAnthropicVertexBaseUrl(env?: NodeJS.ProcessEnv): string {
  return resolveGoogleVertexOrigin(resolveAnthropicVertexRegion(env));
}

export function resolveAnthropicVertexRegionFromBaseUrl(baseUrl?: string): string | undefined {
  const endpoint = resolveProviderEndpoint(baseUrl);
  return endpoint.endpointClass === "google-vertex" ? endpoint.googleVertexRegion : undefined;
}

export function resolveAnthropicVertexClientRegion(params?: {
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
}): string {
  return (
    resolveAnthropicVertexRegionFromBaseUrl(params?.baseUrl) ||
    resolveAnthropicVertexRegion(params?.env)
  );
}
