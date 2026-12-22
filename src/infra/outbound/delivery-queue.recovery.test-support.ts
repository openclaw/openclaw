import {
  OutboundDeliveryError,
  type OutboundPayloadDeliveryOutcome,
  type OutboundDeliveryResult,
} from "./deliver-types.js";
import type { DeliverFn } from "./delivery-queue-recovery.js";
type PayloadOutcomeSink = Pick<Parameters<DeliverFn>[0], "onPayloadDeliveryOutcome">;
type FailedOutcome = Extract<OutboundPayloadDeliveryOutcome, { status: "failed" }>;
export function payloadFailure(
  error: Error,
  overrides: Partial<FailedOutcome> = {},
): FailedOutcome {
  return {
    index: 0,
    status: "failed",
    error,
    sentBeforeError: false,
    stage: "platform_send",
    ...overrides,
  };
}
export function reportPayloadFailure(
  params: PayloadOutcomeSink,
  error: Error,
  overrides: Partial<FailedOutcome> = {},
) {
  params.onPayloadDeliveryOutcome?.(payloadFailure(error, overrides));
}
export function deliveryFailure(
  message: string,
  error: Error,
  outcomes: OutboundPayloadDeliveryOutcome[] = [payloadFailure(error)],
  results: OutboundDeliveryResult[] = [],
) {
  return new OutboundDeliveryError(message, {
    cause: error,
    payloadOutcomes: outcomes,
    results,
    stage: "platform_send",
  });
}
export function reconciledSent(messageId: string, sentAt = Date.now()) {
  return {
    status: "sent",
    messageId,
    receipt: {
      primaryPlatformMessageId: messageId,
      platformMessageIds: [messageId],
      parts: [{ platformMessageId: messageId, kind: "text", index: 0 }],
      sentAt,
    },
  };
}
