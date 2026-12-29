import type { WebSocket } from "ws";
import type { ConnectParams } from "../../../packages/gateway-protocol/src/schema/frames.js";
import type { PairedDeviceTokenIdentity } from "../../infra/device-pairing-core.types.js";
import type { SystemPresence } from "../../infra/system-presence.js";
import type { UserProfileIdentity } from "../../state/user-profiles.types.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import type { GatewayAuthPolicy } from "../auth-policy.types.js";
import type { AuthenticatedGitHubIdentitySync } from "../github-user-identity.types.js";
import type { OpenClawIdTunnelPrincipal } from "../openclaw-id/tunnel-principal.js";
import type { GatewayOperatorAccessAuthority } from "../operator-access-policy.types.js";
import type { GatewayOperatorRoleActor } from "../operator-role-actor.js";
import type { PluginNodeCapabilityClient } from "../plugin-node-capability.js";
import type { WorkerConnectionIdentity } from "../worker-environments/connection-identity.js";
import type {
  GatewayAuthenticatedUserProfile,
  GatewayWsBrowserOrigin,
  RemoteControlUiIngressContext,
  RemoteIngressPrincipalSnapshot,
} from "./client-identity-types.js";
import type { GatewayConnectionTransport } from "./connection-transport.js";

export type { GatewayWsBrowserOrigin } from "./client-identity-types.js";

export const GATEWAY_WS_CONNECTION_KIND_PROPERTY = "__openclawConnectionKind";
export const GATEWAY_WS_PREAUTH_BUDGET_PROPERTY = "__openclawPreauthBudget";
type GatewayWsConnectionKind = "gateway" | "worker";
export type GatewayIngressWebSocket = WebSocket & {
  [GATEWAY_WS_CONNECTION_KIND_PROPERTY]?: GatewayWsConnectionKind;
  [GATEWAY_WS_PREAUTH_BUDGET_PROPERTY]?: {
    release(clientIp: string | undefined): void;
  };
  __openclawPreauthBudgetClaimed?: boolean;
  __openclawPreauthBudgetKey?: string;
};

export type PresenceDeliverySnapshot = {
  version: number;
  rows: Map<string, SystemPresence>;
};

export type GatewayWsClient = PluginNodeCapabilityClient & {
  socket: GatewayConnectionTransport;
  webSocket?: Pick<WebSocket, "ping" | "once" | "off">;
  connect: ConnectParams;
  connId: string;
  connectionSignal?: AbortSignal;
  remoteControlUiIngress?: RemoteControlUiIngressContext;
  connectionKind?: GatewayWsConnectionKind;
  worker?: WorkerConnectionIdentity;
  isDeviceTokenAuth?: boolean;
  pairedClientId?: string;
  usesSharedGatewayAuth: boolean;
  sharedGatewaySessionGeneration?: string;
  recoveryScope?: string;
  authPolicy?: GatewayAuthPolicy;
  presenceKey?: string;
  presenceDeferred?: boolean;
  presenceSnapshot?: PresenceDeliverySnapshot;
  includeSessionMessageBodies?: boolean;
  personPresence?: { onlineSince: number; lastActivityAt?: number };
  watchedSessions?: readonly string[];
  connectionLastActivityAt?: number;
  authenticatedUserId?: string;
  authenticatedFactoryGitHubAccountId?: number;
  authenticatedGitHubAccountId?: number;
  authenticatedRepositoryCredentialSource?: import("../../plugins/repository-integration.types.js").RepositoryConnectionIdentity["credentialSource"];
  authenticatedUserIsTailscaleProvider?: boolean;
  authenticatedUserIsGuest?: boolean;
  authenticatedGitHubIdentitySync?: AuthenticatedGitHubIdentitySync;
  preparedRecipientProfileId?: string;
  preparedSessionProfile?: UserProfileIdentity;
  authenticatedUserProfile?: GatewayAuthenticatedUserProfile;
  profileActivity?: { viewerId: string | null | undefined };
  clientIp?: string;
  browserOrigin?: GatewayWsBrowserOrigin & { directOperatorIp?: string };
  internal?: {
    authenticatedOperator?: true;
    verifiedPushRecipient?: true;
    publicationTransport?: import("../publication-reader.js").PublicationTransportAdmission;
    operatorDeviceTokenIdentity?: Readonly<PairedDeviceTokenIdentity> | null;
    operatorDeviceScopeCeiling?: readonly string[];
    isLocalClient?: true;
    localBackendClient?: true;
    openclawIdPeerKey?: string;
    openclawIdPrincipal?: OpenClawIdTunnelPrincipal;
    roleCappedScopes?: readonly string[];
    authenticatedControlUi?: true;
    controlUiAdmin?: true;
    approvalRuntime?: boolean;
    agentRuntimeIdentity?: AgentRuntimeIdentity;
    operatorRoleActor?: GatewayOperatorRoleActor;
    remoteIngressPrincipal?: RemoteIngressPrincipalSnapshot;
    operatorAccessAuthority?: GatewayOperatorAccessAuthority | null;
  };
  invalidatedReason?: string;
};

export const WS_HANDSHAKE_PHASES = [
  "tcp_accepted",
  "ws_upgrade_started",
  "auth_credentials_received",
  "auth_validated",
  "session_attached",
  "hello_payload_prepared",
  "ready",
] as const;

export type WsHandshakePhase = (typeof WS_HANDSHAKE_PHASES)[number];
