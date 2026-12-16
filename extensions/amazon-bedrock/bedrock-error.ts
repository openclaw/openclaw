import { BedrockRuntimeServiceException } from "@aws-sdk/client-bedrock-runtime";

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

export function readBedrockRejectedEarlierItem(errorMessage: string, sentMessages: number) {
  const index = Number(/\bmessages\.(\d+)\./u.exec(errorMessage)?.[1]);
  return Number.isInteger(index) && index < sentMessages - 1 ? `messages.${index}` : undefined;
}
