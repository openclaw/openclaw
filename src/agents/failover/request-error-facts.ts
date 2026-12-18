import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { projectChatErrorDetail } from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import {
  extractErrorHttpStatus,
  formatTransportErrorCopy,
} from "../../shared/assistant-error-format.js";
import { classifyProviderRuntimeFailureKind } from "../embedded-agent-helpers/provider-runtime-failure.js";
import { describeFailoverError, isFailoverError } from "../failover-error.js";
import { AgentHarnessModelRequestPolicyError } from "../harness/errors.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import {
  renderAssistantRequestFailureCopy,
  renderAssistantFormatFailureCopy,
} from "./assistant-request-failure-copy.js";
import { classifyFailoverReason } from "./classify.js";
import { getFailoverErrorCode } from "./error.js";
import { classifySpecificProviderAccessFailure } from "./provider-access-failure.js";
import { classifyProviderRequestFacets } from "./request-error-facets.js";
import { resolveRetryAfterMs } from "./retry-evidence.js";
import {
  renderFailoverCodeUserCopy,
  renderRateLimitResetCopy,
  resolveProviderRequestFailureCopy,
} from "./user-copy.js";

export function resolveLiveRunFailureObservation(error: unknown, observation?: unknown) {
  const existing = asOptionalRecord(observation);
  if (existing || error === undefined || error === null) {
    return existing;
  }
  if (
    renderFailoverCodeUserCopy(
      getFailoverErrorCode(error),
      isFailoverError(error) ? error.reason : undefined,
    )
  ) {
    return undefined;
  }
  const facts = resolveReplyFailoverFacts(error, formatErrorMessage(error), undefined, {
    providerPlugin: null,
  });
  const providerErrorCode =
    facts.code === "model_request_policy_denied" ? facts.code : facts.specificProviderAccessFailure;
  if (!facts.reason && !providerErrorCode) {
    return undefined;
  }
  return projectChatErrorDetail(
    facts.requestedAttemptObservation ?? {
      provider: facts.provider,
      model: facts.model,
      failoverReason: facts.reason,
      httpStatus: facts.status,
      rateLimitResetAt: facts.rateLimitResetAt,
      providerErrorCode,
    },
  );
}

export function resolveReplyFailoverFacts(
  error: unknown,
  message: string,
  config?: OpenClawConfig,
  options?: { providerPlugin?: null },
) {
  const failover = isFailoverError(error) ? error : undefined;
  const requested = failover?.requested;
  const route = requested
    ? failover?.attempts?.findLast(
        (attempt) => attempt.provider === requested.provider && attempt.model === requested.model,
      )
    : undefined;
  const summary = describeFailoverError(error, options);
  const described = route ?? summary;
  const routeError = route?.code === MODEL_FALLBACK_SKIPPED_CODE ? undefined : route?.error;
  const rawError = routeError ?? summary.rawError ?? message;
  // Finished text is still useful for legacy copy, but cannot supply a new
  // access subtype or override a typed status on an actual provider response.
  const providerDiagnostic = !route
    ? summary.rawError
    : route.errorIsProviderDiagnostic
      ? routeError
      : undefined;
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
  const status = extractErrorHttpStatus(rawError)?.code ?? described.status;
  const reason =
    described.reason ??
    (options?.providerPlugin === null && !route
      ? undefined
      : classifyFailoverReason(rawError, { provider: described.provider, ...options }));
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
    providerDeadline && described.rateLimitResetAt === undefined
      ? route
        ? resolveRetryAfterMs(routeError, nowMs)
        : resolveRetryAfterMs(rawError, nowMs, error)
      : undefined;
  const rateLimitResetAt = asDateTimestampMs(
    described.rateLimitResetAt ??
      (retryAfterMs === undefined || retryAfterMs <= 0 ? undefined : nowMs + retryAfterMs),
  );
  const specificProviderAccessFailure = classifySpecificProviderAccessFailure({
    message: providerDiagnostic,
    code: described.code,
    status: providerStatus,
  });
  return {
    rateLimitResetAt,
    specificProviderAccessFailure,
    requestedAttemptObservation: route && {
      provider: route.provider,
      model: route.model,
      failoverReason: route.reason,
      ...((providerRuntimeFailureKind === "connection" || providerRuntimeFailureKind === "dns") && {
        providerRuntimeFailureKind,
      }),
      httpStatus: providerStatus,
      rateLimitResetAt,
      providerErrorCode:
        route.code === "item_conflict" ||
        route.code === "cyber_policy" ||
        route.code === "model_request_policy_denied"
          ? route.code
          : specificProviderAccessFailure,
    },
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
