import type { GatewayConfig } from "../config/types.gateway.js";
import { isLoopbackHost, isValidIPv4 } from "../gateway/net.js";

export function isAuditGatewayBindLoopback(gateway?: GatewayConfig): boolean {
  const bind = typeof gateway?.bind === "string" ? gateway.bind : "loopback";
  if (bind !== "custom") {
    return bind === "loopback";
  }
  // Match runtime custom bind syntax without probing or changing the listener.
  const host = typeof gateway?.customBindHost === "string" ? gateway.customBindHost.trim() : "";
  return isValidIPv4(host) && isLoopbackHost(host);
}

export function isAuditGatewayRemotelyExposed(gateway?: GatewayConfig): boolean {
  const tailscaleMode = gateway?.tailscale?.mode;
  return (
    tailscaleMode === "serve" || tailscaleMode === "funnel" || !isAuditGatewayBindLoopback(gateway)
  );
}
