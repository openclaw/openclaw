import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { GatewayAuthPolicyFacts } from "../gateway/auth-policy.types.js";
import type { RemoteIngressPrincipalIdentity } from "../gateway/server/client-identity-types.js";
import type { GatewayAccessGrantRef } from "../plugins/gateway-access-policy.types.js";
import type { UserChannelIdentity } from "../state/user-profiles.types.js";
import type { PreparedOperatorModelPolicy } from "./operator-model-policy.types.js";

export type AdmittedRunOperatorRoleFacts = Readonly<{
  openclawIdAccountIds?: readonly string[];
  assignedRole: string | null;
  githubLogin?: string | null;
  policy?: GatewayOperatorRoleDefinition;
}>;

export type TurnGrant = Readonly<{
  owner: boolean;
  automations: "none" | "self" | "manage";
  skillAuthoring: boolean;
  questionReplace: boolean;
  commands: "none" | "all";
}>;

export type AdmittedRunOperatorAuthority = Readonly<{
  profileId: string;
  /** Accepted request or a validated continuation. Execution can also come from a session owner. */
  requesterBound?: true;
  canonicalIdentity: Readonly<{ profileId: string }> | null;
  clientId?: import("../../packages/gateway-protocol/src/client-info.js").GatewayClientId;
  openclawIdPrincipal?: import("../gateway/openclaw-id/tunnel-principal.js").OpenClawIdTunnelPrincipal;
  device?: Readonly<{ deviceId: string; key: string }>;
  deviceScopeCeiling?: readonly string[];
  authPolicy?: GatewayAuthPolicyFacts;
  sharedGeneration?: string;
  ingress?: Readonly<
    RemoteIngressPrincipalIdentity & {
      signal: AbortSignal;
      scopeCeiling: readonly string[];
    }
  >;
  recoverySnapshot?: import("../gateway/operator-run-recovery-source.codec.js").OperatorRunRecoverySnapshot;
  recoverySnapshotUnavailableReason?: import("../gateway/operator-run-recovery-source.codec.js").OperatorRecoveryUnavailableReason;
  channelRecoverySource?: Readonly<{
    reference: import("../state/user-profiles.types.js").UserChannelAuthorizationReference;
    modelPolicy?: PreparedOperatorModelPolicy;
    /** The linked channel sender, resolved when a saved source is restored. */
    sender?: Readonly<UserChannelIdentity>;
  }>;
  channelOwner?: Readonly<UserChannelIdentity>;
  localOwner?: true;
  scopes: readonly string[];
  grant: TurnGrant;
  originStartGrant?: "operator.cron";
  participationCeiling?: import("./participation-ceiling.js").BoundParticipationCeiling;
  gatewayAccessGrant?: GatewayAccessGrantRef | null;
  signal?: AbortSignal;
  source?: object;
  invocation?: object;
  retain?: () => () => void;
  readCurrentRoleFacts?: (this: void) => AdmittedRunOperatorRoleFacts;
  rolePolicy?: Readonly<{
    sessionAccessCap: GatewayOperatorRoleDefinition["sessions"]["others"];
    sandboxRequired: boolean;
    agents: "*" | readonly string[];
    accessPrograms?: Readonly<{
      cyber: ReadonlyArray<
        NonNullable<GatewayOperatorRoleDefinition["accessPrograms"]>["cyber"][number]
      >;
    }>;
  }>;
  modelPolicy?: PreparedOperatorModelPolicy;
}>;

export type AdmittedRunInvocationAuthority = Readonly<{
  participationAuthority?: AdmittedRunOperatorAuthority;
  participationCeiling?: import("./participation-ceiling.js").BoundParticipationCeiling;
  assertCurrent: () => void;
  assertFenceCurrent?: () => void;
  signal?: AbortSignal;
  release?: () => void;
}>;
