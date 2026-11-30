// Error identity and timeout recognition must not load logging or provider runtime.
import { readErrorName } from "@openclaw/normalization-core/error-coercion";
import {
  asOptionalObjectRecord,
  readStringField,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AgentRunTerminalOutcome } from "../agent-run-terminal-outcome.types.js";
import type { RateLimitAccountResets } from "../auth-profiles/usage-state.js";
import { isProviderRequestSizeCeilingError, isTimeoutErrorMessage } from "./message-patterns.js";
import type { FailoverReason } from "./signal.js";

const ABORT_TIMEOUT_RE = /request was aborted|request aborted/i;

export const CLI_PARTIAL_OUTPUT_REJECTED_ERROR_CODE = "cli_partial_output_rejected";
export const MODEL_CHAT_UNSUPPORTED_TEXT = "This model doesn't support chat; pick another model.";
/** A listed model failed its chat request; see `isListedModelChatRejection`. */
export const MODEL_CHAT_REJECTED_CODE = "model_chat_rejected";
export const MODEL_CHAT_REJECTED_TEXT =
  "The provider lists this model but rejected a chat request. It may not be a chat model, or it isn't enabled for this account. Choose another model.";
/** Host-authored planner diagnostic that names a saved login; never provider reply copy. */
export const AUTH_PROFILE_COOLDOWN_ERROR_CODE = "auth_profile_cooldown";
/** The selected model route does not accept the account's credential class. */
export const MODEL_ROUTE_AUTH_INCOMPATIBLE_CODE = "model_route_auth_incompatible";
/** Auth failure codes that signing in again cannot fix, so they get no re-authentication hint. */
export const NO_REAUTH_HINT_ERROR_CODES: ReadonlySet<unknown> = new Set([
  "selected_auth_profile_unavailable",
  MODEL_ROUTE_AUTH_INCOMPATIBLE_CODE,
]);
/** The host refused another warm CLI process because its free memory is low. */
export const CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE = "cli_live_session_host_memory";
/** The host refused another warm CLI process because every process slot is busy. */
export const CLI_LIVE_SESSION_LIMIT_ERROR_CODE = "cli_live_session_limit";
/** Host-authored copy for these refusals; no provider request was sent. */
export const CLI_LIVE_SESSION_REFUSAL_TEXT = new Map<unknown, string>([
  [
    CLI_LIVE_SESSION_HOST_MEMORY_ERROR_CODE,
    "⚠️ This host is low on memory, so it could not start another session. Try again after active conversations finish.",
  ],
  [
    CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
    "⚠️ This host is already running as many sessions as it allows, so it could not start another one. Try again after active conversations finish.",
  ],
]);

export type CliTimeoutContext = {
  mode: "overall" | "no-output";
  timeoutSeconds: number;
  observedActivity: boolean;
  activeToolCount: number;
  backgroundTaskCount: number;
  /** Native compaction (or similar backend maintenance) is running: silent but busy. */
  compactionActive?: boolean;
};

export type FallbackAttemptRecord = {
  provider: string;
  model: string;
  reason: FailoverReason;
  status?: number;
  code?: string;
  authMode?: string;
  error?: string;
  rateLimitRetriesExhausted?: number;
  rateLimitResetAt?: number;
  rateLimitAccounts?: RateLimitAccountResets;
};

/** Structured error used to carry model fallback/failover metadata across layers. */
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
  /** A provider-formatted notice can accompany its sanitized response diagnostics. */
  readonly providerAuthoredUserMessage?: true;
  /** Controller-owned count exhaustion; zero means retries were disabled. Not a provider fact. */
  readonly rateLimitRetriesExhausted?: number;
  // Preserve the provider fact before the message becomes user-facing copy.
  readonly requestSizeCeiling: boolean;
  readonly authProfileFailure?: { allInCooldown: boolean };
  // Preserve request attribution through exhausted-failover wrappers.
  readonly sessionId?: string;
  readonly lane?: string;
  readonly suspend?: boolean;
  readonly cliTimeout?: CliTimeoutContext;
  // Actual timeout presence is independent of both its phase and the retry category.
  readonly timeout?: Pick<AgentRunTerminalOutcome, "timeoutPhase" | "providerStarted">;
  readonly attempts?: readonly FallbackAttemptRecord[];
  /** The route the person asked for; reply copy describes its attempt, not the last fallback. */
  readonly requested?: { provider: string; model: string };
  readonly soonestCooldownExpiry?: number | null;
  /** Absolute provider reset, preserved when diagnostics become user-facing text. */
  readonly rateLimitResetAt?: number;
  /** Which account resets first when every account is limited; the reset above stays enforced. */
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

/** Return true for native or serialized failover errors. */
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

/** Preserve the producer's output decision through cancellation and cleanup wrappers. */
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
  // A typed failure owns its code, including absence; only raw errors search causes.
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
  if (readErrorName(err) === "TimeoutError") {
    return true;
  }
  const message = getErrorMessage(err);
  return Boolean(message && isTimeoutErrorMessage(message));
}

export function isTimeoutError(err: unknown): boolean {
  if (hasTimeoutHint(err)) {
    return true;
  }
  if (!err || typeof err !== "object" || readErrorName(err) !== "AbortError") {
    return false;
  }
  const message = getErrorMessage(err);
  if (message && ABORT_TIMEOUT_RE.test(message)) {
    return true;
  }
  const cause = "cause" in err ? err.cause : undefined;
  const reason = "reason" in err ? err.reason : undefined;
  return hasTimeoutHint(cause) || hasTimeoutHint(reason);
}

/** Return true when an abort-signal reason is an intentional timeout; plain AbortError is a cancellation, not a timeout. */
export function isSignalTimeoutReason(reason: unknown): boolean {
  try {
    return readErrorName(reason) === "TimeoutError";
  } catch {
    return false;
  }
}
