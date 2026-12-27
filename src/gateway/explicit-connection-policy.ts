import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveGatewayAuthForConfig, resolveGatewayAuthFromCredentials } from "./auth-resolve.js";
import { trimToUndefined, type ExplicitGatewayAuth } from "./credentials.js";

function hasExplicitGatewayConnectionAuth(auth?: ExplicitGatewayAuth): boolean {
  return Boolean(trimToUndefined(auth?.token) || trimToUndefined(auth?.password));
}

function targetMayRequireConfiguredEdgeAuth(url: string): boolean {
  const protocol = URL.parse(url)?.protocol;
  return protocol === "wss:" || protocol === "https:";
}

export function isExplicitGatewayConnection(params: {
  config?: OpenClawConfig;
  urlOverride?: string;
  explicitAuth?: ExplicitGatewayAuth;
}): boolean {
  return (
    !params.config &&
    Boolean(trimToUndefined(params.urlOverride)) &&
    hasExplicitGatewayConnectionAuth(params.explicitAuth)
  );
}

export function canSkipGatewayConfigLoad(params: {
  config?: OpenClawConfig;
  urlOverride?: string;
  explicitAuth?: ExplicitGatewayAuth;
}): boolean {
  const urlOverride = trimToUndefined(params.urlOverride);
  if (!urlOverride || params.config || !hasExplicitGatewayConnectionAuth(params.explicitAuth)) {
    return false;
  }
  return !targetMayRequireConfiguredEdgeAuth(urlOverride);
}

export function resolveGatewayConnectionAuth(params: {
  config: OpenClawConfig;
  configSkipped: boolean;
  auth: ExplicitGatewayAuth;
}) {
  return params.configSkipped
    ? resolveGatewayAuthFromCredentials({ authConfig: {}, ...params.auth })
    : resolveGatewayAuthForConfig({
        config: params.config,
        tailscaleMode: params.config.gateway?.tailscale?.mode,
      });
}
