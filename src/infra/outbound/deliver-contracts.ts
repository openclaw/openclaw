import type { ExecutionIdentityAdmissionToken } from "../../audit/execution-identity-admission.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import type {
  ChannelMessageSendTextContext,
  OutboundReplyFacts,
  RenderedMessageBatchPlan,
} from "../../channels/message/types.js";
import type {
  ChannelDeliveryCapabilities,
  ChannelOutboundAdapter,
  ChannelOutboundTargetRef,
} from "../../channels/plugins/types.adapters.js";
import type { ReplyToMode } from "../../config/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { CronRunDeliveryReceipt } from "../../cron/store/run-receipt.types.js";
import type { MessagePresentation, ReplyPayloadDeliveryPin } from "../../interactive/payload.js";
import type { OutboundMediaAccess } from "../../media/load-options.js";
import type { BackgroundSessionResultProvenance } from "../../sessions/background-session-result.js";
import type { ChatRef } from "../../sessions/chat-ref.js";
import type {
  DeliveryQueueCompletionRetention,
  DeliveryQueueStateContext,
} from "../delivery-queue-sqlite.js";
import type { QueuedDeliveryOwner } from "./deliver-queue-state.js";
import type {
  OutboundDeliveryQueuePolicy,
  OutboundDeliveryResult,
  OutboundPayloadDeliveryOutcome,
  PlatformSendRoute,
} from "./deliver-types.js";
import type { ConversationDeliveryTarget } from "./delivery-completion.js";
import type { QueuedReplyPayloadSendingHook } from "./delivery-queue-storage.js";
import type { DurableDeliveryCompletion } from "./delivery-queue-types.js";
import type { OutboundDeliveryFormattingOptions } from "./formatting.js";
import type { OutboundIdentity } from "./identity.js";
import type { OutboundMessageSendOverrides } from "./message-plan.js";
import type { MessageSentEvent } from "./message-sent-hook.js";
import type { OutboundSessionRoute } from "./outbound-session.js";
import type { NormalizedOutboundPayload } from "./payloads.js";
import type { PreparedOutboundBatch } from "./prepared-batch.js";
import type { OutboundSendDeps } from "./send-deps.js";
import type { OutboundSessionContext } from "./session-context.js";

type PublicQueuedDeliveryOwner = Omit<QueuedDeliveryOwner, "ack"> & {
  ack(
    options?: Omit<NonNullable<Parameters<QueuedDeliveryOwner["ack"]>[0]>, "confirmedDelivery">,
  ): Promise<void>;
};

type ConversationDeliveryAttemptAuthority = Omit<
  Extract<DurableDeliveryCompletion, { kind: "conversation" }>,
  "kind"
>;

export type { PlatformSendRoute } from "./deliver-types.js";

export type OutboundHandoff = <T>(initiate: () => Promise<T>) => Promise<T>;

export type OutboundDeliveryIntent = {
  id: string;
  channel: string;
  to: string;
  accountId?: string;
  queuePolicy: OutboundDeliveryQueuePolicy;
};

export type DurableFinalDeliveryRequirement = keyof NonNullable<
  ChannelDeliveryCapabilities["durableFinal"]
>;

export type DurableFinalDeliveryRequirements = Partial<
  Record<DurableFinalDeliveryRequirement, boolean>
>;

export type OutboundDurableDeliverySupport =
  | { ok: true; automaticUnknownSendReconciliation: boolean }
  | {
      ok: false;
      reason: "missing_outbound_handler" | "capability_mismatch";
      capability?: DurableFinalDeliveryRequirement;
    };

export type NormalizedPayloadForChannelDelivery = {
  index: number;
  payload: ReplyPayload;
};

export type ChannelHandler = {
  chunker: ChannelOutboundAdapter["chunker"] | null;
  chunkerMode?: "text" | "markdown";
  chunkedTextFormatting?: OutboundDeliveryFormattingOptions;
  textChunkLimit?: number;
  extractMarkdownImages?: boolean;
  preserveMarkdownDetails?: boolean;
  supportsMedia: boolean;
  supportsMediaPayload?: boolean;
  sanitizeText?: (payload: ReplyPayload) => string;
  normalizePayload?: (payload: ReplyPayload) => ReplyPayload | null;
  normalizePayloadBatch?: (
    payloads: NormalizedPayloadForChannelDelivery[],
  ) => NormalizedPayloadForChannelDelivery[];
  sendTextOnlyErrorPayloads?: boolean;
  renderPresentation?: (
    payload: ReplyPayload,
    sourcePresentation?: MessagePresentation,
  ) => Promise<ReplyPayload | null>;
  /** Resolved for the delivery's account when the adapter declares an account-aware resolver. */
  presentationCapabilities?: ChannelOutboundAdapter["presentationCapabilities"];
  pinDeliveredMessage?: (params: {
    target: ChannelOutboundTargetRef;
    messageId: string;
    pin: ReplyPayloadDeliveryPin;
    gatewayClientScopes?: readonly string[];
    assertDirectAdapterHandoff?: () => void;
  }) => Promise<void>;
  afterDeliverPayload?: (params: {
    target: ChannelOutboundTargetRef;
    payload: ReplyPayload;
    results: readonly OutboundDeliveryResult[];
  }) => Promise<void>;
  adoptTargetFromDelivery?: (params: {
    target: ChannelOutboundTargetRef;
    result: OutboundDeliveryResult;
  }) => { threadId: string | number } | null | undefined;
  buildTargetRef: (overrides?: { threadId?: string | number | null }) => ChannelOutboundTargetRef;
  shouldSkipPlainTextSanitization?: (payload: ReplyPayload) => boolean;
  resolveEffectiveTextChunkLimit?: (params: {
    fallbackLimit?: number;
    formatting?: OutboundDeliveryFormattingOptions;
  }) => number | undefined;
  sendPayload?: (
    payload: ReplyPayload,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult>;
  sendFormattedText?: (
    text: string,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult[]>;
  sendFormattedMedia?: (
    caption: string,
    mediaUrl: string,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult>;
  sendText: (
    text: string,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult>;
  sendMedia: (
    caption: string,
    mediaUrl: string,
    overrides?: OutboundMessageSendOverrides,
  ) => Promise<OutboundDeliveryResult>;
};

type OutboundChannelContext = {
  cfg: OpenClawConfig;
  channel: string;
  to: string;
  accountId?: string;
  formatting?: OutboundDeliveryFormattingOptions;
  threadId?: string | number | null;
  identity?: OutboundIdentity;
  deps?: OutboundSendDeps;
  gifPlayback?: boolean;
  forceDocument?: boolean;
  silent?: boolean;
  abortSignal?: AbortSignal;
  mediaAccess?: OutboundMediaAccess;
  gatewayClientScopes?: readonly string[];
  conversationReadOrigin?: "delegated" | "direct-operator";
  /** @internal Opaque durable intent id forwarded to provider reconciliation hooks. */
  deliveryQueueId?: string;
  /** @internal Channel-valid id reserved before a correlated conversation turn is sent. */
  preparedMessageId?: string;
  /** @internal Recheck the concrete post-hook send shape before platform I/O. */
  requiredUnknownSendReconciliation?: boolean;
  /** @internal Revalidate caller authority before direct adapter code can run. */
  onDirectAdapterHandoff?: () => Promise<void>;
  /** @internal Initiates the platform method inside the caller's final authority grant. */
  withDirectAdapterHandoff?: OutboundHandoff;
  /** @internal Synchronously fence authority at the final adapter invocation. */
  assertDirectAdapterHandoff?: () => void;
  /** @internal Refresh durable timing before recipient-visible or finalizing platform I/O. */
  onPlatformSendDispatch?: () => Promise<void>;
  /** @internal Runs after each identified platform result, before further fallible work. */
  onDeliveryResult?: (result: OutboundDeliveryResult) => Promise<void> | void;
};

export type ChannelHandlerParams = OutboundChannelContext & {
  /** Admitted run owner for agent-scoped channel runtime discovery. */
  agentId?: string;
  /** Originating runtime session; never replaced by the delivery policy session. */
  sessionKey?: string;
  /** @internal Host-resolved originating message-action identity. */
  messageActionSource?: ChannelMessageSendTextContext["messageActionSource"];
  replyToId?: string | null;
  replyToMode?: ReplyToMode;
  onPlatformSendStart?: (route: PlatformSendRoute) => Promise<void>;
};

export type DeliverOutboundPayloadsCoreParams = OutboundChannelContext & {
  payloads: ReplyPayload[];
  /** Admitted run correlation copied into the prepared durable batch. */
  runId?: string;
  /** @internal Exact admitted execution provenance copied into durable custody. */
  executionIdentityToken?: ExecutionIdentityAdmissionToken;
  /** @internal Canonical post-policy batch used by queue recovery and physical delivery. */
  preparedBatch?: PreparedOutboundBatch;
  reply?: OutboundReplyFacts;
  replyPayloadSendingHook?: QueuedReplyPayloadSendingHook;
  bestEffort?: boolean;
  onError?: (err: unknown, payload: NormalizedOutboundPayload) => void;
  onPayload?: (payload: NormalizedOutboundPayload) => void;
  /** @internal Reports the effective payload only after an identified platform send. */
  onDeliveredPayload?: (payload: NormalizedOutboundPayload) => void;
  onPayloadDeliveryOutcome?: (outcome: OutboundPayloadDeliveryOutcome) => void;
  /** @internal Reports a settled native payload for post-terminal message_sent observation. */
  onMessageSentEvent?: (event: MessageSentEvent, sourceIndex: number) => void;
  /** @internal Persists ambiguous-send state immediately before platform I/O. */
  onPlatformSendStart?: (route: PlatformSendRoute, sourceIndex?: number) => Promise<void>;
  /** @internal Stable producer id used to make queue creation idempotent across crashes. */
  deliveryIntentId?: string;
  /** @internal Retain the completed receipt for a producer-owned replayable intent. */
  completionRetention?: DeliveryQueueCompletionRetention;
  /** @internal Producer-specific durable recovery attempt budget. */
  maxRetries?: number;
  /** @internal Marks an agent final; ordinary text may be resent once when its send is unconfirmed. */
  retryAmbiguousFinalText?: true;
  /** @internal Retry this producer's pending intent only when no platform send began. */
  reusePendingDeliveryIntent?: boolean;
  /** @internal Serializable owner state finalized after live or recovered delivery. */
  deliveryCompletion?: DurableDeliveryCompletion;
  /** @internal The caller resends proven-not-sent payloads itself, so recovery must not. */
  deliveryRetryOwner?: "caller";
  /** @internal Ephemeral route authority for a recovered attempt; never owns completion. */
  conversationDeliveryAttemptAuthority?: ConversationDeliveryAttemptAuthority;
  /** @internal Revalidates authority once per durable queue execution, before adapter fanout. */
  onDeliveryAttempt?: () => Promise<void>;
  /** @internal Caller preflight explicitly required provider unknown-send reconciliation. */
  requireUnknownSendReconciliation?: boolean;
  /** @internal Attested live message-action turn; never included in queue state. */
  messageActionSource?: ChannelMessageSendTextContext["messageActionSource"];
  /** Session/agent context used for hooks and media local-root scoping. */
  session?: OutboundSessionContext;
  /** Known destination conversation route; `null` when the caller proved there is none. */
  transcriptRoute?: OutboundSessionRoute | null;
  /** @internal Stable delivery identity, independent of provider reconciliation markers. */
  transcriptDeliveryId?: string;
  /** @internal State root captured for this delivery; history never follows a later ambient root. */
  transcriptStateDir?: string;
  /** Pins destination history to the caller's conversation when several share an address. */
  transcriptExpectedGeneration?: { sessionKey?: string };
  /** Background producer recorded on destination history rows. */
  transcriptProvenance?: BackgroundSessionResultProvenance;
  /** Receives warnings when a confirmed send could not be added to history. */
  onTranscriptDiagnostic?: (message: string) => void;
  /** Revalidates the producer before destination history is written. */
  assertTranscriptCurrent?: () => void;
};

/**
 * @deprecated Direct outbound delivery is compatibility/runtime substrate.
 * New message lifecycle code should use `sendDurableMessageBatch` from
 * `src/channels/message/send.ts` or `deliverInboundReplyWithMessageSendContext`
 * from `src/channels/turn/durable-delivery.ts`. Keep direct use only for
 * outbound substrate, recovery, and compatibility paths.
 */
export type DeliverOutboundPayloadsParams = DeliverOutboundPayloadsCoreParams & {
  replyToId?: string | null;
  replyToMode?: ReplyToMode;
  /** @internal Skip write-ahead queue (used by crash-recovery to avoid re-enqueueing). */
  skipQueue?: boolean;
  /** @internal Fence recovery ownership at the same provider boundary as live sends. */
  deliveryProducerClaimId?: string;
  deliveryQueueOwner?: PublicQueuedDeliveryOwner;
  /** @internal Keep the exact live producer claim alive during platform preparation. */
  deliveryProducerLeaseRequired?: boolean;
  /** @internal Recovery already ran provider admission after its pending-row re-read. */
  deferredDeliveryAdmissionPassed?: true;
  /** @internal State directory that owns the existing recovery queue entry. */
  deliveryQueueStateDir?: string;
  /** @internal Let recovery run commit hooks after it has acked the recovered queue entry. */
  deferCommitHooks?: boolean;
  queuePolicy?: OutboundDeliveryQueuePolicy;
  renderedBatchPlan?: RenderedMessageBatchPlan;
  onDeliveryIntent?: (intent: OutboundDeliveryIntent) => void;
};

export type InternalDeliverOutboundPayloadsParams = Omit<
  DeliverOutboundPayloadsParams,
  "deliveryQueueOwner"
> & {
  deliveryQueueOwner?: QueuedDeliveryOwner;
  onDeliveryBatch?: (confirmed: boolean, bookkeepingError?: unknown) => void;
  cronRunReceipt?: CronRunDeliveryReceipt;
  /** Host-captured session generation retained independently by this delivery intent. */
  sessionGeneration?: ChatRef;
  conversationDeliveryTarget?: ConversationDeliveryTarget;
  deliveryQueueStateContext?: DeliveryQueueStateContext;
};
