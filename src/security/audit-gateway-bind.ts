import type { GatewayConfig } from "../config/types.gateway.js";
import { isLoopbackHost, resolveCustomGatewayBindHost } from "../gateway/net.js";

export function isAuditGatewayBindLoopback(gateway?: GatewayConfig): boolean {
  const bind = typeof gateway?.bind === "string" ? gateway.bind : "loopback";
  if (bind !== "custom") {
    return bind === "loopback";
  }
  // Startup refuses a fallback for custom binds, so no local bindability probe is needed.
  const host = resolveCustomGatewayBindHost(gateway?.customBindHost);
  return host !== undefined && isLoopbackHost(host);
}

export function isAuditGatewayRemotelyExposed(gateway?: GatewayConfig): boolean {
  const tailscaleMode = gateway?.tailscale?.mode;
  return (
    tailscaleMode === "serve" || tailscaleMode === "funnel" || !isAuditGatewayBindLoopback(gateway)
  );
}
