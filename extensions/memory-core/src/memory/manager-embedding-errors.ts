import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

export const MEMORY_EMBEDDING_OPERATION_ERROR_CODE = "MEMORY_EMBEDDING_OPERATION_FAILED";

type MemoryEmbeddingOperationKind = "query" | "batch" | "structured-batch";

type MemoryEmbeddingOperationError = Error & {
  code: typeof MEMORY_EMBEDDING_OPERATION_ERROR_CODE;
  operation: MemoryEmbeddingOperationKind;
  providerId?: string;
  errorCode?: string;
  errorType?: string;
  cause?: unknown;
};

export function createMemoryEmbeddingOperationError(params: {
  operation: MemoryEmbeddingOperationKind;
  providerId?: string;
  cause: unknown;
}): MemoryEmbeddingOperationError {
  const message = formatErrorMessage(params.cause);
  const error = new Error(message) as MemoryEmbeddingOperationError;
  error.code = MEMORY_EMBEDDING_OPERATION_ERROR_CODE;
  error.operation = params.operation;
  if (params.providerId) {
    error.providerId = params.providerId;
  }
  const causeFields = asOptionalRecord(params.cause);
  const causeCode = normalizeOptionalString(causeFields?.code);
  const errorCode =
    normalizeOptionalString(causeFields?.errorCode) ??
    (causeCode && causeCode !== MEMORY_EMBEDDING_OPERATION_ERROR_CODE ? causeCode : undefined);
  const errorType = normalizeOptionalString(causeFields?.errorType);
  if (errorCode) {
    error.errorCode = errorCode;
  }
  if (errorType) {
    error.errorType = errorType;
  }
  error.cause = params.cause;
  return error;
}

export function isMemoryEmbeddingOperationError(
  err: unknown,
): err is MemoryEmbeddingOperationError {
  return (
    err instanceof Error &&
    (err as { code?: unknown }).code === MEMORY_EMBEDDING_OPERATION_ERROR_CODE
  );
}
