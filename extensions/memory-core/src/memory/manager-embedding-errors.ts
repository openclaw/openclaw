import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
} from "openclaw/plugin-sdk/string-coerce-runtime";

const MEMORY_EMBEDDING_OPERATION_ERROR_CODE = "MEMORY_EMBEDDING_OPERATION_FAILED";

type MemoryEmbeddingOperationKind = "query" | "batch" | "structured-batch";

type MemoryEmbeddingOperationError = Error & {
  code: typeof MEMORY_EMBEDDING_OPERATION_ERROR_CODE;
  operation: MemoryEmbeddingOperationKind;
  providerId?: string;
  billingInactive?: boolean;
  cause?: unknown;
};

function hasBillingInactiveClassification(value: unknown): boolean {
  const fields = asOptionalRecord(value);
  if (!fields) {
    return false;
  }
  if (fields.billingInactive === true) {
    return true;
  }
  return [fields.errorCode, fields.code, fields.errorType].some(
    (entry) => normalizeOptionalString(entry)?.toLowerCase() === "billing_not_active",
  );
}

export function isEmbeddingInputRejection(error: unknown, media = false): boolean {
  const fields = asOptionalRecord(error);
  const code = fields?.code;
  if (code === "EMBEDDING_INPUT_TOO_LARGE" || code === "EMBEDDING_INPUT_UNDECODABLE") {
    return true;
  }
  if (!media || code === MEMORY_EMBEDDING_OPERATION_ERROR_CODE) {
    return false;
  }
  const status = fields?.status ?? fields?.statusCode;
  return (
    status === 413 ||
    ((status === undefined || status === 400) &&
      /\b(?:HTTP 413|payload too large|request too large|input too large|too many tokens in input|input limit exceeded|request size exceeds)\b/i.test(
        formatErrorMessage(error),
      ))
  );
}

export function isMemoryEmbeddingBillingInactiveError(err: unknown): boolean {
  if (hasBillingInactiveClassification(err)) {
    return true;
  }
  const cause = asOptionalRecord(err)?.cause;
  return cause !== undefined && cause !== err && hasBillingInactiveClassification(cause);
}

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
  if (isMemoryEmbeddingBillingInactiveError(params.cause)) {
    error.billingInactive = true;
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
