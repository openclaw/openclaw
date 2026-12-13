import type {
  CliBackendConfig,
  CliBackendJsonlUsage,
  CliBackendParseJsonlEvent,
  CliBackendParseJsonlLifecycleEvent,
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

export type CliUsage = CliBackendJsonlUsage;

export type CliTerminalFailure =
  | {
      reason: "max_turns";
      limit?: number;
    }
  | { reason: "synthetic_no_response" }
  // The backend ended the turn on purpose without a reply (hook stop, aborted
  // tools, budget). Keeping the CLI's own `terminal_reason` here is what lets
  // consumers name the cause instead of reporting a transport-shaped failure.
  | { reason: "turn_stopped"; terminalReason: string; stopReason?: string };

export type CliTerminalInterruption = {
  reason: "aborted" | "timeout";
};

/** A completed visible Claude text record; canonical history mirrors it by native identity. */
export type CliNativeReply = {
  line?: number;
  sourceText?: string;
  messageId?: string;
  text: string;
  cliSessionId: string;
  externalId: string;
  /** When Claude recorded it, so the canonical copy keeps its native position. */
  timestamp: number;
};

export type CliPreToolText = Pick<CliNativeReply, "messageId" | "text" | "timestamp"> & {
  line: number;
  sourceText?: string;
  offset: number;
};

/** Normalized result from a CLI-backed model provider turn. */
export type CliOutput = {
  text: string;
  preToolText?: CliPreToolText[];
  preservedToolSplit?: true;
  /** Completed result boundaries, retained for independent delivery and retry. */
  textParts?: string[];
  /** Indexes of held `textParts` whose own final message was a visible answer. */
  answerTextParts?: number[];
  /** Visible Claude text streamed after its last completed native text record; no native row holds it. */
  pendingNativeText?: string;
  rawText?: string;
  /**
   * Raw text of the model's final message when it differs from the cumulative
   * `text` (earlier results or pre-tool narration); empty when the final message
   * had no text. Never plugin-transformed.
   */
  rawFinalText?: string;
  sessionId?: string;
  /** Safe native fork checkpoint. A control operation can explicitly invalidate it with null. */
  resumeCheckpointId?: string | null;
  usage?: CliUsage;
  /**
   * Terminal cumulative turn usage for persisted transcript accounting and turn diagnostics;
   * live reply and context accounting keep using `usage`.
   */
  diagnosticUsage?: CliUsage;
  /** Native child and prompt IDs; a null receipt means the child could not be measured. */
  childRuns?: { nativeSessionId?: string; runs: Array<[string, string] | null> };
  toolSummary?: ToolSummaryTrace;
  /** Completed native compactions this run observed, with the latest one's sizes. */
  nativeCompaction?: {
    compactionCount: number;
    compactionSkipReason?: string;
    compactionTokensBefore?: number;
    compactionTokensAfter?: number;
  };
  errorText?: string;
  terminalFailure?: CliTerminalFailure;
  /** A caller interruption that ended the turn after usable assistant text was streamed. */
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
  /** A completed source reply was the last tool action; later model text is redundant. */
  terminalSourceReplyDelivered?: true;
  /** Candidate native receipt, publishable once the delivered local row has been correlated. */
  sourceReplyCheckpoint?: { mirrorKey: string; resultId: string };
  messagingToolSentTexts?: string[];
  messagingToolSentMediaUrls?: string[];
  messagingToolSentTargets?: MessagingToolSend[];
  messagingToolSourceReplyPayloads?: MessagingToolSourceReplyPayload[];
  /** Trust-filtered explicit outbound media captured before CLI result normalization. */
  toolMediaUrls?: string[];
  toolAudioAsVoice?: boolean;
  toolTrustedLocalMedia?: boolean;
  /** Child sessions accepted by the turn-scoped loopback tool capture. */
  acceptedSessionSpawns?: AcceptedSessionSpawn[];
  /** The latest sign-in button a tool asked the reply to show. */
  latestMcpConnectAction?: McpConnectAction;
  /** Successful scheduler (automations/cron) adds this turn, for the reminder guard. */
  successfulCronAdds?: number;
  yielded?: true;
  yieldAcknowledgment?: string;
};

export type CliStreamingDelta = Pick<CliOutput, "text" | "sessionId" | "usage"> & {
  delta: string;
  replace?: true;
};

/** Incremental thinking text emitted while parsing a streaming CLI response. */
export type CliThinkingDelta = Pick<CliStreamingDelta, "text" | "delta"> & {
  isReasoningSnapshot?: boolean;
  /** New parser-owned content, not a replay; absence permits display but no watchdog credit. */
  modelProgress?: true;
};

export type CliThinkingProgress = {
  progressTokens: number;
  /** Positive parser-owned token evidence; absence permits display but no watchdog credit. */
  modelProgress?: true;
};

export type CliCompactionDelta =
  | { phase: "start" }
  | ({ phase: "end"; completed: boolean } & CliCompactionMeasurement);

/** Tool-call start event reconstructed from CLI stream output. */
export type CliToolUseStartDelta = {
  toolCallId: string;
  name: string;
  /** The native call follows completed text in the cumulative assistant lane. */
  followsAssistantText?: true;
  // Preserve the producer kind: a server-native start without its result is not a failed local call.
  kind: "tool_use" | "server_tool_use" | "mcp_tool_use";
  args: Record<string, unknown>;
};

/** Counts-only progress while CLI tool arguments are still being generated. */
export type CliToolInputDelta = LiveEditDiffProgress;

/** Tool-call result event reconstructed from CLI stream output. */
export type CliToolResultDelta = Pick<CliToolUseStartDelta, "toolCallId" | "name"> & {
  /** Native result carrier and the assistant record that requested the tool. */
  nativeCheckpoint?: { resultId: string; assistantId?: string };
  isError: boolean;
  result?: unknown;
};

export type CliNativeReplyCallbacks = {
  onNativeReply?: (reply: CliNativeReply) => void;
  onNativeReplyRejected?: (externalId: string) => void;
};

export type CliJsonlStreamingParserOptions = CliNativeReplyCallbacks & {
  backend: CliBackendConfig;
  providerId: string;
  parseJsonlEvent?: CliBackendParseJsonlEvent;
  parseJsonlLifecycleEvent?: CliBackendParseJsonlLifecycleEvent;
  onJsonlLine?: (line: string) => void;
  onAssistantDelta: (delta: CliStreamingDelta) => void;
  onCompletedReply?: (text: string, assistantMessageIndex: number) => void;
  onThinkingDelta?: (delta: CliThinkingDelta) => void;
  onThinkingProgress?: (progress: CliThinkingProgress) => void;
  onCompaction?: (delta: CliCompactionDelta) => void;
  onToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onToolInputDelta?: (delta: CliToolInputDelta) => void;
  onToolResult?: (delta: CliToolResultDelta) => void;
  onDisplayToolUseStart?: (delta: CliToolUseStartDelta) => void;
  onDisplayToolResult?: (delta: CliToolResultDelta) => void;
  onCommentaryText?: (text: string) => void;
  onSessionId?: (sessionId: string) => void;
  /** Parent initialization fact; its authority owner validates the raw tool list. */
  onNativeTools?: (tools: unknown, sessionId?: string) => void;
  onAssistantMessage?: (message: unknown) => void;
  /** Raw model field named by a parent init or assistant frame; validation and de-duplication happen downstream. */
  onObservedModel?: (model: unknown) => void;
  onUsage?: (usage: CliUsage, terminal: boolean) => void;
  onContextTokens?: (tokens: number) => void;
  /** Semantic subagent work for an active parent Agent call. Not a parent-lane event. */
  onAttributedSubagentProgress?: (parentToolUseId: string) => void;
};
