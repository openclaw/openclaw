import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { formatErrorMessage } from "../../infra/errors.js";
import type { ChannelDeliveryOutcome } from "./delivery-outcome.js";

const CHANNEL_PARTIAL_DELIVERY_ERROR_CODE = "CHANNEL_PARTIAL_DELIVERY";

type ChannelPartialDeliveryEnvelope = {
  cause?: unknown;
  code: typeof CHANNEL_PARTIAL_DELIVERY_ERROR_CODE;
  deliveryResult: ChannelDeliveryOutcome & { visibleReplySent: true };
};

export type ChannelPartialDeliveryError = Error & ChannelPartialDeliveryEnvelope;

export function createChannelPartialDeliveryError(
  cause: unknown,
  deliveryResult: ChannelDeliveryOutcome & { visibleReplySent: true },
): ChannelPartialDeliveryError & { sentBeforeError: true; visibleReplySent: true } {
  return Object.assign(new Error(formatErrorMessage(cause), { cause }), {
    code: "CHANNEL_PARTIAL_DELIVERY" as const,
    deliveryResult,
    sentBeforeError: true as const,
    visibleReplySent: true as const,
  });
}

export function isChannelPartialDeliveryEnvelope(error: unknown): error is {
  code: typeof CHANNEL_PARTIAL_DELIVERY_ERROR_CODE;
  deliveryResult: ChannelDeliveryOutcome;
} {
  return (
    isRecord(error) &&
    error.code === CHANNEL_PARTIAL_DELIVERY_ERROR_CODE &&
    isRecord(error.deliveryResult)
  );
}

export function isChannelPartialDeliveryError(
  error: unknown,
): error is ChannelPartialDeliveryEnvelope {
  return isChannelPartialDeliveryEnvelope(error) && error.deliveryResult.visibleReplySent === true;
}
