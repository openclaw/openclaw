// Delivery result types define the normalized channel send contract plus
// partial-failure metadata for multi-payload outbound sends.
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import type {
  AuditMessageDeliveryKind,
  AuditMessageFailureStage,
  AuditOutboundMessageSuppressedReasonCode,
} from "../../audit/audit-event-types.js";
import type { MessageReceipt, MessageReceiptSourceResult } from "../../channels/message/types.js";
import type { ChannelId } from "../../channels/plugins/channel-id.types.js";
import type { DeliveryPlacementEvidence } from "./delivery-placement-evidence.types.js";

export type OutboundDeliveryQueuePolicy = "required" | "best_effort";

export type OutboundDeliveryBatch = {
  results: readonly OutboundDeliveryResult[];
  payloadCount: number;
  payloadOutcomes: readonly OutboundPayloadDeliveryOutcome[];
};

export type PlatformSendRoute = {
  replyToId?: string | null;
  threadId?: string | number | null;
};

/** Channel send result or explicit non-outcome normalized for delivery accounting. */
export type OutboundDeliveryResult = {
  outcome?: MessageReceiptSourceResult["outcome"];
  channel: ChannelId;
  messageId: string;
  target?: NonNullable<MessageReceiptSourceResult["target"]>;
  timestamp?: number;
  toJid?: string;
  pollId?: string;
  receipt?: MessageReceipt;
  // Channel docking: stash channel-specific fields here to avoid core type churn.
  meta?: Record<string, unknown>;
};

export type OutboundAuditTerminal =
  | {
      outcome: "sent";
      results: readonly OutboundDeliveryResult[];
      deliveryKind?: AuditMessageDeliveryKind;
    }
  | {
      outcome: "suppressed";
      reasonCode: AuditOutboundMessageSuppressedReasonCode;
      results?: readonly OutboundDeliveryResult[];
    }
  | {
      outcome: "failed";
      failureStage: AuditMessageFailureStage;
      results?: readonly OutboundDeliveryResult[];
      sentBeforeError?: boolean;
      deliveryKind?: AuditMessageDeliveryKind;
    }
  | {
      outcome: "unknown";
      failureStage: AuditMessageFailureStage;
      results?: readonly OutboundDeliveryResult[];
      sentBeforeError?: boolean;
    };

export type IndexedOutboundAuditTerminal = {
  payloadIndex: number;
  terminal: OutboundAuditTerminal;
};

/** Count platform sends without double-counting equivalent receipt representations. */
export function countPhysicalOutboundSends(results: readonly OutboundDeliveryResult[]): number {
  return results.reduce((count, result) => {
    if (result.outcome === "not_sent") {
      return count;
    }
    const receipt = result.receipt;
    // Parts and platform ids describe the same sends. Prefer parts so aggregate
    // receipts preserve multiplicity without counting both representations.
    const receiptCount = receipt ? receipt.parts.length || receipt.platformMessageIds.length : 0;
    return count + Math.max(1, receiptCount);
  }, 0);
}

/** Reason a payload was intentionally not sent after normalization or hooks. */
export type OutboundPayloadDeliverySuppressionReason =
  | "cancelled_by_message_sending_hook"
  | "cancelled_by_reply_payload_sending_hook"
  | "empty_after_message_sending_hook"
  | "empty_after_reply_payload_sending_hook"
  | "no_visible_payload"
  | "adapter_returned_no_send"
  | "adapter_returned_no_identity";

/** Delivery phase where a failure occurred. */
export type OutboundDeliveryFailureStage = AuditMessageFailureStage;
export type OutboundPayloadDeliveryKind = AuditMessageDeliveryKind;

const PLATFORM_MESSAGE_NOT_DISPATCHED_ERROR_CODE = "OPENCLAW_PLATFORM_MESSAGE_NOT_DISPATCHED";

/**
 * Provider assertion that no recipient-visible send began. Set retryable=false
 * for permanent payload/policy rejection; never use after an ambiguous send.
 */
export class PlatformMessageNotDispatchedError extends Error {
  readonly code = PLATFORM_MESSAGE_NOT_DISPATCHED_ERROR_CODE;
  readonly retryable: boolean;

  constructor(message: string, options: { cause: unknown; retryable?: boolean }) {
    const retryable = options.retryable !== false;
    super(retryable ? message : message.trim() || "Platform rejected the message before dispatch", {
      cause: options.cause,
    });
    this.name = "PlatformMessageNotDispatchedError";
    this.retryable = retryable;
  }
}

export function isPlatformMessageNotDispatchedError(
  error: unknown,
): error is PlatformMessageNotDispatchedError {
  return error instanceof PlatformMessageNotDispatchedError;
}

export function isPlatformMessageRejectedError(
  error: unknown,
): error is PlatformMessageNotDispatchedError & { readonly retryable: false } {
  return error instanceof PlatformMessageNotDispatchedError && !error.retryable;
}

/** Per-payload delivery status emitted to callers and channel send summaries. */
export type OutboundPayloadDeliveryOutcome =
  | {
      index: number;
      status: "sent";
      results: OutboundDeliveryResult[];
      /** Identified progress exists, but at least one physical result was discarded. */
      incompleteReason?: "adapter_returned_no_send" | "adapter_returned_no_identity";
      /** Immutable union of reported placement before progress reconciliation/callback mutation. */
      reportedPlacement?: DeliveryPlacementEvidence;
      /** Effective post-hook, post-render payload kind. */
      deliveryKind?: OutboundPayloadDeliveryKind;
    }
  | {
      index: number;
      status: "suppressed";
      reason: OutboundPayloadDeliverySuppressionReason;
      hookEffect?: {
        cancelReason?: string;
        metadata?: Record<string, unknown>;
      };
    }
  | {
      index: number;
      status: "failed";
      error: unknown;
      sentBeforeError: boolean;
      stage: OutboundDeliveryFailureStage;
      /** Identified platform sends from this payload before its terminal failure. */
      results?: OutboundDeliveryResult[];
      /** Effective post-hook, post-render payload kind when platform delivery began. */
      deliveryKind?: OutboundPayloadDeliveryKind;
    };

export function hasMissingDeliveryIdentity(outcome: OutboundPayloadDeliveryOutcome): boolean {
  return (
    (outcome.status === "suppressed" && outcome.reason === "adapter_returned_no_identity") ||
    (outcome.status === "sent" && outcome.incompleteReason === "adapter_returned_no_identity")
  );
}

/** Every reported payload intentionally omitted delivery; missing evidence stays unknown. */
export function areOutboundPayloadsIntentionallySuppressed(
  outcomes: readonly OutboundPayloadDeliveryOutcome[],
): boolean {
  return (
    outcomes.length > 0 &&
    outcomes.every(
      (outcome) =>
        outcome.status === "suppressed" && outcome.reason !== "adapter_returned_no_identity",
    )
  );
}

/** Error carrying partial delivery results when an outbound send fails mid-batch. */
export class OutboundDeliveryError extends Error {
  readonly results: OutboundDeliveryResult[];
  readonly payloadOutcomes: OutboundPayloadDeliveryOutcome[];
  readonly sentBeforeError: boolean;
  readonly stage: OutboundDeliveryFailureStage;
  queueCustody?: "held" | "released";

  constructor(
    message: string,
    options: {
      cause: unknown;
      results?: readonly OutboundDeliveryResult[];
      payloadOutcomes?: readonly OutboundPayloadDeliveryOutcome[];
      /** Durable evidence from an earlier attempt of the same intent. */
      sentBeforeError?: boolean;
      stage?: OutboundDeliveryFailureStage;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "OutboundDeliveryError";
    this.results = [...(options.results ?? [])];
    this.payloadOutcomes = [...(options.payloadOutcomes ?? [])];
    this.sentBeforeError =
      options.sentBeforeError === true ||
      this.results.length > 0 ||
      this.payloadOutcomes.some((outcome) =>
        outcome.status === "failed"
          ? outcome.sentBeforeError
          : outcome.status === "suppressed" && outcome.reason === "adapter_returned_no_identity",
      );
    this.stage = options.stage ?? "unknown";
  }
}

/** The transport may have accepted this attachment before reporting failure. */
export class OutboundAttachmentSendError extends Error {
  constructor(
    readonly failedAttachment: string,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "OutboundAttachmentSendError";
  }
}

export function attachmentFailureDetails(error: unknown) {
  const failure = collectNestedErrorCandidates(error).find(
    (candidate): candidate is OutboundAttachmentSendError =>
      candidate instanceof OutboundAttachmentSendError,
  );
  return failure
    ? { failedAttachment: failure.failedAttachment, deliveryCertainty: "unknown" as const }
    : {};
}

/** Internal control flow for lifecycle closure before recipient-visible dispatch. */
export class OutboundDeliveryAdmissionClosedError extends Error {}

export const isOutboundDeliveryAdmissionClosedError = (error: unknown): boolean =>
  error instanceof OutboundDeliveryAdmissionClosedError ||
  (error instanceof OutboundDeliveryError &&
    error.cause instanceof OutboundDeliveryAdmissionClosedError);

/** Narrows unknown failures to outbound delivery errors with partial-send metadata. */
export function isOutboundDeliveryError(error: unknown): error is OutboundDeliveryError {
  return error instanceof OutboundDeliveryError;
}
