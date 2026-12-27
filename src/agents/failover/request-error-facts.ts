import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { projectProviderError } from "../../../packages/ai/src/utils/provider-error.js";
import { copyProviderFailure } from "../../../packages/ai/src/utils/provider-failure.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import {
  captureApiRejection,
  extractErrorHttpStatus,
  formatTransportErrorCopy,
  isPublicProviderFailureCode,
} from "../../shared/assistant-error-format.js";
import { modelKey } from "../../shared/model-key.js";
import { classifyProviderRuntimeFailureKind } from "../embedded-agent-helpers/provider-runtime-failure.js";
import { describeFailoverError, isFailoverError } from "../failover-error.js";
import { AgentHarnessModelRequestPolicyError } from "../harness/errors.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import {
  renderAssistantRequestFailureCopy,
  renderAssistantFormatFailureCopy,
} from "./assistant-request-failure-copy.js";
import { classifyFailoverReason } from "./classify.js";
import { classifySpecificProviderAccessFailure } from "./provider-access-failure.js";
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
// every attempt's error, so name only the models whose own attempt matches the displayed copy.
// A status in the diagnostic text is a real response, unlike the 408 the timeout reason implies.
function resolveConnectionFailureModels(
  error: unknown,
  described: { provider?: string; model?: string },
  rawError: string,
  displayedCopy: string,
): string {
  const attempts = isFailoverError(error) ? error.attempts : undefined;
  if (!attempts?.length) {
    return extractErrorHttpStatus(rawError)
      ? ""
      : modelKey(described.provider ?? "", described.model ?? "");
  }
  const refs = attempts
    .filter((attempt) => {
      const attemptError = attempt.error ?? "";
      return (
        !extractErrorHttpStatus(attemptError) &&
        resolveTransportFacts(attemptError, attempt).transportCopy === displayedCopy
      );
    })
    .map((attempt) => modelKey(attempt.provider, attempt.model))
    .filter(Boolean);
  return [...new Set(refs)].join(", ");
}

export function resolveReplyFailoverFacts(
  error: unknown,
  message: string,
  config?: OpenClawConfig,
) {
  const failover = isFailoverError(error) ? error : undefined;
  const requested = failover?.requested;
  const route = requested
    ? failover?.attempts?.findLast(
        (attempt) => attempt.provider === requested.provider && attempt.model === requested.model,
      )
    : undefined;
  const summary = describeFailoverError(error);
  const described = route ?? summary;
  const provider = route?.rateLimitProvider ?? described.provider;
  const routeError = route?.code === MODEL_FALLBACK_SKIPPED_CODE ? undefined : route?.error;
  const rawError = routeError ?? summary.rawError ?? message;
  // Finished text is still useful for legacy copy, but cannot supply a new
  // access subtype or override a typed status on an actual provider response.
  const providerDiagnostic = !route
    ? summary.rawError
    : route.errorIsProviderDiagnostic
      ? routeError
      : undefined;
  const source = route ? undefined : asOptionalRecord(error);
  const body = readStringField(source, "errorBody");
  const diagnosticStatus = extractErrorHttpStatus(providerDiagnostic ?? "")?.code;
  const providerStatus = described.status ?? diagnosticStatus;
  const providerRuntimeFailureKind =
    route &&
    classifyProviderRuntimeFailureKind(
      {
        provider: route.provider,
        message: providerDiagnostic,
        code: route.code,
        status: providerStatus === 408 ? diagnosticStatus : providerStatus,
      },
      { providerPlugin: null },
    );
  const { status, reason, transportCopy } = resolveTransportFacts(rawError, described);
  const projection = reason === "format" && source ? projectProviderError(source) : undefined;
  if (projection && source) {
    copyProviderFailure(projection, source);
  }
  const classification = reason ? ({ kind: "reason", reason } as const) : null;
  const storageCopy = renderAssistantRequestFailureCopy({
    storageFailure: classifyGatewayStorageFailure(error),
  });
  const providerDeadline = reason === "rate_limit" || reason === "overloaded";
  const nowMs = Date.now();
  const retryAfterMs =
    providerDeadline &&
    !(reason === "rate_limit" && failover?.attempts?.length) &&
    described.rateLimitResetAt === undefined
      ? resolveRetryAfterMs(route ? routeError : rawError, nowMs, route ? undefined : error)
      : undefined;
  const rateLimitResetAt = asDateTimestampMs(
    described.rateLimitResetAt ??
      (retryAfterMs === undefined || retryAfterMs <= 0 ? undefined : nowMs + retryAfterMs),
  );
  const specificProviderAccessFailure = classifySpecificProviderAccessFailure({
    message: providerDiagnostic,
    body,
    code: described.code,
    status: providerStatus,
  });
  return {
    rateLimitResetAt,
    specificProviderAccessFailure,
    requestedAttempt: route,
    requestedAttemptObservation: route && {
      provider,
      model: route.model,
      failoverReason: route.reason,
      ...((providerRuntimeFailureKind === "connection" || providerRuntimeFailureKind === "dns") && {
        providerRuntimeFailureKind,
      }),
      httpStatus: providerStatus,
      rateLimitResetAt,
      providerErrorCode: isPublicProviderFailureCode(route.code)
        ? route.code
        : specificProviderAccessFailure,
    },
    reason: reason || undefined,
    code: described.code,
    provider,
    model: described.model,
    status,
    authMode: described.authMode,
    rateLimitRetriesExhausted: described.rateLimitRetriesExhausted,
    // Kept out of requestFailureText, which also reaches shared rooms.
    connectionFailureModels:
      transportCopy && !storageCopy
        ? resolveConnectionFailureModels(error, described, rawError, transportCopy)
        : "",
    requestFailureText:
      storageCopy ??
      (providerDeadline
        ? renderRateLimitResetCopy({
            ...described,
            provider,
            rateLimitResetAt,
            overloaded: reason === "overloaded",
            locale: config?.ui?.prefs?.locale,
            timeZone: config?.agents?.defaults?.userTimezone,
          })
        : undefined) ??
      (error instanceof AgentHarnessModelRequestPolicyError ? error.message : undefined) ??
      (reason === "format"
        ? renderAssistantFormatFailureCopy(
            { errorMessage: rawError, errorCode: described.code, errorBody: projection?.errorBody },
            reason,
            projection && { failure: captureApiRejection(rawError, source, projection) },
          )
        : transportCopy
          ? `⚠️ ${transportCopy} Check the conversation for any completed work before trying again.`
          : undefined),
    providerRequestError: resolveProviderRequestFailureCopy({
      rawError: route ? providerDiagnostic : rawError,
      body,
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
