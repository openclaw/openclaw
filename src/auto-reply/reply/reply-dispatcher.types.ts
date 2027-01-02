import type {
  ProgressContinuationCapability,
  ProgressContinuationReceipt,
} from "../../channels/progress-continuation.js";
import type { TypingCallbacks } from "../../channels/typing.js";
import type { HumanDelayConfig } from "../../config/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { OutboundPayloadPlan } from "../../infra/outbound/reply-payload-parts.js";
import type { SilentReplyConversationType } from "../../shared/silent-reply-policy.js";
import type { ReplyPayload } from "../types.js";
import type {
  NormalizeReplyOutcome,
  NormalizeReplySkipReason,
} from "./normalize-reply-skip-reason.js";
import type { ResponsePrefixContext } from "./response-prefix-template.js";

export type ReplyDispatchKind = "tool" | "block" | "final";

export type ReplyDispatchOperation =
  | { kind: "raw"; payload: ReplyPayload }
  | { kind: "prepared"; plan: OutboundPayloadPlan };

export type ReplyDispatchSettledCounts = {
  delivered: number;
  deliveredNotVisible: number;
  cancelled: number;
  failedBeforeSend: number;
  failedAfterSend: number;
};

export type ReplyDispatchReceipt = {
  counts: Record<ReplyDispatchKind, ReplyDispatchSettledCounts>;
  anyVisibleDelivered: boolean;
  hasPendingDelivery?: true;
};

export function mapReplyDispatchCounts<T, R>(
  counts: Record<ReplyDispatchKind, T>,
  select: (counts: T) => R,
): Record<ReplyDispatchKind, R> {
  return { tool: select(counts.tool), block: select(counts.block), final: select(counts.final) };
}

export type ReplyFollowupAdmissionBarrierTimeoutPolicy = {
  maxTimeoutMs: number;
  shouldExtend: () => boolean;
};

export type ReplyDispatchRuntimeInfo = {
  kind: ReplyDispatchKind;
  assistantMessageIndex?: number;
  participant?: { agentId: string; name: string };
  /** @internal Claim direct-send custody immediately before recipient-visible platform I/O. */
  onPlatformSendDispatch?: () => Promise<void>;
  /** @internal Return custody after the platform definitely refused the claimed send. */
  onPlatformSendRejected?: () => Promise<void>;
  /** @internal Synchronously fence custody after claiming it and before provider I/O. */
  assertPlatformSendAuthorized?: () => void;
  /** @internal Bind this delivery's host-owned completion to a transformed payload. */
  bindPendingFinalDelivery?: <T extends ReplyPayload>(payload: T) => T;
  /** @internal Hand this waiting reply's live progress draft to the children it waits on. */
  adoptProgressDraft?: ProgressContinuationCapability["adopt"];
  /**
   * @deprecated The 2026.9.8 receipt handoff. The host never offers it, so adapters
   * that check for it keep ordinary waiting-reply delivery. Use `adoptProgressDraft`;
   * removal requires an announced ordinary stable release window.
   */
  adoptProgressContinuation?: (
    this: void,
    receipt: ProgressContinuationReceipt,
  ) => Promise<boolean>;
};

export type ReplyDispatchBeforeDeliver = (
  payload: ReplyPayload,
  info: ReplyDispatchRuntimeInfo,
) => Promise<ReplyPayload | null> | ReplyPayload | null;

export type ReplyDispatchBeforeDeliverOptions = {
  timeoutMs?: number;
};

export type ReplyDispatcherOptions = {
  deliver: (payload: ReplyPayload, info: ReplyDispatchRuntimeInfo) => Promise<unknown>;
  deliverPrepared?: (plan: OutboundPayloadPlan, info: ReplyDispatchRuntimeInfo) => Promise<unknown>;
  pendingFinalDeliveryAdmission?: "deliver";
  silentReplyContext?: {
    cfg?: OpenClawConfig;
    sessionKey?: string;
    surface?: string;
    conversationType?: SilentReplyConversationType;
  };
  responsePrefix?: string;
  transformReplyPayload?: (payload: ReplyPayload) => ReplyPayload | null;
  responsePrefixContext?: ResponsePrefixContext;
  responsePrefixContextProvider?: () => ResponsePrefixContext;
  onHeartbeatStrip?: () => void;
  onIdle?: () => Promise<void> | void;
  onError?: (err: unknown, info: ReplyDispatchRuntimeInfo) => Promise<void> | void;
  propagateRetryableNoSendFailure?: boolean;
  /** The channel tells the person itself when a final answer fails; core sends no failure notice. */
  handlesFinalDeliveryFailure?: true;
  onSkip?: (
    payload: ReplyPayload,
    info: ReplyDispatchRuntimeInfo & { reason: NormalizeReplySkipReason },
  ) => void;
  humanDelay?: HumanDelayConfig;
  beforeDeliver?: ReplyDispatchBeforeDeliver;
  beforeDeliverOptions?: ReplyDispatchBeforeDeliverOptions;
  onBeforeDeliverCancelled?: (
    payload: ReplyPayload,
    info: ReplyDispatchRuntimeInfo,
  ) => Promise<void> | void;
  onDeliverySettled?: (info: ReplyDispatchRuntimeInfo) => void;
  resolveFollowupAdmissionBarrierTimeoutPolicy?: (context: {
    queuedCounts: Readonly<Record<ReplyDispatchKind, number>>;
    humanDelayBudgetMs: number;
  }) => ReplyFollowupAdmissionBarrierTimeoutPolicy | undefined;
};

export type ReplyDispatcherWithTypingOptions = Omit<ReplyDispatcherOptions, "onIdle"> & {
  typingCallbacks?: TypingCallbacks;
  onReplyStart?: () => Promise<void> | void;
  onIdle?: () => Promise<void> | void;
  onSettled?: () => unknown;
  onFreshSettledDelivery?: () => unknown;
  onCleanup?: () => void;
};

export type ReplyDispatcher = {
  /** @internal Preserve the delivery owner's preparation through dispatcher wrappers. */
  prepareReplyPayload?: (
    kind: ReplyDispatchKind,
    payload: ReplyPayload,
  ) => NormalizeReplyOutcome<ReplyPayload>;
  sendToolResult: (payload: ReplyPayload) => boolean;
  sendBlockReply: (payload: ReplyPayload) => boolean;
  sendFinalReply: (payload: ReplyPayload) => boolean;
  sendPreparedReply?: (kind: ReplyDispatchKind, plan: OutboundPayloadPlan) => boolean;
  appendBeforeDeliver?: (
    hook: ReplyDispatchBeforeDeliver,
    options?: ReplyDispatchBeforeDeliverOptions,
  ) => void;
  supportsSettledReceipt?: true;
  waitForIdle: () => Promise<void | ReplyDispatchReceipt>;
  /** @internal Drain payload submission before releasing an owner needed by finalization. */
  waitForDelivery?: () => Promise<void>;
  /** @deprecated Use settled delivery receipts; this retains admission-time counts. */
  getQueuedCounts: () => Record<ReplyDispatchKind, number>;
  /** @deprecated Read cancellation counts from settled delivery receipts. */
  getCancelledCounts?: () => Record<ReplyDispatchKind, number>;
  /** @deprecated Read failure counts from settled delivery receipts. */
  getFailedCounts: () => Record<ReplyDispatchKind, number>;
  markComplete: () => void;
  resolveFollowupAdmissionBarrierTimeoutPolicy?: () =>
    | ReplyFollowupAdmissionBarrierTimeoutPolicy
    | undefined;
};
