import type { GatewayOperatorAccessCause } from "../../packages/gateway-protocol/src/connect-error-details.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export type GatewayAccessGrantRef = Readonly<{ pluginId: string; grantId: string }>;

export type PluginGatewayAccessAuthority = Readonly<{
  grantId?: string;
  assertCurrent: () => void;
  signal: AbortSignal;
  readonly failureCause?: GatewayOperatorAccessCause;
}>;

type GatewayAccessPolicyContext = {
  config: OpenClawConfig;
  requiredByRole: boolean;
  profile: {
    profileId: string;
    emails: readonly string[];
    githubAccountIds?: readonly number[];
    assignedRole: string | null;
  };
};

export type PluginGatewayAccessPolicy = {
  version?: 1;
  authorize: (context: GatewayAccessPolicyContext) => PluginGatewayAccessAuthority | undefined;
  resume?: (
    context: GatewayAccessPolicyContext & { grantId: string },
  ) => PluginGatewayAccessAuthority | undefined;
};

export type GatewayAccessGrantTerminationResult =
  | Readonly<{ status: "stopped" }>
  | Readonly<{ status: "unconfirmed"; workerIds?: readonly string[] }>;

type PluginGatewayAccessPolicyLifetimeV1 = Readonly<{
  version: 1;
  terminateGrant: (grantId: string) => Promise<GatewayAccessGrantTerminationResult>;
}>;

export type PluginGatewayAccessPolicyV2 = Omit<PluginGatewayAccessPolicy, "version"> & {
  version: 2;
  bindLifetime: (lifetime: PluginGatewayAccessPolicyLifetimeV1) => void;
};
