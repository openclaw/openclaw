import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import {
  extractErrorHttpStatus,
  formatTransportErrorCopy,
} from "../../shared/assistant-error-format.js";
import { describeFailoverError, isFailoverError, type FailoverError } from "../failover-error.js";
import { AgentHarnessModelRequestPolicyError } from "../harness/errors.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import {
  renderAssistantRequestFailureCopy,
  renderAssistantFormatFailureCopy,
} from "./assistant-request-failure-copy.js";
import { classifyFailoverReason } from "./classify.js";
import { classifyProviderRequestFacets } from "./request-error-facets.js";
import { resolveRetryAfterMs } from "./retry-evidence.js";
import { renderRateLimitResetCopy, resolveProviderRequestFailureCopy } from "./user-copy.js";

export function findRequestedFallbackAttempt(failover: FailoverError | undefined) {
  const requested = failover?.requested;
  if (!requested) {
    return undefined;
  }
  return failover.attempts?.findLast((attempt) => {
    const planned = attempt.plannedModel ?? attempt;
    return planned.provider === requested.provider && planned.model === requested.model;
  });
}

export function resolveReplyFailoverFacts(
  error: unknown,
  message: string,
  config?: OpenClawConfig,
) {
  // A fallback summary carries the last leg's facts. The card describes the route the person
  // asked for, wherever rate-limit or auth ordering placed it: its latest attempt is its outcome.
  // A skip record keeps its reason but its host-authored text is not provider text. A requested
  // route filtered out before any attempt (operator model policy, failed TLS provider) keeps
  // the summary's own facts.
  const failover = isFailoverError(error) ? error : undefined;
  const route = findRequestedFallbackAttempt(failover);
  const summary = describeFailoverError(error);
  const described = route ?? summary;
  const rawError =
    (route?.code === MODEL_FALLBACK_SKIPPED_CODE ? undefined : route?.error) ??
    summary.rawError ??
    message;
  const status = extractErrorHttpStatus(rawError)?.code ?? described.status;
  const reason =
    described.reason ?? classifyFailoverReason(rawError, { provider: described.provider });
  const transportCopy =
    reason === "timeout" && (status === undefined || status === 408)
      ? formatTransportErrorCopy([rawError, described.code].filter(Boolean).join(" "))
      : undefined;
  const classification = reason ? ({ kind: "reason", reason } as const) : null;
  const storageCopy = renderAssistantRequestFailureCopy({
    storageFailure: classifyGatewayStorageFailure(error),
  });
  const providerDeadline = reason === "rate_limit" || reason === "overloaded";
  const retryAfterMs =
    providerDeadline && described.rateLimitResetAt === undefined
      ? resolveRetryAfterMs(rawError, Date.now(), error)
      : undefined;
  const rateLimitResetAt =
    described.rateLimitResetAt ??
    (retryAfterMs === undefined ? undefined : Date.now() + retryAfterMs);
  return {
    rateLimitResetAt,
    reason: reason || undefined,
    code: described.code,
    provider: described.provider,
    model: described.model,
    status,
    authMode: described.authMode,
    rateLimitRetriesExhausted: described.rateLimitRetriesExhausted,
    requestFailureText:
      storageCopy ??
      (providerDeadline
        ? renderRateLimitResetCopy({
            ...described,
            rateLimitResetAt,
            overloaded: reason === "overloaded",
            locale: config?.ui?.prefs?.locale,
            timeZone: config?.agents?.defaults?.userTimezone,
          })
        : undefined) ??
      (error instanceof AgentHarnessModelRequestPolicyError ? error.message : undefined) ??
      (reason === "format"
        ? renderAssistantFormatFailureCopy(
            { errorMessage: rawError, errorCode: described.code },
            reason,
          )
        : transportCopy
          ? `⚠️ ${transportCopy} Check the conversation for any completed work before trying again.`
          : undefined),
    providerRequestError: resolveProviderRequestFailureCopy({
      classification,
      facet: classifyProviderRequestFacets({
        status,
        message: rawError,
      }),
      status,
      code: described.code,
    }),
  };
}
