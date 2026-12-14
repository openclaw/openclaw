import type { LlmCompleteErrorCode } from "./runtime-llm.types.js";

export function createLlmCompleteError(
  code: LlmCompleteErrorCode,
  message: string,
  cause?: unknown,
): Error & { code: LlmCompleteErrorCode } {
  return Object.assign(new Error(message, cause === undefined ? undefined : { cause }), {
    name: "LlmCompleteError",
    code,
  });
}

export function createLlmOperatorAuthorizationError(cause: unknown): Error {
  if (isLlmOperatorAuthorizationError(cause)) {
    return cause;
  }
  return createLlmCompleteError(
    "LLM_COMPLETION_NOT_AUTHORIZED",
    cause instanceof Error
      ? cause.message
      : "Plugin model completion operator authorization failed.",
    cause,
  );
}

export function createLlmCompletionAbortedError(cause?: unknown): Error {
  return createLlmCompleteError(
    "LLM_COMPLETION_ABORTED",
    "Plugin LLM completion was aborted.",
    cause,
  );
}

export function isLlmOperatorAuthorizationError(error: unknown): error is Error {
  return (
    error instanceof Error && "code" in error && error.code === "LLM_COMPLETION_NOT_AUTHORIZED"
  );
}
