import type { TrustedAgentToolCaller } from "../../gateway/server-methods/client-types.js";
import type {
  GatewayContextResolver,
  GatewayRequestContext,
  GatewayRequestOptions,
} from "../../gateway/server-methods/types.js";
import type { PluginOrigin } from "../plugin-origin.types.js";
import type { DeclaredProviderOwnerIndex } from "../provider-owner-index.js";
import type { PluginRegistry } from "../registry-types.js";
import type { OpenClawPluginNodeWorkspace } from "../types.node-host.js";

export type GatewayRequestAuthorityV1 = Readonly<{
  scopes: readonly string[];
  clientIp?: string;
  attributionProfileId?: string;
  personProfileId?: string;
  requiredGrantPluginId?: string;
  assertCurrent(requiredGrantPluginId?: string): void;
  revalidate(requiredGrantPluginId?: string): Promise<void>;
}>;

export type PluginRuntimeGatewayRequestScope = {
  attachedMessageCaller?: TrustedAgentToolCaller;
  sessionSendCompletionOwner?: {
    pluginId: string;
    requesterSessionKey: unknown;
    childSessionKey: unknown;
  };
  readRequestAuthority?: (
    client: PluginRuntimeGatewayRequestScope["client"],
  ) => GatewayRequestAuthorityV1 | undefined;
  parentHttpRequestAuthority?: () => GatewayRequestAuthorityV1 | undefined;
  canUseInteractiveStateReadCapacity?: () => boolean;
  sessionResourceForFork?: Pick<
    import("../../gateway/session-access-authority.js").GatewaySessionAccessAuthority,
    "target" | "retainSession"
  >;
  assertSystemOwnerCurrent?: () => void;
  revalidate?: () => Promise<void>;
  trackWork?: <T>(work: Promise<T>) => Promise<T>;
  assertNodeExecutionCurrent?: (request: {
    runId: string;
    agentId: string;
    nodeId: string;
    workspace: OpenClawPluginNodeWorkspace;
  }) => void;
  invokeWithSessionNodeAuthority?: <T>(
    request: {
      pluginId: string;
      command: string;
      source: "session-full" | "human-approved";
      nodeId: string;
      workspace: OpenClawPluginNodeWorkspace;
    },
    invoke: (assertCurrent: () => void, signal: AbortSignal) => Promise<T>,
  ) => Promise<T | undefined>;
  /** A placed turn's child placement: sessions_spawn children inherit the parent's exact profile. */
  inheritedChildPlacement?: {
    parentSessionKey: string;
    place: (
      child: { sessionId: string; sessionKey: string; agentId: string },
      assertActive: () => void,
      signal?: AbortSignal,
    ) => Promise<
      import("../../../packages/gateway-protocol/src/schema/session-placement.js").SessionsDispatchResult
    >;
  };
  nodePlacementGrantAuthority?: {
    agentId: string;
    sessionKey: string;
    runId: string;
    assertCurrent: (request: {
      pluginId: string;
      command: string;
      nodeId: string;
      workspace: OpenClawPluginNodeWorkspace;
    }) => void;
  };
  context?: GatewayRequestContext;
  resolveGatewayContext?: GatewayContextResolver;
  client?: GatewayRequestOptions["client"];
  signal?: GatewayRequestOptions["signal"];
  hasCurrentClientAuthority?: GatewayRequestOptions["hasCurrentClientAuthority"];
  isWebchatConnect: GatewayRequestOptions["isWebchatConnect"];
  pluginId?: string;
  pluginSource?: string;
  pluginOrigin?: PluginOrigin;
  pluginTrustedOfficialInstall?: boolean;
  gatewayMethodDispatchAllowed?: boolean;
  pluginRegistry?: PluginRegistry;
  declaredProviderOwners?: DeclaredProviderOwnerIndex;
};
