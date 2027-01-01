import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { AgentRunTimeoutPhase } from "@openclaw/normalization-core/agent-run-terminal-outcome";
import type { AgentRunTerminalReplySnapshot } from "./agent-run-terminal-reply.types.js";

export type AgentWaitResult = {
  status: "ok" | "timeout" | "error" | "pending";
  error?: string;
  retryableTransportError?: true;
  missingScope?: true;
  startedAt?: number;
  endedAt?: number;
  stopReason?: string;
  livenessState?: string;
  yielded?: boolean;
  pendingError?: boolean;
  timeoutPhase?: AgentRunTimeoutPhase;
  providerStarted?: boolean;
  terminalReply?: AgentRunTerminalReplySnapshot;
  executedModel?: ProviderModelRef;
  sourceReplyDelivered?: true;
};
