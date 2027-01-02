import {
  asDateTimestampMs,
  parseStrictNonNegativeInteger,
} from "@openclaw/normalization-core/number-coercion";
import {
  asOptionalObjectRecord,
  readStringField,
} from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isChannelRunAuthorizationError } from "../channels/message-access/run-authorization-error.js";
import { formatCliCommand } from "../cli/command-format.js";
import { isSqliteTranscriptMutationConflict } from "../config/sessions/session-mutation-conflict-error.js";
import { isSessionWorkStartInvalidatedError } from "../config/sessions/work-start-error.js";
import { isAgentRunStaleLifecycleError } from "../infra/agent-lifecycle-error.js";
import { copyErrorDiagnostic } from "../infra/error-diagnostics.js";
import { collectErrorGraphCandidates, readErrorName } from "../infra/errors.js";
import { isLocalStorageOutcomeError } from "../infra/sqlite-error-diagnostics.js";
import { SkillResourceDeliveryLimitError } from "../skills/runtime/resource-delivery-error.js";
import { readAgentTerminalSnapshot, withAgentTerminalSnapshot } from "./agent-terminal-snapshot.js";
import { failoverReasonFromClassification } from "./failover/classification-rules.js";
import {
  classifyFailoverSignal,
  extractFailoverSignalDetails,
  isUnclassifiedNoBodyHttpSignal,
} from "./failover/classify.js";
import {
  FailoverError,
  findErrorProperty,
  isFailoverError,
  isTimeoutError,
  isTimeoutFailover,
  readDirectErrorCode,
  readDirectErrorMessage,
  type CliTimeoutContext,
} from "./failover/error.js";
import { findLocalWorkerTaskFailure } from "./failover/local-preparation-error.js";
import {
  isPlainRequestAbort,
  resolveExecutionApprovalFailureMessage,
} from "./failover/message-patterns.js";
import { resolveRetryAfterMs } from "./failover/retry-evidence.js";
import type { FailoverClassification, FailoverReason, FailoverSignal } from "./failover/signal.js";
import { renderRateLimitRetryExhaustion } from "./failover/user-copy.js";
import {
  AgentHarnessModelRequestPolicyError,
  AgentHarnessSessionSupersededError,
  isAgentHarnessPreflightError,
} from "./harness/errors.js";
import { IsolatedCompletionError } from "./isolated-completion-error.js";
import { isRecordedModelFallbackStop } from "./model-fallback-stop.js";
import { isTranscriptContinuationUnsupportedError } from "./model-fallback-transcript-error.js";
import {
  PreparedModelRuntimeOwnerNotPublishedError,
  PreparedModelRuntimePluginGenerationSupersededError,
  type PreparedPluginGenerationFailure,
} from "./prepared-model-runtime-admission-errors.js";
import { buildProviderReauthCommand } from "./provider-reauth-command.js";
import {
  isSessionPlacementSettlementClosedError,
  isAgentRunSupersededAbortReason,
  readAgentRunAbortCause,
} from "./run-termination.js";
import { isSessionTranscriptTurnMismatchErrorMessage } from "./sessions/transcript-turn-error.js";

export {
  FailoverError,
  isFailoverError,
  isSignalTimeoutReason,
  isTimeoutError,
  type CliTimeoutContext,
  type FallbackAttemptRecord,
} from "./failover/error.js";

const MAX_FAILOVER_CAUSE_DEPTH = 25;
const MISSING_TOOL_RESULT_REASON = "missing_tool_result";
const MISSING_TOOL_RESULT_TEXT_RE = /native Codex tool\.call without a matching tool\.result/i;
const RUNTIME_COORDINATION_ERROR_NAMES = new Set([
  "CodexNodeExecServerDisconnectedError",
  "GatewayDrainingError",
  "NodeRunnerUpdateRequiredError",
  "WorkerRunnerUnavailableError",
  "WorkerRunnerCapacityError",
  "WorkerWorkspaceReconciliationError",
  "ActiveTurnClaimError",
  "SessionTranscriptProjectionUnavailableError",
  "CliHistoryOwnerChangedError",
  "SessionEntryChangedDuringReadError",
  "SessionTranscriptReadFenceError",
  "SqliteWorkerError",
  "SqliteSessionMutationConflictError",
  "SessionEntryLifecycleUpsertConflictError",
  "SessionCapabilityMetadataChangedError",
  "SessionDeliveryGenerationUnavailableError",
  "SessionDeliveryGenerationRevokedError",
]);

export { recordModelFallbackStop } from "./model-fallback-stop.js";

export function hasRecordedModelFallbackStop(error: unknown): boolean {
  return collectErrorGraphCandidates(error, resolveNestedErrors).some(isRecordedModelFallbackStop);
}

function isStoppedRequest(error: unknown): boolean {
  if (readErrorName(error) !== "AbortError") {
    return false;
  }
  const cause = readAgentRunAbortCause(error);
  return cause === "user-stop" || cause === "stop" || cause === "rpc";
}

export function hasModelFallbackStop(error: unknown): boolean {
  return (
    isSessionPlacementSettlementClosedError(error) ||
    isAgentRunSupersededAbortReason(error) ||
    collectErrorGraphCandidates(error, resolveNestedErrors).some(
      (candidate) =>
        isRecordedModelFallbackStop(candidate) ||
        isStoppedRequest(candidate) ||
        isSessionTranscriptTurnMismatchErrorMessage(readDirectErrorMessage(candidate)) ||
        (isFailoverError(candidate) && isCliTerminalStopCode(candidate.code)),
    )
  );
}

function resolveNestedErrors(candidate: Record<string, unknown>): unknown[] {
  const errors = candidate.errors;
  const nested = [candidate.error, candidate.cause, ...(Array.isArray(errors) ? errors : [])];
  try {
    nested.push(candidate.suppressed);
  } catch {}
  return nested;
}

function findCliFailoverError<T extends FailoverError>(
  err: unknown,
  match: (error: FailoverError) => T | undefined,
  seen: Set<object>,
): T | undefined {
  const direct = isFailoverError(err) ? match(err) : undefined;
  if (direct) {
    return direct;
  }
  if (!err || typeof err !== "object" || seen.has(err)) {
    return undefined;
  }
  seen.add(err);
  for (const value of resolveNestedErrors(err as Record<string, unknown>)) {
    const found = findCliFailoverError(value, match, seen);
    if (found) {
      return found;
    }
  }
  return undefined;
}

const CLI_TERMINAL_STOP_CODES = new Set(["cli_max_turns", "cli_turn_stopped"]);

export function isCliTerminalStopCode(code: string | undefined): boolean {
  return code !== undefined && CLI_TERMINAL_STOP_CODES.has(code);
}

export function findCliTerminalStopError(err: unknown): FailoverError | undefined {
  return findCliFailoverError(
    err,
    (error) => (isCliTerminalStopCode(error.code) ? error : undefined),
    new Set(),
  );
}

function hasCliTimeoutContext(error: FailoverError): error is FailoverError & {
  cliTimeout: CliTimeoutContext;
} {
  const context = error.cliTimeout;
  return Boolean(
    context &&
    (context.mode === "overall" || context.mode === "no-output") &&
    Number.isFinite(context.timeoutSeconds) &&
    context.timeoutSeconds >= 0 &&
    typeof context.observedActivity === "boolean" &&
    Number.isInteger(context.activeToolCount) &&
    context.activeToolCount >= 0 &&
    Number.isInteger(context.backgroundTaskCount) &&
    context.backgroundTaskCount >= 0,
  );
}

export function findCliTimeoutError(
  err: unknown,
): (FailoverError & { cliTimeout: CliTimeoutContext }) | undefined {
  return findCliFailoverError(
    err,
    (error) => (hasCliTimeoutContext(error) ? error : undefined),
    new Set(),
  );
}

export function resolveFailoverStatus(
  reason: FailoverReason,
  code?: string,
  message?: string,
): number | undefined {
  if (reason === "timeout" && isPlainRequestAbort(message, code)) {
    return undefined;
  }
  return normalizeFailoverStatus(FAILOVER_STATUS.get(reason), code);
}

function normalizeFailoverStatus(status: number | undefined, code?: string): number | undefined {
  return code === "selected_auth_profile_unavailable" ? undefined : status;
}

const FAILOVER_STATUS = new Map<FailoverReason, number>([
  ["billing", 402],
  ["server_error", 500],
  ["rate_limit", 429],
  ["overloaded", 503],
  ["auth", 401],
  ["auth_permanent", 403],
  ["timeout", 408],
  ["tls_certificate", 502],
  ["context_overflow", 413],
  ["format", 400],
  ["model_not_found", 404],
  ["session_expired", 410],
]);

function readDirectStatusCode(err: unknown): number | undefined {
  const record = asOptionalObjectRecord(err);
  const candidate = record?.status ?? record?.statusCode;
  if (typeof candidate === "number") {
    return candidate;
  }
  if (typeof candidate === "string") {
    return parseStrictNonNegativeInteger(candidate);
  }
  return undefined;
}

export function getFailoverHttpStatus(err: unknown): number | undefined {
  return findErrorProperty(err, readDirectStatusCode);
}

function readStableProviderErrorType(raw: string): string | undefined {
  const value = raw.trim();
  return /^[A-Z][A-Z0-9_:-]*$/.test(value) &&
    !/^(?:api|authentication|invalid_request|not_found|overloaded|permission|rate_limit|server)_error$/i.test(
      value,
    )
    ? value
    : undefined;
}

function readDirectErrorType(err: unknown): string | undefined {
  const record = asOptionalObjectRecord(err);
  if (!record) {
    return undefined;
  }
  const directType = record.errorType;
  if (typeof directType === "string") {
    return readStableProviderErrorType(directType);
  }
  const detailType = (record.detail as { type?: unknown } | undefined)?.type;
  if (typeof detailType === "string") {
    return readStableProviderErrorType(detailType);
  }
  const type = normalizeOptionalString(record.type);
  return type && !/^(?:error|exception)$/i.test(type)
    ? readStableProviderErrorType(type)
    : undefined;
}

function readDirectProvider(err: unknown): string | undefined {
  return normalizeOptionalString(asOptionalObjectRecord(err)?.provider);
}

function readDirectRateLimitResetAt(err: unknown): number | undefined {
  const candidate = asDateTimestampMs(asOptionalObjectRecord(err)?.rateLimitResetAt);
  return candidate !== undefined && candidate > 0 ? candidate : undefined;
}

function readDirectErrorDetails(err: unknown): string[] | undefined {
  const candidate = asOptionalObjectRecord(err);
  if (!candidate) {
    return undefined;
  }
  return extractFailoverSignalDetails(
    candidate.param,
    candidate.errorBody,
    candidate.body,
    candidate.detail,
    candidate.error,
  );
}

function hasSessionTranscriptWriterClaimRebound(
  err: unknown,
  seen: Set<object> = new Set(),
): boolean {
  if (readErrorName(err) === "SessionTranscriptWriterClaimReboundError") {
    return true;
  }
  const candidate = asOptionalObjectRecord(err);
  if (!candidate || seen.has(candidate)) {
    return false;
  }
  seen.add(candidate);
  return (
    hasSessionTranscriptWriterClaimRebound(candidate.error, seen) ||
    hasSessionTranscriptWriterClaimRebound(candidate.cause, seen) ||
    hasSessionTranscriptWriterClaimRebound(candidate.reason, seen)
  );
}

function readMissingToolResultMarker(err: unknown): true | undefined {
  const message = readDirectErrorMessage(err);
  if (message && MISSING_TOOL_RESULT_TEXT_RE.test(message)) {
    return true;
  }
  const record = asOptionalObjectRecord(err);
  for (const key of ["code", "reason", "status"] as const) {
    if (readStringField(record, key)?.trim() === MISSING_TOOL_RESULT_REASON) {
      return true;
    }
  }
  const output = readStringField(record, "output");
  if (output && MISSING_TOOL_RESULT_TEXT_RE.test(output)) {
    return true;
  }
  const resultReason = readStringField(asOptionalObjectRecord(record?.result), "reason");
  const detailReason = readStringField(asOptionalObjectRecord(record?.detail), "reason");
  if (resultReason === MISSING_TOOL_RESULT_REASON || detailReason === MISSING_TOOL_RESULT_REASON) {
    return true;
  }
  return undefined;
}

function hasMissingToolResultFailure(err: unknown): boolean {
  return findErrorProperty(err, readMissingToolResultMarker) === true;
}

function hasStaleAgentRunLifecycleFailure(err: unknown): boolean {
  return (
    findErrorProperty(err, (candidate) =>
      isAgentRunStaleLifecycleError(candidate) ? true : undefined,
    ) === true
  );
}

function hasRuntimeCoordinationFailure(err: unknown): boolean {
  if (isChannelRunAuthorizationError(err) || isLocalStorageOutcomeError(err)) {
    return true;
  }
  return collectErrorGraphCandidates(err, resolveNestedErrors).some(
    (candidate) =>
      candidate instanceof SkillResourceDeliveryLimitError ||
      isSessionWorkStartInvalidatedError(candidate) ||
      RUNTIME_COORDINATION_ERROR_NAMES.has(readErrorName(candidate)) ||
      resolveExecutionApprovalFailureMessage(readDirectErrorMessage(candidate)) !== undefined,
  );
}

function resolvePreparedModelRuntimeFailure(
  err: unknown,
): ModelFallbackErrorResolution | undefined {
  const candidates = collectErrorGraphCandidates(err, resolveNestedErrors);
  if (
    !candidates.some((candidate) => candidate instanceof PreparedModelRuntimeOwnerNotPublishedError)
  ) {
    return undefined;
  }
  const stop = { kind: "coordination", error: err } as const;
  try {
    const failure = candidates.find(
      (candidate) => candidate instanceof PreparedModelRuntimePluginGenerationSupersededError,
    )?.pluginGenerationFailure;
    if (
      failure === "owner_missing" ||
      failure === "refresh_required" ||
      failure === "generation_mismatch"
    ) {
      return { ...stop, pluginGenerationFailure: failure };
    }
  } catch {}
  return stop;
}

function hasDirectProviderFailureIdentity(err: unknown): boolean {
  if (isFailoverError(err)) {
    return true;
  }
  const signal = normalizeErrorSignal(err, undefined, "direct");
  return Boolean(signal.status || signal.code || signal.errorType || signal.provider);
}

export function isNonProviderRuntimeCoordinationError(err: unknown): boolean {
  return resolveModelFallbackError(err).kind === "coordination";
}

function normalizeErrorSignal(
  err: unknown,
  providerHint?: string,
  scope: "direct" | "nested" = "nested",
): FailoverSignal {
  if (scope === "nested" && err instanceof IsolatedCompletionError && err.cause) {
    return { ...err.cause, message: err.cause.message ?? err.message };
  }
  const read = <T>(reader: (candidate: unknown) => T | undefined) =>
    scope === "direct" ? reader(err) : findErrorProperty(err, reader);
  const message = read(readDirectErrorMessage);
  const code = read(readDirectErrorCode);
  return {
    status: normalizeFailoverStatus(read(readDirectStatusCode), code),
    code,
    errorType: read(readDirectErrorType),
    message: message || undefined,
    provider: read(readDirectProvider) ?? providerHint,
    details: readDirectErrorDetails(err),
  };
}

function getNestedErrorCandidates(err: unknown): unknown[] {
  const candidate = asOptionalObjectRecord(err);
  return [candidate?.error, candidate?.cause].filter(
    (value): value is unknown => value !== undefined && value !== err,
  );
}

function isFormatClassification(classification: FailoverClassification | null): boolean {
  return classification?.kind === "reason" && classification.reason === "format";
}

function decideNestedFormatOverride(
  candidate: unknown,
  inheritedStatus: number | undefined,
  seen: Set<object>,
  depth: number,
): boolean | null {
  if (depth > MAX_FAILOVER_CAUSE_DEPTH) {
    return null;
  }
  if (candidate && typeof candidate === "object") {
    if (seen.has(candidate)) {
      return null;
    }
    seen.add(candidate);
  }

  const directSignal = normalizeErrorSignal(candidate, undefined, "direct");
  const nestedCandidates = getNestedErrorCandidates(candidate);
  const nestedStatus = directSignal.status ?? inheritedStatus;
  const hasDirectMessage = Boolean(directSignal.message?.trim());
  if (
    hasDirectMessage &&
    isUnclassifiedNoBodyHttpSignal({ ...directSignal, status: nestedStatus })
  ) {
    return true;
  }
  if (hasDirectMessage && (nestedCandidates.length === 0 || classifyFailoverSignal(directSignal))) {
    return false;
  }
  for (const nestedCandidate of nestedCandidates) {
    const decision = decideNestedFormatOverride(nestedCandidate, nestedStatus, seen, depth + 1);
    if (decision !== null) {
      return decision;
    }
  }
  return null;
}

function resolveFailoverClassificationFromErrorInternal(
  err: unknown,
  seen: Set<object>,
  depth: number,
  providerHint?: string,
): FailoverClassification | null {
  if (depth > MAX_FAILOVER_CAUSE_DEPTH) {
    return null;
  }
  if (err && typeof err === "object") {
    if (seen.has(err)) {
      return null;
    }
    seen.add(err);
  }
  if (isFailoverError(err)) {
    const classification = classifyFailoverSignal({
      ...normalizeErrorSignal(err, providerHint),
      message: err.rawError ?? err.message,
    });
    return {
      kind: "reason",
      reason: err.reason,
      ...(classification?.kind === "reason"
        ? {
            sameModelRetry: classification.sameModelRetry,
            retryDelaysMs: classification.retryDelaysMs,
          }
        : {}),
    };
  }
  const signal = normalizeErrorSignal(err, providerHint);
  const classification = classifyFailoverSignal(signal);
  const nestedCandidates = getNestedErrorCandidates(err);

  if (!classification || classification.kind === "context_overflow") {
    for (const candidate of nestedCandidates) {
      const nestedClassification = resolveFailoverClassificationFromErrorInternal(
        candidate,
        seen,
        depth + 1,
        providerHint,
      );
      if (nestedClassification) {
        return nestedClassification;
      }
    }
  }

  if (isFormatClassification(classification)) {
    for (const candidate of nestedCandidates) {
      const shouldClearFormat = decideNestedFormatOverride(
        candidate,
        signal.status,
        seen,
        depth + 1,
      );
      if (shouldClearFormat === true) {
        return null;
      }
      if (shouldClearFormat === false) {
        break;
      }
    }
  }

  if (classification) {
    return classification;
  }

  if (isTimeoutFailover(err)) {
    return {
      kind: "reason",
      reason: "timeout",
    };
  }
  return null;
}

export function resolveFailoverClassificationFromError(
  err: unknown,
  providerHint?: string,
): FailoverClassification | null {
  if (
    isAgentHarnessPreflightError(err) ||
    findLocalWorkerTaskFailure(err) ||
    collectErrorGraphCandidates(err, resolveNestedErrors).some(
      (candidate) =>
        candidate instanceof AgentHarnessModelRequestPolicyError || isStoppedRequest(candidate),
    )
  ) {
    return null;
  }
  if (!isFailoverError(err) && hasRuntimeCoordinationFailure(err)) {
    return null;
  }
  return resolveFailoverClassificationFromErrorInternal(err, new Set<object>(), 0, providerHint);
}

export function resolveFailoverReasonFromError(
  err: unknown,
  providerHint?: string,
): FailoverReason | null {
  return failoverReasonFromClassification(
    resolveFailoverClassificationFromError(err, providerHint),
  );
}

export function buildFailoverRemediationHint(err: unknown): string | undefined {
  if (!isFailoverError(err) || err.code === "selected_auth_profile_unavailable") {
    return undefined;
  }
  if (err.reason !== "auth" && err.reason !== "auth_permanent") {
    return undefined;
  }
  const provider = err.provider?.trim();
  if (!provider) {
    return undefined;
  }
  if (provider === "google-gemini-cli") {
    return `Authenticate in Gemini CLI directly, or configure a supported Google API key with: ${formatCliCommand("openclaw configure")}`;
  }
  const command = buildProviderReauthCommand(provider);
  return command ? `Re-authenticate with: ${command}` : undefined;
}

export function describeFailoverError(err: unknown): {
  message: string;
  rawError?: string;
  timeout?: FailoverError["timeout"];
  cliTimeout?: CliTimeoutContext;
  rateLimitRetriesExhausted?: number;
  rateLimitResetAt?: number;
  rateLimitAccounts?: FailoverError["rateLimitAccounts"];
  reason?: FailoverReason;
  status?: number;
  code?: string;
  provider?: string;
  model?: string;
  profileId?: string;
  authMode?: string;
  sessionId?: string;
  lane?: string;
} {
  const localFailure = findLocalWorkerTaskFailure(err);
  if (localFailure) {
    return { message: localFailure.message };
  }
  if (isAgentHarnessPreflightError(err)) {
    return { message: err.message };
  }
  if (isFailoverError(err)) {
    return {
      message: err.message,
      rawError: err.rawError,
      timeout: err.timeout,
      cliTimeout: err.cliTimeout,
      rateLimitRetriesExhausted: err.rateLimitRetriesExhausted,
      rateLimitResetAt: err.rateLimitResetAt,
      rateLimitAccounts: err.rateLimitAccounts,
      reason: err.reason,
      status: normalizeFailoverStatus(err.status, err.code),
      code: err.code,
      provider: err.provider,
      model: err.model,
      profileId: err.profileId,
      authMode: err.authMode,
      sessionId: err.sessionId,
      lane: err.lane,
    };
  }
  const signal = normalizeErrorSignal(err);
  const message = signal.message ?? String(err);
  const reason = resolveFailoverReasonFromError(err) ?? undefined;
  const rateLimitResetAt =
    reason === "rate_limit" ? findErrorProperty(err, readDirectRateLimitResetAt) : undefined;
  return {
    message,
    ...(rateLimitResetAt !== undefined ? { rateLimitResetAt } : {}),
    reason,
    status: signal.status,
    code: signal.code,
    provider: signal.provider,
  };
}

type FailoverErrorContext = {
  rateLimitAccounts?: FailoverError["rateLimitAccounts"];
  rateLimitRetriesExhausted?: number;
  provider?: string;
  model?: string;
  profileId?: string;
  authMode?: string;
  sessionId?: string;
  lane?: string;
  timeout?: FailoverError["timeout"];
};

type ModelFallbackErrorResolution =
  | { kind: "failover"; error: FailoverError }
  | { kind: "terminal"; error: unknown }
  | {
      kind: "coordination";
      error: unknown;
      pluginGenerationFailure?: PreparedPluginGenerationFailure;
    }
  | { kind: "unknown"; error: unknown };

/**
 * Rate-limit exhaustion copy is diagnostic, never terminal identity: when the
 * caught error is (or wraps) a TranscriptContinuationUnsupportedError, its
 * verbatim message must stay the terminal error text so downstream
 * transcript-rejection classification keeps the typed identity intact.
 */
function resolveRateLimitExhaustionTerminalMessage(
  context: FailoverErrorContext | undefined,
  err: unknown,
  message: string,
): string {
  if (isTranscriptContinuationUnsupportedError(err)) {
    return message;
  }
  const cause = (err as { cause?: unknown } | null | undefined)?.cause;
  if (isTranscriptContinuationUnsupportedError(cause)) {
    return message;
  }
  return renderRateLimitRetryExhaustion(context?.rateLimitRetriesExhausted) ?? message;
}

export function coerceToFailoverError(
  err: unknown,
  context?: FailoverErrorContext,
): FailoverError | null {
  if (isFailoverError(err)) {
    if (findLocalWorkerTaskFailure(err)) {
      return null;
    }
    const status = normalizeFailoverStatus(err.status, err.code);
    if (
      !Object.is(status, err.status) ||
      (context?.authMode && !err.authMode) ||
      (context?.timeout && !err.timeout) ||
      context?.rateLimitAccounts ||
      context?.rateLimitRetriesExhausted !== undefined
    ) {
      const message = typeof err.message === "string" ? err.message : String(err);
      const enriched = new FailoverError(
        resolveRateLimitExhaustionTerminalMessage(context, err, message),
        {
          reason: err.reason,
          provider: err.provider,
          model: err.model,
          profileId: err.profileId,
          authMode: err.authMode ?? context?.authMode,
          status,
          code: err.code,
          userMessage: err.userMessage,
          providerAuthoredUserMessage: err.providerAuthoredUserMessage,
          rawError:
            err.rawError ??
            (context?.rateLimitRetriesExhausted !== undefined ? message : undefined),
          rateLimitRetriesExhausted:
            context?.rateLimitRetriesExhausted ?? err.rateLimitRetriesExhausted,
          authProfileFailure: err.authProfileFailure,
          sessionId: err.sessionId,
          lane: err.lane,
          cause: err.cause,
          suspend: err.suspend,
          cliTimeout: err.cliTimeout,
          timeout: err.timeout ?? context?.timeout,
          attempts: err.attempts,
          requested: err.requested,
          soonestCooldownExpiry: err.soonestCooldownExpiry,
          rateLimitResetAt: err.rateLimitResetAt,
          rateLimitAccounts: context?.rateLimitAccounts ?? err.rateLimitAccounts,
        },
      );
      copyErrorDiagnostic(err, enriched);
      return withAgentTerminalSnapshot(enriched, readAgentTerminalSnapshot(err));
    }
    return err;
  }
  const reason = resolveFailoverReasonFromError(err, context?.provider);
  if (!reason) {
    return null;
  }

  const signal = normalizeErrorSignal(err);
  const message = signal.message ?? String(err);
  const code = signal.code;
  const status =
    signal.status ??
    resolveFailoverStatus(
      reason,
      code,
      context?.timeout || (isPlainRequestAbort(message, code) && isTimeoutError(err))
        ? undefined
        : message,
    );
  const structuredResetAt =
    reason === "rate_limit" ? findErrorProperty(err, readDirectRateLimitResetAt) : undefined;
  const retryAfterMs =
    reason === "rate_limit" && structuredResetAt === undefined
      ? resolveRetryAfterMs(message, Date.now(), err)
      : undefined;

  const shouldSuspend =
    Boolean(context?.sessionId) && (reason === "rate_limit" || reason === "billing");

  return withAgentTerminalSnapshot(
    new FailoverError(resolveRateLimitExhaustionTerminalMessage(context, err, message), {
      reason,
      rateLimitRetriesExhausted: context?.rateLimitRetriesExhausted,
      rateLimitResetAt:
        structuredResetAt ?? (retryAfterMs === undefined ? undefined : Date.now() + retryAfterMs),
      provider: context?.provider ?? signal.provider,
      model: context?.model,
      profileId: context?.profileId,
      authMode: context?.authMode,
      sessionId: context?.sessionId,
      lane: context?.lane,
      status,
      code,
      rawError: message,
      cause: err instanceof Error ? err : undefined,
      timeout: context?.timeout,
      suspend: shouldSuspend,
    }),
    readAgentTerminalSnapshot(err),
  );
}

export function resolveModelFallbackError(
  err: unknown,
  context?: FailoverErrorContext,
): ModelFallbackErrorResolution {
  if (
    err instanceof AgentHarnessSessionSupersededError ||
    isSqliteTranscriptMutationConflict(err)
  ) {
    return { kind: "coordination", error: err };
  }
  const publicationFailure = resolvePreparedModelRuntimeFailure(err);
  if (publicationFailure) {
    return publicationFailure;
  }
  if (hasRuntimeCoordinationFailure(err) || findLocalWorkerTaskFailure(err)) {
    return { kind: "coordination", error: err };
  }
  const staleLifecycleFailure = hasStaleAgentRunLifecycleFailure(err);
  if (
    staleLifecycleFailure &&
    (isAgentRunStaleLifecycleError(err) || !hasDirectProviderFailureIdentity(err))
  ) {
    return { kind: "coordination", error: err };
  }
  if (hasSessionTranscriptWriterClaimRebound(err)) {
    return { kind: "coordination", error: err };
  }
  if (hasModelFallbackStop(err)) {
    return { kind: "terminal", error: err };
  }
  if (isAgentHarnessPreflightError(err)) {
    return { kind: "coordination", error: err };
  }
  const failoverError = coerceToFailoverError(err, context);
  if (failoverError) {
    return { kind: "failover", error: failoverError };
  }
  if (hasMissingToolResultFailure(err) || staleLifecycleFailure) {
    return { kind: "coordination", error: err };
  }
  return { kind: "unknown", error: err };
}
