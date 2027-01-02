import type { AgentEvent } from "../../packages/gateway-protocol/src/schema/agent.js";
import type { AgentRunContext, AgentRunEventState } from "./agent-run-registry.types.js";
import type { captureAgentRunTerminalPersistence } from "./agent-run-terminal-writes.js";

export type AgentApprovalEventData = {
  phase: "requested" | "resolved";
  kind: "exec" | "plugin" | "unknown";
  status: "pending" | "unavailable" | "approved" | "denied" | "failed";
  title: string;
  itemId?: string;
  toolCallId?: string;
  approvalId?: string;
  approvalSlug?: string;
  command?: string;
  host?: string;
  reason?: string;
  scope?: "turn" | "session";
  message?: string;
};

export type AgentEventStream =
  | "lifecycle"
  | "tool"
  | "assistant"
  | "usage"
  | "error"
  | "item"
  | "plan"
  | "approval"
  | "command_output"
  | "patch"
  | "compaction"
  | "thinking"
  | (string & {});

export type AgentEventPayload = {
  readonly execSourceRunId?: string;
  runId: string;
  seq: number;
  stream: AgentEventStream;
  ts: number;
  data: Record<string, unknown>;
  preamble?: AgentEvent["preamble"];
  lifecycleGeneration?: string;
  sessionKey?: string;
  sessionId?: string;
  agentId?: string;
};

export type AgentAssistantSourceReceipt = {
  consumedSteeringInputIds?: readonly string[];
  itemId?: string;
  committedMessageSeq?: number | null;
  committedMessageId?: string;
  /** Native transcript rows confirmed after the corresponding assistant deltas. */
  nativeReplies?: Map<string, { key: string; savedItemId?: string; start?: number; end: number }>;
};

export type AgentAssistantProjection = {
  itemId: string;
  replace: boolean;
  rawDelta?: string;
} & ({ text: string; delta?: never } | { delta: string; text?: never });

export type AgentEventRuntimePayload = AgentEventPayload & {
  readonly terminalPersistence?: ReturnType<typeof captureAgentRunTerminalPersistence>;
  readonly replayAdmissionConflict?: true;
  readonly admitLifecyclePublication?: () => boolean;
  readonly assistantSource?: AgentAssistantSourceReceipt;
  readonly assistantProjection?: AgentAssistantProjection;
  readonly assistantAppendBase?: string;
  readonly controlUiVisible?: boolean;
  readonly contextClaimId?: string;
  readonly deliverySessionKey?: string;
  readonly mainSessionRestartRecovery?: true;
  readonly projectSessionLifecycle?: boolean;
  readonly preserveSessionActivity?: true;
  readonly projectSessionMessages?: boolean;
  readonly verboseLevel?: AgentRunContext["verboseLevel"];
  readonly registeredAt?: number;
};

export type AgentEventListener = (
  evt: AgentEventRuntimePayload,
  isDeliveryCurrent?: () => boolean,
) => void;
export type CaptureAgentEventDelivery = (evt: AgentEventRuntimePayload) => () => boolean;
export type AgentEventRegistration = {
  readonly listener: AgentEventListener;
  readonly id: number;
  readonly captureDelivery?: CaptureAgentEventDelivery;
  active: boolean;
};
type AgentEventListeners = { registrations: readonly AgentEventRegistration[] };

export type AgentEventState = {
  runs: Map<string, AgentRunEventState>;
  execAuditSequences?: Map<string, number>;
  assistantSources?: WeakMap<object, AgentAssistantSourceReceipt>;
  listeners: AgentEventListeners;
  runListeners: Map<string, AgentEventListeners>;
  nextListenerId: number;
  auditListeners: {
    lifecycle: Set<(evt: AgentEventPayload) => void>;
    exec: Set<(evt: AgentEventPayload) => void>;
  };
  lifecycleRotationHandlers?: Map<string, (lifecycleGeneration: string) => void>;
};

export type AgentTerminalEventData = Record<string, unknown> & { phase: "end" | "error" };
export type AgentTerminalEventReservation = {
  publish: (data: AgentTerminalEventData) => void;
  release: () => void;
};
