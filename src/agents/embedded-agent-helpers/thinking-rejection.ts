import {
  extractErrorHttpStatus,
  isNonValidationStatus,
  parseApiErrorInfo,
  stripRetryTiming,
  type ApiRejection,
} from "../../shared/assistant-error-format.js";
import { isReasoningConstraintErrorMessage } from "../failover/context-overflow-tables.js";
import {
  isOverloadedErrorMessage,
  isRateLimitErrorMessage,
  isServerErrorMessage,
  isTimeoutErrorMessage,
  isUnsupportedReasoningEffortParameterError,
} from "../failover/message-patterns.js";

const EFFORT_CONTROL =
  /(?<![\w./-])(?:think(?:ing)?(?:[._]|\s+)(?:value|level|budget)|(?:chat_template_kwargs\.)?reasoning(?:[._]|\s+)(?:effort|level|budget))(?![\w/-]|\.[\w/-])/i;
const SUMMARY = /\b(?:(?:reasoning|thinking)(?:[._]|\s+))?summar(?:y|ies)\b/i;

function withoutSummaryConstraints(message: string) {
  if (!SUMMARY.test(message)) {
    return message;
  }
  // A fresh reasoning subject can introduce its own requirement even
  // when the provider separates the two clauses without punctuation.
  return message
    .split(/(?<=[.!?,;])\s+|\s+(?=reasoning\s+(?:is|cannot)\b)/i)
    .filter((part) => {
      const summary = part.search(SUMMARY);
      if (summary < 0) {
        return true;
      }
      // "Unsupported effort for summaries" rejects effort. A summary
      // requirement can mention effort without rejecting it.
      const beforeSummary = part.slice(0, summary);
      return (
        isReasoningConstraintErrorMessage(beforeSummary) ||
        (EFFORT_CONTROL.test(beforeSummary) &&
          /\b(?:unsupported|invalid|unrecognized|not allowed|not supported)\b/i.test(beforeSummary))
      );
    })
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
        (isRateLimitErrorMessage(value) ||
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
  const raw = parent ? withoutSummaryConstraints(message) : message;
  const requiresReasoning = isReasoningConstraintErrorMessage(raw);
  if (EFFORT_CONTROL.test(parent ? raw : param)) {
    // Responses names the control with a dot. Use the same rejection rule
    // without giving it Completions-specific configuration advice.
    if (
      isUnsupportedReasoningEffortParameterError(
        raw.replace(/\breasoning\.effort\b/gi, "reasoning_effort"),
        error?.code,
      )
    ) {
      return { raw, requiresReasoning: false, unsupportedParameter: true };
    }
    return { raw, requiresReasoning };
  }
  const canEnable =
    parent ||
    /^(?:reasoning\.enabled|thinking\.type|(?:chat_template_kwargs\.)?enable_thinking)$/i.test(
      param,
    );
  return requiresReasoning && canEnable ? { raw, requiresReasoning } : undefined;
}
