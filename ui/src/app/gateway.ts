import type { readPairingConnectErrorDetails } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import type {
  ModelCatalogTarget,
  UsersSelfProfile,
} from "../../../packages/gateway-protocol/src/index.js";
import type { GatewaySuspension } from "../../../packages/gateway-protocol/src/schema/gateway-suspend.js";
import type { PluginsUiDescriptorsResult } from "../../../packages/gateway-protocol/src/schema/plugins.js";
import type { ControlUiBootstrapProfileHint } from "../../../src/gateway/control-ui-bootstrap-contract.js";
import type { SessionCostUsagePublication } from "../../../src/shared/usage-types.js";
import type { EventLogEntry } from "../api/event-log.ts";
import type {
  GatewayBrowserClient,
  GatewayBrowserClientOptions,
  GatewayEventListener,
  GatewayHelloOk,
} from "../api/gateway.ts";
import type { PresenceEntry } from "../api/types.ts";
import type { AuthenticatedUser } from "./user-profile.ts";

export type ApplicationGatewayPhase =
  | "stopped"
  | "connecting"
  | "starting"
  | "connected"
  | "reconnecting"
  | "reload-required"
  | "offline";

export type ApplicationGatewaySnapshot = {
  client: GatewayBrowserClient | null;
  phase: ApplicationGatewayPhase;
  offlineStable: boolean;
  accessLost?: boolean;
  deferredIntentCount?: number;
  deferredIntentDraining?: boolean;
  nativeAdmission?: "pending" | "recovery";
  restartPending?: boolean;
  suspensionPhase?: GatewaySuspension["phase"];
  hello: GatewayHelloOk | null;
  pluginCapabilities?: PluginsUiDescriptorsResult | null;
  usagePublications?: Readonly<
    Record<string, Readonly<Omit<SessionCostUsagePublication, "agentId"> & { committedAt: number }>>
  >;
  canvasPluginSurfaceUrl: string | null;
  assistantAgentId: string | null;
  sessionKey: string;
  lastError: string | null;
  lastErrorCode: string | null;
  reconnectAt?: number;
  lastErrorAuthReason?: string | null;
  lastErrorPairing?: ReturnType<typeof readPairingConnectErrorDetails>;
  selfUser?: AuthenticatedUser | null;
  selfProfileFailed?: boolean;
};

export type ApplicationGatewayConnection = {
  gatewayUrl: string;
  token: string;
  bootstrapToken: string;
  bootstrapProfile?: ControlUiBootstrapProfileHint;
  password: string;
};

export type ApplicationGatewayConnectOptions = Partial<ApplicationGatewayConnection> & {
  sessionKey?: string;
};

export type ApplicationGatewayOptions = {
  persistDefaultConnectionSettings?: boolean;
  deferConnectionStart?: boolean;
  nativeAuthForGateway?: (url: string) => GatewayBrowserClientOptions["nativeConnectAuth"];
  ownsWarmBoot?: boolean;
  resourceBasePath?: string;
  bootstrapProfile?: ControlUiBootstrapProfileHint;
  getModelCatalogTarget?: (gatewayUrl: string) => ModelCatalogTarget | undefined;
  clientOptions?: Pick<
    GatewayBrowserClientOptions,
    | "clientName"
    | "mode"
    | "platform"
    | "deviceFamily"
    | "instanceId"
    | "scopes"
    | "nativeConnectAuth"
  >;
};

export type ApplicationGatewayDeferredIntent = {
  key: string;
  group?: string;
  discardGroup?: boolean;
  preservePosition?: boolean;
  run: (client: GatewayBrowserClient) => Promise<void>;
  discard?: () => void;
};

export type ApplicationGateway = {
  readonly snapshot: ApplicationGatewaySnapshot;
  readonly readPresence?: () => readonly PresenceEntry[] | undefined;
  readonly requestPresence?: () => void;
  readonly connection: ApplicationGatewayConnection;
  readonly connectionRevision: number;
  readonly eventLog: readonly EventLogEntry[];
  readonly eventLogRevision: number;
  connect: (connection?: ApplicationGatewayConnectOptions) => void;
  releaseDeferredConnection?: () => void;
  isConnectionDeferred?: () => boolean;
  showNativeRecovery?: () => void;
  defer: (intent: ApplicationGatewayDeferredIntent) => boolean;
  setSessionKey: (sessionKey: string) => void;
  start: () => void;
  stop: () => void;
  subscribe: (listener: (snapshot: ApplicationGatewaySnapshot) => void) => () => void;
  subscribeEventLog: (listener: (events: readonly EventLogEntry[]) => void) => () => void;
  subscribeEvents: (
    listener: GatewayEventListener,
    options?: { includeMessageBodies?: boolean },
  ) => () => void;
  loadSelfProfile: () => Promise<UsersSelfProfile | null>;
  readSelfProfile?: () => UsersSelfProfile | null;
  invalidateSelfProfile?: () => void;
  updateSelfUser?: (patch: Partial<Omit<AuthenticatedUser, "id">>) => void;
  hasStoredDeviceToken?: () => boolean;
  forgetDeviceToken?: () => boolean;
};
