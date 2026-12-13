import type { ContextEngineSessionTarget } from "../../context-engine/types.js";
import type { DiagnosticTraceContext } from "../../infra/diagnostic-trace-context.js";
import type { AcceptedSessionSpawn } from "../accepted-session-spawn.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "../embedded-agent-messaging.types.js";
import type { McpConnectAction } from "../mcp-connect-action.js";
import type { McpAppChannelView } from "../mcp-ui-resource.js";
import type { ReplyDeliveryState } from "../reply-completion.js";
import type { EmbeddedAgentRunMeta, EmbeddedAgentRunPayload } from "./result.types.js";

export type {
  EmbeddedAgentMeta,
  EmbeddedAgentRunMeta,
  EmbeddedRunFailureSignal,
  EmbeddedRunLivenessState,
  ToolSummaryTrace,
  TraceAttempt,
} from "./result.types.js";

export type BlockReplyFlushContext =
  | {
      reason: "message_end" | "terminal";
    }
  | {
      reason: "tool_start";
      assistantMessageIndex: number;
    }
  | {
      reason: "pre_compaction";
      attemptAccepted: boolean;
    };

export type EmbeddedAgentRunResult = {
  latestMcpAppChannelView?: McpAppChannelView;
  latestMcpConnectAction?: McpConnectAction;
  payloads?: EmbeddedAgentRunPayload[];
  meta: EmbeddedAgentRunMeta;
  diagnosticTrace?: DiagnosticTraceContext;
  didSendViaMessagingTool?: boolean;
  didDeliverSourceReplyViaMessageTool?: boolean;
  sourceReplyDelivered?: true;
  chatMediaDelivered?: true;
  sourceReplyDeliveryState?: ReplyDeliveryState;
  didSendDeterministicApprovalPrompt?: boolean;
  messagingToolSentTexts?: string[];
  messagingToolSentMediaUrls?: string[];
  messagingToolSentTargets?: MessagingToolSend[];
  messagingToolSourceReplyPayloads?: MessagingToolSourceReplyPayload[];
  acceptedSessionSpawns?: AcceptedSessionSpawn[];
  asyncWorkStarted?: true;
  requesterContinuationSettled?: true;
  successfulCronAdds?: number;
  unfinishedPlanSaved?: true;
};

export type EmbeddedAgentCompactResult = {
  ok: boolean;
  compacted: boolean;
  compactionKind?: "context-engine" | "native-harness";
  reason?: string;
  failure?: {
    reason?: string;
    status?: number;
    code?: string;
    rawError?: string;
  };
  result?: {
    sessionTarget?: ContextEngineSessionTarget;
    summary?: string;
    firstKeptEntryId?: string;
    tokensBefore: number;
    tokensAfter?: number;
    details?: unknown;
    sessionId?: string;
    sessionFile?: string;
  };
};

export type EmbeddedFullAccessBlockedReason = "sandbox" | "host-policy" | "channel" | "runtime";

export type EmbeddedSandboxInfo = {
  enabled: boolean;
  workspaceDir?: string;
  containerWorkspaceDir?: string;
  workspaceAccess?: "none" | "ro" | "rw";
  agentWorkspaceMount?: string;
  browserBridgeUrl?: string;
  hostBrowserAllowed?: boolean;
  elevated?: {
    allowed: boolean;
    defaultLevel: "on" | "off" | "ask" | "full";
    fullAccessAvailable: boolean;
    fullAccessBlockedReason?: EmbeddedFullAccessBlockedReason;
  };
};
