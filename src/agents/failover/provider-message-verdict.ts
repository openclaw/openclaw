import { readProviderMessageVerdict as readVerdict } from "../../../packages/ai/src/utils/provider-failure.js";
import { formatTransportErrorCopy } from "../../shared/assistant-error-format.js";
import { classifyProviderMessage } from "./classify-core.js";
import {
  hasLongWindowRateLimitEvidence,
  resolveRetryAfterMs,
  shouldRetryFailoverSignal,
} from "./retry-evidence.js";
import type { FailoverSignal, ProviderMessageVerdict } from "./signal.js";

export function decideProviderMessage(
  signal: FailoverSignal & { message: string },
): ProviderMessageVerdict {
  const classification = classifyProviderMessage(signal);
  const transportCopy = formatTransportErrorCopy(signal.message);
  const retryAfterMs = resolveRetryAfterMs(signal.message);
  return Object.freeze({
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(transportCopy ? { transportCopy } : {}),
    classification:
      classification?.kind === "reason" &&
      classification.reason === "rate_limit" &&
      hasLongWindowRateLimitEvidence(signal.message)
        ? { ...classification, sameModelRetry: false as const }
        : classification,
    transient: shouldRetryFailoverSignal({ classification, signal }),
  });
}

export function readProviderMessageVerdict(message: {
  errorMessage?: string;
}): ProviderMessageVerdict | undefined {
  // SAFETY: The transport host registers decideProviderMessage as the only verdict producer.
  return readVerdict(message) as ProviderMessageVerdict | undefined;
}
