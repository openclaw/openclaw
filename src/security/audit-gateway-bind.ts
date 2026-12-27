import type { GatewayConfig } from "../config/types.gateway.js";
import {
  defaultGatewayBindMode,
  isLoopbackHost,
  resolveCustomGatewayBindHost,
} from "../gateway/net.js";

export function classifyAuditGatewayBind(gateway?: GatewayConfig) {
  const configured = typeof gateway?.bind === "string" ? gateway.bind : undefined;
  const localDefault =
    configured === undefined && gateway?.mode !== "remote"
      ? defaultGatewayBindMode(gateway?.tailscale?.mode)
      : undefined;
  const mode = configured ?? localDefault ?? "loopback";
  const customHost =
    mode === "custom" ? resolveCustomGatewayBindHost(gateway?.customBindHost) : undefined;
  const isLoopback =
    mode === "loopback" || (customHost !== undefined && isLoopbackHost(customHost));
  const tailscaleMode = gateway?.tailscale?.mode;
  const tailscaleExposed = tailscaleMode === "serve" || tailscaleMode === "funnel";
  const inference = localDefault
    ? `gateway.bind is unset. In this environment, the default would be "${localDefault}" (${isLoopback ? "loopback" : "all interfaces"}). ` +
      "The actual listener is unknown: a --bind flag or a different runtime environment can change it."
    : undefined;
  return {
    mode,
    customHost,
    isLoopback,
    remotelyExposed: tailscaleExposed || !isLoopback,
    configuredRemoteExposure: tailscaleExposed || (!inference && !isLoopback),
    inference,
  };
}

export type AuditGatewayBind = ReturnType<typeof classifyAuditGatewayBind>;
