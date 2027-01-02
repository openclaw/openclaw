import type {
  CliBackendConfig,
  CliBackendJsonlUsage,
  CliBackendParseJsonlEvent,
  CliBackendParseJsonlLifecycleEvent,
  CliBackendParseJsonlRetryEvent,
  CliBackendParsedJsonlRetryEvent,
  CliCompactionMeasurement,
} from "../plugins/cli-backend.types.js";
import type { AcceptedSessionSpawn } from "./accepted-session-spawn.js";
import type { LiveEditDiffProgress } from "./embedded-agent-live-edit-diff.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "./embedded-agent-messaging.types.js";
import type { ToolSummaryTrace } from "./embedded-agent-runner/types.js";
import type { McpConnectAction } from "./mcp-connect-action.js";
import type { NormalizedUsage } from "./usage.js";

export type CliUsage = CliBackendJsonlUsage &
  Pick<NormalizedUsage, "cacheTelemetry" | "cacheUnmeasuredInput">;

export type CliTerminalFailure =
  | {
      reason: "max_turns";
      limit?: number;
    }
  | { reason: "synthetic_no_response" }
  | { reason: "turn_stopped"; terminalReason: string; stopReason?: string };

export type CliTerminalInterruption = {
  reason: "aborted" | "timeout";
};

export type CliNativeReply = {
  phase?: "commentary";
  line?: number;
  sourceText?: string;
  messageId?: string;
  text: string;
  cliSessionId: string;
  externalId: string;
  timestamp: number;
  tainted?: boolean;
};

export type CliPreToolText = Pick<
  CliNativeReply,
  "messageId" | "tainted" | "text" | "timestamp"
> & {
  line: number;
  sourceText?: string;
  offset: number;
};

export type CliOutput = {
  text: string;
  preToolText?: CliPreToolText[];
  textParts?: string[];
  streamedTextParts?: string[];
  answerTextParts?: number[];
  pendingNativeText?: string;
  endsAtTool?: true;
  coveredNativeReplies?: [externalId: string, sourceText: string][];
  rawText?: string;
  rawFinalText?: string;
  sessionId?: string;
  resumeCheckpointId?: string | null;
  usage?: CliUsage;
  diagnosticUsage?: NormalizedUsage;
  childRuns?: { nativeSessionId?: string; runs: Array<[string, string] | null> };
  toolSummary?: ToolSummaryTrace;
  nativeCompaction?: {
    compactionCount: number;
    compactionSkipReason?: string;
    compactionTokensBefore?: number;
    compactionTokensAfter?: number;
  };
  errorText?: string;
  terminalFailure?: CliTerminalFailure;
  terminalInterruption?: CliTerminalInterruption;
  diagnostics?: {
    process?: {
      backendId: string;
      processReason: string;
      exitCode: number | null;
      exitSignal: NodeJS.Signals | number | null;
      durationMs: number;
      stdoutBytes: number;
      stdoutHash: string;
      stderrBytes: number;
      stderrHash: string;
      useResume: boolean;
    };
  };
  finalPromptText?: string;
  didSendViaMessagingTool?: boolean;
  didDeliverSourceReplyViaMessageTool?: boolean;
  sourceReplyDelivered?: true;
  terminalSourceReplyDelivered?: true;
  sourceReplyCheckpoint?: { mirrorKey: string; resultId: string };
  messagingToolSentTexts?: string[];
  messagingToolSentMediaUrls?: string[];
  messagingToolSentTargets?: MessagingToolSend[];
  messagingToolSourceReplyPayloads?: MessagingToolSourceReplyPayload[];
  toolMediaUrls?: string[];
  toolAudioAsVoice?: boolean;
  toolTrustedLocalMedia?: boolean;
  acceptedSessionSpawns?: AcceptedSessionSpawn[];
  latestMcpConnectAction?: McpConnectAction;
  successfulCronAdds?: number;
  yielded?: true;
  yieldAcknowledgment?: string;
};

export type CliStreamingDelta = Pick<CliOutput, "text" | "sessionId" | "usage"> & {
  delta: string;
  replace?: true;
};

export type CliThinkingDelta = Pick<CliStreamingDelta, "text" | "delta"> & {
  isReasoningSnapshot?: boolean;
  modelProgress?: true;
};

export type CliThinkingProgress = {
  progressTokens: number;
  modelProgress?: true;
};

export type CliCompactionDelta =
  | { phase: "start" }
  | ({ phase: "end"; completed: boolean } & CliCompactionMeasurement);

export type CliToolUseStartDelta = {
  toolCallId: string;
  name: string;
  followsAssistantText?: true;
  kind: "tool_use" | "server_tool_use" | "mcp_tool_use";
  args: Record<string, unknown>;
};

export type CliToolInputDelta = LiveEditDiffProgress;

export type CliNativeToolResultCheckpoint = {
  sessionId: string;
  assistantId: string;
  resultId: string;
  toolCallId: string;
  resultType: string;
};

export type CliToolResultDelta = Pick<CliToolUseStartDelta, "toolCallId" | "name"> & {
  nativeCheckpoint?: { resultId: string; assistantId?: string };
  webSearchResults?: Array<{ url: string; title: string }>;
  isError: boolean;
  result?: unknown;
};

export type CliNativeReplyCallbacks = {
  onNativeReply?: (reply: CliNativeReply) => void;
  onNativeReplyRejected?: (externalId: string) => void;
  onNativeReplyPhase?: (
    externalIds: readonly string[],
    phase: "commentary",
    toolUses: readonly Record<string, unknown>[],
  ) => void;
  onNativeRepliesSettled?: (heldIds?: readonly string[]) => void;
  saveUserMessage?: (persist: () => Promise<unknown>) => Promise<void>;
};

export type CliJsonlStreamingParserOptions = CliNativeReplyCallbacks & {
  backend: CliBackendConfig;
  providerId: string;
  parseJsonlEvent?: CliBackendParseJsonlEvent;
  parseJsonlLifecycleEvent?: CliBackendParseJsonlLifecycleEvent;
  parseJsonlRetryEvent?: CliBackendParseJsonlRetryEvent;
  captureWebSearch?: boolean;
  omitPreToolText?: boolean;
  turnTaint?: { observed: boolean };
  onJsonlLine?: (line: string) => void;
  onAssistantDelta: (delta: CliStreamingDelta) => void;
  onNativeReplyStreamed?: (id: string, cliSessionId: string, end: number, start: number) => void;
  onCompletedReply?: (text: string, assistantMessageIndex: number) => void;
  onThinkingDelta?: (delta: CliThinkingDelta) => void;
  onThinkingProgress?: (progress: CliThinkingProgress) => void;
  onCompaction?: (delta: CliCompactionDelta) => void;
  onRetry?: (event: CliBackendParsedJsonlRetryEvent) => void;
  onToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onToolInputDelta?: (delta: CliToolInputDelta) => void;
  onToolResult?: (delta: CliToolResultDelta) => void;
  onNativeToolResultCheckpoint?: (
    checkpoint: Omit<CliNativeToolResultCheckpoint, "sessionId">,
  ) => void;
  onDisplayToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onDisplayToolResult?: (delta: CliToolResultDelta) => void;
  onCommentaryText?: (text: string) => void;
  onSessionId?: (sessionId: string) => void;
  onNativeTools?: (tools: unknown, sessionId?: string) => void;
  onAssistantMessage?: (message: unknown) => void;
  onObservedModel?: (model: unknown) => void;
  onUsage?: (usage: CliUsage, terminal: boolean) => void;
  onContextTokens?: (tokens: number) => void;
  onAttributedSubagentProgress?: (parentToolUseId: string) => void;
};
