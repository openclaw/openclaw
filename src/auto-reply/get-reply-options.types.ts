import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { AgentRunTerminalOutcome } from "../agents/agent-run-terminal-outcome.js";
import type { ExecutionIdentityAdmissionToken } from "../audit/execution-identity-admission.js";
import type { OutboundReplyFacts } from "../channels/message/types.js";
import type { ProgressContinuationCapability } from "../channels/progress-continuation.js";
import type { AgentPlanStep } from "../channels/streaming.js";
import type { AgentRunTerminalOutcome as RecordedAgentRunTerminalOutcome } from "../channels/turn/agent-run-terminal-outcome.js";
import type {
  AsyncSessionSourceCheck,
  SessionSourceCheck,
} from "../config/sessions/session-source-authority.js";
import type { TranscriptEntryAnchor } from "../config/sessions/transcript-entry-anchor.js";
import type { AgentCommandOutputEventFields } from "../infra/agent-activity-events.js";
import type { AgentApprovalEventData } from "../infra/agent-events.types.js";
import type { RestartResumeNotice } from "../infra/agent-run-registry.types.js";
import type { OutboundPayloadPlan } from "../infra/outbound/reply-payload-parts.js";
import type { ImageContent } from "../llm/types.js";
import type { MediaFact } from "../media/media-facts.js";
import type { PromptImageOrderEntry } from "../media/prompt-image-order.js";
import type { UserTurnTranscriptRecorder } from "../sessions/user-turn-transcript.types.js";
import type { ReplyPayload } from "./reply-payload.js";
import type { HistoryEntry } from "./reply/history.types.js";
import type { ReplyMessageInjectionOutcome } from "./reply/message-injection-authority.js";
import type { FollowupQueueDisposition } from "./reply/queue-policy.js";
import type { TypingController } from "./reply/typing.js";
import type { SourceReplyDeliveryMode } from "./source-reply-delivery-mode.types.js";

export type { SourceReplyDeliveryMode } from "./source-reply-delivery-mode.types.js";
export type { FollowupQueueDisposition } from "./reply/queue-policy.js";

export type ContinuationTrigger = "work-wake" | "delegate-return" | "subagent-return";

export type VisibleWorkSession = {
  sessionKey: string;
  url: string;
  label?: string;
  publicRead?: boolean;
};

export type ReplyDispatchAssistantTranscript = Pick<
  TranscriptEntryAnchor,
  "agentId" | "sessionId" | "sessionKey" | "storePath"
> & {
  messageId: string;
  anchor?: TranscriptEntryAnchor;
  idempotencyKey: string;
};

export type ReplyDispatchRun = {
  completionSource: "reply-dispatch";
  getResult: () => {
    assistantTranscript?: ReplyDispatchAssistantTranscript;
    terminalOutcome?: AgentRunTerminalOutcome;
  };
};

export type PreparedReplyTranscriptStart = {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  generation: string | null;
  maxSeq: number | null;
};

export type PreparedAgentRunStart = {
  runId: string;
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
  options?: ReplyDispatchRun;
  transcriptStart: PreparedReplyTranscriptStart | null;
};

export type BlockReplyContext = {
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  assistantMessageIndex?: number;
  /** @internal Stable durable outbound intent owned by the producing runtime. */
  deliveryIntentId?: string;
};

export type TypingPolicy = "auto" | "user_message" | "system_event" | "internal_webchat";

export type ReplyThreadingPolicy = {
  implicitCurrentMessage?: "default" | "allow" | "deny";
};

export type TaskSuggestionDeliveryMode = "gateway";

export type QueuedReplyDeliveryCorrelation = {
  shouldSuppressReply?: (payload: ReplyPayload) => boolean;
  onReplyDelivered?: (payload: ReplyPayload) => void;
  begin: () =>
    | ((settlement?: {
        visibleReplySent: boolean;
        failed: boolean;
        completed?: boolean;
        transportPending?: boolean;
      }) => void)
    | void;
};

export type QueuedFollowupReplyBatch = {
  kind: "queued-followup";
  runId: string;
  originatingChannel: string | undefined;
  payloads: ReplyPayload[];
  completion:
    | { kind: "progress"; toolResult?: true }
    | { kind: "completed"; stopReason?: string; allowCanvasOnly?: true }
    | {
        kind: "failed";
        error: string;
        notice?: string;
        stopReason?: string;
        errorKind?: "timeout";
      }
    | { kind: "aborted"; stopReason?: string };
};

export type QueuedFollowupReplyDelivery = ((
  batch: QueuedFollowupReplyBatch,
) => Promise<void> | void) & {
  ownsCompletion?: (originatingChannel: string | undefined) => boolean;
  onYielded?: (runId: string) => void;
  createSourceRetry?: () => QueuedFollowupReplyDelivery;
};

type TurnAdoptionAdmission = "exclusive" | "cancel-only";

export type TurnAdoptionLifecycle = {
  admission?: TurnAdoptionAdmission;
  queuedMessage?: {
    original: string;
    read: (signal: AbortSignal) => Promise<string | undefined>;
  };
  originatingLeafEntryId?: string | null;
  onAdopted: () => void | Promise<void>;
  onDeferred?: () => boolean | void;
  onDeferredHeartbeat?: () => void;
  deferredHeartbeatIntervalMs?: number;
  onAbandoned?: () => void | Promise<void>;
  onDropped?: (reason: FollowupQueueDisposition) => void | Promise<void>;
  onSettled?: () => void | Promise<void>;
  onCancellationRetired?: () => void;
  ownerKey?: string;
  abortSignal?: AbortSignal;
  cronCreatorAuthorityUnavailable?: "queued-local-operator";
};

export type PartialReplyPayload = {
  text?: ReplyPayload["text"];
  mediaUrls?: ReplyPayload["mediaUrls"];
  delta?: string;
  replace?: true;
};

export type ReasoningStreamPayload = Pick<
  ReplyPayload,
  "text" | "mediaUrls" | "isReasoning" | "isReasoningSnapshot"
> & {
  requiresReasoningProgressOptIn?: boolean;
};

type ProgressCallbackResult = boolean | void;

type GroupHistoryPart = Pick<HistoryEntry, "body" | "structuredContext" | "timestamp"> & {
  id?: string;
  forwarded?: true;
  omission?: "marked" | "hidden";
};

export type GroupHistorySnapshot = {
  entries: readonly {
    senderIds: readonly string[];
    sender: string;
    timestamp?: number;
    mediaType?: string;
    parts: GroupHistoryPart[];
  }[];
  truncated?: true;
  replyTarget?: { messageId: string; senderIds: readonly string[]; body: string | null };
};

export type GetReplyOptions = {
  pendingGroupHistory?: {
    owner: symbol;
    key: string;
    limit: number;
    rowCount: number;
    replyTarget?: {
      entry: HistoryEntry;
      retainedEntry?: HistoryEntry;
      snapshot?: () => GroupHistorySnapshot["replyTarget"];
      readNewerCaption: () => { body: string; historyWithoutCaption: string } | undefined;
    };
    retainQueuedRows?: (
      pending: () => readonly HistoryEntry[],
      until: AbortSignal,
      onEdit?: () => void | Promise<void>,
    ) => (entry: HistoryEntry) => string;
    senders: WeakMap<HistoryEntry, readonly string[]>;
    includesSender: (senderIds: readonly string[]) => boolean;
    capture?: (snapshot: GroupHistorySnapshot) => Promise<void>;
    parts?: (entry: HistoryEntry) => readonly GroupHistoryPart[] | undefined;
    truncated?: boolean;
  };
  providerReviewAcknowledgment?: import("../sessions/provider-review.js").ProviderReviewAcknowledgment;
  groupThreadReplyFormatter?: (
    text: string,
    participant: { agentId: string; name: string },
  ) => string;
  runId?: string;
  /** Parent run id when this run was spawned by a previous agent turn. */
  parentRunId?: string;
  /** Explicit command lane for the embedded run's turn execution. */
  lane?: string;
  promptCacheKey?: string;
  abortSignal?: AbortSignal;
  isCommandTargetCurrent?: (SessionSourceCheck | AsyncSessionSourceCheck) & {
    onTargetStopped?: () => void;
  };
  images?: ImageContent[];
  imageOrder?: PromptImageOrderEntry[];
  media?: MediaFact[];
  onPreparedAgentRunStart?: (start: PreparedAgentRunStart) => unknown;
  onRestartResumeSaved?: RestartResumeNotice;
  /**
   * @deprecated Use onPreparedAgentRunStart with a prepared transcript boundary. Supported through 2026-12-31. Removal in the first January 2027 stable release.
   * Notifies when an agent run starts. Return "reply-dispatch" synchronously to accept
   * completion ownership offered in options; all other legacy callback results are ignored.
   */
  onAgentRunStart?: (
    runId: string,
    executionIdentityToken?: ExecutionIdentityAdmissionToken,
    options?: ReplyDispatchRun,
    transcriptStart?: PreparedReplyTranscriptStart | null,
  ) => unknown;
  onAgentRunTerminalOutcome?: (outcome: RecordedAgentRunTerminalOutcome) => void;
  onQueuedFollowupReplyBatch?: QueuedFollowupReplyDelivery;
  queuedOriginReply?: Extract<OutboundReplyFacts, { source: "implicit" }>;
  prepareQueuedOriginReply?: (payload: ReplyPayload) => ReplyPayload;
  onFollowupQueueDisposition?: (disposition: FollowupQueueDisposition) => void;
  onVisibleWorkSessions?: (
    sessions: readonly VisibleWorkSession[],
    creation?: { createdSessionKey: string },
  ) => void | Promise<void>;
  turnAdoptionLifecycle?: TurnAdoptionLifecycle;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  messageInjectionDisposition?:
    | "none"
    | "accepted"
    | "rejected"
    | "collaborative-steering-disabled";
  messageInjectionRejection?: Extract<ReplyMessageInjectionOutcome, { status: "rejected" }>;
  suppressNextUserMessagePersistence?: boolean;
  onReplyStart?: () => Promise<void> | void;
  onTypingCleanup?: () => void;
  onTypingController?: (typing: TypingController) => void;
  typingKeepalive?: boolean;
  /**
   * Structured trigger identifying why this turn exists.
   * Used for wake classification instead of inferring from system-event queue text.
   * - "work-wake": CONTINUE_WORK timer fired (mid-chain self-continuation step)
   * - "delegate-return": an in-chain continuation-chain delegate hop
   *   (`[continuation:chain-hop:N]`) returned (mid-chain step; preserves the chain budget)
   * - "subagent-return": an ordinary inter-session subagent completed (external
   *   turn-entry, NOT part of an active continuation chain; resets the chain budget)
   */
  continuationTrigger?: ContinuationTrigger;
  typingPolicy?: TypingPolicy;
  suppressTyping?: boolean;
  thinkingLevelOverride?: string;
  fastModeOverride?: FastMode;
  fastModeAutoOnSecondsOverride?: number;
  bootstrapContextMode?: "full" | "lightweight";
  disableTools?: boolean;
  toolsAllow?: string[];
  deferWorkspaceBootstrap?: true;
  /**
   * @deprecated Ignored. The tool-failure warning is delivered whenever a run ends
   * without a reply and cannot be suppressed. Kept only so plugin-sdk callers that
   * still pass it keep compiling; removed in the first stable release after 2026.10.
   */
  suppressToolErrorWarnings?: boolean;
  suppressDefaultToolProgressMessages?: boolean;
  progressRequiresReply?: boolean;
  suppressToolProgressMessages?: boolean;
  allowToolLifecycleWhenProgressHidden?: boolean;
  /**
   * Called before dispatch with a live getter for whether verbose standalone
   * progress messages are active for this run. Channels that render tool or
   * commentary progress inside an ephemeral streaming draft should yield those
   * draft lines while the getter returns true, so progress is not rendered in
   * both lanes at once.
   * @deprecated Use onVerboseProgressVisibilityAsync. Supported through 2026-12-31. Removal in the first January 2027 stable release.
   */
  onVerboseProgressVisibility?: (isActive: () => boolean) => void;
  onVerboseProgressVisibilityAsync?: (isActive: () => Promise<boolean>) => Promise<void> | void;
  preserveProgressCallbackStartOrder?: boolean;
  onPartialReply?: (
    payload: PartialReplyPayload,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onReasoningStream?: (
    payload: ReasoningStreamPayload,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onReasoningProgress?: (payload: { progressTokens: number }) => Promise<void> | void;
  streamReasoningInNonStreamModes?: boolean;
  onReasoningEnd?: () => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onAssistantMessageStart?: (
    assistantMessageIndex?: number,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onBlockReplyQueued?: (
    payload: ReplyPayload,
    context?: BlockReplyContext,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onBlockReply?: (payload: ReplyPayload, context?: BlockReplyContext) => Promise<void> | void;
  onPreparedBlockReply?: (
    plan: OutboundPayloadPlan,
    context?: BlockReplyContext,
  ) => Promise<void> | void;
  onToolResult?: (
    payload: ReplyPayload,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onToolStart?: (payload: {
    itemId?: string;
    toolCallId?: string;
    name?: string;
    phase?: string;
    args?: Record<string, unknown>;
    detailMode?: "explain" | "raw";
  }) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onItemEvent?: (payload: {
    itemId?: string;
    toolCallId?: string;
    kind?: string;
    title?: string;
    name?: string;
    phase?: string;
    status?: string;
    summary?: string;
    progressText?: string;
    meta?: string;
    commandBearing?: boolean;
    approvalId?: string;
    approvalSlug?: string;
    suppressDurableProgress?: true;
    hideFromChannelProgress?: boolean;
    suppressChannelProgress?: boolean;
  }) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onNarrationUpdate?: (payload: { text: string }) => Promise<void> | void;
  onProgressNarratorLifecycle?: (lifecycle: {
    beginTurn: () => void;
    stopTurn: () => void;
  }) => void;
  isProgressDraftVisible?: () => boolean;
  narrationHideCommandText?: boolean;
  commentaryProgressEnabled?: boolean;
  progressPreambleEnabled?: boolean;
  reasoningPayloadsEnabled?: boolean;
  commentaryPayloadsEnabled?: boolean;
  shouldDeliverCommentaryPayloads?: () => boolean;
  onPlanUpdate?: (payload: {
    phase?: string;
    title?: string;
    explanation?: string;
    explanationFormat?: "plain";
    steps?: AgentPlanStep[];
    source?: string;
  }) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onApprovalEvent?: (
    payload: Partial<Omit<AgentApprovalEventData, "phase" | "kind" | "status">> & {
      phase?: string;
      kind?: string;
      status?: string;
    },
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onCommandOutput?: (
    payload: Partial<Omit<AgentCommandOutputEventFields, "phase" | "status">> & {
      phase?: string;
      status?: string;
    },
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onPatchSummary?: (payload: {
    itemId?: string;
    phase?: string;
    title?: string;
    toolCallId?: string;
    name?: string;
    added?: string[];
    modified?: string[];
    deleted?: string[];
    summary?: string;
  }) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onCompactionStart?: () => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onCompactionEnd?: (payload?: {
    completed: boolean;
  }) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onModelSelected?: (ctx: {
    provider: string;
    model: string;
    thinkLevel: string | undefined;
    agentRuntime?: string;
    cliExecution?: boolean;
  }) => void;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  taskSuggestionDeliveryMode?: TaskSuggestionDeliveryMode;
  queuedDeliveryCorrelations?: QueuedReplyDeliveryCorrelation[];
  onReplyPending?: () => void;
  onQueuedFollowupAdmitted?: () => Promise<void> | void;
  onQueuedFollowupSettled?: (
    outcome?: RecordedAgentRunTerminalOutcome,
    delivered?: boolean,
  ) => Promise<void> | void;
  adoptQueuedFollowupProgressDraft?: (
    payload: ReplyPayload,
    adopt: ProgressContinuationCapability["adopt"],
  ) => Promise<boolean> | boolean;
  allowProgressCallbacksWhenSourceDeliverySuppressed?: boolean;
  onObservedReplyDelivery?: () => Promise<void> | void;
  forceToolResultProgress?: boolean;
  disableBlockStreaming?: boolean;
  blockReplyTimeoutMs?: number;
  skillFilter?: string[];
  hasRepliedRef?: { value: boolean };
  timeoutOverrideSeconds?: number;
  timeoutOverrideMs?: number;
};
