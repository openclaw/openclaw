import { findErrorProperty, isFailoverError } from "../../agents/failover/error.js";
import type { FailoverReason } from "../../agents/failover/signal.js";
import { getReplyPayloadMetadata } from "../../auto-reply/reply-payload.js";
import type { ReplyPayload } from "../../shared/reply-payload.types.js";
import { resolveCronRunErrorReason } from "../run-error-reason.js";

export function resolveCronReturnedErrorReason(params: {
  payloads?: ReplyPayload[];
  operationCause?: unknown;
  error?: string;
  failedAssistantError?: string;
  provider?: string;
}): FailoverReason | undefined {
  const terminalProviderPayload = [...(params.payloads ?? [])]
    .toReversed()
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
  const failedAssistantReason =
    params.failedAssistantError || providerFailure?.rawError
      ? resolveCronRunErrorReason(
          params.failedAssistantError ?? providerFailure?.rawError,
          params.provider,
        )
      : undefined;
  if (failedAssistantReason === "overloaded" || failedAssistantReason === "rate_limit") {
    return failedAssistantReason;
  }
  if (providerFailure) {
    return undefined;
  }
  const inferredTextReason = params.error
    ? resolveCronRunErrorReason(params.error, params.provider)
    : undefined;
  return inferredTextReason === "overloaded" || inferredTextReason === "rate_limit"
    ? inferredTextReason
    : undefined;
}
