import type { AgentRunTerminalDeliverySnapshot } from "../../agents/agent-run-terminal-delivery.js";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import type { AgentRunTerminalReceipt } from "../../agents/agent-run-terminal-receipt.js";
import type { AgentRunTerminalReplySnapshot } from "../../agents/agent-run-terminal-reply.types.js";
import type { ModelOutputDeltaKind } from "../../agents/model-run-output-observers.js";
import type { RpcSourceRef } from "../../sessions/session-controller.rpc-sources.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  RespondFn,
} from "../server-methods/shared-types.js";

export type AgentTurnFrame = readonly [
  ok: Parameters<RespondFn>[0],
  payload: Parameters<RespondFn>[1],
  error: Parameters<RespondFn>[2],
];

export type AgentTurnIo = {
  emitAcceptance: (acceptance: AgentTurnFrame, meta?: Parameters<RespondFn>[3]) => void;
  /** Publishes the exact controller before asynchronous runtime preparation. */
  emitStartOwner?: (runId: string, entry: RpcSourceRef) => void;
  /** Internal lifecycle observer; public transports do not expose this callback. */
  emitExecutionStarted?: () => void;
  emitModelOutput?: (kind: ModelOutputDeltaKind) => void;
  emitFinal: (final: AgentTurnFrame, meta?: Parameters<RespondFn>[3]) => void;
};

export type AgentTurnPrincipal = Pick<
  GatewayClient,
  | "authenticatedUserId"
  | "authenticatedUserProfile"
  | "authPolicy"
  | "connId"
  | "connect"
  | "internal"
  | "isDeviceTokenAuth"
  | "usesSharedGatewayAuth"
  | "sharedGatewaySessionGeneration"
>;

export type AgentTurnContext = Pick<
  GatewayRequestContext,
  | "addChatRun"
  | "agentRunSeq"
  | "broadcast"
  | "broadcastToConnIds"
  | "cancelRunBoundApprovals"
  | "chatRunState"
  | "dedupe"
  | "deps"
  | "getRuntimeConfig"
  | "getSessionEventSubscriberConnIds"
  | "loadGatewayModelCatalog"
  | "loadGatewayModelCatalogSnapshot"
  | "loadReplyDispatchRuntime"
  | "logGateway"
  | "nodeSendToSession"
  | "removeChatRun"
  | "requestEntryLifetime"
  | "resolveGatewayContext"
  | "trackExecution"
  | "validateAgentRuntimeApprovalAuthority"
>;

export type AgentJobTerminalSnapshot = Omit<AgentRunTerminalOutcome, "reason"> & {
  yielded?: boolean;
  pendingError?: boolean;
  terminalDelivery?: AgentRunTerminalDeliverySnapshot;
  terminalReceipt?: AgentRunTerminalReceipt;
  /** Final payloads of an `ok` run, from its published result; agent.wait returns them. */
  payloads?: unknown[];
  terminalReply?: AgentRunTerminalReplySnapshot;
};

export type AgentJobSession = {
  readonly subagentRunOwner?: object;
  sessionKey: string;
  sessionId: string;
  agentId?: string;
  lifecycleGeneration: string;
};

export type AgentJobObservation = AgentJobTerminalSnapshot & {
  readonly session?: Readonly<AgentJobSession>;
};
