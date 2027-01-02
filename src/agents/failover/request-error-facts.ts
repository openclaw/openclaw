import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord, readStringField } from "@openclaw/normalization-core/record-coerce";
import { TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE } from "../../../packages/agent-core/src/errors.js";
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
import { classifyProviderRuntimeFailureKind } from "../embedded-agent-helpers/provider-runtime-failure.js";
import { describeFailoverError, isFailoverError, isTimeoutError } from "../failover-error.js";
import { AgentHarnessModelRequestPolicyError } from "../harness/errors.js";
import {
  isTranscriptContinuationUnsupportedError,
  TranscriptContinuationUnsupportedError,
} from "../model-fallback-transcript-error.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import {
  renderAssistantRequestFailureCopy,
  renderAssistantFormatFailureCopy,
} from "./assistant-request-failure-copy.js";
import { classifyFailoverReason } from "./classify.js";
import { isPlainRequestAbort } from "./message-patterns.js";
import { classifySpecificProviderAccessFailure } from "./provider-access-failure.js";
import { classifyProviderRequestFacets } from "./request-error-facets.js";
import { resolveRetryAfterMs } from "./retry-evidence.js";
import { renderRateLimitResetCopy, resolveProviderRequestFailureCopy } from "./user-copy.js";

function findTranscriptRejection(
  error: unknown,
  depth = 0,
): Pick<TranscriptContinuationUnsupportedError, "message"> | undefined {
  if (isTranscriptContinuationUnsupportedError(error)) {
    return error;
  }
  if (depth >= 3 || error === null || typeof error !== "object") {
    return undefined;
  }
  const failover = isFailoverError(error) ? error : undefined;
  const nested: unknown[] = [];
  const cause = (error as { cause?: unknown }).cause;
  if (cause !== undefined) {
    nested.push(cause);
  }
  for (const attempt of failover?.attempts ?? []) {
    // Failed-candidate attempt records store described summaries (strings),
    // not error instances, so a buried typed rejection is only visible
    // through its stable error code.
    if (attempt?.code === TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE) {
      const message = readStringField(attempt, "error");
      if (message) {
        return { message };
      }
    }
    nested.push(attempt?.error);
  }
  for (const candidate of nested) {
    const found = findTranscriptRejection(candidate, depth + 1);
    if (found) {
      return found;
    }
  }
  return undefined;
}

export function resolveReplyFailoverFacts(
  error: unknown,
  message: string,
  config?: OpenClawConfig,
) {
  // A typed transcript-continuation rejection carries its rate-limit cause for
  // diagnostics only. Classification must not walk that cause and re-render
  // retry/rate-limit copy for a turn that cannot continue. The rejection can
  // also arrive buried in a chain-exhaustion wrapper (failover attempt records
  // or cause chains), so search the bounded error graph first.
  const transcriptRejection = findTranscriptRejection(error);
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
  const interrupted =
    providerStatus === undefined &&
    !described.timeout &&
    isPlainRequestAbort(rawError, described.code) &&
    (route !== undefined || !isTimeoutError(error));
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
  const status = extractErrorHttpStatus(rawError)?.code ?? described.status;
  const reason =
    described.reason ?? classifyFailoverReason(rawError, { provider: described.provider });
  const projection = reason === "format" && source ? projectProviderError(source) : undefined;
  if (projection && source) {
    copyProviderFailure(projection, source);
  }
  const transportCopy =
    reason === "timeout" && (status === undefined || status === 408)
      ? formatTransportErrorCopy([rawError, described.code].filter(Boolean).join(" "))
      : undefined;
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
      ...((providerRuntimeFailureKind === "connection" ||
        providerRuntimeFailureKind === "dns" ||
        interrupted) && {
        providerRuntimeFailureKind: interrupted ? "interrupted" : providerRuntimeFailureKind,
      }),
      httpStatus: providerStatus,
      rateLimitResetAt,
      providerErrorCode: isPublicProviderFailureCode(route.code)
        ? route.code
        : specificProviderAccessFailure,
    },
    reason: transcriptRejection ? undefined : reason || undefined,
    ...(interrupted && { providerRuntimeFailureKind: "interrupted" as const }),
    code: described.code,
    provider,
    model: described.model,
    status,
    authMode: described.authMode,
    rateLimitRetriesExhausted: described.rateLimitRetriesExhausted,
    transcriptRejectionMessage: transcriptRejection?.message,
    requestFailureText:
      transcriptRejection?.message ??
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
