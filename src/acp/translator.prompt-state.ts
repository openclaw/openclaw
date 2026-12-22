import type { PromptResponse, ToolCallLocation, ToolKind } from "@agentclientprotocol/sdk";
import type { AgentRunTerminalReplySnapshot } from "../agents/agent-run-terminal-reply.types.js";
import type { GatewayExecApprovalDecision } from "./permission-relay.js";

export type AcpDisconnectContext = {
  generation: number;
  reason: string;
};

export type AcpPendingPrompt = {
  sessionId: string;
  sessionKey: string;
  ledgerSessionId?: string;
  idempotencyKey: string;
  sendAccepted?: boolean;
  restoreSubscription?: () => Promise<void>;
  subscriptionError?: Error;
  disconnectContext?: AcpDisconnectContext;
  resolve: (response: PromptResponse) => void;
  reject: (err: Error) => void;
  sentText?: string;
  sentTextBeforeTool?: string;
  sentPreambles?: Map<string, string>;
  preambleNeedsSeparator?: boolean;
  preamblePreview?: { itemId: string; text: string; sent: string };
  sentThought?: string;
  streamMessage?: unknown;
  toolCalls?: Map<string, AcpPendingToolCall>;
};

export function resolveCommittedReplyPrefix(
  pending: AcpPendingPrompt,
  fullText: string | undefined,
) {
  const sent = pending.sentText ?? "";
  const beforeTool = pending.sentTextBeforeTool;
  if (!fullText || fullText.startsWith(sent) || !beforeTool || !sent.startsWith(beforeTool)) {
    return sent;
  }
  // Stable has no provider tool-boundary field. Only retire the displayed pre-tool
  // paragraph when the observed post-tool text itself confirms the answer prefix.
  const afterTool = sent.slice(beforeTool.length);
  if (!afterTool.startsWith("\n")) {
    return sent;
  }
  const answerPrefix = afterTool.replace(/^\n{1,2}/u, "");
  return answerPrefix && fullText.startsWith(answerPrefix) ? answerPrefix : sent;
}

export type AcpPendingApprovalRelay = {
  approvalId: string;
  runId: string;
  sessionId: string;
  state: "active" | "completed";
  revoked?: boolean;
  resolving?: Promise<boolean>;
  permissionRequest?: AbortController;
  pendingDecision?: GatewayExecApprovalDecision;
};

type AcpPendingToolCall = {
  kind: ToolKind;
  locations?: ToolCallLocation[];
  title: string;
};

export type AcpAgentWaitResult = {
  status?: "ok" | "error" | "timeout";
  stopReason?: string;
  error?: string;
  terminalReply?: AgentRunTerminalReplySnapshot;
};
