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
  /** Physical WS liveness capability; absent on transports without ping/pong. */
  webSocket?: Pick<WebSocket, "ping" | "once" | "off">;
  connect: ConnectParams;
  connId: string;
  /** Host-owned transport retirement notification; never accepted from wire params. */
  connectionSignal?: AbortSignal;
  /** Service grant lifetime, independent of individual socket retirement. */
  remoteControlUiIngress?: RemoteControlUiIngressContext;
  connectionKind?: GatewayWsConnectionKind;
  worker?: WorkerConnectionIdentity;
  isDeviceTokenAuth?: boolean;
  /** Client id verified against the server-approved device pairing record. */
  pairedClientId?: string;
  usesSharedGatewayAuth: boolean;
  sharedGatewaySessionGeneration?: string;
  /** Opaque operator recovery identity issued in this connection's hello; never read from RPC params. */
  recoveryScope?: string;
  authPolicy?: GatewayAuthPolicy;
  presenceKey?: string;
  /** Last projected roster handed to this transport; absent after a drop or reset request. */
  presenceSnapshot?: PresenceDeliverySnapshot;
  /** Connection-local override for clients that opt out of roster message bodies. */
  eventSessionKeys?: ReadonlySet<string>;
  includeSessionMessageBodies?: boolean;
  /** Connection-owned timing facts, reconciled across live peers independently of the TTL cache. */
  personPresence?: { onlineSince: number; lastActivityAt?: number };
  /** Viewer declarations belong to this live connection, independently of the TTL cache. */
  watchedSessions?: readonly string[];
  /** Accepted interaction on this exact connection, never copied from another client. */
  connectionLastActivityAt?: number;
  authenticatedUserId?: string;
  /** Configured Enterprise account verified by trusted-proxy handshake admission. */
  authenticatedFactoryGitHubAccountId?: number;
  /** Connection identity supplied by the selected repository integration. */
  authenticatedGitHubAccountId?: number;
  authenticatedRepositoryCredentialSource?: import("../../plugins/repository-integration.types.js").RepositoryConnectionIdentity["credentialSource"];
  /** Verified Tailscale provider identity; generic proxy identities must not infer this. */
  authenticatedUserIsTailscaleProvider?: boolean;
  /** Presentation of the admitted operator policy; never an authorization grant. */
  authenticatedUserIsGuest?: boolean;
  authenticatedGitHubIdentitySync?: AuthenticatedGitHubIdentitySync;
  /** Lifecycle-prepared canonical recipient; never a scope or authorization grant. */
  preparedRecipientProfileId?: string;
  preparedSessionProfile?: UserProfileIdentity;
  authenticatedUserProfile?: GatewayAuthenticatedUserProfile;
  /** Initialized even for broad (undefined) access; must match this connection's published hello. */
  profileActivity?: { viewerId: string | null | undefined };
  clientIp?: string;
  /** Server-attested inputs for rechecking browser-origin policy after config publication. */
  browserOrigin?: GatewayWsBrowserOrigin;
  internal?: {
    /** Authenticated operator transport ingress; never accepted from wire params. */
    authenticatedOperator?: true;
    /** Closed publication transport device admission; never accepted from wire params. */
    publicationTransport?: import("../publication-reader.js").PublicationTransportAdmission;
    /** Exact accepted/issued operator token; null attests a tokenless ingress. */
    operatorDeviceTokenIdentity?: Readonly<PairedDeviceTokenIdentity> | null;
    /** Attested device ceiling before identity grants; never accepted from wire params. */
    operatorDeviceScopeCeiling?: readonly string[];
    /** Handshake-attested direct-local transport; never accepted from wire params. */
    isLocalClient?: true;
    /** Handshake-attested non-remote gateway-client backend; never accepted from wire params. */
    localBackendClient?: true;
    /** Device key W of a connection relayed by the OpenClaw ID tunnel child; never from wire params. */
    openclawIdPeerKey?: string;
    /** Original peer admission; every later grant checks the live membership owner. */
    openclawIdPrincipal?: OpenClawIdTunnelPrincipal;
    /** Scopes this connection held before its role capped them; reload reconnects it when a role would grant more. */
    roleCappedScopes?: readonly string[];
    /** Authenticated Control UI operator ingress; never accepted from wire params. */
    authenticatedControlUi?: true;
    /** Authenticated Control UI admin admission; never accepted from wire params. */
    controlUiAdmin?: true;
    approvalRuntime?: boolean;
    agentRuntimeIdentity?: AgentRuntimeIdentity;
    /** Server-attested role-policy actor; never accepted from WebSocket wire params. */
    operatorRoleActor?: GatewayOperatorRoleActor;
    /** Host-bound delegation, never accepted from a client or caller-supplied profile. */
    remoteIngressPrincipal?: RemoteIngressPrincipalSnapshot;
    /** Additional access captured at authenticated admission; independent of socket lifetime. */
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
