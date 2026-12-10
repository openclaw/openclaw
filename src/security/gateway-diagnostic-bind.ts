import type { GatewayBindMode, GatewayConfig } from "../config/types.gateway.js";
import { defaultGatewayBindMode } from "../gateway/net.js";

export type GatewayDiagnosticBind = {
  mode: GatewayBindMode;
  assumption: string;
};

export function resolveGatewayDiagnosticBind(gateway?: GatewayConfig): GatewayDiagnosticBind {
  if (typeof gateway?.bind === "string") {
    return { mode: gateway.bind, assumption: "" };
  }
  // A remote Gateway's runtime environment may differ from this CLI process.
  const mode =
    gateway?.mode === "remote" ? "loopback" : defaultGatewayBindMode(gateway?.tailscale?.mode);
  return { mode, assumption: ` gateway.bind is unset; assuming "${mode}".` };
}
