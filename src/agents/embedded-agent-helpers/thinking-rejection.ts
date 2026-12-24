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

export function readThinkingRejection(params: Partial<ApiRejection>) {
  const envelope = params.message?.trim() ?? "";
  const status = params.status ?? extractErrorHttpStatus(envelope)?.code;
  // Only validation failures reject the request. A rate limit can name
  // the same parameter and still clear before the next checkpoint.
  if (status !== undefined && status !== 400 && status !== 422) {
    return undefined;
  }
  const error = parseApiErrorInfo(envelope) ?? params.rejection;
  const raw = error ? (error.message ?? "") : envelope;
  // A bounded body can truncate before the code or type. Use the projected
  // labels only when no parsed attempt owns the message.
  const signals = error ? [raw, error.code, error.type] : [raw, params.errorCode, params.errorType];
  if (
    signals.some(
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
  if (
    parent &&
    requiresReasoning &&
    /\b(?:reasoning|thinking)[._\s-]+summar(?:y|ies)\b/i.test(raw)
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
