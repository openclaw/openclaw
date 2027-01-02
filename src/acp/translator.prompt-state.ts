import type { PromptResponse, ToolCallLocation, ToolKind } from "@agentclientprotocol/sdk";
import type { AgentRunTerminalReplySnapshot } from "../agents/agent-run-terminal-reply.types.js";
import type { ExecApprovalLookup } from "../infra/exec-approvals-core.js";
import type { GatewayExecApprovalDecision } from "./permission-relay.js";

export type AcpDisconnectContext = {
  generation: number;
  reason: string;
};

export type AcpSessionMessageSubscription = {
  key: string;
  subscriptionId: string;
  legacyRelease?: (() => Promise<void>) | false;
  ready?: Promise<void> | true;
};

export type AcpPendingPrompt = {
  sessionId: string;
  sessionKey: string;
  ledgerSessionId?: string;
  idempotencyKey: string;
  replyRunId?: string;
  sendAccepted?: boolean;
  confirmAcceptance?: () => Promise<void>;
  messageSubscription: AcpSessionMessageSubscription;
  subscriptionError?: Error;
  disconnectContext?: AcpDisconnectContext;
  resolve: (response: PromptResponse) => void;
  reject: (err: Error) => void;
  sentText?: string;
  retainedTextAfterReset?: string;
  liveTextInterval?: { cumulativeBeforeTool: string; retainedPrefix: string };
  textLengthBeforeTool?: number | Promise<number | string | undefined>;
  recoverToolResults?: Promise<void>;
  sentPreambles?: Map<string, string>;
  preambleNeedsSeparator?: boolean;
  preamblePreview?: { itemId: string; text: string; sent: string };
  sentThought?: string;
  streamMessage?: unknown;
  toolCalls?: Map<string, AcpPendingToolCall>;
  toolEventSeq?: Map<string, number>;
  seenToolCallIds?: Set<string>;
};

export type AcpPendingApprovalRelay = {
  approvalId: string;
  runId: string;
  sessionId: string;
  state: "active" | "completed";
  resolving?: Promise<boolean>;
  permissionRequest?: AbortController;
  pendingDecision?: GatewayExecApprovalDecision;
  review?: ExecApprovalLookup;
};

type AcpPendingToolCall = {
  kind: ToolKind;
  locations?: ToolCallLocation[];
  title: string;
};

export type AcpAgentWaitResult = {
  status?: "ok" | "error" | "timeout" | "pending";
  endedAt?: number;
  stopReason?: string;
  error?: string;
  terminalReply?: AgentRunTerminalReplySnapshot;
};

export function cumulativeSentText(pending: AcpPendingPrompt): string {
  const sent = pending.sentText ?? "";
  const interval = pending.liveTextInterval;
  if (!interval) {
    return sent;
  }
  const tail = sent.slice(interval.retainedPrefix.length);
  return tail
    ? interval.cumulativeBeforeTool + "\n\n" + tail.replace(/^\n{1,2}/u, "")
    : interval.cumulativeBeforeTool;
}

export function activeReplyRunId(pending: AcpPendingPrompt): string {
  return pending.replyRunId ?? pending.idempotencyKey;
}

export function isTerminalAgentWaitResult(
  result: AcpAgentWaitResult | undefined,
  deadlineExpired: boolean,
): result is AcpAgentWaitResult {
  const disposition = result?.terminalReply?.disposition;
  return (
    result?.status === "ok" ||
    result?.status === "error" ||
    (result?.status === "timeout" &&
      (disposition === "visible" ||
        (result.endedAt !== undefined && (disposition !== undefined || deadlineExpired))))
  );
}
