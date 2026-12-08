import type { FastMode } from "@openclaw/normalization-core/string-coerce";
import type { AgentRunTerminalOutcome } from "../agents/agent-run-terminal-outcome.js";
/** Public option types for reply generation callbacks, streaming, and delivery policy. */
import type { ExecutionIdentityAdmissionToken } from "../audit/execution-identity-admission.js";
import type { OutboundReplyFacts } from "../channels/message/types.js";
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

/** An accepted visible work session and its canonical Control UI link. */
export type VisibleWorkSession = {
  sessionKey: string;
  url: string;
  label?: string;
  publicRead?: boolean;
};

/** A successful runtime append, independent of optional active-path projection anchors. */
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

/** Prepared transcript boundary; current run and writer authority remain caller-owned. */
export type PreparedReplyTranscriptStart = {
  agentId: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  generation: string | null;
  maxSeq: number | null;
};

/** Run-start notification after the runtime has prepared its transcript boundary. */
export type PreparedAgentRunStart = {
  runId: string;
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
  options?: ReplyDispatchRun;
  transcriptStart: PreparedReplyTranscriptStart | null;
};

export type BlockReplyContext = {
  abortSignal?: AbortSignal;
  timeoutMs?: number;
  /** Source assistant message index from the upstream stream, when available. */
  assistantMessageIndex?: number;
  /** @internal Stable durable outbound intent owned by the producing runtime. */
  deliveryIntentId?: string;
};

/** Typing indicator class for channel-owned UX policy. */
export type TypingPolicy = "auto" | "user_message" | "system_event" | "internal_webchat";

/** Per-turn policy for source-message reply threading. */
export type ReplyThreadingPolicy = {
  /** Override implicit reply-to-current behavior for the current turn. */
  implicitCurrentMessage?: "default" | "allow" | "deny";
};

/** Action sink available for model-proposed follow-up tasks during this turn. */
export type TaskSuggestionDeliveryMode = "gateway";

/** Correlates queued reply ownership transfer with later delivery drains. */
export type QueuedReplyDeliveryCorrelation = {
  /** Source-owned suppression for origin-routed replies that bypass the dispatcher.
   * A collected batch is suppressed only when all participating policies agree. */
  shouldSuppressReply?: (payload: ReplyPayload) => boolean;
  /** Called only after the origin transport confirms visible delivery. */
  onReplyDelivered?: (payload: ReplyPayload) => void;
  /** No settlement means a source retry or a separate source-owned delivery outcome. */
  begin: () =>
    | ((settlement?: {
        visibleReplySent: boolean;
        failed: boolean;
        /** True only for a successfully completed execution, not cancellation. */
        completed?: boolean;
        /** Transport retained delivery without a callback to this source; clear activity UI. */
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
    | { kind: "progress" }
    | { kind: "completed"; stopReason?: string; allowCanvasOnly?: true }
    | {
        kind: "failed";
        error: string;
        /** Host-authored failure copy with its next step; safe to keep in history. */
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
  createSourceRetry?: () => QueuedFollowupReplyDelivery;
};

/**
 * Exclusive: each lifecycle is its own collect-admission identity.
 * Cancel-only: share collect identity via ownerKey (gateway chat.send).
 */
type TurnAdoptionAdmission = "exclusive" | "cancel-only";

/**
 * Canonical turn-ownership lifecycle (adopt / defer / abandon / settle).
 * Single surface for durable ingress, gateway cancel identity, and reply-lane transfer.
 */
export type TurnAdoptionLifecycle = {
  /**
   * Admission isolation mode (closed). Exclusive isolates collect identity per
   * lifecycle; cancel-only shares via ownerKey. Never inferred from onAbandoned.
   * Durable ingress sets exclusive; gateway cancel identity sets cancel-only.
   */
  admission?: TurnAdoptionAdmission;
  /** Transcript branch leaf from which this turn was admitted. */
  originatingLeafEntryId?: string | null;
  onAdopted: () => void | Promise<void>;
  /** Return false to reject followup enqueue. */
  onDeferred?: () => boolean | void;
  /** Pre-adoption liveness while waiting for reply-lane admission or preflight compaction. */
  onDeferredHeartbeat?: () => void;
  /** Requested cadence for pre-adoption heartbeats. */
  deferredHeartbeatIntervalMs?: number;
  /** Deferred turn finished without owning the reply lane. */
  onAbandoned?: () => void | Promise<void>;
  /** Explicit queue-cap loss; unlike abandonment, this is a terminal policy decision. */
  onDropped?: (reason: FollowupQueueDisposition) => void | Promise<void>;
  /** Always fires when the followup ownership cycle ends (admitted or not). Gateway cleanup. */
  onSettled?: () => void | Promise<void>;
  /** Retires cancellation ownership while retaining live identity. */
  onCancellationRetired?: () => void;
  /** Stable cancellation owner for collect-mode batches. */
  ownerKey?: string;
  abortSignal?: AbortSignal;
  /** Ephemeral fact: a direct local operator turn lost fresh cron authority when queued. */
  cronCreatorAuthorityUnavailable?: "queued-local-operator";
};

/** Partial assistant payload emitted during streaming or replacement updates. */
export type PartialReplyPayload = {
  /**
   * Sanitized text, which may be an enumerable memoized getter. Content materializes on first
   * read: direct-delivery consumers pay per partial, while throttled consumers pay per flush.
   */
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

/** Return false until the channel has accepted operator-visible progress. */
type ProgressCallbackResult = boolean | void;

/** Reply generation options shared by auto-reply, webchat, channels, and tests. */
export type GetReplyOptions = {
  /** Process-local quiet history, distinct from this request. Only matched, rendered rows
   * can move to a surviving request in the same group, queue, authority scope and channel buffer. */
  pendingGroupHistory?: {
    owner: symbol;
    key: string;
    limit: number;
    rowCount: number;
    senders: WeakMap<HistoryEntry, readonly string[]>;
    includesSender: (senderIds: readonly string[]) => boolean;
  };
  /** Host-issued capability for the exact findings acknowledged by the current operator. */
  providerReviewAcknowledgment?: import("../sessions/provider-review.js").ProviderReviewAcknowledgment;
  /** Channel-owned participant name encoding for source replies sent through message actions. */
  groupThreadReplyFormatter?: (
    text: string,
    participant: { agentId: string; name: string },
  ) => string;
  /** Override run id for agent events (defaults to random UUID). */
  runId?: string;
  /** Parent run id when this run was spawned by a previous agent turn. */
  parentRunId?: string;
  /** Explicit command lane for the embedded run's turn execution. */
  lane?: string;
  /** Stable provider prompt-cache affinity key; distinct from run id/idempotency. */
  promptCacheKey?: string;
  /** Abort signal for the underlying agent run. */
  abortSignal?: AbortSignal;
  /** Ephemeral channel owner check for a targeted Stop; never serialized as authority. */
  isCommandTargetCurrent?: (SessionSourceCheck | AsyncSessionSourceCheck) & {
    /** This Stop cancelled an active owner of the selected target, not just queued work. */
    onTargetStopped?: () => void;
  };
  /** Optional inbound images (used for webchat attachments). */
  images?: ImageContent[];
  /** Original inline/offloaded attachment order for inbound images. */
  imageOrder?: PromptImageOrderEntry[];
  /** Ordered media facts whose model-facing text projection is already present in the prompt. */
  media?: MediaFact[];
  /** Return "reply-dispatch" synchronously to accept the offered completion ownership. */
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
  /** Reports the terminal agent-run classification to the shared dispatch owner. */
  onAgentRunTerminalOutcome?: (outcome: RecordedAgentRunTerminalOutcome) => void;
  /** Retains source-owned delivery when this turn is queued behind an active run. */
  onQueuedFollowupReplyBatch?: QueuedFollowupReplyDelivery;
  /** Source-owned implicit target for queued answers, never for a host notice. */
  queuedOriginReply?: Extract<OutboundReplyFacts, { source: "implicit" }>;
  /** Apply source-specific reply targeting to a queued final routed back to this channel. */
  prepareQueuedOriginReply?: (payload: ReplyPayload) => ReplyPayload;
  /** Reports terminal queue-cap rejection or eviction when no agent run will report an outcome. */
  onFollowupQueueDisposition?: (disposition: FollowupQueueDisposition) => void;
  /**
   * Reports fresh visible children before their first turn and accepted spawns at settlement.
   * Creation reports include the key even when no public session URL is configured.
   * Awaited before child dispatch; a child may be reported again at settlement.
   */
  onVisibleWorkSessions?: (
    sessions: readonly VisibleWorkSession[],
    creation?: { createdSessionKey: string },
  ) => void | Promise<void>;
  /**
   * Canonical adoption lifecycle (adopted / deferred / abandoned / settled + pre-adoption abort).
   */
  turnAdoptionLifecycle?: TurnAdoptionLifecycle;
  /** Shared lifecycle owner for the current user-turn transcript append. */
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  /** Gateway-owned start-or-steer decision for this turn. */
  messageInjectionDisposition?:
    | "none"
    | "accepted"
    | "rejected"
    | "collaborative-steering-disabled";
  /** Original owner refusal retained through Gateway followup dispatch. */
  messageInjectionRejection?: Extract<ReplyMessageInjectionOutcome, { status: "rejected" }>;
  /** Current user turn is already durable; replay it without appending another copy. */
  suppressNextUserMessagePersistence?: boolean;
  onReplyStart?: () => Promise<void> | void;
  /** Called when the typing controller cleans up (e.g., run ended with NO_REPLY). */
  onTypingCleanup?: () => void;
  onTypingController?: (typing: TypingController) => void;
  /** If false, send only the initial typing signal without periodic keepalive refreshes. */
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
  /** Policy-level typing control for run classes (user/system/internal). */
  typingPolicy?: TypingPolicy;
  /** Force-disable typing indicators for this run (system/internal/cross-channel routes). */
  suppressTyping?: boolean;
  /** One-shot thinking level override for this run; does not persist to the session. */
  thinkingLevelOverride?: string;
  /** One-shot fast-mode override for this run; does not persist to the session. */
  fastModeOverride?: FastMode;
  /** One-shot auto fast-mode cutoff override in seconds; does not persist to the session. */
  fastModeAutoOnSecondsOverride?: number;
  /** Controls bootstrap workspace context injection (default: full). */
  bootstrapContextMode?: "full" | "lightweight";
  /** If true, run the model without OpenClaw tools for this turn. */
  disableTools?: boolean;
  /** Runtime tool allow-list for this turn. Empty means no tools. */
  toolsAllow?: string[];
  /** Trusted installer conversation only; instruction loading still uses the workspace. */
  deferWorkspaceBootstrap?: true;
  /**
   * @deprecated Ignored. The tool-failure warning is delivered whenever a run ends
   * without a reply and cannot be suppressed. Kept only so plugin-sdk callers that
   * still pass it keep compiling; removed in the first stable release after 2026.10.
   */
  suppressToolErrorWarnings?: boolean;
  /**
   * If true, dispatch skips default tool/progress text messages and expects the
   * channel to surface progress via its own streaming/edit UX.
   */
  suppressDefaultToolProgressMessages?: boolean;
  /** Keep automatic progress private for turns whose canonical reply expectation is optional. */
  progressRequiresReply?: boolean;
  /** Suppress standalone tool/progress text even when verbose progress is enabled. */
  suppressToolProgressMessages?: boolean;
  /** Allow channel-owned tool lifecycle feedback while text progress remains hidden. */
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
  /** Registers awaited visibility before dispatch; preferred over the deprecated callback. */
  onVerboseProgressVisibilityAsync?: (isActive: () => Promise<boolean>) => Promise<void> | void;
  /** Preserve source-event callback start order for stateful channel progress renderers. */
  preserveProgressCallbackStartOrder?: boolean;
  onPartialReply?: (
    payload: PartialReplyPayload,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onReasoningStream?: (
    payload: ReasoningStreamPayload,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onReasoningProgress?: (payload: { progressTokens: number }) => Promise<void> | void;
  streamReasoningInNonStreamModes?: boolean;
  /** Called when a thinking/reasoning block ends. */
  onReasoningEnd?: () => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  /** Opens a new preview scope. When supplied, the index also identifies its delivered replies. */
  onAssistantMessageStart?: (
    assistantMessageIndex?: number,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  /** Called synchronously when a block reply is logically emitted, before async
   * delivery drains. Useful for channels that need to rotate preview state at
   * block boundaries without waiting for transport acks. */
  onBlockReplyQueued?: (
    payload: ReplyPayload,
    context?: BlockReplyContext,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  onBlockReply?: (payload: ReplyPayload, context?: BlockReplyContext) => Promise<void> | void;
  /** Receives a block whose producer has already resolved inline directives. */
  onPreparedBlockReply?: (
    plan: OutboundPayloadPlan,
    context?: BlockReplyContext,
  ) => Promise<void> | void;
  onToolResult?: (
    payload: ReplyPayload,
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  /** Called when a tool phase starts/updates, before summary payloads are emitted. */
  onToolStart?: (payload: {
    itemId?: string;
    toolCallId?: string;
    name?: string;
    phase?: string;
    args?: Record<string, unknown>;
    detailMode?: "explain" | "raw";
  }) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  /** Called when a concrete work item starts, updates, or completes. */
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
  /**
   * Called when the utility-model narration of the in-progress turn changes.
   * Providing this callback opts the channel into progress narration; core
   * only generates narration when a utility model resolves (explicit
   * config or the provider-declared default; utilityModel: "" disables).
   * An empty text clears narration; a retained model preamble still wins before
   * the channel falls back to raw tool progress.
   */
  onNarrationUpdate?: (payload: { text: string }) => Promise<void> | void;
  /** Channel-owned final and queued-turn boundaries for the current narrator. */
  onProgressNarratorLifecycle?: (lifecycle: {
    beginTurn: () => void;
    stopTurn: () => void;
  }) => void;
  /** False while utility-model narration has no visible progress draft. */
  isProgressDraftVisible?: () => boolean;
  /**
   * Omit exec/bash command text from narration model input, mirroring the
   * channel's `streaming.progress.commandText: "status"` display policy so
   * narration never receives more command detail than the draft shows.
   */
  narrationHideCommandText?: boolean;
  /** In progress mode, classify Claude pre-tool text; true also renders it as commentary. */
  commentaryProgressEnabled?: boolean;
  /** Bridge typed preambles to a channel-owned progress headline without commentary. */
  progressPreambleEnabled?: boolean;
  /** Deliver durable reasoning payloads to channels that own a separate reasoning lane. */
  reasoningPayloadsEnabled?: boolean;
  /** Deliver durable commentary (💬) payloads to channels that own a separate commentary lane. */
  commentaryPayloadsEnabled?: boolean;
  /** Optional turn-frozen commentary owner; visibility is live by default.
   * With the static opt-in and this callback, core freezes, evaluates once, and snapshots. */
  shouldDeliverCommentaryPayloads?: () => boolean;
  /** Called when the agent emits a structured plan update. */
  onPlanUpdate?: (payload: {
    phase?: string;
    title?: string;
    explanation?: string;
    /** Prepared literal text; unmarked explanations retain authored Markdown. */
    explanationFormat?: "plain";
    steps?: AgentPlanStep[];
    source?: string;
  }) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  /** Called when an approval becomes pending or resolves. */
  onApprovalEvent?: (
    payload: Partial<Omit<AgentApprovalEventData, "phase" | "kind" | "status">> & {
      phase?: string;
      kind?: string;
      status?: string;
    },
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  /** Called when command output streams or completes. */
  onCommandOutput?: (
    payload: Partial<Omit<AgentCommandOutputEventFields, "phase" | "status">> & {
      phase?: string;
      status?: string;
    },
  ) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  /** Called when a patch completes with a file summary. */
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
  /** Called when context auto-compaction starts (allows UX feedback during the pause). */
  onCompactionStart?: () => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  /** Called when context auto-compaction ends; omitted outcome means completed for legacy callers. */
  onCompactionEnd?: (payload?: {
    completed: boolean;
  }) => Promise<ProgressCallbackResult> | ProgressCallbackResult;
  /** Called when the actual model is selected (including after fallback).
   * Use this to get model/provider/thinkLevel for responsePrefix template interpolation. */
  /** Context passed to onModelSelected callback with actual model used. */
  onModelSelected?: (ctx: {
    provider: string;
    model: string;
    thinkLevel: string | undefined;
    agentRuntime?: string;
    cliExecution?: boolean;
  }) => void;
  /**
   * Controls whether normal assistant replies are automatically delivered to
   * the source conversation. `message_tool_only` prefers message-tool visible
   * delivery and keeps normal final text, block output, and preview output
   * private unless dispatch explicitly marks a source reply as deliverable.
   */
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  /** Enables task-suggestion tools only when the initiating surface can action Gateway events. */
  taskSuggestionDeliveryMode?: TaskSuggestionDeliveryMode;
  /** Starts delivery tracking when this turn later drains as a queued followup. */
  queuedDeliveryCorrelations?: QueuedReplyDeliveryCorrelation[];
  /** Called after a queued followup owns the reply lane, before its model run starts. */
  onQueuedFollowupAdmitted?: () => Promise<void> | void;
  /** Called after an admitted queued followup finishes, including failed attempts. */
  onQueuedFollowupSettled?: (outcome?: RecordedAgentRunTerminalOutcome) => Promise<void> | void;
  /** Allow channel-owned progress UI while final/source reply delivery remains message-tool-only. */
  allowProgressCallbacksWhenSourceDeliverySuppressed?: boolean;
  /** Called when a suppressed source reply mode observes visible delivery through another path. */
  onObservedReplyDelivery?: () => Promise<void> | void;
  /** Emit tool result summaries for channel-owned progress UI even when verbose is off. */
  forceToolResultProgress?: boolean;
  disableBlockStreaming?: boolean;
  /** Timeout for block reply delivery (ms). */
  blockReplyTimeoutMs?: number;
  /** If provided, only load these skills for this session (empty = no skills). */
  skillFilter?: string[];
  /** Mutable ref to track if a reply was sent (for Slack "first" threading mode). */
  hasRepliedRef?: { value: boolean };
  /** Override agent timeout in seconds (0 = no timeout). Threads through to resolveAgentTimeoutMs. */
  timeoutOverrideSeconds?: number;
  /** Millisecond run timeout override; takes precedence over seconds (0 = no timeout). */
  timeoutOverrideMs?: number;
};
