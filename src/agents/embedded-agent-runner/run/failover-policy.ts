import type { AgentRunAttemptTerminal } from "../../agent-run-terminal-outcome.js";
import { isCliTerminalStopCode } from "../../failover-error.js";
import type { FailoverReason } from "../../failover/signal.js";

type ProfileDecision = {
  action: "rotate_profile" | "surface_error";
  reason: FailoverReason | null;
};
type ModelFallbackDecision = { action: "fallback_model"; reason: FailoverReason };
export type RetryLimitFailoverDecision = ModelFallbackDecision | { action: "return_error_payload" };
type PromptFailoverDecision = ProfileDecision | ModelFallbackDecision;
export type AssistantFailoverDecision = PromptFailoverDecision | { action: "continue_normal" };
type RunFailoverDecision = RetryLimitFailoverDecision | AssistantFailoverDecision;

type RetryLimitDecisionParams = {
  stage: "retry_limit";
  fallbackConfigured: boolean;
  failoverReason: FailoverReason | null;
};

type ProfileDecisionParams = {
  allowFormatRetry?: boolean;
  fallbackConfigured: boolean;
  failoverFailure: boolean;
  failoverReason: FailoverReason | null;
  harnessOwnsTransport?: boolean;
  profileRotated: boolean;
};

type PromptDecisionParams = ProfileDecisionParams & {
  stage: "prompt";
  externalAbort: boolean;
  failoverCode?: string;
  promptTimeoutFallbackSafe?: boolean;
  timedOutByRunBudget?: boolean;
};

type AssistantDecisionParams = ProfileDecisionParams & {
  stage: "assistant";
  terminal: AgentRunAttemptTerminal;
  signalOwnedInterruption?: boolean;
  errorMessage?: string;
  /** A listed model rejected the chat request; only another model can help. */
  listedModelRejected?: boolean;
  /** Malformed tool arguments are model-specific output failures proven pre-dispatch. */
  malformedToolCallArguments?: boolean;
};

type RunFailoverDecisionParams =
  | RetryLimitDecisionParams
  | PromptDecisionParams
  | AssistantDecisionParams;

function isTerminalFormatFailure(
  params: Pick<ProfileDecisionParams, "allowFormatRetry" | "failoverFailure" | "failoverReason">,
): boolean {
  return (
    params.failoverFailure && params.failoverReason === "format" && params.allowFormatRetry !== true
  );
}

function isAssistantTimeoutFailure(params: AssistantDecisionParams): boolean {
  return (
    params.terminal.kind === "timeout" &&
    params.terminal.source !== "observation" &&
    (params.terminal.source === "idle" || params.terminal.phase === "prompt")
  );
}

function isConcreteNonTimeoutAssistantFailure(params: AssistantDecisionParams): boolean {
  return (
    params.failoverFailure && Boolean(params.failoverReason) && params.failoverReason !== "timeout"
  );
}

function shouldRotateAssistant(params: AssistantDecisionParams): boolean {
  const timeoutFailure = isAssistantTimeoutFailure(params);
  const harnessOwnedTimeout =
    params.harnessOwnsTransport && (timeoutFailure || params.failoverReason === "timeout");
  if (harnessOwnedTimeout && !isConcreteNonTimeoutAssistantFailure(params)) {
    return false;
  }
  const aborted =
    (params.terminal.kind === "aborted" && params.terminal.source !== "yield_cleanup") ||
    (params.terminal.kind === "timeout" &&
      params.terminal.source !== "observation" &&
      params.terminal.aborted === true);
  return (!aborted && params.failoverFailure) || timeoutFailure;
}

/** Preserves an existing retry reason unless the current attempt produced a stronger signal. */
export function mergeRetryFailoverReason(params: {
  previous: FailoverReason | null;
  failoverReason: FailoverReason | null;
  timedOut?: boolean;
}): FailoverReason | null {
  return params.failoverReason ?? params.previous ?? (params.timedOut ? "timeout" : null);
}

export function resolveRunFailoverDecision(
  params: RetryLimitDecisionParams,
): RetryLimitFailoverDecision;
export function resolveRunFailoverDecision(params: PromptDecisionParams): PromptFailoverDecision;
export function resolveRunFailoverDecision(
  params: AssistantDecisionParams,
): AssistantFailoverDecision;
/**
 * Chooses whether a run should rotate auth profile, switch model fallback,
 * surface the error, continue normally, or return an error payload. Prompt,
 * assistant, and retry-limit stages intentionally use different action sets.
 */
export function resolveRunFailoverDecision(params: RunFailoverDecisionParams): RunFailoverDecision {
  if (params.stage === "retry_limit") {
    const reason = params.failoverReason;
    if (
      params.fallbackConfigured &&
      reason &&
      reason !== "timeout" &&
      reason !== "format" &&
      reason !== "session_expired"
    ) {
      return { action: "fallback_model", reason };
    }
    return { action: "return_error_payload" };
  }
  const surfaceError = { action: "surface_error" as const, reason: params.failoverReason };
  let shouldRotate: boolean;
  let shouldFallback: boolean;
  let fallbackReason: FailoverReason = params.failoverReason ?? "unknown";

  if (params.stage === "prompt") {
    // Plugin harnesses can forward CLI terminal codes through failover normalization;
    // normal CLI paths enforce the same stop in model-fallback-runner.
    if (
      isCliTerminalStopCode(params.failoverCode) ||
      params.externalAbort ||
      params.timedOutByRunBudget
    ) {
      return surfaceError;
    }
    if (params.harnessOwnsTransport && params.failoverReason === "timeout") {
      // Plugin harness lifecycle timeouts must stay inside the harness boundary;
      // only prompt request timeouts proven replay-safe may enter model fallback.
      if (params.promptTimeoutFallbackSafe === true && params.fallbackConfigured) {
        return {
          action: "fallback_model",
          reason: "timeout",
        };
      }
      return surfaceError;
    }
    shouldFallback = params.failoverFailure && !isTerminalFormatFailure(params);
    shouldRotate =
      shouldFallback &&
      params.failoverReason !== "timeout" &&
      params.failoverReason !== "route_unavailable" &&
      params.failoverReason !== "tls_certificate";
  } else {
    if (
      params.signalOwnedInterruption ||
      ((params.terminal.kind === "aborted" || params.terminal.kind === "timeout") &&
        params.terminal.source === "external")
    ) {
      return surfaceError;
    }
    if (params.malformedToolCallArguments) {
      return params.fallbackConfigured
        ? { action: "fallback_model", reason: "format" }
        : { action: "continue_normal" };
    }
    // Same model, another login or a compaction cannot fix it; the next model can (#198288).
    if (params.listedModelRejected) {
      return params.fallbackConfigured
        ? { action: "fallback_model", reason: "format" }
        : { action: "surface_error", reason: "format" };
    }
    if (isTerminalFormatFailure(params)) {
      return surfaceError;
    }
    if (params.terminal.kind === "timeout" && params.terminal.source === "run_budget") {
      // This attempt spent its budget; only a replay-safe prompt can move to
      // the next configured model. The caller owns replay and settlement checks.
      return params.terminal.phase === "prompt" &&
        !params.harnessOwnsTransport &&
        params.fallbackConfigured
        ? { action: "fallback_model", reason: "timeout" }
        : { action: "continue_normal" };
    }
    // Model absence is shared by credentials; account and plan denials still rotate.
    if (
      params.failoverFailure &&
      (params.failoverReason === "tls_certificate" ||
        params.failoverReason === "route_unavailable" ||
        (params.failoverReason === "model_not_found" &&
          (/\b(?:unknown model|invalid model|model[_\-\s]?not[_\-\s]?found|is not a valid model id|models?[/\s:].{0,120}?(?:not found|does not exist|retired|deprecated|no longer available)|no endpoints found for)\b/i.test(
            params.errorMessage ?? "",
          ) ||
            // Suffix first, then the id behind it: a long id-like run is scanned once.
            /(?= was retired at \d{4}-\d{2}-\d{2}\b)(?<=\b[\w./:@-]+)/i.test(
              params.errorMessage ?? "",
            )) &&
          !/\b(?:access|permissions?|accounts?|plans?|tiers?|subscriptions?|memberships?|entitlements?|unauthorized|forbidden)\b/i.test(
            params.errorMessage ?? "",
          )))
    ) {
      return params.fallbackConfigured
        ? { action: "fallback_model", reason: fallbackReason }
        : surfaceError;
    }
    shouldRotate = shouldRotateAssistant(params);
    if (!shouldRotate) {
      return { action: "continue_normal" };
    }
    shouldFallback = true;
    if (!isConcreteNonTimeoutAssistantFailure(params) && isAssistantTimeoutFailure(params)) {
      fallbackReason = "timeout";
    }
  }
  if (!params.profileRotated && shouldRotate) {
    return { action: "rotate_profile", reason: params.failoverReason };
  }
  return shouldFallback && params.fallbackConfigured
    ? { action: "fallback_model", reason: fallbackReason }
    : surfaceError;
}
