import type { AdmittedRunOperatorAuthority } from "../../../agents/admitted-run-context.js";
import type { ChatWorkContext } from "../../../../packages/gateway-protocol/src/chat-work-context.js";
import type { AutoFallbackPrimaryProbe } from "../../../agents/agent-scope.js";
import type { ExecToolRoutingDefaults } from "../../../agents/bash-tools.exec-routing.types.js";
import type { CliSessionBindingFacts } from "../../../agents/cli-runner/session-binding.types.js";
import type { QueuedAgentRunParams } from "../../../agents/command/queued-run-params.types.js";
import type { CurrentInboundPromptContext } from "../../../agents/internal-runtime-context.js";
import type { ModelFallbackRouteResolution } from "../../../agents/model-fallback.types.js";
import type {
  ReplyDeliveryFactsObserver,
  ReplyDeliveryObserver,
} from "../../../agents/reply-completion.js";
import type { InboundEventKind } from "../../../channels/inbound-event/kind.js";
import type { ChannelAdmissionEvidence } from "../../../channels/message-access/admission-evidence.types.js";
import type { PrepareAssistantTranscriptMessage } from "../../../config/sessions/transcript-assistant-delivery.js";
import type { ReplyToMode } from "../../../config/types.base.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { CronCreatorAuthorityRunScope as CronCreatorAuthorityCapability } from "../../../gateway/cron-creator-authority-grant.types.js";
import type { GatewayLocalUserIngress } from "../../../gateway/local-user-ingress.js";
import type { MediaFact } from "../../../media/media-facts.js";
import type { PromptImageOrderEntry } from "../../../media/prompt-image-order.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import type { ExplicitSkillSelection } from "../../../skills/types.js";
import type {
  GetReplyOptions,
  QueuedFollowupReplyDelivery,
  QueuedReplyDeliveryCorrelation,
  ReplyThreadingPolicy,
  TurnAdoptionLifecycle,
} from "../../get-reply-options.types.js";
import type { OriginatingChannelType } from "../../templating.js";
import type {
  ElevatedLevel,
  ThinkLevel,
  ThinkingCatalogEntry,
  TraceLevel,
  VerboseLevel,
} from "../../thinking.shared.js";
import type { GoalContinuation, PlanFollowup } from "../goal-continuation.types.js";
import type { ReplyCallbackCustodyBinding } from "../reply-callback-custody.js";
import type {
  ScheduledSessionAutomation,
  SessionEventExecution,
} from "../session-event-contract.js";

type FollowupQueueDisposition = Parameters<
  NonNullable<GetReplyOptions["onFollowupQueueDisposition"]>
>[0];

export type {
  QueuedFollowupReplyBatch,
  QueuedFollowupReplyDelivery,
} from "../../get-reply-options.types.js";

// Leaf contracts only: get-reply.types.ts imports this module.
export type FollowupRunPayload = ReplyCallbackCustodyBinding & {
  /** Original config owner, read only when this input receives a new execution admission. */
  readAdmissionConfig?: () => OpenClawConfig;
  /** External-turn eligibility; queued execution refreshes the session-selected profile. */
  personalBootstrapEligible?: boolean;
  prompt: string;
  /** Original admitted source; queued execution must not replace it with a backend run ID. */
  sourceTurnId?: string;
  /** Fresh channel ingress only; queued execution supplies its admitted owner check. */
  createChannelCronAuthority?: (
    runId: string,
    isCurrentOwner?: () => boolean,
  ) => CronCreatorAuthorityCapability | undefined;
  /** Fresh personal input only; the queue must retain the matching admitted human. */
  createPersonalCronEditor?: (
    runId: string,
    authority?: AdmittedRunOperatorAuthority,
  ) => CronCreatorAuthorityCapability | undefined;
  /** Original operator capability retained by this turn's queue/run lifecycle. */
  operatorAuthority?: AdmittedRunOperatorAuthority;
  /**
   * Source turn's trusted owner status for memory audience resolution only. System-owned
   * maintenance copies keep `run.senderIsOwner: false`, so they never gain owner tool authority.
   */
  memoryAudienceSenderIsOwner?: boolean;
  /** Presentation only: captured from command admission, never used to authorize a turn. */
  providerFailureAudience?: "owner" | "member";
  /** Latest session to claim without rewriting the queued run before store refresh. */
  admissionSessionId?: string;
  /** User-visible prompt body persisted to transcript; excludes runtime-only prompt context. */
  transcriptPrompt?: string;
  /** Shared lifecycle owner for the current user-turn transcript append. */
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  currentInboundEventKind?: InboundEventKind;
  /** Whether the current inbound message contained audio for inbound-only TTS policy. */
  currentInboundAudio?: boolean;
  /** Host-minted participant evidence; raw channel identities never live on this object. */
  channelAdmissionEvidence?: ChannelAdmissionEvidence;
  /** Frozen original attach evidence; diagnostic only and never restored from durable queue state. */
  gatewayLocalUserIngress?: GatewayLocalUserIngress;
  /** Explicit current-turn context that should be visible for this run but not persisted as user text. */
  currentInboundContext?: CurrentInboundPromptContext;
  /** Explicit skills resolved from the authenticated inbound message. */
  explicitSkillSelections?: ExplicitSkillSelection[];
  /** Abort signal for turns that are canceled by their source-channel admission fence. */
  abortSignal?: AbortSignal;
  /** Queue-owned cancellation fence used when lifecycle cleanup invalidates pending work. */
  queueAbortSignal?: AbortSignal;
  deliveryCorrelations?: QueuedReplyDeliveryCorrelation[];
  prepareQueuedOriginReply?: GetReplyOptions["prepareQueuedOriginReply"];
  queuedOriginReply?: GetReplyOptions["queuedOriginReply"];
  /** Canonical ownership lifecycle for durable ingress / reply-lane transfer. */
  turnAdoptionLifecycle?: TurnAdoptionLifecycle;
  /** Records terminal queue-cap outcomes at the queue owner before lifecycle cleanup. */
  onQueueDisposition?: (disposition: FollowupQueueDisposition) => void;
  /** Keep delivery bound to the source that owned admission, not later runner defaults. */
  queuedFollowupReplyDisposition?:
    | { kind: "deliver"; deliver: QueuedFollowupReplyDelivery; sendPolicy?: "allow" | "deny" }
    | { kind: "drop"; reason: "source-unavailable" | "completion-retained" };
  /** Run-lifecycle observers bound to the source request; the drain's runner may belong to another turn. */
  runObservers?: Pick<
    GetReplyOptions,
    "onAgentRunStart" | "onPreparedAgentRunStart" | "onAgentRunTerminalOutcome" | "onModelSelected"
  > & {
    awaitSessionDiffBaseline?: () => Promise<void>;
    prepareAssistantTranscriptMessage?: PrepareAssistantTranscriptMessage;
    resolveReplyDelivery?: ReplyDeliveryObserver;
    resolveReplyDeliveryFacts?: ReplyDeliveryFactsObserver;
    onDeliberateSilentTerminalReply?: () => void;
  };
  /** Provider message ID, when available (for deduplication). */
  messageId?: string;
  /** Inbound channel that issued messageId, independent of the reply destination. */
  messageIdChannel?: string | null;
  summaryLine?: string;
  /** Turn-owned tool authority captured before queue ownership transfers. */
  toolsAllow?: string[];
  disableTools?: boolean;
  /** Force individual drain; never merge this run into a collect batch. */
  disableCollectBatching?: boolean;
  /** Internal Goal nudge; admission must still observe this exact active Goal. */
  goalContinuation?: GoalContinuation;
  /** Internal follow-up after an answer whose run left a saved plan unfinished. */
  planFollowup?: PlanFollowup;
  /** Internal marker for the one-shot stranded final recovery retry. */
  strandedReplyRetry?: boolean;
  /** This continuation owes last-resort feedback if it also stalls, including claimed input. */
  stalledTurnRecovery?: boolean;
  /** Preserve priority runs when old-item queue overflow eviction runs before drain. */
  protectFromQueueOverflow?: boolean;
  enqueuedAt: number;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  imageOrder?: PromptImageOrderEntry[];
  /** Ordered facts represented by attachment text in this prompt. */
  media?: MediaFact[];
  /**
   * Originating channel for reply routing.
   * When set, replies should be routed back to this provider
   * instead of using the session's lastChannel.
   */
  originatingChannel?: OriginatingChannelType;
  /**
   * Originating destination for reply routing.
   * The chat/channel/user ID where the reply should be sent.
   */
  originatingTo?: string;
  /** Transport-native chat/conversation ID for hook identity context. */
  originatingChatId?: string;
  /** Provider account id (multi-account). */
  originatingAccountId?: string;
  /** Thread id for reply routing (Telegram topic id or Matrix thread event id). */
  originatingThreadId?: string | number;
  /** Provider reply target for transports that model threads as message replies. */
  originatingReplyToId?: string;
  /** Effective reply policy for deciding whether the reply target affects queued delivery. */
  originatingReplyToMode?: ReplyToMode;
  originatingReplyThreading?: ReplyThreadingPolicy;
  /** Chat type for context-aware threading (e.g., DM vs channel). */
  originatingChatType?: string;
  run: QueuedAgentRunParams & {
    /** Captured chat work context for plugin tools; quoted reference data, never authority. */
    workContext?: ChatWorkContext;
    scheduledAutomation?: ScheduledSessionAutomation;
    bootstrapContextMode?: GetReplyOptions["bootstrapContextMode"];
    internalEventExecution?: SessionEventExecution;
    /** Event origin retained after detaching from its occurrence: no channel-turn authority. */
    sessionEventOrigin?: { deliver?: false };
    agentId: string;
    agentDir: string;
    runtimePolicySessionKey?: string;
    /** Prepared source delivery ownership; a lost source must not restore host media reads. */
    mediaNormalizationOwner?: "gateway";
    groupId?: string;
    groupChannel?: string;
    groupSpace?: string;
    /** Parent session provenance used to validate inherited group policy. */
    spawnedBy?: string;
    senderId?: string;
    senderName?: string;
    senderUsername?: string;
    senderE164?: string;
    traceAuthorized?: boolean;
    /** Inline choice stays on this run; omission follows the live session preference. */
    traceLevelOverride?: TraceLevel;
    sessionFile: string;
    config: OpenClawConfig;
    provider: string;
    model: string;
    requestedRouteResolution?: ModelFallbackRouteResolution;
    hasSessionModelOverride?: boolean;
    modelOverrideSource?: "auto" | "user";
    hasAutoFallbackProvenance?: boolean;
    /** Session belongs to a spawn-owned child; applies the subagent fallback ladder. */
    subagentSpawnLineage?: boolean;
    autoFallbackPrimaryProbe?: AutoFallbackPrimaryProbe;
    /** Prepared model metadata reused when fallbacks revalidate the immutable thinking request. */
    thinkingCatalog?: ThinkingCatalogEntry[];
    /** Original turn request; model retargeting changes only the effective thinkLevel. */
    readonly thinkLevelOverride?: ThinkLevel | "default";
    fastModeOverride?: boolean;
    fastModeAutoOnSecondsOverride?: boolean;
    /** Explicit turn choice; absent queued replies follow live session verbosity. */
    verboseLevelOverride?: VerboseLevel;
    elevatedLevel?: ElevatedLevel;
    execOverrides?: ExecToolRoutingDefaults;
    bashElevated?: {
      enabled: boolean;
      allowed: boolean;
      defaultLevel: ElevatedLevel;
    };
    blockReplyBreak: "text_end" | "message_end";
    extraSystemPromptStatic?: string;
    cliSessionBindingFacts?: CliSessionBindingFacts;
    skipProviderRuntimeHints?: boolean;
  };
};
