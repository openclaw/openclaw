import { GrammyError } from "grammy";
import {
  collectErrorGraphCandidates,
  extractErrorCode,
  formatErrorMessage,
  PlatformMessageNotDispatchedError,
  readErrorName,
} from "openclaw/plugin-sdk/error-runtime";
import { parseStrictNonNegativeInteger } from "openclaw/plugin-sdk/number-runtime";
import { classifyTransientNetworkErrorCode } from "openclaw/plugin-sdk/retry-runtime";
import {
  isRecord,
  normalizeLowercaseStringOrEmpty,
} from "openclaw/plugin-sdk/string-coerce-runtime";

const TELEGRAM_SUPERGROUP_MIGRATION_DESCRIPTION =
  "Bad Request: group chat was upgraded to a supergroup chat";

export class TelegramRequestNotStartedError extends Error {
  constructor(message = "Telegram request did not start", options?: ErrorOptions) {
    super(message, options);
    this.name = "TelegramRequestNotStartedError";
  }
}

function isTelegramRequestNotStartedError(err: unknown): boolean {
  return (
    err instanceof TelegramRequestNotStartedError ||
    (readErrorName(err) === "HttpError" &&
      (err as { error?: unknown }).error instanceof TelegramRequestNotStartedError)
  );
}

export function rethrowTelegramSendError(err: unknown): never {
  if (isTelegramRequestNotStartedError(err)) {
    throw new PlatformMessageNotDispatchedError("Telegram request not started", { cause: err });
  }
  const migrationRejection = describeTelegramSupergroupMigration(err);
  if (migrationRejection !== undefined) {
    throw new PlatformMessageNotDispatchedError(migrationRejection, {
      cause: err,
      retryable: false,
    });
  }
  if (
    isRecord(err) &&
    err.error_code === 400 &&
    (err.description === "Bad Request: chat not found" ||
      err.description === "Bad Request: message thread not found")
  ) {
    throw new PlatformMessageNotDispatchedError(formatErrorMessage(err), { cause: err });
  }
  if (isRecord(err) && err.error_code === 429) {
    throw new PlatformMessageNotDispatchedError(formatErrorMessage(err), { cause: err });
  }
  throw err;
}

const TELEGRAM_ADDITIONAL_TRANSIENT_ERROR_CODES = new Set([
  "ENETDOWN",
  "ESOCKETTIMEDOUT",
  "EHOSTUNREACH",
  "UND_ERR_ABORTED",
  "ECONNABORTED",
  "ERR_NETWORK",
]);

const TELEGRAM_ADDITIONAL_PRE_CONNECT_ERROR_CODES = new Set(["ENETDOWN", "EHOSTUNREACH"]);

const RECOVERABLE_ERROR_NAMES = new Set([
  "AbortError",
  "TimeoutError",
  "ConnectTimeoutError",
  "HeadersTimeoutError",
  "BodyTimeoutError",
]);

const ALWAYS_RECOVERABLE_MESSAGES = new Set(["fetch failed", "typeerror: fetch failed"]);

const RECOVERABLE_MESSAGE_SNIPPETS = [
  "undici",
  "network error",
  "network request",
  "client network socket disconnected",
  "socket hang up",
  "getaddrinfo",
  "timeout",
  "timed out",
];

function collectTelegramErrorCandidates(err: unknown) {
  return collectErrorGraphCandidates(err, (current) => {
    const nested: Array<unknown> = [current.cause, current.reason];
    if (Array.isArray(current.errors)) {
      nested.push(...current.errors);
    }
    if (readErrorName(current) === "HttpError") {
      nested.push(current.error);
    }
    return nested;
  });
}

function normalizedErrorCode(err: unknown): string {
  let code = extractErrorCode(err);
  if (!code && err && typeof err === "object") {
    const errno = (err as { errno?: unknown }).errno;
    if (typeof errno === "string" || typeof errno === "number") {
      code = String(errno);
    }
  }
  return code?.trim().toUpperCase() ?? "";
}

function classifyTelegramTransientNetworkError(err: unknown) {
  const code = normalizedErrorCode(err);
  return (
    classifyTransientNetworkErrorCode(code) ??
    (TELEGRAM_ADDITIONAL_PRE_CONNECT_ERROR_CODES.has(code)
      ? "pre-connect"
      : TELEGRAM_ADDITIONAL_TRANSIENT_ERROR_CODES.has(code)
        ? "ambiguous"
        : undefined)
  );
}

export function hasTelegramNetworkErrorCode(err: unknown): boolean {
  return collectTelegramErrorCandidates(err).some(
    (candidate) => classifyTelegramTransientNetworkError(candidate) !== undefined,
  );
}

function getNumericHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const candidate = err as { error_code?: unknown; status?: unknown; statusCode?: unknown };
  for (const value of [candidate.error_code, candidate.status, candidate.statusCode]) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (/^\d+$/.test(trimmed)) {
        return parseStrictNonNegativeInteger(trimmed);
      }
    }
  }
  return undefined;
}

function describeTelegramSupergroupMigration(err: unknown): string | undefined {
  for (const candidate of collectTelegramErrorCandidates(err)) {
    if (
      !isRecord(candidate) ||
      candidate.error_code !== 400 ||
      candidate.description !== TELEGRAM_SUPERGROUP_MIGRATION_DESCRIPTION
    ) {
      continue;
    }
    const migratedChatId = isRecord(candidate.parameters)
      ? candidate.parameters.migrate_to_chat_id
      : undefined;
    return typeof migratedChatId === "number" && Number.isSafeInteger(migratedChatId)
      ? `Telegram rejected send: group migrated to supergroup ${migratedChatId}`
      : "Telegram rejected send: group migrated to a supergroup";
  }
  return undefined;
}

export function isTelegramMisdirectedRequestError(err: unknown): boolean {
  for (const candidate of collectTelegramErrorCandidates(err)) {
    const code = normalizedErrorCode(candidate);
    if (code === "421" || getNumericHttpStatus(candidate) === 421) {
      return true;
    }

    const message = normalizeLowercaseStringOrEmpty(formatErrorMessage(candidate));
    if (/\b421\b/.test(message) && message.includes("misdirected request")) {
      return true;
    }
  }
  return false;
}

export function isSafeToRetrySendError(err: unknown): boolean {
  if (!err) {
    return false;
  }
  if (err instanceof PlatformMessageNotDispatchedError) {
    return err.retryable;
  }
  if (isTelegramRequestNotStartedError(err)) {
    return true;
  }
  return collectTelegramErrorCandidates(err).some(
    (candidate) => classifyTelegramTransientNetworkError(candidate) === "pre-connect",
  );
}

function hasTelegramErrorCode(err: unknown, matches: (code: number) => boolean): boolean {
  return collectTelegramErrorCandidates(err).some((candidate) => {
    if (!candidate || typeof candidate !== "object" || !("error_code" in candidate)) {
      return false;
    }
    const code = (candidate as { error_code: unknown }).error_code;
    return typeof code === "number" && matches(code);
  });
}

export function isTelegramAuthenticationError(err: unknown): boolean {
  return hasTelegramErrorCode(err, (code) => code === 401 || code === 404);
}

export function isTelegramPermissionError(err: unknown): boolean {
  return isTelegramAuthenticationError(err) || hasTelegramErrorCode(err, (code) => code === 403);
}

export function readTelegramRetryAfterMs(err: unknown): number | undefined {
  for (const candidate of collectTelegramErrorCandidates(err)) {
    if (!candidate || typeof candidate !== "object") {
      continue;
    }
    const retryAfter =
      "parameters" in candidate && candidate.parameters && typeof candidate.parameters === "object"
        ? (candidate.parameters as { retry_after?: unknown }).retry_after
        : "response" in candidate &&
            candidate.response &&
            typeof candidate.response === "object" &&
            "parameters" in candidate.response
          ? (
              candidate.response as {
                parameters?: { retry_after?: unknown };
              }
            ).parameters?.retry_after
          : "error" in candidate &&
              candidate.error &&
              typeof candidate.error === "object" &&
              "parameters" in candidate.error
            ? (candidate.error as { parameters?: { retry_after?: unknown } }).parameters
                ?.retry_after
            : undefined;
    if (typeof retryAfter === "number" && Number.isFinite(retryAfter)) {
      return retryAfter * 1000;
    }
  }
  return undefined;
}

export function isTelegramServerError(err: unknown): boolean {
  return hasTelegramErrorCode(err, (code) => code >= 500);
}

export function isTelegramRateLimitError(err: unknown): boolean {
  return (
    hasTelegramErrorCode(err, (code) => code === 429) ||
    (readTelegramRetryAfterMs(err) !== undefined &&
      /(?:^|\b)429\b|too many requests/i.test(formatErrorMessage(err)))
  );
}

const MESSAGE_NOT_MODIFIED_RE =
  /400:\s*Bad Request:\s*message is not modified|MESSAGE_NOT_MODIFIED/i;
const TOPIC_NOT_MODIFIED_RE = /\bTOPIC_NOT_MODIFIED\b/i;
const MESSAGE_HAS_NO_TEXT_RE = /400:\s*Bad Request:\s*there is no text in the message to edit/i;
const EDIT_TARGET_MISSING_RE =
  /400:\s*Bad Request:\s*message to edit not found|400:\s*Bad Request:\s*message can't be edited|MESSAGE_ID_INVALID/i;

export function isTelegramMessageNotModifiedError(err: unknown): boolean {
  return MESSAGE_NOT_MODIFIED_RE.test(formatErrorMessage(err));
}

export function isTelegramTopicNotModifiedError(err: unknown): boolean {
  return (
    err instanceof GrammyError &&
    err.error_code === 400 &&
    TOPIC_NOT_MODIFIED_RE.test(err.description)
  );
}

export function isTelegramMessageHasNoTextError(err: unknown): boolean {
  return MESSAGE_HAS_NO_TEXT_RE.test(formatErrorMessage(err));
}

export function isTelegramEditTargetMissingError(err: unknown): boolean {
  return EDIT_TARGET_MISSING_RE.test(formatErrorMessage(err));
}

export function isTelegramClientRejection(err: unknown): boolean {
  return hasTelegramErrorCode(err, (code) => code >= 400 && code < 500);
}

export function isTelegramFileRejection(err: unknown): boolean {
  return isRecord(err) && (err.error_code === 400 || err.error_code === 413);
}

export function isTelegramBadRequestError(err: unknown): boolean {
  return hasTelegramErrorCode(err, (code) => code === 400);
}

export function isRecoverableTelegramNetworkError(err: unknown): boolean {
  if (!err) {
    return false;
  }
  if (isTelegramRequestNotStartedError(err)) {
    return true;
  }
  for (const candidate of collectTelegramErrorCandidates(err)) {
    if (classifyTelegramTransientNetworkError(candidate)) {
      return true;
    }

    const name = readErrorName(candidate);
    if (name && RECOVERABLE_ERROR_NAMES.has(name)) {
      return true;
    }

    const message = normalizeLowercaseStringOrEmpty(formatErrorMessage(candidate));
    if (
      message &&
      (ALWAYS_RECOVERABLE_MESSAGES.has(message) ||
        RECOVERABLE_MESSAGE_SNIPPETS.some((snippet) => message.includes(snippet)))
    ) {
      return true;
    }
  }

  return false;
}

export function classifyTelegramReactionFailure(err: unknown) {
  if (/REACTION_INVALID/i.test(formatErrorMessage(err))) {
    return "REACTION_INVALID";
  }
  if (isTelegramPermissionError(err)) {
    return "permission_denied";
  }
  if (isTelegramRateLimitError(err)) {
    return "rate_limited";
  }
  if (hasTelegramErrorCode(err, (code) => code === 408) || isTelegramMisdirectedRequestError(err)) {
    return "network_error";
  }
  if (isTelegramClientRejection(err)) {
    return "api_rejected";
  }
  if (isTelegramServerError(err)) {
    return "server_error";
  }
  return isRecoverableTelegramNetworkError(err) ? "network_error" : "reaction_failed";
}

export function isRetryableTelegramApiError(err: unknown): boolean {
  return (
    isRecoverableTelegramNetworkError(err) ||
    isTelegramServerError(err) ||
    isTelegramRateLimitError(err)
  );
}

function isTlsBadRecordMacError(err: unknown): boolean {
  return normalizedErrorCode(err) === "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC";
}

export function isRetryableTelegramPollingError(err: unknown): boolean {
  return (
    isRetryableTelegramApiError(err) ||
    collectTelegramErrorCandidates(err).some(isTlsBadRecordMacError)
  );
}
