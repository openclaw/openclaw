import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import {
  extractErrorHttpStatus,
  formatTransportErrorCopy,
} from "../../shared/assistant-error-format.js";
import { modelKey } from "../../shared/model-key.js";
import { describeFailoverError, isFailoverError } from "../failover-error.js";
import { AgentHarnessModelRequestPolicyError } from "../harness/errors.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import {
  renderAssistantRequestFailureCopy,
  renderAssistantFormatFailureCopy,
} from "./assistant-request-failure-copy.js";
import { classifyFailoverReason } from "./classify.js";
import { classifyProviderRequestFacets } from "./request-error-facets.js";
import { resolveRetryAfterMs } from "./retry-evidence.js";
import type { FailoverReason } from "./signal.js";
import { renderRateLimitResetCopy, resolveProviderRequestFailureCopy } from "./user-copy.js";

// HTTP and provider guidance outrank connection wording: only a timeout-class failure with no HTTP
// status, or a 408, gets the connection copy.
function resolveTransportFacts(
  rawError: string,
  facts: { provider?: string; reason?: FailoverReason; status?: number; code?: string },
) {
  const status = extractErrorHttpStatus(rawError)?.code ?? facts.status;
  const reason = facts.reason ?? classifyFailoverReason(rawError, { provider: facts.provider });
  const transportCopy =
    reason === "timeout" && (status === undefined || status === 408)
      ? formatTransportErrorCopy([rawError, facts.code].filter(Boolean).join(" "))
      : undefined;
  return { status, reason, transportCopy };
}

// With fallbacks or several providers configured, the connection copy alone does not say which
// service is down. A fallback summary carries the last attempt's model while its message joins
// every attempt's error, so name only the models whose own attempt failed to connect.
function resolveConnectionFailureModels(
  error: unknown,
  described: { provider?: string; model?: string },
): string {
  const attempts = isFailoverError(error) ? error.attempts : undefined;
  if (!attempts?.length) {
    return modelKey(described.provider ?? "", described.model ?? "");
  }
  const refs = attempts
    .filter((attempt) => resolveTransportFacts(attempt.error ?? "", attempt).transportCopy)
    .map((attempt) => modelKey(attempt.provider, attempt.model))
    .filter(Boolean);
  return [...new Set(refs)].join(", ");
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
  const requested = failover?.requested;
  const route = requested
    ? failover?.attempts?.findLast(
        (attempt) => attempt.provider === requested.provider && attempt.model === requested.model,
      )
    : undefined;
  const summary = describeFailoverError(error);
  const described = route ?? summary;
  const rawError =
    (route?.code === MODEL_FALLBACK_SKIPPED_CODE ? undefined : route?.error) ??
    summary.rawError ??
    message;
  const { status, reason, transportCopy } = resolveTransportFacts(rawError, described);
  const failedModels = transportCopy ? resolveConnectionFailureModels(error, described) : "";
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
          ? `⚠️ ${failedModels ? `${failedModels} request failed: ` : ""}${transportCopy} Check the conversation for any completed work before trying again.`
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
