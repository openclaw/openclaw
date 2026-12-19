import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import type { TunnelRuntimeSettings } from "./tunnel-runtime.js";

export function resolveSettings(
  config: GatewayOpenClawIdConfig,
  stateDir: string,
): TunnelRuntimeSettings | { missing: Array<keyof GatewayOpenClawIdConfig> } {
  const relayUrl = config.relayUrls?.[0] ?? config.relayUrl;
  if (!relayUrl) {
    return { missing: ["relayUrl"] };
  }
  return {
    stateDir,
    relayUrl,
    ...(config.relayUrls ? { relayUrls: config.relayUrls } : {}),
    forwardedProto: config.loaderDomain ? "https" : "http",
  };
}

export function sameSettings(a: TunnelRuntimeSettings, b: TunnelRuntimeSettings): boolean {
  return (
    a.stateDir === b.stateDir &&
    a.relayUrl === b.relayUrl &&
    JSON.stringify(a.relayUrls) === JSON.stringify(b.relayUrls) &&
    a.forwardedProto === b.forwardedProto
  );
}

export function appliedConfigKey(config: GatewayOpenClawIdConfig): string {
  return JSON.stringify([
    config.discoveryUrl ?? null,
    config.loaderDomain ?? null,
    config.ownerDeviceInactivityDays ?? null,
    config.memberDeviceInactivityDays ?? null,
  ]);
}
