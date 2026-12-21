import { gatewaySubsystems } from "../infra/gateway-subsystems.js";
import type { createGatewayHttpTransport } from "./server-runtime-state.js";

export type GatewayHttpTransport = Awaited<ReturnType<typeof createGatewayHttpTransport>>;

export function createGatewayTransportBridge() {
  let current: GatewayHttpTransport | undefined;

  return {
    attach: (transport: GatewayHttpTransport) => {
      current = transport;
    },
    current: () => current,
    getPortalService: () => (gatewaySubsystems.portals ? current?.portalService : undefined),
    getTailscaleIngressEndpoint: () => current?.getTailscaleIngressEndpoint(),
    getMcpAppSandboxPort: () => current?.getMcpAppSandboxPort(),
    ensureSandboxHostPort: async () => {
      if (!current) {
        throw new Error("Gateway listener must start before the sandbox host");
      }
      return await current.ensureSandboxHostPort();
    },
  };
}
