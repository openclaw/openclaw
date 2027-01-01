import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveDirectBundledProviderPolicySurface } from "../plugins/provider-policy-surface.js";
import type { ProviderLocalServiceTarget } from "./provider-local-service-target.js";

export function withLocalServiceReadiness(
  service: ProviderLocalServiceTarget["service"],
  providerId: string,
  config?: OpenClawConfig,
): ProviderLocalServiceTarget["service"] {
  if (!service || service.readyTimeoutMs !== undefined) {
    return service;
  }
  const readyTimeoutMs =
    resolveDirectBundledProviderPolicySurface(providerId)?.resolveLocalServiceReadyTimeoutMs?.(
      config,
    );
  return readyTimeoutMs === undefined ? service : { ...service, readyTimeoutMs };
}
