import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { CLI_INPUT_CLOSED_CODE, CLI_INPUT_CLOSED_LABEL } from "../agents/failover/error.js";
import { hasLongWindowRateLimitEvidence } from "../agents/failover/retry-evidence.js";
import {
  isProviderRefusalFallbackAttempt,
  PROVIDER_REFUSAL_FAILOVER_LABEL,
} from "../agents/model-fallback.types.js";
import { areRuntimeModelRefsEquivalent } from "../agents/model-runtime-aliases.js";
import { isSyntheticSourceReplyTurn } from "../agents/reply-completion.js";
import { normalizeChatType } from "../channels/chat-type.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatRawAssistantErrorForUi } from "../shared/assistant-error-format.js";
import { isProviderErrorDetailsEnabled } from "../shared/provider-run-failure-presentation.js";
import type { FallbackNoticeState } from "../status/fallback-notice-state.js";
import type {
  ReplyAgentTurnContext,
  RuntimeFallbackAttempt,
} from "./reply/agent-runner-execution.types.js";

export function resolveFallbackNoticeAudience(
  cfg: OpenClawConfig,
  { followupRun, sessionCtx }: Pick<ReplyAgentTurnContext, "followupRun" | "sessionCtx">,
) {
  const chatType = normalizeChatType(sessionCtx.ChatType);
  const group = chatType === "group" || chatType === "channel";
  const mode = cfg.messages?.modelFallbackNotices ?? "direct";
  return {
    visible:
      followupRun.currentInboundEventKind !== "room_event" &&
      !isSyntheticSourceReplyTurn({
        inputProvenance: followupRun.run.inputProvenance,
        scheduledAutomation: followupRun.run.scheduledAutomation !== undefined,
      }) &&
      (mode === "all" ||
        (mode === "direct" && !group && followupRun.providerFailureAudience !== "member")),
    includeErrorDetails: isProviderErrorDetailsEnabled(cfg, group ? "group" : "direct"),
  };
}

const FALLBACK_REASON_PART_MAX = 80;
const TRANSIENT_FALLBACK_REASONS = new Set([
  "rate_limit",
  "overloaded",
  "timeout",
  "empty_response",
  "no_error_details",
  "unclassified",
]);
const TRANSIENT_ERROR_DETAIL_HINT_RE =
  /\b(?:429|5\d\d|too many requests|usage limit|quota|try again in|retry[- ]after|seconds?|minutes?|hours?|temporarily unavailable|overloaded|service unavailable|throttl\w*)\b/i;

function truncateFallbackReasonPart(value: string): string {
  return truncateWithMarker(value.replace(/\s+/g, " ").trim(), FALLBACK_REASON_PART_MAX, {
    marker: "…",
    reserve: 1,
    trimEnd: true,
  });
}

function formatFallbackAttemptErrorPreview(attempt: RuntimeFallbackAttempt): string | undefined {
  const rawError = attempt.error?.trim();
  if (!rawError || !attempt.reason || !TRANSIENT_FALLBACK_REASONS.has(attempt.reason)) {
    return undefined;
  }
  if (!TRANSIENT_ERROR_DETAIL_HINT_RE.test(rawError)) {
    return undefined;
  }
  const formatted = formatRawAssistantErrorForUi(rawError)
    .replace(/^⚠️\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!formatted || /unknown error/i.test(formatted)) {
    return undefined;
  }
  return formatted;
}

function formatFallbackAttemptReason(
  attempt: RuntimeFallbackAttempt,
  includeErrorDetails = true,
): string {
  if (isProviderRefusalFallbackAttempt(attempt)) {
    return PROVIDER_REFUSAL_FAILOVER_LABEL;
  }
  if (attempt.code === CLI_INPUT_CLOSED_CODE) {
    return CLI_INPUT_CLOSED_LABEL;
  }
  if (attempt.reason === "auth") {
    return attempt.authProfileReason === "expired"
      ? `${attempt.provider} sign-in expired`
      : "sign-in failed";
  }
  if (attempt.reason === "rate_limit" && attempt.errorIsProviderDiagnostic) {
    if (!includeErrorDetails) {
      return "rate limit";
    }
    const reason = hasLongWindowRateLimitEvidence(attempt.error)
      ? "usage limit reached"
      : "rate limit reached";
    return attempt.status === 429 ? `HTTP 429 · ${reason}` : reason;
  }
  const errorPreview = includeErrorDetails ? formatFallbackAttemptErrorPreview(attempt) : undefined;
  if (errorPreview) {
    return errorPreview;
  }
  const reason = attempt.reason?.trim();
  if (reason) {
    return reason.replace(/_/g, " ");
  }
  if (!includeErrorDetails) {
    return "error";
  }
  const code = attempt.code?.trim();
  return (
    code ||
    (attempt.status !== undefined
      ? `HTTP ${attempt.status}`
      : truncateFallbackReasonPart(attempt.error || "error"))
  );
}

function buildFallbackReasonSummary(
  attempts: RuntimeFallbackAttempt[],
  includeErrorDetails = true,
): string {
  const firstAttempt = attempts[0];
  const firstReason = firstAttempt
    ? formatFallbackAttemptReason(firstAttempt, includeErrorDetails)
    : "selected model unavailable";
  const moreAttempts = attempts.length > 1 ? ` (+${attempts.length - 1} more attempts)` : "";
  return `${truncateFallbackReasonPart(firstReason)}${moreAttempts}`;
}

export function buildFallbackNotice(params: {
  selectedProvider: string;
  selectedModel: string;
  activeProvider: string;
  activeModel: string;
  attempts: RuntimeFallbackAttempt[];
  cfg?: OpenClawConfig;
  includeErrorDetails?: boolean;
}): string | null {
  const selected = buildModelCatalogRef(params.selectedProvider, params.selectedModel);
  const active = buildModelCatalogRef(params.activeProvider, params.activeModel);
  if (areRuntimeModelRefsEquivalent(selected, active, { config: params.cfg })) {
    return null;
  }
  const reasonSummary = buildFallbackReasonSummary(params.attempts, params.includeErrorDetails);
  return `↪️ Model Fallback: ${active} (selected ${selected}; ${reasonSummary})`;
}

export function buildProviderPolicyRetryNotice(params: {
  provider: string;
  model: string;
  cfg?: OpenClawConfig;
}): string {
  const target = buildModelCatalogRef(params.provider, params.model);
  const label = areRuntimeModelRefsEquivalent(target, "openai/gpt-daybreak-blue-latest", {
    config: params.cfg,
  })
    ? "Daybreak"
    : target;
  return `↪️ Retried on ${label}`;
}

export function buildFallbackClearedNotice(params: {
  selectedProvider: string;
  selectedModel: string;
  previousActiveModel?: string;
}): string {
  const selected = buildModelCatalogRef(params.selectedProvider, params.selectedModel);
  const previous = normalizeOptionalString(params.previousActiveModel);
  return `↪️ Model Fallback cleared: ${selected}${previous && previous !== selected ? ` (was ${previous})` : ""}`;
}

export function resolveFallbackTransition(
  params: Parameters<typeof buildFallbackNotice>[0] & { state?: FallbackNoticeState },
) {
  const selectedModelRef = buildModelCatalogRef(params.selectedProvider, params.selectedModel);
  const activeModelRef = buildModelCatalogRef(params.activeProvider, params.activeModel);
  const previousState = {
    selectedModel: normalizeOptionalString(params.state?.fallbackNotice?.selectedModel),
    activeModel: normalizeOptionalString(params.state?.fallbackNotice?.activeModel),
    reason: normalizeOptionalString(params.state?.fallbackNotice?.reason),
  };
  const comparisonOptions = { config: params.cfg };
  const fallbackActive = !areRuntimeModelRefsEquivalent(
    selectedModelRef,
    activeModelRef,
    comparisonOptions,
  );
  const previousStateMatchesCurrent =
    previousState.selectedModel === selectedModelRef &&
    previousState.activeModel === activeModelRef;
  const fallbackTransitioned = fallbackActive && !previousStateMatchesCurrent;
  const previousStateWasRealFallback = previousStateMatchesCurrent
    ? fallbackActive
    : Boolean(
        previousState.selectedModel &&
        previousState.activeModel &&
        !areRuntimeModelRefsEquivalent(
          previousState.selectedModel,
          previousState.activeModel,
          comparisonOptions,
        ),
      );
  const fallbackCleared = !fallbackActive && previousStateWasRealFallback;
  const reasonSummary = buildFallbackReasonSummary(params.attempts);
  const attemptSummaries = params.attempts.map((attempt) =>
    truncateFallbackReasonPart(
      `${buildModelCatalogRef(attempt.provider, attempt.model)} ${formatFallbackAttemptReason(attempt)}`,
    ),
  );
  const nextState = fallbackActive
    ? {
        selectedModel: selectedModelRef,
        activeModel: activeModelRef,
        reason: buildFallbackReasonSummary(params.attempts, params.includeErrorDetails),
      }
    : {
        selectedModel: undefined,
        activeModel: undefined,
        reason: undefined,
      };
  const stateChanged =
    previousState.selectedModel !== nextState.selectedModel ||
    previousState.activeModel !== nextState.activeModel ||
    previousState.reason !== nextState.reason;
  return {
    selectedModelRef,
    activeModelRef,
    fallbackActive,
    fallbackTransitioned,
    fallbackCleared,
    reasonSummary,
    attemptSummaries,
    previousState,
    nextState,
    stateChanged,
  };
}
