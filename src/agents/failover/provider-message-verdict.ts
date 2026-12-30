import { readProviderMessageVerdict as readVerdict } from "../../../packages/ai/src/utils/provider-failure.js";
import { isTransientNetworkError } from "../../infra/retryable-network-errors.js";
import {
  formatTransportErrorCopy,
  isKnownTransportErrorCode,
} from "../../shared/assistant-error-format.js";
import { classifyFailoverSignalCore } from "./classify-core.js";
import {
  classifyRateLimitWindow,
  extractFailoverHttpStatus,
  shouldRetryFailoverSignal,
} from "./retry-evidence.js";
import type { FailoverSignal, ProviderMessageVerdict } from "./signal.js";

const EMBEDDED_HTTP_STATUS_RE =
  /(?:\b(?:http(?:\/\d(?:\.\d)?)?|status|code|error)\W{0,3}|\()[1-5]\d\d\b/i;

function classifyTimeout(signal: FailoverSignal) {
  const classification = classifyFailoverSignalCore(signal);
  return classification?.kind === "reason" && classification.reason === "timeout"
    ? classification
    : undefined;
}

export function decideDroppedConnection(signal: {
  message: string;
  codes: readonly string[];
}): ProviderMessageVerdict | undefined {
  const { message, codes } = signal;
  const transportCopy = formatTransportErrorCopy([message, ...codes].join(" "));
  const classification = classifyTimeout({ message, code: codes[0] });
  if (
    !transportCopy ||
    !classification ||
    !codes.every((code) => isKnownTransportErrorCode(code) && classifyTimeout({ code })) ||
    extractFailoverHttpStatus(message, { includeLabeledStatus: true }) !== undefined ||
    EMBEDDED_HTTP_STATUS_RE.test(message) ||
    classifyRateLimitWindow(message).kind !== "unknown" ||
    !(
      isTransientNetworkError({ message }) ||
      shouldRetryFailoverSignal({ classification, signal: { message, code: codes[0] } })
    )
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
