import {
  extractErrorHttpStatus,
  parseApiErrorInfo,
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

function isNonValidationStatus(status: number | undefined): boolean {
  return status !== undefined && status !== 400 && status !== 422;
}

export function readThinkingRejection(params: Partial<ApiRejection>) {
  const envelope = params.message?.trim() ?? "";
  const status = params.status ?? extractErrorHttpStatus(envelope)?.code;
  // The proxy and its last attempt can report different statuses. Neither
  // an auth failure nor a rate limit proves these request bytes were invalid.
  if (isNonValidationStatus(status)) {
    return undefined;
  }
  const error = parseApiErrorInfo(envelope, "rejection") ?? params.rejection;
  const raw = error ? (error.message ?? "") : envelope;
  // A parsed attempt owns its own labels. Falling through to the wrapper
  // can hide its offer. Projected labels still survive a truncated body.
  const code = error ? error.code : params.errorCode;
  const type = error ? error.type : params.errorType;
  if (
    isNonValidationStatus(error?.upstreamStatus) ||
    (code && /^[45]\d{2}$/.test(code) && isNonValidationStatus(Number(code))) ||
    [raw, code, type].some(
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
  const requiresReasoning = isReasoningConstraintErrorMessage(raw);
  // A summary constraint is not an effort constraint. A separate sentence
  // about optional summaries must not erase an explicit reasoning requirement.
  const summary = /\b(?:reasoning|thinking)[._\s-]+summar(?:y|ies)\b/i;
  if (
    parent &&
    requiresReasoning &&
    summary.test(raw) &&
    !raw
      .split(/[.!?]\s+/)
      .some((part) => !summary.test(part) && isReasoningConstraintErrorMessage(part))
  ) {
    return undefined;
  }
  const effort =
    /(?<![\w./-])(?:think(?:ing)?(?:[._]|\s+)(?:value|level|budget)|(?:chat_template_kwargs\.)?reasoning(?:[._]|\s+)(?:effort|level|budget))(?![\w/-]|\.[\w/-])/i.test(
      parent ? raw : param,
    );
  if (effort) {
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
