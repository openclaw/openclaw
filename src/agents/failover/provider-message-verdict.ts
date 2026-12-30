import { readProviderMessageVerdict as readVerdict } from "../../../packages/ai/src/utils/provider-failure.js";
import { formatTransportErrorCopy } from "../../shared/assistant-error-format.js";
import { classifyProviderMessage } from "./classify-core.js";
import { shouldRetryFailoverSignal } from "./retry-evidence.js";
import type { FailoverSignal, ProviderMessageVerdict } from "./signal.js";

export function decideProviderMessage(
  signal: FailoverSignal & { message: string },
): ProviderMessageVerdict {
  const classification = classifyProviderMessage(signal);
  const transient = shouldRetryFailoverSignal({ classification, signal });
  const transportCopy = formatTransportErrorCopy(signal.message);
  return Object.freeze({
    ...(transportCopy ? { transportCopy } : {}),
    classification:
      classification?.kind === "reason" && classification.reason === "rate_limit" && !transient
        ? { ...classification, sameModelRetry: false as const }
        : classification,
    transient,
  });
}

export function readProviderMessageVerdict(message: {
  errorMessage?: string;
}): ProviderMessageVerdict | undefined {
  // SAFETY: The transport host registers decideProviderMessage as the only verdict producer.
  return readVerdict(message) as ProviderMessageVerdict | undefined;
}
