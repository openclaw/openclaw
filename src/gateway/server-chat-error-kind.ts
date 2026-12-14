import type { ChatEvent } from "../../packages/gateway-protocol/src/schema/logs-chat.js";
import { isTimeoutError, resolveFailoverReasonFromError } from "../agents/failover-error.js";
import { formatErrorMessage } from "../infra/errors.js";

export type ChatErrorKind = NonNullable<Extract<ChatEvent, { state: "error" }>["errorKind"]>;

const CHAT_ERROR_KINDS = new Set<ChatErrorKind>([
  "refusal",
  "timeout",
  "rate_limit",
  "context_length",
  "unknown",
]);

export function readChatErrorKind(value: unknown): ChatErrorKind | undefined {
  for (const kind of CHAT_ERROR_KINDS) {
    if (kind === value) {
      return kind;
    }
  }
  return undefined;
}

export function resolveChatErrorKindFromError(error: unknown): ChatErrorKind | undefined {
  if (error === undefined) {
    return undefined;
  }
  const message = formatErrorMessage(error).toLowerCase();
  if (
    message.includes("refusal") ||
    message.includes("content_filter") ||
    message.includes("sensitive")
  ) {
    return "refusal";
  }
  const reason = resolveFailoverReasonFromError(error);
  if (reason === "rate_limit" || reason === "overloaded") {
    return "rate_limit";
  }
  if (reason === "context_overflow") {
    return "context_length";
  }
  return isTimeoutError(error) ? "timeout" : undefined;
}
