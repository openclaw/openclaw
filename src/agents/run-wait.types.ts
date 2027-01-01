import type { AgentRunTimeoutPhase } from "@openclaw/normalization-core/agent-run-terminal-outcome";
import type { ReplyPayload } from "../auto-reply/reply-payload.js";
import type { AgentRunTerminalReplySnapshot } from "./agent-run-terminal-reply.types.js";

export type AgentWaitResult = {
  /** The run that answered; after a pause this is the turn that continued it. */
  runId?: string;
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
  sourceReplyDelivered?: true;
  /** The answer of a turn that continued a paused run. */
  payloads?: ReplyPayload[];
};
