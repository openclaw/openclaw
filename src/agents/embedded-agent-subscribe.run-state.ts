import type { AgentRunTimeoutPhase } from "@openclaw/normalization-core/agent-run-terminal-outcome";
import type { InlineCodeState } from "../../packages/markdown-core/src/code-spans.js";
import type { FenceScanState } from "../../packages/markdown-core/src/fences.js";
import type { ReplyMediaAttachment } from "../auto-reply/reply-payload.js";
import type { ReplyDirectiveParseResult } from "../auto-reply/reply/reply-directives.js";
import type { ReasoningLevel } from "../auto-reply/thinking.js";
import type { AgentItemEventData } from "../infra/agent-activity-events.js";
import type { AssistantHistoryMessage } from "../llm/types.js";
import type { Deferred } from "../shared/deferred.js";
import type { AcceptedSessionSpawn } from "./accepted-session-spawn.js";
import type { LiveEditDiffProgressState } from "./embedded-agent-live-edit-diff.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "./embedded-agent-messaging.types.js";
import type { BlockReplyPayload } from "./embedded-agent-payloads.js";
import { createEmbeddedRunReplayState } from "./embedded-agent-runner/replay-state.js";
import { joinWithRunLivenessDeadline } from "./embedded-agent-runner/run/abortable.js";
import type { EmbeddedRunAttemptResult } from "./embedded-agent-runner/run/types.js";
import type { EmbeddedRunLivenessState } from "./embedded-agent-runner/types.js";
import type { SubscribeEmbeddedAgentSessionParams } from "./embedded-agent-subscribe.types.js";
import {
  createAssistantStreamBlockState,
  createThinkingTagStreamState,
  type createAssistantVisibleStreamText,
} from "./embedded-agent-utils.js";
import { collectAgentInternalEventMedia } from "./internal-events.js";
import type { McpConnectAction } from "./mcp-connect-action.js";
import type { McpAppChannelView } from "./mcp-ui-resource.js";
import type { ReplyDeliveryState } from "./reply-completion.js";
import { ToolActivityPresentation } from "./tool-activity-presentation.js";
import type { ToolErrorSummary } from "./tool-error-summary.js";

export type ToolCallSummary = {
  meta?: string;
  commandBearing: boolean;
  instanceReplaySafe: boolean;
  replaySafe: boolean;
  ownerKey?: string;
};

export type ExecLiveItemMetadata = {
  name: string;
  meta?: string;
  commandBearing?: boolean;
  hideFromChannelProgress: boolean;
};

export type StreamingReplyResolver = (params: {
  evtType: "text_delta" | "text_start" | "text_end";
  next: string;
  previousText: string;
  previousCleaned: string;
  visibleDelta: string;
  appendDelta: string | null;
  parsedStreamDirectives: ReplyDirectiveParseResult | null;
  previousAudioDirectiveCount: number;
  rawDirectiveSource?: string;
  rawDirectiveDelta?: string;
}) => {
  text: string;
  delta: string;
  replace: boolean;
  hasText: boolean;
  replyDirectives: ReplyDirectiveParseResult | null;
  audioDirectiveCount: number;
};

export type CommentaryAppend = { index: number; delta: string };
export type CommentaryStream = (
  parts: readonly { text: string }[],
  index: number,
  append?: CommentaryAppend,
  breaks?: readonly number[],
) => { visible: string; text: string | undefined };

export type StreamBlockState = {
  reasoningDepth: number;
  final: boolean;
  inlineCode?: InlineCodeState;
  fence?: FenceScanState;
  reasoningInlineCode?: InlineCodeState;
  reasoningFence?: FenceScanState;
  reasoningPendingFenceFragment?: string;
  finalInlineCode?: InlineCodeState;
  finalFence?: FenceScanState;
  pendingFenceFragment?: string;
  pendingTagFragment?: string;
};

export type CompletedAssistantAnswer = { assistant: AssistantHistoryMessage; messageIndex: number };

export class EmbeddedAgentSubscribeState {
  assistantTexts: string[] = [];
  answerSegments: Array<{
    textEnd: number;
    messageEnd: number;
    finalMessageStart: number;
    lastAssistant: AssistantHistoryMessage;
    keptAnswer?: CompletedAssistantAnswer;
    sourceReplyDeliveryState?: ReplyDeliveryState;
    approvalDeliveryUnconfirmed?: true;
  }> = [];
  declare inputAnswer?: CompletedAssistantAnswer;
  declare keptAnswer?: CompletedAssistantAnswer;
  toolMetas: Array<
    EmbeddedRunAttemptResult["toolMetas"][number] & {
      parentToolCallId?: string;
      activity?: AgentItemEventData;
    }
  > = [];
  acceptedSessionSpawns: AcceptedSessionSpawn[] = [];
  toolMetaById = new Map<string, ToolCallSummary & { args: unknown; parentToolCallId?: string }>();
  toolSummaryById = new Set<string>();
  toolActivityPresentation = new ToolActivityPresentation();
  declare execLiveUpdateStateById?: Map<
    string,
    { lastEmittedAtMs: number; itemMetadata: ExecLiveItemMetadata }
  >;
  liveEditDiffStateById = new Map<string, LiveEditDiffProgressState>();
  itemActiveIds = new Set<string>();
  itemStartedCount = 0;
  itemCompletedCount = 0;
  assistantTurnCount = 0;
  lastToolError?: ToolErrorSummary = undefined;
  declare latestMcpAppChannelView?: McpAppChannelView;
  declare latestMcpConnectAction?: McpConnectAction;

  blockReplyBreak: "text_end" | "message_end";
  reasoningMode: ReasoningLevel;
  includeReasoning: boolean;
  shouldEmitPartialReplies: boolean;
  streamReasoning: boolean;

  deltaBuffer = "";
  streamBlockText = "";
  streamBlockFinal = false;
  blockReplyScopeStart: { contentIndex: number; itemId?: string; after?: boolean } | undefined =
    undefined;
  blockReplyTextUnsettled = false;
  thinkingTagStream = createThinkingTagStreamState();
  deltaBufferIsCommentary = false;
  declare nextCommentaryAt?: number;
  declare commentaryStreams?: {
    groups: Map<string | undefined, CommentaryStream>;
    raw?: CommentaryStream;
  };
  declare commentaryAppend?: CommentaryAppend | null;
  declare commentaryDelta?: string;
  declare commentaryTextProjection?: ReturnType<typeof createAssistantVisibleStreamText>;
  hasFlushedPartialText = false;
  partialBlockState: StreamBlockState & { inlineCode: InlineCodeState } =
    createAssistantStreamBlockState();
  lastAssistantAudioDirectiveCount = 0;
  assistantStream?: {
    raw: string;
    text: string;
    projection?: {
      kind: "raw" | "delivery" | "final";
      projector: ReturnType<typeof createAssistantVisibleStreamText>;
      resolveReply: StreamingReplyResolver;
      blockProjector?: ReturnType<typeof createAssistantVisibleStreamText>;
      blockSourceLength?: number;
    };
  } = undefined;
  lastStreamedReasoning?: string = undefined;
  lastBlockReplyText?: string = undefined;
  lastDeliveredBlockReplyText?: string = undefined;
  deferBlockReplyDelivery: boolean;
  deferredBlockReplies: BlockReplyPayload[] = [];
  toolExecutionSinceLastBlockReply = false;
  reasoningStreamOpen = false;
  assistantMessageIndex = 0;
  assistantMessageStartIndex = 0;
  commentaryMessageStartIndex = -1;
  declare assistantReplyToId?: string;
  lastAssistantStreamContentIndex?: number = undefined;
  lastAssistantStreamItemId?: string = undefined;
  lastAssistantTextMessageIndex = -1;
  lastAssistantTextContentIndex?: number = undefined;
  lastAssistantTextItemId?: string = undefined;
  lastAssistantTextNormalized?: string = undefined;
  lastAssistantTextTrimmed?: string = undefined;
  assistantTextBaseline = 0;
  suppressBlockChunks = false;
  lastReasoningSent?: string = undefined;

  compactionInFlight = false;
  lastCompactionTokensAfter?: number = undefined;
  pendingCompactionRetry = 0;
  unsubscribed = false;
  replayState: ReturnType<typeof createEmbeddedRunReplayState>;
  livenessState?: EmbeddedRunLivenessState = "working";
  declare terminalStopReason?: string;
  declare yielded?: boolean;
  declare timeoutPhase?: AgentRunTimeoutPhase;
  declare providerStarted?: boolean;
  declare terminalAborted?: boolean;
  hadDeterministicSideEffect?: boolean = false;
  pendingEventChain: Promise<void> | null = null;
  declare approvalDelivery?: {
    prompts: number;
    notices: number;
    settled: Deferred;
    deadlineArmed?: true;
  };
  declare terminalPhase?: "queued" | "deciding";
  declare terminalApprovalWait?: Promise<void> | "expired";
  declare approvalDeliveryClosed?: "attempt" | "abort";
  pendingApprovalAtCutoff = false;
  declare unconfirmedApproval?: "current" | "earlier";
  approvalLifecycleWarningPending = false;

  messagingToolSentTexts: string[] = [];
  currentSourceMessagingToolSentTexts: Array<{ text: string; normalized: string }> = [];
  currentSourceMessagingToolHeldPartial?: string = undefined;
  messagingToolSentTargets: MessagingToolSend[] = [];
  messagingToolSentMediaUrls: string[] = [];
  messagingToolSourceReplyPayloads: MessagingToolSourceReplyPayload[] = [];
  messageToolOnlySourceReplyDelivered = false;
  declare sourceReplyDelivered?: true;
  sourceReplyDeliveryState?: ReplyDeliveryState = "missing";
  successfulCronAdds = 0;
  pendingToolMediaUrls: string[];
  pendingToolMediaAttachments?: ReplyMediaAttachment[];
  pendingToolMediaTrustByUrl: Map<string, boolean>;
  toolAutoDeliveryMediaUrls = new Set<string>();
  pendingToolAudioAsVoice = false;
  pendingToolMediaDeliveryFailed = false;
  hasToolMediaBlockReply = false;
  visibleBlockReplyCount = 0;
  pendingAssistantReplyDirectives?: Pick<
    BlockReplyPayload,
    "audioAsVoice" | "replyToId" | "replyToTag" | "replyToCurrent"
  > & { audioDirectiveStart?: number } = undefined;
  deterministicApprovalPromptPending = false;
  deterministicApprovalPromptSent = false;
  declare lastAssistant?: AssistantHistoryMessage;

  get presentationClosed() {
    return this.unsubscribed || this.approvalDeliveryClosed === "abort";
  }

  interruptApprovalDelivery(scope: "delivery" | "attempt" | "abort" = "attempt") {
    const delivery = this.approvalDelivery;
    this.pendingApprovalAtCutoff ||=
      this.deterministicApprovalPromptPending || (delivery?.prompts ?? 0) > 0;
    if (delivery) {
      this.unconfirmedApproval = "current";
      this.approvalLifecycleWarningPending = true;
    }
    if (scope === "abort" && this.unconfirmedApproval === "current") {
      this.approvalDeliveryClosed = "abort";
    } else if (scope !== "delivery") {
      this.approvalDeliveryClosed ??= "attempt";
    }
    this.approvalDelivery = undefined;
    this.deterministicApprovalPromptPending = false;
    delivery?.settled.resolve();
    return delivery ? (this.pendingEventChain ?? undefined) : undefined;
  }

  boundApprovalWait(runAbortSignal?: AbortSignal) {
    const delivery = this.approvalDelivery;
    if (!delivery || runAbortSignal?.aborted) {
      return;
    }
    const terminal = this.terminalPhase === "queued" ? this.pendingEventChain : null;
    if (terminal ? this.terminalApprovalWait : delivery.deadlineArmed) {
      return;
    }
    const deadline = joinWithRunLivenessDeadline({
      joinWork: () => terminal ?? delivery.settled.promise,
      runAbortSignal,
      onTimeout: () => {
        if (
          terminal ? this.terminalApprovalWait !== deadline : this.approvalDelivery !== delivery
        ) {
          return;
        }
        if (!this.approvalDelivery) {
          this.terminalApprovalWait = undefined;
          return;
        }
        if (this.terminalPhase === "queued") {
          this.terminalApprovalWait = "expired";
        }
        void this.interruptApprovalDelivery("delivery");
      },
    });
    if (terminal) {
      this.terminalApprovalWait = deadline;
    } else {
      delivery.deadlineArmed = true;
    }
  }

  setTerminalLifecycleMeta(meta: {
    replayInvalid?: boolean;
    livenessState?: EmbeddedRunLivenessState;
    stopReason?: string;
    yielded?: boolean;
    timeoutPhase?: AgentRunTimeoutPhase;
    providerStarted?: boolean;
    aborted?: boolean;
  }): void {
    if (meta.replayInvalid !== undefined) {
      this.replayState = { ...this.replayState, replayInvalid: meta.replayInvalid };
    }
    if (meta.livenessState) {
      this.livenessState = meta.livenessState;
    }
    if (meta.stopReason !== undefined) {
      this.terminalStopReason = meta.stopReason;
    }
    if (meta.yielded !== undefined) {
      this.yielded = meta.yielded;
    }
    if (meta.timeoutPhase) {
      this.timeoutPhase = meta.timeoutPhase;
    }
    if (meta.providerStarted !== undefined) {
      this.providerStarted = meta.providerStarted;
    }
    if (meta.aborted !== undefined) {
      this.terminalAborted = meta.aborted;
    }
  }

  constructor(
    params: Pick<
      SubscribeEmbeddedAgentSessionParams,
      | "reasoningMode"
      | "thinkingLevel"
      | "internalEvents"
      | "blockReplyBreak"
      | "onBlockReply"
      | "streamReasoningInNonStreamModes"
      | "onReasoningStream"
      | "onBeforeTerminalDelivery"
      | "deferTerminalDelivery"
      | "initialReplayState"
    >,
  ) {
    const reasoningMode = params.reasoningMode ?? "off";
    const canShowReasoning = params.thinkingLevel !== "off";
    const initialPendingToolMedia = collectAgentInternalEventMedia(params.internalEvents);
    this.blockReplyBreak = params.blockReplyBreak ?? "text_end";
    this.reasoningMode = reasoningMode;
    this.includeReasoning = reasoningMode === "on" && canShowReasoning;
    this.shouldEmitPartialReplies = !(reasoningMode === "on" && !params.onBlockReply);
    this.streamReasoning =
      (params.streamReasoningInNonStreamModes === true
        ? reasoningMode !== "on"
        : reasoningMode === "stream") &&
      canShowReasoning &&
      typeof params.onReasoningStream === "function";
    this.deferBlockReplyDelivery =
      typeof params.onBeforeTerminalDelivery === "function" &&
      params.deferTerminalDelivery !== false;
    this.replayState = createEmbeddedRunReplayState(params.initialReplayState);
    this.pendingToolMediaUrls = initialPendingToolMedia.mediaUrls;
    this.pendingToolMediaAttachments = initialPendingToolMedia.attachments;
    this.pendingToolMediaTrustByUrl = initialPendingToolMedia.trustByUrl;
  }
}
