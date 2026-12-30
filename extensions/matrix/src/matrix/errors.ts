import { MatrixError } from "matrix-js-sdk/lib/matrix.js";
import {
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
} from "openclaw/plugin-sdk/error-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

export function formatMatrixErrorReason(err: unknown): string {
  return normalizeLowercaseStringOrEmpty(formatErrorMessage(err));
}

export function isMatrixNotFoundError(err: unknown): boolean {
  const errObj = err as { statusCode?: number; body?: { errcode?: string } };
  if (errObj?.statusCode === 404 || errObj?.body?.errcode === "M_NOT_FOUND") {
    return true;
  }
  const message = formatMatrixErrorReason(err);
  return (
    message.includes("m_not_found") || message.includes("[404]") || message.includes("not found")
  );
}

export function isMatrixForbiddenError(error: unknown): error is MatrixError {
  return (
    error instanceof MatrixError && error.httpStatus === 403 && error.errcode === "M_FORBIDDEN"
  );
}

export function formatMatrixRoomPreparationError(error: unknown): string {
  return isMatrixForbiddenError(error)
    ? `Matrix homeserver refused the send. Check the bot's room membership and send permissions. ${error.message}`
    : formatErrorMessage(error);
}

export function rethrowMatrixRoomPreparationError(error: unknown): never {
  if (isMatrixForbiddenError(error)) {
    throw new PlatformMessageNotDispatchedError(formatMatrixRoomPreparationError(error), {
      cause: error,
      retryable: false,
    });
  }
  throw error;
}
