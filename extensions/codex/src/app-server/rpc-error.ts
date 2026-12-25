import { coerceErrorMessage, formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { parse as parseSemver } from "semver";
import { isJsonObject, type JsonValue } from "./protocol.js";

export const CODEX_APP_SERVER_OVERLOADED_ERROR_CODE = -32_001;

export class CodexCatalogResponseTooLargeError extends Error {
  constructor() {
    super("Codex catalog response exceeds 8 MiB; reduce oversized thread previews and retry.");
    this.name = "CodexCatalogResponseTooLargeError";
  }

  /** Transport and background reconciliation preserve the local rejection as a cause. */
  static fromError(error: unknown): CodexCatalogResponseTooLargeError | undefined {
    let current = error;
    for (let depth = 0; current instanceof Error && depth < 8; depth++, current = current.cause) {
      if (current instanceof CodexCatalogResponseTooLargeError) {
        return current;
      }
    }
    return undefined;
  }
}

/** A scoped guard rejected the request before a physical write. */
export class CodexAppServerScopedRequestRejectedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CodexAppServerScopedRequestRejectedError";
  }
}

/** Only definite pre-write rejection permits recovering the original startup cause. */
export function codexPrewriteRejectionCause(error: unknown): unknown {
  return error instanceof CodexAppServerScopedRequestRejectedError && error.cause !== undefined
    ? error.cause
    : error;
}

/** RPC error wrapper that preserves app-server error code and data. */
export class CodexAppServerRpcError extends Error {
  readonly code?: number;
  readonly data?: JsonValue;
  readonly method: string;

  constructor(error: { code?: number; message: string; data?: JsonValue }, method: string) {
    const message = error.message || `${method} failed`;
    const detail = readCodexAppServerRpcReloginDetail(error.data);
    super(detail && !message.includes(detail) ? `${message}: ${detail}` : message);
    this.name = "CodexAppServerRpcError";
    this.code = error.code;
    this.data = error.data;
    this.method = method;
  }
}

export function isCodexThreadReadMissingError(error: unknown, threadId: string): boolean {
  // codex-rs read_thread_view uses this exact invalid_request for a gone thread.
  // Other validation/storage errors cannot authorize unlinking or replacement.
  return (
    error instanceof CodexAppServerRpcError &&
    error.method === "thread/read" &&
    error.code === -32_600 &&
    error.message === `thread not loaded: ${threadId}`
  );
}

const CODEX_RESUME_MISSING_REPLY_VERSION = "0.180.0";

export function isCodexThreadMissingError(
  error: unknown,
  threadId: string,
  serverVersion: string | undefined,
): boolean {
  const version = serverVersion ? parseSemver(serverVersion) : null;
  const resumeReplyIsReliable = (version?.compare(CODEX_RESUME_MISSING_REPLY_VERSION) ?? -1) >= 0;
  return (
    isCodexThreadReadMissingError(error, threadId) ||
    (resumeReplyIsReliable &&
      error instanceof CodexAppServerRpcError &&
      error.method === "thread/resume" &&
      error.code === -32_600 &&
      (error.message === `no rollout found for thread id ${threadId}` ||
        (error.message.startsWith("failed to resolve rollout path `") &&
          error.message.endsWith(`-${threadId}.jsonl\`: file does not exist`))))
  );
}

export function isCodexThreadArchivedError(error: unknown, threadId: string): boolean {
  return (
    error instanceof CodexAppServerRpcError &&
    error.method === "thread/resume" &&
    error.code === -32_600 &&
    error.message ===
      `session ${threadId} is archived. Run \`codex unarchive ${threadId}\` to unarchive it first.`
  );
}

export function isCodexThreadClosingError(
  error: unknown,
  threadId: string,
): error is CodexAppServerRpcError {
  // Native rejects this resume before acquiring its subscription while teardown is pending.
  return (
    error instanceof CodexAppServerRpcError &&
    error.method === "thread/resume" &&
    error.code === -32_600 &&
    error.message ===
      `thread ${threadId} is closing; retry thread/resume after the thread is closed`
  );
}

function readCodexAppServerRpcReloginDetail(data: JsonValue | undefined): string | undefined {
  const record = isJsonObject(data) ? data : undefined;
  const nested = isJsonObject(record?.error) ? record.error : record;
  if (!nested) {
    return undefined;
  }
  const isRelogin =
    nested.action === "relogin" ||
    (nested.reason === "cloudRequirements" && nested.errorCode === "Auth");
  const detail = typeof nested.detail === "string" ? nested.detail.trim() : "";
  return isRelogin && detail ? detail : undefined;
}

export class CodexAppServerLocalRequestCancellationError extends Error {
  readonly code = "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED";

  constructor(
    method: string,
    readonly reason: "aborted" | "timed out",
    readonly mayHaveWritten: boolean,
    cause?: unknown,
  ) {
    const detail =
      cause instanceof Error || typeof cause === "string" ? coerceErrorMessage(cause) : undefined;
    super(`${method} ${reason}${detail ? `: ${detail}` : ""}`, { cause });
    this.name = "CodexAppServerLocalRequestCancellationError";
  }
}

/** Codex rejects this exact code before enqueueing, including mutating requests. */
export function isCodexAppServerOverloadError(error: unknown): error is CodexAppServerRpcError {
  return (
    error instanceof CodexAppServerRpcError && error.code === CODEX_APP_SERVER_OVERLOADED_ERROR_CODE
  );
}

export function isMissingCodexParentThreadError(error: unknown): boolean {
  const message = formatErrorMessage(error);
  return (
    message.includes("no rollout found for thread id") ||
    message.includes("includeTurns is unavailable before first user message")
  );
}
