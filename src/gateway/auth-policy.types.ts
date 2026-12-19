import type { ResolvedGatewayAuth } from "./auth-resolve.js";
import type { GatewayWsBrowserOrigin } from "./server/client-identity-types.js";
import type { GatewayDelegation } from "./trusted-proxy-delegation.js";

export type GatewayAuthMethod =
  | "none"
  | "token"
  | "password"
  | "tailscale"
  | "device-token"
  | "bootstrap-token"
  | "trusted-proxy"
  | "remote-ingress";

export type GatewayAuthPolicy = Readonly<{
  generation: string;
  grantGeneration: string;
  role?: string;
  authMethod?: GatewayAuthMethod;
  authModeOverride?: ResolvedGatewayAuth["mode"];
  verifiedIdentity?: string;
  delegation?: GatewayDelegation;
  browserOrigin?: Readonly<GatewayWsBrowserOrigin>;
}>;

export type GatewayCredentialAuthPolicy = Pick<
  GatewayAuthPolicy,
  "generation" | "grantGeneration" | "role" | "authMethod" | "authModeOverride" | "verifiedIdentity"
> & {
  browserOrigin?: Readonly<
    Omit<GatewayWsBrowserOrigin, "remoteControlUiIngress" | "publishedLoopbackPeer">
  >;
};

export type GatewayAuthPolicyFacts = Readonly<
  Omit<GatewayAuthPolicy, "generation" | "browserOrigin"> & {
    fallbackCredentialGeneration?: string;
  }
>;
