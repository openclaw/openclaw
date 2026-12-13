import type { GatewayOperatorAccessCause } from "../../packages/gateway-protocol/src/connect-error-details.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export type GatewayAccessGrantRef = Readonly<{ pluginId: string; grantId: string }>;

/** Additional access held by an authenticated person, independent of a transport. */
export type PluginGatewayAccessAuthority = Readonly<{
  /** Stable UUID for one uninterrupted grant, if the policy supports durable requests. */
  grantId?: string;
  assertCurrent: () => void;
  signal: AbortSignal;
  /** Owner-recorded diagnostic only; never substitutes for the signal or live assertion. */
  readonly failureCause?: GatewayOperatorAccessCause;
}>;

type GatewayAccessPolicyContext = {
  config: OpenClawConfig;
  /** The person's effective operator role explicitly names this policy's plugin. */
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
  /** Return no authority when inapplicable; an explicit role binding still requires authority. */
  authorize: (context: GatewayAccessPolicyContext) => PluginGatewayAccessAuthority | undefined;
  /**
   * Check the original grant even if the current role is exempt. Return undefined
   * only for a definitively ended grant; throw while its state is unavailable.
   */
  resume?: (
    context: GatewayAccessPolicyContext & { grantId: string },
  ) => PluginGatewayAccessAuthority | undefined;
};

/** Process outcome is independent of the policy producer's committed access change. */
export type GatewayAccessGrantTerminationResult =
  | Readonly<{ status: "stopped" }>
  | Readonly<{ status: "unconfirmed"; workerIds?: readonly string[] }>;

/** Writer-owned Stop for definitive termination, never provider unavailability. */
type PluginGatewayAccessPolicyLifetimeV1 = Readonly<{
  version: 1;
  /** End started work carrying this policy's durable grant ID. */
  terminateGrant: (grantId: string) => Promise<GatewayAccessGrantTerminationResult>;
}>;

export type PluginGatewayAccessPolicyV2 = Omit<PluginGatewayAccessPolicy, "version"> & {
  version: 2;
  /** Called once with an instance-bound host capability. */
  bindLifetime: (lifetime: PluginGatewayAccessPolicyLifetimeV1) => void;
};
