import { BedrockRuntimeServiceException } from "@aws-sdk/client-bedrock-runtime";

/**
 * Human-readable prefixes for Bedrock SDK exception names.
 * The downstream retry logic in agent-session matches patterns like
 * `server.?error` and `service.?unavailable`, so we preserve the legacy
 * prefix format rather than using the raw SDK exception name.
 */
const BEDROCK_ERROR_PREFIXES: Record<string, string> = {
  InternalServerException: "Internal server error",
  ModelStreamErrorException: "Model stream error",
  ValidationException: "Validation error",
  ThrottlingException: "Throttling error",
  ServiceUnavailableException: "Service unavailable",
};

export function formatBedrockError(error: unknown): string {
  const message = error instanceof Error ? error.message : JSON.stringify(error);
  if (error instanceof BedrockRuntimeServiceException) {
    const prefix = BEDROCK_ERROR_PREFIXES[error.name] ?? error.name;
    return `${prefix}: ${message}`;
  }
  return message;
}

/**
 * Converse reports the model's rejected item as `messages.N`. An item before the request's
 * newest message is history the request carried, not this request's own input.
 */
export function readBedrockRejectedEarlierItem(errorMessage: string, sentMessages: number) {
  const index = Number(/\bmessages\.(\d+)\./u.exec(errorMessage)?.[1]);
  return Number.isInteger(index) && index < sentMessages - 1 ? `messages.${index}` : undefined;
}
