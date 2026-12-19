import type { AdmittedRunOperatorAuthority } from "../../../agents/admitted-run-context.js";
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
import type { ToolGrant } from "../../../shared/tool-grant.js";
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

export type FollowupRunPayload = ReplyCallbackCustodyBinding & {
  readAdmissionConfig?: () => OpenClawConfig;
  personalBootstrapEligible?: boolean;
  prompt: string;
  sourceTurnId?: string;
  createChannelCronAuthority?: (
    runId: string,
    isCurrentOwner?: () => boolean,
  ) => CronCreatorAuthorityCapability | undefined;
  createPersonalCronEditor?: (
    runId: string,
    authority?: AdmittedRunOperatorAuthority,
  ) => CronCreatorAuthorityCapability | undefined;
  operatorAuthority?: AdmittedRunOperatorAuthority;
  memoryAudienceSenderIsOwner?: boolean;
  providerFailureAudience?: "owner" | "member";
  admissionSessionId?: string;
  transcriptPrompt?: string;
  userTurnTranscriptRecorder?: UserTurnTranscriptRecorder;
  currentInboundEventKind?: InboundEventKind;
  /** Native inbound event timestamp in epoch milliseconds, when the transport provides one. */
  currentInboundEventTimestampMs?: number;
  currentInboundAudio?: boolean;
  channelAdmissionEvidence?: ChannelAdmissionEvidence;
  gatewayLocalUserIngress?: GatewayLocalUserIngress;
  currentInboundContext?: CurrentInboundPromptContext;
  explicitSkillSelections?: ExplicitSkillSelection[];
  abortSignal?: AbortSignal;
  queueAbortSignal?: AbortSignal;
  deliveryCorrelations?: QueuedReplyDeliveryCorrelation[];
  prepareQueuedOriginReply?: GetReplyOptions["prepareQueuedOriginReply"];
  queuedOriginReply?: GetReplyOptions["queuedOriginReply"];
  turnAdoptionLifecycle?: TurnAdoptionLifecycle;
  onQueueDisposition?: (disposition: FollowupQueueDisposition) => void;
  queuedFollowupReplyDisposition?:
    | { kind: "deliver"; deliver: QueuedFollowupReplyDelivery; sendPolicy?: "allow" | "deny" }
    | { kind: "drop"; reason: "source-unavailable" | "completion-retained" };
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
  messageId?: string;
  messageIdChannel?: string | null;
  summaryLine?: string;
  toolsAllow?: ToolGrant;
  disableTools?: boolean;
  disableCollectBatching?: boolean;
  goalContinuation?: GoalContinuation;
  planFollowup?: PlanFollowup;
  strandedReplyRetry?: boolean;
  stalledTurnRecovery?: boolean;
  protectFromQueueOverflow?: boolean;
  enqueuedAt: number;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
  imageOrder?: PromptImageOrderEntry[];
  media?: MediaFact[];
  originatingChannel?: OriginatingChannelType;
  originatingTo?: string;
  originatingChatId?: string;
  originatingAccountId?: string;
  originatingThreadId?: string | number;
  originatingReplyToId?: string;
  originatingReplyToMode?: ReplyToMode;
  originatingReplyThreading?: ReplyThreadingPolicy;
  originatingChatType?: string;
  run: QueuedAgentRunParams & {
    scheduledAutomation?: ScheduledSessionAutomation;
    bootstrapContextMode?: GetReplyOptions["bootstrapContextMode"];
    internalEventExecution?: SessionEventExecution;
    sessionEventOrigin?: { deliver?: false };
    agentId: string;
    agentDir: string;
    runtimePolicySessionKey?: string;
    mediaNormalizationOwner?: "gateway";
    groupId?: string;
    groupChannel?: string;
    groupSpace?: string;
    spawnedBy?: string;
    senderId?: string;
    senderName?: string;
    senderUsername?: string;
    senderE164?: string;
    traceAuthorized?: boolean;
    traceLevelOverride?: TraceLevel;
    sessionFile: string;
    config: OpenClawConfig;
    provider: string;
    model: string;
    requestedRouteResolution?: ModelFallbackRouteResolution;
    hasSessionModelOverride?: boolean;
    modelOverrideSource?: "auto" | "user";
    hasAutoFallbackProvenance?: boolean;
    subagentSpawnLineage?: boolean;
    autoFallbackPrimaryProbe?: AutoFallbackPrimaryProbe;
    thinkingCatalog?: ThinkingCatalogEntry[];
    readonly thinkLevelOverride?: ThinkLevel | "default";
    fastModeOverride?: boolean;
    fastModeAutoOnSecondsOverride?: boolean;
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
    /** Continuation: this run drains the session continuation-delegate queue. */
    drainsContinuationDelegateQueue?: boolean;
    /** Continuation: W3C trace parent carried from the originating turn. */
    traceparent?: string;
  };
};
