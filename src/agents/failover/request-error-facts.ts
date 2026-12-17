import { asDateTimestampMs } from "@openclaw/normalization-core/number-coercion";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { classifyGatewayStorageFailure } from "../../infra/sqlite-error-diagnostics.js";
import {
  extractErrorHttpStatus,
  formatTransportErrorCopy,
} from "../../shared/assistant-error-format.js";
import { classifyProviderRuntimeFailureKind } from "../embedded-agent-helpers/provider-runtime-failure.js";
import { describeFailoverError } from "../failover-error.js";
import { AgentHarnessModelRequestPolicyError } from "../harness/errors.js";
import { MODEL_FALLBACK_SKIPPED_CODE } from "../model-fallback.types.js";
import {
  renderAssistantRequestFailureCopy,
  renderAssistantFormatFailureCopy,
} from "./assistant-request-failure-copy.js";
import { classifyFailoverReason } from "./classify.js";
import { resolveFailoverErrorPresentation } from "./error.js";
import { classifySpecificProviderAccessFailure } from "./provider-access-failure.js";
import { classifyProviderRequestFacets } from "./request-error-facets.js";
import { resolveRetryAfterMs } from "./retry-evidence.js";
import { renderRateLimitResetCopy, resolveProviderRequestFailureCopy } from "./user-copy.js";

export function resolveReplyFailoverFacts(
  error: unknown,
  message: string,
  config?: OpenClawConfig,
) {
  const { attempt: route, agentResponse } = resolveFailoverErrorPresentation(error);
  const summary = describeFailoverError(error);
  const selected = route ?? summary;
  const agentMessage = agentResponse?.message.replace(/^Internal error(?::\s*|$)/iu, "");
  const described = agentResponse
    ? {
        ...selected,
        ...describeFailoverError(agentMessage),
        provider: selected.provider,
        model: selected.model,
      }
    : selected;
  const routeError = route?.code === MODEL_FALLBACK_SKIPPED_CODE ? undefined : route?.error;
  const rawError = agentMessage ?? routeError ?? summary.rawError ?? message;
  // Finished text is still useful for legacy copy, but cannot supply a new
  // access subtype or override a typed status on an actual provider response.
  const providerDiagnostic =
    agentResponse === null
      ? undefined
      : (agentMessage ??
        (!route ? summary.rawError : route.errorIsProviderDiagnostic ? routeError : undefined));
  const diagnosticStatus = extractErrorHttpStatus(providerDiagnostic ?? "")?.code;
  const providerStatus = described.status ?? diagnosticStatus;
  const providerRuntimeFailureKind =
    route &&
    agentResponse !== null &&
    classifyProviderRuntimeFailureKind(
      {
        provider: route.provider,
        message: providerDiagnostic,
        code: described.code,
        status: providerStatus === 408 ? diagnosticStatus : providerStatus,
      },
      { providerPlugin: null },
    );
  const status = extractErrorHttpStatus(rawError)?.code ?? described.status;
  const reason =
    described.reason ?? classifyFailoverReason(rawError, { provider: described.provider });
  const transportCopy =
    reason === "timeout" && (status === undefined || status === 408)
      ? formatTransportErrorCopy([rawError, described.code].filter(Boolean).join(" "))
      : undefined;
  const classification = reason ? ({ kind: "reason", reason } as const) : null;
  const storageCopy = renderAssistantRequestFailureCopy({
    storageFailure: agentResponse ? undefined : classifyGatewayStorageFailure(error),
  });
  const providerDeadline = reason === "rate_limit" || reason === "overloaded";
  const nowMs = Date.now();
  const retryAfterMs =
    providerDeadline && described.rateLimitResetAt === undefined
      ? route
        ? resolveRetryAfterMs(routeError, nowMs)
        : resolveRetryAfterMs(rawError, nowMs, agentResponse ? undefined : error)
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
    agentResponse,
    rateLimitResetAt,
    specificProviderAccessFailure,
    requestedAttemptObservation: route && {
      provider: route.provider,
      model: route.model,
      failoverReason: reason || undefined,
      ...((providerRuntimeFailureKind === "connection" || providerRuntimeFailureKind === "dns") && {
        providerRuntimeFailureKind,
      }),
      httpStatus: providerStatus,
      rateLimitResetAt,
      providerErrorCode:
        described.code === "item_conflict" || described.code === "cyber_policy"
          ? described.code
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
            agentResponse !== undefined ? { includeRawFormatDetails: false } : undefined,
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
