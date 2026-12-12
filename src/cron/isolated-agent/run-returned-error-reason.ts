import { findErrorProperty, isFailoverError } from "../../agents/failover/error.js";
import type { FailoverReason } from "../../agents/failover/signal.js";
import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import type { ReplyPayload } from "../../shared/reply-payload.types.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";

export function resolveCronReturnedErrorReason(params: {
  payloads?: ReplyPayload[];
  operationCause?: unknown;
  error: string;
  provider?: string;
}): FailoverReason | undefined {
  const terminalProviderPayload = [...(params.payloads ?? [])]
    .reverse()
    .find((payload) => getReplyPayloadMetadata(payload)?.terminalProviderError === true);
  const providerFailure = terminalProviderPayload
    ? getReplyPayloadMetadata(terminalProviderPayload)?.providerFailure
    : undefined;
  const operationFailureReason = findErrorProperty(params.operationCause, (candidate) =>
    isFailoverError(candidate) ? candidate.reason : undefined,
  );
  const structuredReason = providerFailure?.reason ?? operationFailureReason;
  if (structuredReason) {
    return structuredReason;
  }
  if (providerFailure) {
    return undefined;
  }
  const inferredTextReason = resolveCronRunErrorReason(params.error, params.provider);
  return inferredTextReason === "overloaded" || inferredTextReason === "rate_limit"
    ? inferredTextReason
    : undefined;
}
