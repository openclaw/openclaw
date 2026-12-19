import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { GatewayIngressPrincipal } from "../../plugins/gateway-ingress.types.js";
import type { UserProfileIdentity } from "../../state/user-profiles.types.js";
import type { OpenClawIdTunnelPrincipal } from "../openclaw-id/tunnel-principal.js";
import type { GatewayOperatorAccessAuthority } from "../operator-access-policy.types.js";
import type { GatewayOperatorRoleActor } from "../operator-role-actor.js";

export type GatewayAuthenticatedUserProfile = {
  profileId: string;
  displayName: string | null;
  avatarRevision: string;
  hasAvatar: boolean;
  updatedAt: number;
};

export type RemoteIngressPrincipalIdentity = Readonly<{
  bindingId: string;
  pluginId: string;
  audienceId: string;
  principal: GatewayIngressPrincipal;
}>;

export type RemoteIngressPrincipalSnapshot = RemoteIngressPrincipalIdentity &
  Readonly<{
    admission?: string;
    openclawIdPrincipal?: OpenClawIdTunnelPrincipal;
    recoverySource?: Readonly<{ pluginId: string; audienceId: string; recoveryId: string }>;
    authenticatedUserProfile: GatewayAuthenticatedUserProfile;
    preparedSessionProfile: UserProfileIdentity;
    operatorRoleActor: GatewayOperatorRoleActor;
    operatorRolePolicy?: GatewayOperatorRoleDefinition;
    operatorAccessAuthority?: GatewayOperatorAccessAuthority | null;
    scopes: string[];
    signal: AbortSignal;
    assertCurrent(): void;
  }>;

export type RemoteControlUiIngressContext = Readonly<{
  pluginId: string;
  audienceId: string;
  publicOrigin: string;
  sandboxOrigin: string;
  principal: GatewayIngressPrincipal;
  operatorScopeCeiling: readonly string[];
  resolvePrincipal(): RemoteIngressPrincipalSnapshot;
  frameAncestors: readonly string[];
  signal: AbortSignal;
  assertCurrent(): void;
}>;

export type GatewayWsBrowserOrigin = {
  requestHost?: string;
  origin?: string;
  isLocalClient?: boolean;
  publishedLoopbackPeer?: string;
  remoteControlUiIngress?: RemoteControlUiIngressContext;
  openclawIdTunnel?: boolean;
  managedTailscaleServe?: boolean;
};
