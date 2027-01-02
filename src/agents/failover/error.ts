import type { ProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { readErrorName } from "@openclaw/normalization-core/error-coercion";
import {
  asOptionalObjectRecord,
  readStringField,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AgentRunTerminalOutcome } from "../agent-run-terminal-outcome.types.js";
import type { RateLimitAccountResets } from "../auth-profiles/usage-state.js";
import {
  isPlainRequestAbort,
  isProviderRequestSizeCeilingError,
  isTimeoutErrorMessage,
} from "./message-patterns.js";
import type { FailoverReason } from "./signal.js";

export const CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE = "cli_partial_output_rejected";
export const MODEL_CHAT_UNSUPPORTED_TEXT = "This model doesn't support chat; pick another model.";
export const MODEL_CHAT_REJECTED_CODE = "model_chat_rejected";
export const MODEL_CHAT_REJECTED_TEXT =
  "The provider lists this model but rejected a chat request. It may not be a chat model, or it isn't enabled for this account. Choose another model.";
export const AUTH_PROFILE_COOLDOWN_ERROR_CODE = "auth_profile_cooldown";
export const CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE = "cli_live_session_host_memory";
export const CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE = "cli_live_session_cleanup_timeout";
export const CLI_LIVE_SESSION_LIMIT_ERROR_CODE = "cli_live_session_limit";
export const CLI_LIVE_SESSION_REFUSAL_TEXT = new Map<unknown, string>([
  [
    CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE,
    "⚠️ This host is low on memory, so it could not start another session. Try again after active conversations finish.",
  ],
  [
    CLI_LIVE_SESSION_CLEANUP_TIMEOUT_ERROR_CODE,
    "⚠️ The previous session for this chat did not finish closing in time. Check for earlier results before resending your message.",
  ],
  [
    CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
    "⚠️ No session slot opened in time for this CLI attempt. Check for earlier results. If needed, resend your message after another session finishes.",
  ],
]);

export type CliTimeoutContext = {
  mode: "overall" | "no-output";
  timeoutSeconds: number;
  observedActivity: boolean;
  activeToolCount: number;
  backgroundTaskCount: number;
  compactionActive?: boolean;
};

export type FallbackAttemptRecord = ProviderModelRef & {
  plannedModel?: ProviderModelRef;
  reason: FailoverReason;
  status?: number;
  code?: string;
  authMode?: string;
  error?: string;
  /** The attempt's error is the underlying provider diagnostic, not a formatted failure. */
  errorIsProviderDiagnostic?: true;
  timeout?: FailoverError["timeout"];
  cliTimeout?: CliTimeoutContext;
  rateLimitProvider?: string;
  rateLimitRetriesExhausted?: number;
  rateLimitResetAt?: number;
  rateLimitAccounts?: RateLimitAccountResets;
};

export class FailoverError extends Error {
  readonly reason: FailoverReason;
  readonly provider?: string;
  readonly model?: string;
  readonly profileId?: string;
  readonly authMode?: string;
  readonly status?: number;
  readonly code?: string;
  readonly rawError?: string;
  readonly userMessage?: string;
  readonly providerAuthoredUserMessage?: true;
  readonly rateLimitRetriesExhausted?: number;
  readonly requestSizeCeiling: boolean;
  readonly authProfileFailure?: { allInCooldown: boolean };
  readonly sessionId?: string;
  readonly lane?: string;
  readonly suspend?: boolean;
  readonly cliTimeout?: CliTimeoutContext;
  readonly timeout?: Pick<AgentRunTerminalOutcome, "timeoutPhase" | "providerStarted"> & {
    retryCount?: number;
  };
  readonly attempts?: readonly FallbackAttemptRecord[];
  readonly requested?: { provider: string; model: string };
  readonly soonestCooldownExpiry?: number | null;
  readonly rateLimitResetAt?: number;
  readonly rateLimitAccounts?: RateLimitAccountResets;

  constructor(
    message: string,
    params: Omit<FailoverError, keyof Error | "requestSizeCeiling"> & { cause?: unknown },
  ) {
    super(message, { cause: params.cause });
    this.name = "FailoverError";
    this.reason = params.reason;
    this.provider = params.provider;
    this.model = params.model;
    this.profileId = params.profileId;
    this.authMode = params.authMode;
    this.status = params.status;
    this.code = params.code;
    this.rawError = params.rawError;
    this.userMessage = params.userMessage;
    this.providerAuthoredUserMessage = params.providerAuthoredUserMessage;
    this.rateLimitRetriesExhausted = params.rateLimitRetriesExhausted;
    this.requestSizeCeiling = isProviderRequestSizeCeilingError(params.rawError ?? message);
    this.authProfileFailure = params.authProfileFailure;
    this.sessionId = params.sessionId;
    this.lane = params.lane;
    this.suspend = params.suspend;
    this.cliTimeout = params.cliTimeout;
    this.timeout = params.timeout;
    this.attempts = params.attempts;
    this.requested = params.requested;
    this.soonestCooldownExpiry = params.soonestCooldownExpiry;
    this.rateLimitResetAt = params.rateLimitResetAt;
    this.rateLimitAccounts = params.rateLimitAccounts;
  }
}

export function findRequestedFallbackAttempt(
  failover: FailoverError | undefined,
): FallbackAttemptRecord | undefined {
  const requested = failover?.requested;
  if (!requested) {
    return undefined;
  }
  return failover.attempts?.findLast((attempt) => {
    const planned = attempt.plannedModel ?? attempt;
    return planned.provider === requested.provider && planned.model === requested.model;
  });
}

export function assertModelSupportsChat(
  chat: boolean | undefined,
  ref: { provider: string; model: string },
): void {
  if (chat === false) {
    throw new FailoverError(MODEL_CHAT_UNSUPPORTED_TEXT, {
      reason: "format",
      code: "model_chat_unsupported",
      ...ref,
    });
  }
}

export function isFailoverError(err: unknown): err is FailoverError {
  if (err instanceof FailoverError) {
    return true;
  }
  const candidate = asOptionalObjectRecord(err);
  return candidate?.name === "FailoverError" && typeof candidate.reason === "string";
}

export function findErrorProperty<T>(
  err: unknown,
  reader: (candidate: unknown) => T | undefined,
  seen: Set<object> = new Set(),
): T | undefined {
  const direct = reader(err);
  if (direct !== undefined) {
    return direct;
  }
  const candidate = asOptionalObjectRecord(err);
  if (!candidate || seen.has(candidate)) {
    return undefined;
  }
  seen.add(candidate);
  return (
    findErrorProperty(candidate.error, reader, seen) ??
    findErrorProperty(candidate.cause, reader, seen)
  );
}

export function isCliPartialOutputRejected(error: unknown): boolean {
  return (
    findErrorProperty(error, (candidate) =>
      isFailoverError(candidate) && candidate.code === CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE
        ? true
        : undefined,
    ) === true
  );
}

export function readDirectErrorCode(err: unknown): string | undefined {
  const candidate = asOptionalObjectRecord(err);
  if (!candidate) {
    return undefined;
  }
  const directCode = candidate.code;
  if (typeof directCode === "string") {
    return normalizeOptionalString(directCode);
  }
  // SAFETY: Optional chaining handles absent details; only string codes are accepted.
  const detailCode = (candidate.detail as { code?: unknown } | undefined)?.code;
  if (typeof detailCode === "string") {
    return normalizeOptionalString(detailCode);
  }
  const status = candidate.status;
  if (typeof status !== "string" || /^\d+$/.test(status)) {
    return undefined;
  }
  return normalizeOptionalString(status);
}

export function getFailoverErrorCode(err: unknown): string | undefined {
  return isFailoverError(err) ? err.code : findErrorProperty(err, readDirectErrorCode);
}

export function readDirectErrorMessage(err: unknown): string | undefined {
  if (err instanceof Error) {
    return err.message || undefined;
  }
  if (typeof err === "string") {
    return err || undefined;
  }
  if (typeof err === "number" || typeof err === "boolean" || typeof err === "bigint") {
    return String(err);
  }
  if (typeof err === "symbol") {
    return err.description;
  }
  return readStringField(asOptionalObjectRecord(err), "message") || undefined;
}

function getErrorMessage(err: unknown): string {
  return findErrorProperty(err, readDirectErrorMessage) ?? "";
}

function hasTimeoutHint(err: unknown): boolean {
  if (!err) {
    return false;
  }
  const record = asOptionalObjectRecord(err);
  if (readErrorName(err) === "TimeoutError" || (record?.status ?? record?.statusCode) === 408) {
    return true;
  }
  const message = getErrorMessage(err);
  return Boolean(message && !isPlainRequestAbort(message) && isTimeoutErrorMessage(message));
}

export function isTimeoutError(err: unknown): boolean {
  if (hasTimeoutHint(err)) {
    return true;
  }
  if (!err || typeof err !== "object" || readErrorName(err) !== "AbortError") {
    return false;
  }
  if ("abortCause" in err && err.abortCause === "timeout") {
    return true;
  }
  const cause = "cause" in err ? err.cause : undefined;
  const reason = "reason" in err ? err.reason : undefined;
  return hasTimeoutHint(cause) || hasTimeoutHint(reason);
}

export function isTimeoutFailover(err: unknown): boolean {
  return (
    isTimeoutError(err) ||
    (readErrorName(err) === "AbortError" && isPlainRequestAbort(getErrorMessage(err)))
  );
}

export function isSignalTimeoutReason(reason: unknown): boolean {
  try {
    return readErrorName(reason) === "TimeoutError";
  } catch {
    return false;
  }
}
