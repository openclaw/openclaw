import { readProviderMessageVerdict as readVerdict } from "../../../packages/ai/src/utils/provider-failure.js";
import { formatTransportErrorCopy } from "../../shared/assistant-error-format.js";
import { classifyFailoverSignalCore } from "./classify-core.js";
import {
  classifyRateLimitWindow,
  extractFailoverHttpStatus,
  shouldRetryFailoverSignal,
} from "./retry-evidence.js";
import type { FailoverSignal, ProviderMessageVerdict } from "./signal.js";

export function decideDroppedConnection(
  signal: Pick<FailoverSignal, "status" | "code" | "errorType"> & { message: string },
): ProviderMessageVerdict | undefined {
  const { code, errorType } = signal;
  const status =
    signal.status ?? extractFailoverHttpStatus(signal.message, { includeLabeledStatus: true });
  if (status !== undefined || classifyFailoverSignalCore({ code, errorType })) {
    return undefined;
  }
  const message = [code, errorType, signal.message].filter(Boolean).join(" ");
  const transportCopy = formatTransportErrorCopy(signal.message);
  const classification = classifyFailoverSignalCore({ message });
  if (
    !transportCopy ||
    classification?.kind !== "reason" ||
    classification.reason !== "timeout" ||
    classifyRateLimitWindow(message).kind !== "unknown" ||
    !shouldRetryFailoverSignal({ classification, signal: { message } })
  ) {
    return undefined;
  }
  return Object.freeze({ classification, transportCopy });
}

export function readProviderMessageVerdict(message: {
  errorMessage?: string;
}): ProviderMessageVerdict | undefined {
  // SAFETY: The transport host registers decideDroppedConnection as the only verdict producer.
  return readVerdict(message) as ProviderMessageVerdict | undefined;
}
