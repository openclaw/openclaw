import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE } from "../../packages/agent-core/src/errors.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isCronTerminalAbortReasonText } from "../cron/service/execution-errors.js";
import { renewAgentRunDeadline } from "../infra/agent-run-deadline.js";
import { formatErrorMessage, toErrorObject } from "../infra/errors.js";
import { isCommandLaneTaskTimeoutError } from "../process/command-queue.js";
import { findAgentRunTerminalOutcome } from "./agent-run-terminal-error.js";
import { isDefaultAgentRuntimeId, normalizeOptionalAgentRuntimeId } from "./agent-runtime-id.js";
import { readAgentTerminalSnapshot, withAgentTerminalSnapshot } from "./agent-terminal-snapshot.js";
import { externalCliDiscoveryForProviders } from "./auth-profiles/external-cli-discovery.js";
import { isOpenClawAbortableWrapper } from "./embedded-agent-runner/run/abortable.js";
import {
  FailoverError,
  buildFailoverRemediationHint,
  coerceToFailoverError,
  describeFailoverError,
  hasModelFallbackStop,
  isFailoverError,
  resolveModelFallbackError,
  type FallbackAttemptRecord,
} from "./failover-error.js";
import type { MODEL_MEMORY_FAILURE_NOTICE } from "./failover/assistant-request-failure-copy.js";
import { isLikelyContextOverflowError } from "./failover/classify.js";
import {
  AUTH_PROFILE_COOLDOWN_ERROR_CODE,
  CLI_LIVE_SESSION_LIMIT_ERROR_CODE,
} from "./failover/error.js";
import {
  AgentHarnessToolPolicyError,
  MissingAgentHarnessError,
  isAgentHarnessPreflightError,
  resolveAgentHarnessPreflightOwner,
} from "./harness/errors.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import { getRegisteredAgentHarness } from "./harness/registry.js";
import { LiveSessionModelSwitchError } from "./live-model-switch-error.js";
import {
  logModelFallbackChainStopped,
  logModelFallbackDecision,
  type ModelFallbackChainStopReason,
  type ModelFallbackStepFields,
} from "./model-fallback-observation.js";
import type { TranscriptContinuationUnsupportedError } from "./model-fallback-transcript-error.js";
import {
  MODEL_FALLBACK_SKIPPED_CODE,
  type FallbackAttempt,
  type ModelCandidate,
  type ModelFallbackCandidate,
  type ModelFallbackAttemptProvenance,
  type ModelFallbackResultClassification,
} from "./model-fallback.types.js";
import { isCliRuntimeAlias } from "./model-runtime-aliases.js";
import { isCliProvider } from "./model-selection-cli.js";
import {
  isAgentRunDirectAbortReason,
  isAgentRunRestartAbortReason,
  isAgentRunSupersededAbortReason,
  isSessionPlacementSettlementClosedError,
} from "./run-termination.js";
import { isSandboxProvisioningError } from "./sandbox/provisioning-error.js";
import {
  runWithDeferredSessionSuspension,
  suspendSession,
  type SessionSuspensionParams,
} from "./session-suspension.js";

type FailoverAttribution = {
  runId?: string;
  sessionId?: string;
  lane?: string;
};

type FallbackSummaryAttempt = FallbackAttempt & FallbackAttemptRecord;
type FallbackSummaryError = FailoverError & {
  readonly attempts: readonly FallbackSummaryAttempt[];
  readonly soonestCooldownExpiry: number | null;
};

export function isFallbackSummaryError(err: unknown): err is FallbackSummaryError {
  return (
    isFailoverError(err) && Array.isArray(err.attempts) && err.soonestCooldownExpiry !== undefined
  );
}

export type ModelFallbackProbeOptions = {
  allowTransientCooldownProbe?: boolean;
  releaseUnstartedProbe?: () => void;
};

export type ModelFallbackRunOptions = ModelFallbackProbeOptions & {
  previousAttempts?: readonly FallbackAttempt[];
  isFinalFallbackAttempt?: boolean;
  configuredFallbackProfileId?: string;
  modelRoutingProvenance: ModelFallbackAttemptProvenance;
};

export function resolveFallbackAuthScope(params: {
  userLockedAuthProfileId?: string;
  profileIds?: readonly string[];
}): string | undefined {
  return params.userLockedAuthProfileId || params.profileIds?.find((id) => id.trim())?.trim();
}

export type ModelFallbackRuntimeContext = {
  cfg?: OpenClawConfig;
  agentId?: string;
  sessionKey?: string;
  resolveAgentHarnessRuntimeOverride?: (provider: string, model: string) => string | undefined;
  prepareAgentHarnessRuntime?: (params: {
    provider: string;
    model: string;
    agentHarnessRuntimeOverride?: string;
  }) => Promise<void> | void;
};

export type ModelFallbackRunFn<T> = (
  provider: string,
  model: string,
  options?: ModelFallbackRunOptions,
) => Promise<T>;

export type ModelFallbackErrorHandler = (
  attempt: ModelCandidate & {
    error: unknown;
    attempt: number;
    total: number;
  },
) => void | Promise<void>;

export type ModelFallbackStepHandler = (step: ModelFallbackStepFields) => void | Promise<void>;

type ModelFallbackAttemptClassification =
  | ModelFallbackResultClassification
  | { stopReason: ModelFallbackChainStopReason };

export type ModelFallbackResultClassifier<T> = (attempt: {
  result: T;
  provider: string;
  model: string;
  attempt: number;
  total: number;
}) => ModelFallbackAttemptClassification | Promise<ModelFallbackAttemptClassification>;

export type ModelFallbackClassifiedResult<T> = ModelCandidate & { result: T };

export type ModelFallbackRunResult<T> = ModelFallbackClassifiedResult<T> & {
  outcome: "completed" | "exhausted";
  attempts: FallbackAttempt[];
  /**
   * A typed transcript rejection the chain captured but did not rethrow
   * because the exhaustion result carried a provider-refusal code. The
   * attempts array stringifies errors, so this typed handle is the only
   * way the caller can render the rejection verbatim at the terminal.
   */
  transcriptRejection?: TranscriptContinuationUnsupportedError;
};

export type ModelFallbackExhaustionResult<T> = ModelFallbackClassifiedResult<T> & {
  priority: number;
};

export type ModelFallbackAuthRuntime = typeof import("./auth-profiles.runtime.js");

export function isTranscriptNotContinuableError(err: unknown): boolean {
  return (
    Boolean(err) &&
    typeof err === "object" &&
    (err as { code?: unknown }).code === TRANSCRIPT_NOT_CONTINUABLE_ERROR_CODE
  );
}

function isTerminalAbortCandidate(candidate: unknown): boolean {
  if (typeof candidate === "string") {
    return isCronTerminalAbortReasonText(candidate);
  }
  if (!(candidate instanceof Error)) {
    return false;
  }
  return (
    isAgentRunRestartAbortReason(candidate) ||
    candidate.name === "TimeoutError" ||
    candidate.name === "ClientDisconnectError" ||
    isCronTerminalAbortReasonText(candidate.message)
  );
}

function isTerminalAbortFromError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  if (isAgentRunRestartAbortReason(err)) {
    return true;
  }
  if (err.name !== "AbortError") {
    return false;
  }
  const causeCandidates = [err.cause, err.cause instanceof Error ? err.cause.cause : undefined];
  if (causeCandidates.some(isAgentRunRestartAbortReason)) {
    return true;
  }
  return isOpenClawAbortableWrapper(err) && causeCandidates.some(isTerminalAbortCandidate);
}

function resolveChainStopReason(params: {
  err: unknown;
  harnessPreflight: boolean;
  captureHarnessPreflight?: boolean;
  callerSignalAborted: boolean;
}): ModelFallbackChainStopReason | undefined {
  const { err } = params;
  if (findAgentRunTerminalOutcome(err)?.status === "timeout") {
    return "agent_run_terminal_timeout";
  }
  if (isCommandLaneTaskTimeoutError(err)) {
    return "command_lane_task_timeout";
  }
  if (params.harnessPreflight && !params.captureHarnessPreflight) {
    return "agent_harness_preflight";
  }
  if (isSandboxProvisioningError(err)) {
    return "sandbox_provisioning";
  }
  if (params.callerSignalAborted) {
    return "caller_signal_aborted";
  }
  if (isAgentRunDirectAbortReason(err)) {
    return "agent_run_direct_abort";
  }
  if (isAgentRunRestartAbortReason(err)) {
    return "agent_run_restart_abort";
  }
  return isAgentRunSupersededAbortReason(err)
    ? "agent_run_superseded_abort"
    : isSessionPlacementSettlementClosedError(err)
      ? "session_placement_settlement_closed"
      : isTerminalAbortFromError(err)
        ? "terminal_abort_wrapper"
        : undefined;
}

export async function runFallbackAttempt<T>(
  params: ModelCandidate & {
    run: ModelFallbackRunFn<T>;
    captureHarnessPreflight?: boolean;
    options?: ModelFallbackRunOptions;
    deferSessionSuspension?: boolean;
    onDeferredSessionSuspension?: (params: SessionSuspensionParams) => void;
    attribution?: FailoverAttribution;
    abortSignal?: AbortSignal;
    attempts: FallbackAttempt[];
    classifyResult?: ModelFallbackResultClassifier<T>;
    attempt: number;
    total: number;
  },
): Promise<
  | { success: ModelFallbackRunResult<T>; stopped?: true }
  | {
      error: unknown;
      classifiedResult?: ModelFallbackClassifiedResult<T>;
      exhaustionResult?: ModelFallbackExhaustionResult<T>;
      classificationCode?: string;
    }
> {
  if (params.attempt > 1) {
    if (params.abortSignal?.aborted) {
      params.options?.releaseUnstartedProbe?.();
      params.abortSignal.throwIfAborted();
    }
    renewAgentRunDeadline(params.attribution?.runId);
  }
  const candidate = { provider: params.provider, model: params.model };
  const context = { ...candidate, ...params.attribution };
  let result: T;
  try {
    const run = () =>
      params.options
        ? params.run(params.provider, params.model, params.options)
        : params.run(params.provider, params.model);
    result = params.deferSessionSuspension
      ? await runWithDeferredSessionSuspension(run, params.onDeferredSessionSuspension)
      : await run();
  } catch (err) {
    const harnessPreflight = isAgentHarnessPreflightError(err);
    const chainStopReason = resolveChainStopReason({
      err,
      harnessPreflight,
      captureHarnessPreflight: params.captureHarnessPreflight,
      callerSignalAborted: params.abortSignal?.aborted === true,
    });
    if (chainStopReason) {
      logModelFallbackChainStopped({
        reason: chainStopReason,
        ...context,
        error: err,
        abortSignal: params.abortSignal,
      });
      throw err;
    }
    let candidateError = err;
    if (!harnessPreflight) {
      const fallbackError = resolveModelFallbackError(err, context);
      if (fallbackError.kind === "coordination") {
        logModelFallbackChainStopped({
          reason: "local_runtime_coordination",
          ...context,
          error: err,
          pluginGenerationFailure: fallbackError.pluginGenerationFailure,
        });
        throw err;
      }
      candidateError = fallbackError.error;
    }
    if (hasModelFallbackStop(candidateError)) {
      throw candidateError;
    }
    return { error: candidateError };
  }
  const classification = await params.classifyResult?.({
    result,
    ...candidate,
    attempt: params.attempt,
    total: params.total,
  });
  const attemptError = resolveResultClassificationError(classification, context);
  if (attemptError && params.abortSignal?.aborted) {
    throw toErrorObject(attemptError, "Non-Error thrown");
  }
  if (hasModelFallbackStop(attemptError)) {
    throw attemptError;
  }
  const buildClassifiedResult = () => ({
    result,
    ...candidate,
  });
  if (!attemptError) {
    const stopReason =
      classification && "stopReason" in classification ? classification.stopReason : undefined;
    if (stopReason && params.total > 1) {
      logModelFallbackChainStopped({ reason: stopReason, ...context });
    }
    return {
      ...(stopReason ? { stopped: true as const } : {}),
      success: {
        outcome: "completed",
        ...buildClassifiedResult(),
        attempts: params.attempts,
      },
    };
  }
  const preserveResultOnExhaustion =
    classification &&
    "preserveResultOnExhaustion" in classification &&
    classification.preserveResultOnExhaustion === true;
  const classificationCode =
    classification && "code" in classification ? classification.code : undefined;
  return {
    error: attemptError,
    classificationCode,
    classifiedResult: buildClassifiedResult(),
    ...(preserveResultOnExhaustion
      ? {
          exhaustionResult: {
            ...buildClassifiedResult(),
            priority: classification.preserveResultPriority ?? 0,
          },
        }
      : {}),
  };
}

function resolveResultClassificationError(
  classification: ModelFallbackAttemptClassification,
  context: ModelCandidate & FailoverAttribution,
) {
  if (!classification || "stopReason" in classification) {
    return null;
  }
  if ("error" in classification) {
    return classification.error;
  }
  const message = normalizeOptionalString(classification.message);
  return message
    ? withAgentTerminalSnapshot(
        new FailoverError(message, {
          reason: classification.reason ?? "unknown",
          ...context,
          status: classification.status,
          code: classification.code,
          rawError: classification.rawError,
          rateLimitRetriesExhausted: classification.rateLimitRetriesExhausted,
          rateLimitResetAt: classification.rateLimitResetAt,
        }),
        classification.agentTerminal,
      )
    : null;
}

export function resolveNextFallbackCandidateIndex(params: {
  candidates: readonly ModelCandidate[];
  currentIndex: number;
  excludedProviders: ReadonlySet<string>;
}): number {
  for (let index = params.currentIndex + 1; index < params.candidates.length; index += 1) {
    const candidate = params.candidates[index];
    if (candidate && !params.excludedProviders.has(candidate.provider)) {
      return index;
    }
  }
  return params.candidates.length;
}

export function resolveHarnessPreflightFallbackIndex(params: {
  error: unknown;
  candidates: readonly ModelCandidate[];
  currentIndex: number;
  excludedProviders: ReadonlySet<string>;
  runtime: Pick<
    ModelFallbackRuntimeContext,
    "cfg" | "agentId" | "sessionKey" | "resolveAgentHarnessRuntimeOverride"
  >;
}): number | undefined {
  if (params.error instanceof AgentHarnessToolPolicyError) {
    const next = resolveNextFallbackCandidateIndex(params);
    return next < params.candidates.length ? next : undefined;
  }
  const failedHarnessId = resolveAgentHarnessPreflightOwner(params.error);
  if (!failedHarnessId) {
    return undefined;
  }
  for (let index = params.currentIndex + 1; index < params.candidates.length; index += 1) {
    const next = params.candidates[index];
    if (!next || params.excludedProviders.has(next.provider)) {
      continue;
    }
    const nextRuntime = resolveModelFallbackCandidateAgentRuntime({
      ...params.runtime,
      ...next,
    }).runtime;
    if (nextRuntime !== failedHarnessId) {
      return index;
    }
  }
  return undefined;
}

type CandidateAuthContext = ModelFallbackRuntimeContext &
  ModelCandidate & { skipAuthProfileRuntime?: boolean };

export function planFallbackCandidateHarnessAuth(params: CandidateAuthContext) {
  const { agentHarnessRuntimeOverride, explicitAgentRuntime, runtime, runtimeSource } =
    resolveModelFallbackCandidateAgentRuntime(params);
  const result = (skipsProviderAuthCooldown: boolean, requiredRuntime?: string) => ({
    requiredRuntime,
    skipsProviderAuthCooldown,
    agentHarnessRuntimeOverride,
  });
  if (!params.cfg || params.skipAuthProfileRuntime) {
    return result(false);
  }
  if (!explicitAgentRuntime && isCliProvider(params.provider, params.cfg)) {
    return result(true);
  }
  if (!runtime) {
    return result(false);
  }
  if (
    runtime === "openclaw" ||
    runtime === "auto" ||
    (runtime === "codex" && runtimeSource === "implicit")
  ) {
    return result(false);
  }
  return result(true, runtime);
}

export async function resolveModelFallbackCandidateHarnessAuthPrecheck(
  params: CandidateAuthContext,
): Promise<{ skipsProviderAuthCooldown: boolean; agentHarnessRuntimeOverride?: string }> {
  const { requiredRuntime: runtime, ...result } = planFallbackCandidateHarnessAuth(params);
  if (!runtime) {
    return result;
  }
  const { agentHarnessRuntimeOverride } = result;
  await params.prepareAgentHarnessRuntime?.({
    provider: params.provider,
    model: params.model,
    agentHarnessRuntimeOverride,
  });
  if (getRegisteredAgentHarness(runtime)) {
    return result;
  }
  const cliRuntime = normalizeOptionalString(runtime);
  if (cliRuntime && (isCliRuntimeAlias(cliRuntime) || isCliProvider(cliRuntime, params.cfg))) {
    return result;
  }
  throw new MissingAgentHarnessError(runtime);
}

function resolveModelFallbackCandidateAgentRuntime(
  params: ModelFallbackRuntimeContext & ModelCandidate,
): {
  agentHarnessRuntimeOverride?: string;
  explicitAgentRuntime?: string;
  runtime?: string;
  runtimeSource?: "model" | "provider" | "implicit";
} {
  const agentHarnessRuntimeOverride = params.resolveAgentHarnessRuntimeOverride?.(
    params.provider,
    params.model,
  );
  const agentRuntimeOverride = normalizeOptionalAgentRuntimeId(agentHarnessRuntimeOverride);
  const explicitAgentRuntime =
    agentRuntimeOverride && !isDefaultAgentRuntimeId(agentRuntimeOverride)
      ? agentRuntimeOverride
      : undefined;
  if (!params.cfg) {
    return {
      agentHarnessRuntimeOverride,
      explicitAgentRuntime,
      runtime: explicitAgentRuntime,
    };
  }
  const harnessPolicy = resolveAgentHarnessPolicy({
    provider: params.provider,
    modelId: params.model,
    config: params.cfg,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
  });
  return {
    agentHarnessRuntimeOverride,
    explicitAgentRuntime,
    runtime: explicitAgentRuntime ?? harnessPolicy.runtime,
    runtimeSource: explicitAgentRuntime ? "model" : harnessPolicy.runtimeSource,
  };
}

function buildFailedCandidateAttempt(
  candidate: ModelCandidate,
  described: ReturnType<typeof describeFailoverError>,
  authProfileReason?: FallbackAttempt["authProfileReason"],
): FallbackAttempt {
  const rawError =
    !described.provider ||
    (described.provider === candidate.provider &&
      (!described.model || described.model === candidate.model))
      ? described.rawError
      : undefined;
  return {
    provider: candidate.provider,
    model: candidate.model,
    error: rawError || described.message,
    ...(rawError ? { errorIsProviderDiagnostic: true } : {}),
    reason: described.reason ?? "unknown",
    timeout: described.timeout,
    cliTimeout: described.cliTimeout,
    ...(described.reason === "rate_limit" &&
      described.provider &&
      described.provider !== candidate.provider && {
        rateLimitProvider: described.provider,
      }),
    rateLimitRetriesExhausted: described.rateLimitRetriesExhausted,
    ...(authProfileReason ? { authProfileReason } : {}),
    rateLimitResetAt: described.rateLimitResetAt,
    rateLimitAccounts: described.rateLimitAccounts,
    authMode: described.authMode,
    status: described.status,
    code: described.code,
  };
}

export function recordFailedCandidateAttempt(params: {
  attempts: FallbackAttempt[];
  candidate: ModelCandidate;
  error: unknown;
  authProfileReason?: FallbackAttempt["authProfileReason"];
  runId?: string;
  sessionId?: string;
  lane?: string;
  requestedProvider?: string;
  requestedModel?: string;
  attempt: number;
  total: number;
  nextCandidate?: ModelCandidate;
  isPrimary: boolean;
  requestedModelMatched: boolean;
  fallbackConfigured: boolean;
}): ModelFallbackStepFields | undefined {
  const { attempts, error, ...observation } = params;
  const described = describeFailoverError(error);
  const attempt = buildFailedCandidateAttempt(
    params.candidate,
    described,
    params.authProfileReason,
  );
  attempts.push(attempt);
  return logModelFallbackDecision({
    ...observation,
    decision: "candidate_failed",
    requestedProvider: params.requestedProvider ?? params.candidate.provider,
    requestedModel: params.requestedModel ?? params.candidate.model,
    reason: described.reason,
    status: described.status,
    code: described.code,
    error: attempt.error,
  });
}

export function appendFailedCandidateAttempt(params: {
  attempts: FallbackAttempt[];
  candidate: ModelCandidate;
  error: unknown;
  authProfileReason?: FallbackAttempt["authProfileReason"];
}): void {
  const described = describeFailoverError(params.error);
  params.attempts.push(
    buildFailedCandidateAttempt(params.candidate, described, params.authProfileReason),
  );
}

export function resolveLiveSessionModelSwitchRedirectIndex(params: {
  error: LiveSessionModelSwitchError;
  candidates: ModelCandidate[];
  currentIndex: number;
}): number | null {
  const { provider, model } = params.error;
  const targetIndex = params.candidates.findIndex(
    (candidate) => candidate.provider === provider && candidate.model === model,
  );
  if (targetIndex === -1) {
    throw params.error;
  }
  return targetIndex > params.currentIndex ? targetIndex : null;
}

export function hasDifferentLiveSessionRuntimeSelection(params: {
  error: LiveSessionModelSwitchError;
  currentAgentHarnessRuntimeOverride?: string;
}): boolean {
  const normalizeRuntime = (runtime: string | undefined) => {
    const normalized = normalizeOptionalAgentRuntimeId(runtime);
    return normalized && !isDefaultAgentRuntimeId(normalized) ? normalized : undefined;
  };
  return (
    normalizeRuntime(params.currentAgentHarnessRuntimeOverride) !==
    normalizeRuntime(params.error.agentRuntimeOverride)
  );
}

export function hasDifferentLiveSessionAuthProfileSelection(params: {
  error: LiveSessionModelSwitchError;
  currentUserLockedAuthProfileId?: string;
}): boolean {
  const currentLocked = normalizeOptionalString(params.currentUserLockedAuthProfileId);
  const nextLocked =
    params.error.authProfileIdSource === "user"
      ? normalizeOptionalString(params.error.authProfileId)
      : undefined;
  return currentLocked !== nextLocked;
}

export function throwFallbackFailureSummary(params: {
  attempts: FallbackAttempt[];
  candidates: ModelFallbackCandidate[];
  lastError: unknown;
  requestedModelMemoryNotice?: typeof MODEL_MEMORY_FAILURE_NOTICE;
  label: string;
  formatAttempt: (attempt: FallbackAttempt) => string;
  soonestCooldownExpiry?: number | null;
  rateLimitAccounts?: FailoverError["rateLimitAccounts"];
  attribution?: FailoverAttribution;
  onCliSlotSuspension?: (suspension: SessionSuspensionParams) => void;
  cfg?: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
}): never {
  if (params.attempts.length <= 1 && params.lastError) {
    const error = params.lastError;
    throw params.rateLimitAccounts && isFailoverError(error) && error.reason === "rate_limit"
      ? (coerceToFailoverError(error, { rateLimitAccounts: params.rateLimitAccounts }) ?? error)
      : toErrorObject(error, "Non-Error thrown");
  }
  if (params.attribution?.sessionId) {
    const suspension: SessionSuspensionParams = {
      cfg: params.cfg,
      agentId: params.agentId,
      agentDir: params.agentDir,
      sessionId: params.attribution.sessionId,
      reason: "circuit_open",
      failedProvider: params.attempts.at(-1)?.provider ?? "unknown",
      failedModel: params.attempts.at(-1)?.model ?? "unknown",
    };
    if (
      params.onCliSlotSuspension &&
      params.attempts.some(({ code }) => code === CLI_LIVE_SESSION_LIMIT_ERROR_CODE) &&
      params.attempts.every(
        ({ code }) =>
          code === CLI_LIVE_SESSION_LIMIT_ERROR_CODE || code === MODEL_FALLBACK_SKIPPED_CODE,
      )
    ) {
      params.onCliSlotSuspension(suspension);
    } else {
      void suspendSession(suspension);
    }
  }
  const summary =
    params.attempts.length > 0 ? params.attempts.map(params.formatAttempt).join(" | ") : "unknown";
  const remediation = buildFailoverRemediationHint(params.lastError);
  const message = `All ${params.label} failed (${params.attempts.length || params.candidates.length}): ${summary}${remediation ? `. ${remediation}` : ""}`;
  const attempts = params.attempts.map((attempt) => ({
    ...attempt,
    reason: attempt.reason ?? "unknown",
  }));
  const lastAttempt = attempts.at(-1);
  const requested = params.candidates.find((candidate) => candidate.routeOrigin === "requested");
  const lastPublicError =
    params.lastError instanceof FailoverError &&
    lastAttempt &&
    lastAttempt.provider === params.lastError.provider &&
    lastAttempt.code !== MODEL_FALLBACK_SKIPPED_CODE &&
    (!requested ||
      (lastAttempt.provider === requested.provider && lastAttempt.model === requested.model))
      ? params.lastError
      : undefined;
  throw withAgentTerminalSnapshot(
    new FailoverError(message, {
      reason: lastAttempt?.reason ?? "unknown",
      provider: lastAttempt?.provider,
      model: lastAttempt?.model,
      authMode: lastAttempt?.authMode,
      status: lastAttempt?.status,
      rateLimitRetriesExhausted: lastAttempt?.rateLimitRetriesExhausted,
      rateLimitResetAt: lastAttempt?.rateLimitResetAt,
      code: lastAttempt?.code,
      userMessage: lastPublicError?.userMessage ?? params.requestedModelMemoryNotice,
      providerAuthoredUserMessage: lastPublicError?.providerAuthoredUserMessage,
      cause: params.lastError instanceof Error ? params.lastError : undefined,
      sessionId: params.attribution?.sessionId,
      lane: params.attribution?.lane,
      attempts,
      requested: requested && { provider: requested.provider, model: requested.model },
      soonestCooldownExpiry: params.soonestCooldownExpiry ?? null,
    }),
    readAgentTerminalSnapshot(params.lastError),
  );
}

export async function resolveFallbackCooldownSummary(params: {
  singleModelError: unknown;
  accountReset: ReturnType<
    typeof import("./model-fallback-rate-limit.js").prepareModelFallbackRateLimit
  >["cooldownReset"];
  authRuntime: ModelFallbackAuthRuntime | null;
  userLockedAuthProfileId?: string;
  agentDir?: string;
  cfg: OpenClawConfig | undefined;
  profileIdsByCandidate: ReadonlyMap<ModelFallbackCandidate, string[]>;
}) {
  if (!params.authRuntime || params.profileIdsByCandidate.size === 0) {
    return { soonestCooldownExpiry: null };
  }
  const refreshedStore = await params.authRuntime.loadAuthProfileStoreForRuntimeAsync(
    params.agentDir,
    {
      readOnly: true,
      profileId: params.userLockedAuthProfileId,
      externalCli: externalCliDiscoveryForProviders({
        cfg: params.cfg,
        providers: [...params.profileIdsByCandidate.keys()].map((candidate) => candidate.provider),
      }),
    },
  );
  let soonest: number | null = null;
  let rateLimitAccounts: FailoverError["rateLimitAccounts"];
  for (const [candidate, ids] of params.profileIdsByCandidate) {
    const error = params.singleModelError;
    if (
      isFailoverError(error) &&
      error.reason === "rate_limit" &&
      error.code !== AUTH_PROFILE_COOLDOWN_ERROR_CODE
    ) {
      rateLimitAccounts = params.accountReset(candidate, refreshedStore).rateLimitAccounts;
    }
    const candidateSoonest = params.authRuntime.getSoonestCooldownExpiry(refreshedStore, ids, {
      forModel: candidate.model,
    });
    if (candidateSoonest !== null && (soonest === null || candidateSoonest < soonest)) {
      soonest = candidateSoonest;
    }
  }
  return { soonestCooldownExpiry: soonest, rateLimitAccounts };
}

export function shouldDiscardDeferredSessionSuspension(params: {
  error: unknown;
  abortSignal?: AbortSignal;
}): boolean {
  if (
    params.abortSignal?.aborted ||
    findAgentRunTerminalOutcome(params.error)?.status === "timeout" ||
    isAgentRunDirectAbortReason(params.error) ||
    isAgentRunRestartAbortReason(params.error) ||
    isAgentRunSupersededAbortReason(params.error) ||
    isSessionPlacementSettlementClosedError(params.error) ||
    isTerminalAbortFromError(params.error) ||
    isCommandLaneTaskTimeoutError(params.error)
  ) {
    return true;
  }
  const resolution = resolveModelFallbackError(params.error);
  return (
    resolution.kind === "coordination" ||
    (resolution.kind !== "terminal" &&
      (isTranscriptNotContinuableError(params.error) ||
        isLikelyContextOverflowError(formatErrorMessage(params.error))))
  );
}
