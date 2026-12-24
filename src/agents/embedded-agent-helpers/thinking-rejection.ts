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

function explicitlyRejectsEffort(text: string, afterSummary: boolean) {
  // After splitting on a summary, "cannot be disabled for reasoning..."
  // still describes that summary. Start at the next reasoning subject.
  const start = text.search(/\b(?:requires )?reasoning/i);
  if (start >= 0 && isReasoningConstraintErrorMessage(text.slice(start))) {
    return true;
  }
  const effort = text.search(EFFORT_CONTROL);
  if (effort < 0) {
    return false;
  }
  // "Invalid effort for summaries" rejects effort. "Summary is invalid
  // for this effort" rejects the summary instead.
  const prefix = text.slice(0, effort);
  return (
    (!afterSummary && /\b(?:unsupported|invalid|unrecognized)\b/i.test(prefix)) ||
    /\b(?:unsupported|invalid|unrecognized)(?:\s+(?:value(?: for)?|field|parameter))?[\s:'"`]*$/i.test(
      prefix,
    ) ||
    /\b(?:not allowed|not supported|unsupported|invalid|unrecognized)\b/i.test(text.slice(effort))
  );
}

function effortSubject(message: string) {
  if (!SUMMARY.test(message)) {
    return message;
  }
  // A summary can describe the current effort in a separate sentence.
  // Only a clause rejecting effort or requiring reasoning owns the retry.
  return message
    .split(/(?<=[.!?,;])\s+/)
    .flatMap((part) =>
      part.split(SUMMARY).filter((text, index) => explicitlyRejectsEffort(text, index > 0)),
    )
    .join(" ");
}

export function readThinkingRejection(params: Partial<ApiRejection>) {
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
    (code && /^[45]\d{2}$/.test(code) && isNonValidationStatus(Number(code))) ||
    [message, code, type].some(
      (value) =>
        value &&
        (isAuthErrorMessage(value) ||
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
  const parent = !param || /^(?:reasoning|think(?:ing)?)$/i.test(param);
  // Scope the rejected control without rewriting an offer that mentions
  // summaries, such as "Supported values are: 'low' (summaries optional)".
  const subject = parent ? effortSubject(message) : message;
  const requiresReasoning = isReasoningConstraintErrorMessage(subject);
  if (EFFORT_CONTROL.test(parent ? subject : param)) {
    // Responses names the control with a dot. Use the same rejection rule
    // without giving it Completions-specific configuration advice.
    if (
      isUnsupportedReasoningEffortParameterError(
        message.replace(/\breasoning\.effort\b/gi, "reasoning_effort"),
        error?.code,
      )
    ) {
      return { raw: message, requiresReasoning: false, unsupportedParameter: true };
    }
    return { raw: message, requiresReasoning };
  }
  const canEnable =
    parent ||
    /^(?:reasoning\.enabled|thinking\.type|(?:chat_template_kwargs\.)?enable_thinking)$/i.test(
      param,
    );
  return requiresReasoning && canEnable ? { raw: message, requiresReasoning } : undefined;
}
