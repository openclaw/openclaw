import type { ReasoningLevel, ThinkLevel } from "../auto-reply/thinking.js";
import type { AssistantMessage } from "../llm/types.js";
import type { HookRunner } from "../plugins/hooks.js";
import type { UserTranscriptContext } from "./embedded-agent-runner/run/attempt-llm-boundary.types.js";
import type { EmbeddedRunAttemptInternalParams } from "./embedded-agent-runner/run/internal-params.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
import type { PreparedProviderFailoverOwner } from "./failover/provider-patterns.js";
import type { AgentMessage } from "./runtime/index.js";
import type { AgentSession } from "./sessions/index.js";
import type { ToolSearchCatalogRef } from "./tool-search-types.js";
import type { RunToolUsageRecorder } from "./tool-usage-recorder.js";
import type { NormalizedUsage } from "./usage.js";
export type { BlockReplyChunking } from "./embedded-agent-subscribe.shared-types.js";

export type SubscribeEmbeddedAgentSessionParams = Pick<
  EmbeddedRunAttemptParams,
  | "runId"
  | "clientCaps"
  | "lifecycleGeneration"
  | "messageChannel"
  | "initialReplayState"
  | "assistantErrorTranscript"
  | "verboseLevel"
  | "toolResultFormat"
  | "toolProgressDetail"
  | "shouldEmitToolResult"
  | "shouldEmitToolOutput"
  | "sourceReplyDeliveryMode"
  | "messageToolFinalByDefault"
  | "onToolResult"
  | "onAgentToolResult"
  | "observeToolTerminal"
  | "trajectoryRecorder"
  | "onReasoningStream"
  | "streamReasoningInNonStreamModes"
  | "onReasoningEnd"
  | "onBlockReply"
  | "onBlockReplyFlush"
  | "blockReplyBreak"
  | "blockReplyChunking"
  | "onPartialReply"
  | "onAssistantMessageStart"
  | "onCommentaryText"
  | "onAgentEvent"
  | "onToolStreamBoundary"
  | "enforceFinalTag"
  | "silentExpected"
  | "suppressLiveStreamOutput"
  | "config"
  | "sessionPersistence"
  | "sessionKey"
  | "currentChannelId"
  | "currentMessagingTarget"
  | "currentMessageId"
  | "replyToMode"
  | "hasRepliedRef"
  | "agentId"
  | "internalEvents"
> & {
  session: AgentSession;
  getUserTranscriptContexts?: () => readonly UserTranscriptContext[] | undefined;
  toolUsageRecorder?: RunToolUsageRecorder;
  toolUsageIdsByName?: ReadonlyMap<string, string>;
  hookRunner?: HookRunner;
  reasoningMode?: ReasoningLevel;
  thinkingLevel?: ThinkLevel;
  hasDeliveredMessageToolOnlySourceReply?: () => boolean;
  onDeliveredMessageToolOnlySourceReply?: () => void;
  onModelUsage?: (
    usage: NormalizedUsage | undefined,
    identity?: Pick<AssistantMessage, "responseId" | "turnId">,
  ) => void;
  onExecutionPhase?: (info: {
    phase: "tool_execution_started";
    tool?: string;
    toolCallId?: string;
    source?: string;
  }) => void;
  terminalLifecyclePhase?: "end" | "finishing";
  isTerminalAborted?: () => boolean | undefined;
  resolveTerminalStopReason?: () => string | undefined;
  deferTerminalDelivery?: boolean;
  onBeforeTerminalDelivery?: (event: {
    messages: AgentMessage[];
    willRetry: boolean;
    assistantEntryId?: string;
    lastAssistant?: AgentMessage;
    assistantTexts: readonly string[];
    hasAssistantVisibleText: boolean;
    isError: boolean;
    incompleteTerminalAssistant: boolean;
    hadDeterministicSideEffect: boolean;
    hasEarlierAnswerSegment: boolean;
    hasPendingContinuation: boolean;
  }) => void | Promise<void | {
    suppressTerminalDelivery?: boolean;
    /** The suppressed draft is being revised in another pass, not failed. */
    revisingDraft?: boolean;
    continueCurrentTurn?: boolean;
  }>;
  onBeforeLifecycleTerminal?: () => void | Promise<void>;
  providerOwner?: PreparedProviderFailoverOwner;
  compactionCountOwner?: EmbeddedRunAttemptInternalParams["compactionCountOwner"];
  onContextAccountingEvent?: EmbeddedRunAttemptInternalParams["onContextAccountingEvent"];
  currentAccountId?: string;
  currentThreadId?: string;
  sessionId?: string;
  builtinToolNames?: ReadonlySet<string>;
  coreBuiltinToolNames?: ReadonlySet<string>;
  toolSearchCatalogRef?: ToolSearchCatalogRef;
  replaySafeToolNames?: ReadonlySet<string>;
  codeModeExecToolNames?: ReadonlySet<string>;
  sourceReplyCapableToolNames?: ReadonlySet<string>;
  sideEffectToolOwners?: ReadonlyMap<string, string>;
  trustedLocalMediaToolNames?: ReadonlySet<string>;
};
