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

/**
 * One completed pre-tool commentary block; `key` names its native message when known.
 * `native` names the CLI's own record of that block, so history pairs the two even when
 * display transforms changed the text.
 */
export type CliCommentarySegment = {
  itemId?: string;
  key?: string;
  /** Live intervals claimed by this native snapshot, not its durable replay key. */
  assistantItemIds?: string[];
  text: string;
  timestamp: number;
  native?: { entryId: string; sessionId: string };
};

/** Normalized result from a CLI-backed model provider turn. */
export type CliOutput = {
  text: string;
  /** Completed result boundaries, retained for independent delivery and retry. */
  textParts?: string[];
  /** Parser-owned native snapshot boundaries in rawText (or text before transforms). */
  textSnapshotRanges?: { key: string; start: number; end: number }[];
  /** Live intervals for settlement of a tail that did not get its own native snapshot. */
  assistantOccurrences?: { id: string; key?: string }[];
  /** Completed held answers, excluding narration, mirrored by native identity in canonical history. */
  interimNativeReplies?: Array<{ text: string; cliSessionId: string; externalId: string }>;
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
  yielded?: true;
  yieldAcknowledgment?: string;
};

export type CliStreamingDelta = Pick<CliOutput, "text" | "sessionId" | "usage"> & {
  delta: string;
  occurrenceId?: string;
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
  isError: boolean;
  result?: unknown;
};

export type CliJsonlStreamingParserOptions = {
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
  onCommentaryText?: (text: string, itemId?: string) => void;
  /** The same commentary text, for canonical history: it never reaches the terminal reply. */
  onCommentarySegment?: (segment: CliCommentarySegment) => void;
  onSessionId?: (sessionId: string) => void;
  /** Parent initialization fact; its authority owner validates the raw tool list. */
  onNativeTools?: (tools: unknown) => void;
  onAssistantMessage?: (message: unknown) => void;
  onUsage?: (usage: CliUsage, terminal: boolean) => void;
  onContextTokens?: (tokens: number) => void;
  /** Semantic subagent work for an active parent Agent call. Not a parent-lane event. */
  onAttributedSubagentProgress?: (parentToolUseId: string) => void;
};
