import type { NodePairingGeneration } from "../infra/device-pairing.js";
import type { NodeRegistry } from "./node-registry.js";
import type { NodePresenceActivityUpdate } from "./node-registry.presence.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

export type NodeEventContext = Pick<
  GatewayRequestContext,
  | "deps"
  | "broadcastVoiceWakeChanged"
  | "addChatRun"
  | "removeChatRun"
  | "dedupe"
  | "agentRunSeq"
  | "getHealthCache"
  | "refreshHealthSnapshot"
  | "loadGatewayModelCatalog"
> & {
  broadcast: (event: string, payload: unknown, opts?: { dropIfSlow?: boolean }) => void;
  nodeSendToSession: (sessionKey: string, event: string, payload: unknown) => void;
  nodeSubscribe: (
    nodeId: string,
    sessionKey: string,
    connId?: string,
  ) => boolean | Promise<boolean>;
  nodeUnsubscribe: (nodeId: string, sessionKey: string, connId?: string) => void | Promise<void>;
  loadGatewayModelCatalogSnapshot?: GatewayRequestContext["loadGatewayModelCatalogSnapshot"];
  authorizeNodeSystemRunEvent: (
    params: Omit<Parameters<NodeRegistry["authorizeSystemRunEventWithState"]>[0], "terminal"> & {
      event: "exec.started" | "exec.finished" | "exec.denied";
    },
  ) => boolean | NonNullable<ReturnType<NodeRegistry["authorizeSystemRunEventWithState"]>>;
  getRuntimeConfig?: GatewayRequestContext["getRuntimeConfig"];
  agentFinishedPushVersions?: NodeRegistry["agentFinishedPushVersions"];
  updateNodePresenceActivity?: (
    params: Omit<NodePresenceActivityUpdate, "observedAtMs">,
  ) => { lastActiveAtMs: number; presenceUpdatedAtMs: number } | null;
  clearNodePresenceActivity?: NodeRegistry["clearPresenceActivity"];
  updateNodeHostStats?: (
    params: Omit<Parameters<NodeRegistry["updateHostStats"]>[0], "observedAtMs">,
  ) => ReturnType<NodeRegistry["updateHostStats"]>;
  updateNodeDesktopAvailability?: NodeRegistry["updateDesktopAvailability"];
  logGateway: { warn: (msg: string) => void };
};

export type NodeEvent = {
  event: string;
  payloadJSON?: string | null;
};

export type NodeEventHandleResult = {
  ok: true;
  event: string;
  handled: boolean;
  reason?: string;
};

export type NodeEventHandlerOptions = {
  onResult?: (result: NodeEventHandleResult) => void;
  connId?: string;
  deviceId?: string;
  pairingGeneration?: NodePairingGeneration;
  presenceAllowed?: boolean;
  isConnectionCurrent?: () => boolean | Promise<boolean>;
  assertSessionEventCurrent?: () => void;
  assertAgentTurnCurrent?: () => void;
  resolveApnsRegistrationGeneration?: () => string | null | Promise<string | null>;
  assertApnsRegistrationCurrent?: () => void;
};
