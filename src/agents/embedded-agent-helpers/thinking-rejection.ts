import {
  extractErrorHttpStatus,
  isNonValidationStatus,
  parseApiErrorInfo,
  stripRetryTiming,
  type ApiRejection,
} from "../../shared/assistant-error-format.js";
import { isReasoningConstraintErrorMessage } from "../failover/context-overflow-tables.js";
import {
  isAuthErrorMessage,
  isAuthPermanentErrorMessage,
  isBillingErrorMessage,
  isOverloadedErrorMessage,
  isRateLimitErrorMessage,
  isServerErrorMessage,
  isTimeoutErrorMessage,
  isUnsupportedReasoningEffortParameterError,
} from "../failover/message-patterns.js";
import { isModelNotFoundErrorMessage } from "../live-model-errors.js";

const EFFORT_CONTROL =
  /(?<![\w./-])(?:think(?:ing)?(?:[._]|\s+)(?:value|level|budget)|(?:chat_template_kwargs\.)?reasoning(?:[._]|\s+)(?:effort|level|budget))(?![\w/-]|\.[\w/-])/i;
const SUMMARY = /\b(?:(?:reasoning|thinking)(?:[._]|\s+))?summar(?:y|ies)\b/i;

function requiresReasoningInClause(text: string) {
  // After splitting on a summary, "cannot be disabled for reasoning..."
  // still describes that summary. Start at the next reasoning subject.
  const start = text.search(/\b(?:requires )?reasoning/i);
  return start >= 0 && isReasoningConstraintErrorMessage(text.slice(start));
}

function explicitlyRejectsEffort(text: string) {
  const effort = EFFORT_CONTROL.exec(text);
  if (!effort) {
    return false;
  }
  // Match the target of "invalid parameter" or "unsupported value for".
  // An unrelated parameter can mention the current effort as context.
  const before = text.slice(0, effort.index).replace(/[\s:'"`\\]+$/, "");
  if (
    /\b(?:unsupported|invalid|unrecognized|unknown|unexpected)(?:\s+(?:model )?(?:parameter|field|option|(?:keyword )?argument|value))?$/i.test(
      before,
    ) ||
    /\b(?:invalid|unsupported) value(?::?\s+\S+)? for$/i.test(before) ||
    /\bvalue:?\s+\S+ is not supported with the$/i.test(before)
  ) {
    return true;
  }
  // "Effort is invalid" names the control. "X for this effort is
  // invalid" names X, even when the message goes on to list values.
  const after = text.slice(effort.index + effort[0].length);
  return (
    !/\b(?:with|for|using|of)(?: (?:this|the|your|current|requested))?$/i.test(before) &&
    /^["'`\\]*[\s:=]*(?:(?:["'`][^"'`]+["'`]|[\w.-]+)\s+)?(?:is\s+)?(?:not allowed|not supported|unsupported|invalid|unrecognized)\b/i.test(
      after,
    )
  );
}

type ThinkingRejection =
  | { kind: "summary"; explanation?: string }
  | { kind: "unsupported-effort"; raw: string }
  | { kind: "effort"; raw: string; requiresReasoning: boolean };

export function readThinkingRejection(
  params: Partial<ApiRejection>,
): ThinkingRejection | undefined {
  const envelope = stripRetryTiming(params.message?.trim() ?? "");
  // The proxy and its last attempt can report different statuses. Neither
  // an auth failure nor a rate limit proves these request bytes were invalid.
  if (
    isNonValidationStatus(params.status) ||
    isNonValidationStatus(extractErrorHttpStatus(envelope)?.code)
  ) {
    return undefined;
  }
  const error = params.rejection ?? parseApiErrorInfo(envelope, "rejection");
  const message = error ? (error.message ?? "") : envelope;
  // A parsed attempt owns its own labels. Falling through to the wrapper
  // can hide its offer. Projected labels still survive a truncated body.
  const code = error ? error.code : params.errorCode;
  const type = error ? error.type : params.errorType;
  if (
    isNonValidationStatus(error?.upstreamStatus) ||
    (error && isNonValidationStatus(extractErrorHttpStatus(message)?.code)) ||
    [message, code, type, ...(error?.additionalLabels ?? [])].some(
      (value) =>
        value &&
        ((/^[45]\d{2}$/.test(value) && isNonValidationStatus(Number(value))) ||
          isAuthErrorMessage(value) ||
          isAuthPermanentErrorMessage(value) ||
          isBillingErrorMessage(value) ||
          // An invalid model parameter can still be a valid effort diagnostic.
          (isModelNotFoundErrorMessage(value) &&
            !/\binvalid model (?:parameter|field|option)\b/i.test(value)) ||
          isRateLimitErrorMessage(value) ||
          isTimeoutErrorMessage(value) ||
          isOverloadedErrorMessage(value) ||
          isServerErrorMessage(value)),
    )
  ) {
    return undefined;
  }
  // Only a parent field or a missing field lets the message name the control.
  const param = error?.param;
  // A proxy can use identical wording for both controls. Keep the
  // selected field for the reply without offering an effort retry.
  if (param && /^reasoning[._]summary$/i.test(param)) {
    return { kind: "summary", explanation: SUMMARY.test(message) ? message : undefined };
  }
  const parent = !param || /^(?:reasoning|think(?:ing)?)$/i.test(param);
  // Scope the rejected control without rewriting an offer that mentions
  // summaries, such as "Supported values are: 'low' (summaries optional)".
  const clauses = message.split(/(?<=[.!?,;])\s+/).flatMap((part) => part.split(SUMMARY));
  const requiresReasoning = clauses.some(requiresReasoningInClause);
  if (parent ? clauses.some(explicitlyRejectsEffort) : EFFORT_CONTROL.test(param)) {
    // Responses names the control with a dot. Use the same rejection rule
    // without giving it Completions-specific configuration advice.
    if (
      isUnsupportedReasoningEffortParameterError(
        message.replace(/\breasoning\.effort\b/gi, "reasoning_effort"),
        error?.code,
      )
    ) {
      return { kind: "unsupported-effort", raw: message };
    }
    return { kind: "effort", raw: message, requiresReasoning };
  }
  const canEnable =
    parent ||
    /^(?:reasoning\.enabled|thinking\.type|(?:chat_template_kwargs\.)?enable_thinking)$/i.test(
      param,
    );
  return requiresReasoning && canEnable
    ? { kind: "effort", raw: message, requiresReasoning }
    : undefined;
}
