import { emitFailoverEvent } from "../infra/diagnostic-events.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createLazyImportLoader } from "../shared/lazy-promise.js";
import { assertAdmittedRunOperatorAuthority, assertModelPolicy } from "./admitted-run-context.js";
import { externalCliDiscoveryScoped } from "./auth-profiles/external-cli-discovery.js";
import { hasAnyAuthProfileStoreSourceAsync } from "./auth-profiles/source-check.js";
import {
  FailoverError,
  coerceToFailoverError,
  describeFailoverError,
  isFailoverError,
  resolveModelFallbackError,
} from "./failover-error.js";
import { shouldPreserveTransientCooldownProbeSlot } from "./failover-policy.js";
import { MODEL_MEMORY_FAILURE_NOTICE } from "./failover/assistant-request-failure-copy.js";
import { isLikelyContextOverflowError } from "./failover/classify.js";
import type { FailoverReason } from "./failover/signal.js";
import {
  getFallbackCandidateSkipReason,
  isFallbackCandidateSkipped,
  markFallbackCandidateSkipped,
} from "./fallback-skip-cache.js";
import {
  ContextEngineHostIncompatibilityError,
  isAgentHarnessPreflightError,
  isMissingAgentHarnessError,
} from "./harness/errors.js";
import { LiveSessionModelSwitchError } from "./live-model-switch-error.js";
import {
  appendFailedCandidateAttempt,
  hasDifferentLiveSessionAuthProfileSelection,
  hasDifferentLiveSessionRuntimeSelection,
  isTranscriptNotContinuableError,
  type ModelFallbackAuthRuntime,
  type ModelFallbackClassifiedResult,
  type ModelFallbackExhaustionResult,
  type ModelFallbackRunResult,
  type ModelFallbackStepHandler,
  recordFailedCandidateAttempt,
  resolveFallbackAuthScope,
  resolveFallbackCooldownSummary,
  resolveHarnessPreflightFallbackIndex,
  resolveLiveSessionModelSwitchRedirectIndex,
  resolveModelFallbackCandidateHarnessAuthPrecheck,
  resolveNextFallbackCandidateIndex,
  runFallbackAttempt,
  shouldDiscardDeferredSessionSuspension,
  throwFallbackFailureSummary,
} from "./model-fallback-attempt.js";
import { preferContextFitFallbackCandidates } from "./model-fallback-candidates.js";
import {
  isKnownPreDispatchProbeFailure,
  prepareCooldownProbeAttempt,
  releaseProbeAttempt,
} from "./model-fallback-cooldown.js";
import {
  isModelFallbackDecisionLogEnabled,
  logModelFallbackChainStopped,
  logModelFallbackDecision,
  type ModelFallbackDecisionParams,
} from "./model-fallback-observation.js";
import { planModelFallback } from "./model-fallback-plan.js";
import type { RunWithModelFallbackParams } from "./model-fallback-runner.types.js";
import { TranscriptContinuationUnsupportedError } from "./model-fallback-transcript-continuation.js";
import {
  isProviderRefusalFailoverCode,
  isProviderRefusalFallbackAttempt,
  MODEL_FALLBACK_SKIPPED_CODE,
  type FallbackAttempt,
  type ModelFallbackCandidate,
} from "./model-fallback.types.js";
import { buildProviderReauthCommand } from "./provider-reauth-command.js";
import {
  resolveSessionSuspensionReason,
  suspendSession,
  type SessionSuspensionParams,
} from "./session-suspension.js";

const log = createSubsystemLogger("model-fallback");
const modelFallbackAuthRuntimeLoader = createLazyImportLoader<ModelFallbackAuthRuntime>(
  () => import("./auth-profiles.runtime.js"),
);

type DeferredSessionSuspensionState = {
  pending?: SessionSuspensionParams;
};

function flushDeferredSessionSuspension(state: DeferredSessionSuspensionState): void {
  const pending = state.pending;
  if (!pending) {
    return;
  }
  state.pending = undefined;
  void suspendSession(pending);
}

/**
 * The CLI turn-admission transcript guard throws the typed rejection, but the
 * candidate failure surfaces as the failover conversion that keeps that error
 * as its cause. Unwrap it so the fallback chain can register the rejection.
 */
function unwrapTranscriptContinuationCause(
  err: unknown,
): TranscriptContinuationUnsupportedError | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    if (current instanceof TranscriptContinuationUnsupportedError) {
      return current;
    }
    current = (current as { cause?: unknown } | null | undefined)?.cause;
  }
  return undefined;
}

export async function runWithModelFallback<T>(
  params: RunWithModelFallbackParams<T>,
): Promise<ModelFallbackRunResult<T>> {
  const deferredSuspension: DeferredSessionSuspensionState = {};
  try {
    const result = await runWithModelFallbackInternal(params, deferredSuspension);
    if (result.outcome === "exhausted") {
      flushDeferredSessionSuspension(deferredSuspension);
    }
    return result;
  } catch (err) {
    if (!shouldDiscardDeferredSessionSuspension({ error: err, abortSignal: params.abortSignal })) {
      flushDeferredSessionSuspension(deferredSuspension);
    }
    throw err;
  }
}

async function runWithModelFallbackInternal<T>(
  params: RunWithModelFallbackParams<T>,
  deferredSuspension: DeferredSessionSuspensionState,
): Promise<ModelFallbackRunResult<T>> {
  const operatorAuthority = params.operatorAuthority;
  if (operatorAuthority) {
    assertAdmittedRunOperatorAuthority(operatorAuthority);
  }
  const modelPolicy = operatorAuthority?.modelPolicy ?? params.modelPolicy;
  const plan = planModelFallback(params, modelPolicy);
  if (plan.candidates.length === 0) {
    assertModelPolicy(modelPolicy, undefined);
  }
  using stickyFallback = plan.stickyFallback;
  stickyFallback?.logAttempt();
  const userLockedAuthProfileId = params.userLockedAuthProfileId?.trim() || undefined;
  const authRuntime =
    !params.skipAuthProfileRuntime &&
    params.cfg &&
    (userLockedAuthProfileId || (await hasAnyAuthProfileStoreSourceAsync(params.agentDir)))
      ? await modelFallbackAuthRuntimeLoader.load()
      : null;
  const authStore = authRuntime
    ? await authRuntime.ensureAuthProfileStoreAsync(params.agentDir, {
        profileId: userLockedAuthProfileId,
        externalCli: externalCliDiscoveryScoped({
          config: params.cfg,
          allowKeychainPrompt: false,
          providerIds: plan.candidates.map((candidate) => candidate.provider),
          ...(userLockedAuthProfileId ? { profileIds: [userLockedAuthProfileId] } : {}),
        }),
      })
    : null;
  const rateLimit = plan.orderByRateLimit(authStore);
  let candidates = rateLimit.candidates;
  const attempts: FallbackAttempt[] = [...(stickyFallback?.attempts ?? []), ...rateLimit.attempts];
  const profileIdsByCandidate = new Map<ModelFallbackCandidate, string[]>();
  let lastError: unknown;
  let requestedModelMemoryNotice: typeof MODEL_MEMORY_FAILURE_NOTICE | undefined;
  let transcriptRejection:
    | { provider: string; model: string; error: TranscriptContinuationUnsupportedError }
    | undefined;
  let selectionChanged = false;
  let latestClassifiedResult: ModelFallbackClassifiedResult<T> | undefined;
  let exhaustionResult: ModelFallbackExhaustionResult<T> | undefined;
  let exhaustionResultCode: string | undefined;
  const cooldownProbeUsedProviders = new Set<string>();
  const tlsFailedProviders = new Set<string>();
  const notifyFallbackStep: ModelFallbackStepHandler = async (step) => {
    try {
      await params.onFallbackStep?.(step);
    } catch {
      log.warn("Model fallback observer failed; preserving execution outcome.");
    }
  };
  const observeDecision = async (decision: ModelFallbackDecisionParams) => {
    if (!params.onFallbackStep && !isModelFallbackDecisionLogEnabled()) {
      return;
    }
    const fallbackStep = logModelFallbackDecision(decision);
    if (fallbackStep) {
      await notifyFallbackStep(fallbackStep);
    }
  };
  const observeFailedCandidate = async (
    failedAttempt: Parameters<typeof recordFailedCandidateAttempt>[0],
  ) => {
    if (!params.onFallbackStep && !isModelFallbackDecisionLogEnabled()) {
      appendFailedCandidateAttempt(failedAttempt);
    } else {
      const fallbackStep = recordFailedCandidateAttempt(failedAttempt);
      if (fallbackStep) {
        await notifyFallbackStep(fallbackStep);
      }
    }
    if (params.sessionId && failedAttempt.nextCandidate) {
      const described = describeFailoverError(failedAttempt.error);
      emitFailoverEvent({
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        lane: params.lane,
        fromProvider: failedAttempt.candidate.provider,
        fromModel: failedAttempt.candidate.model,
        toProvider: failedAttempt.nextCandidate.provider,
        toModel: failedAttempt.nextCandidate.model,
        reason: described.reason ?? "unknown",
        cascadeDepth: failedAttempt.attempt - 1,
        suspended: false,
      });
    }
  };

  const hasFallbackCandidates = candidates.length > 1;
  const runAttribution = { runId: params.runId, sessionId: params.sessionId, lane: params.lane };
  const runObs = {
    ...runAttribution,
    requestedProvider: params.provider,
    requestedModel: params.model,
    fallbackConfigured: hasFallbackCandidates,
  };

  for (let i = 0; i < candidates.length || (await params.startsOver?.()); i += 1) {
    if (i >= candidates.length) {
      i = 0;
      attempts.length = 0;
      tlsFailedProviders.clear();
      deferredSuspension.pending = undefined;
      lastError = undefined;
      transcriptRejection = undefined;
      latestClassifiedResult = undefined;
      exhaustionResult = undefined;
    }
    const candidate = candidates.at(i);
    if (!candidate) {
      throw new Error(`Missing model fallback candidate at index ${i}`);
    }
    if (tlsFailedProviders.has(candidate.provider)) {
      continue;
    }
    const candidateRef = { provider: candidate.provider, model: candidate.model };
    if (modelPolicy?.allows(candidateRef) === false) {
      continue;
    }
    const nextCandidateIndex = resolveNextFallbackCandidateIndex({
      candidates,
      currentIndex: i,
      excludedProviders: tlsFailedProviders,
    });
    const nextCandidate = candidates[nextCandidateIndex];
    const hasRemainingCandidate = nextCandidate !== undefined;
    const candidateHarnessAuth = await resolveModelFallbackCandidateHarnessAuthPrecheck({
      cfg: params.cfg,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      resolveAgentHarnessRuntimeOverride: params.resolveAgentHarnessRuntimeOverride,
      prepareAgentHarnessRuntime: params.prepareAgentHarnessRuntime,
      skipAuthProfileRuntime: params.skipAuthProfileRuntime,
      ...candidate,
    });
    const { isPrimary, requestedModel } = plan.roleFor(candidate);
    const attemptContext = { attempt: i + 1, total: candidates.length };
    const candObs = {
      ...runObs,
      candidate,
      ...attemptContext,
      nextCandidate,
      isPrimary,
      requestedModelMatched: requestedModel,
    };
    const observeCandidateDecision = (
      decision: ModelFallbackDecisionParams["decision"],
      extra: Partial<ModelFallbackDecisionParams> = {},
    ) => observeDecision({ decision, ...candObs, ...extra });
    let candidateAuthProfileReason: FallbackAttempt["authProfileReason"];
    const pushSkippedAttempt = (
      reason: FailoverReason,
      details: Omit<FallbackAttempt, "provider" | "model" | "reason" | "code">,
    ) =>
      attempts.push({
        ...candidateRef,
        ...details,
        ...(candidateAuthProfileReason ? { authProfileReason: candidateAuthProfileReason } : {}),
        reason,
        code: MODEL_FALLBACK_SKIPPED_CODE,
      });
    const recordFailure = async (error: unknown, next: ModelFallbackCandidate | undefined) => {
      await observeFailedCandidate({
        attempts,
        ...candObs,
        error,
        nextCandidate: next,
        authProfileReason: candidateAuthProfileReason,
      });
      await params.onError?.({ ...candidateRef, error, ...attemptContext });
    };

    let candidateAuthProfileIds: string[] | undefined;
    let quotaRequiresAuthPreparation = false;
    let eligiblePin: string | undefined;
    if (authRuntime && authStore) {
      const { authSelection, profileIds, unavailableReason, pin } = plan.profilesFor(
        candidate,
        authStore,
        authRuntime,
      );
      eligiblePin = pin;
      candidateAuthProfileReason =
        unavailableReason &&
        !eligiblePin &&
        !candidateHarnessAuth.skipsProviderAuthCooldown &&
        !authRuntime.hasRuntimeAvailableProviderAuth(authSelection)
          ? unavailableReason
          : undefined;
      const quota = await authRuntime.maybeReprobeWhamBlockedProfiles({
        store: authStore,
        profileIds,
        agentDir: params.agentDir,
        cfg: params.cfg,
        forModel: candidate.model,
      });
      quotaRequiresAuthPreparation = quota?.requiresAuthPreparation === true;
      if (!candidateHarnessAuth.skipsProviderAuthCooldown) {
        candidateAuthProfileIds = profileIds;
        profileIdsByCandidate.set(candidate, candidateAuthProfileIds);
      }
    }
    const candidateAuthScope = resolveFallbackAuthScope({
      userLockedAuthProfileId: eligiblePin,
      profileIds: candidateAuthProfileIds,
    });

    if (!isPrimary && params.sessionId) {
      const skipped = isFallbackCandidateSkipped({
        sessionId: params.sessionId,
        ...candidateRef,
        authScope: candidateAuthScope,
      });
      if (skipped) {
        const skipReason =
          getFallbackCandidateSkipReason({
            sessionId: params.sessionId,
            ...candidateRef,
            authScope: candidateAuthScope,
          }) ?? "auth";
        const reauthCommand = buildProviderReauthCommand(candidate.provider);
        const reauthHint = reauthCommand
          ? `run \`${reauthCommand}\` to re-authenticate`
          : "re-authenticate that provider";
        const error = `Skipping ${candidate.provider}/${candidate.model}: recent ${skipReason} failure in this session (${reauthHint})`;
        pushSkippedAttempt(skipReason as FailoverReason, { error });
        await observeCandidateDecision("skip_candidate", {
          reason: skipReason as FailoverReason,
          error,
        });
        continue;
      }
    }

    const cooldownProbe =
      authRuntime &&
      authStore &&
      candidateAuthProfileIds &&
      !quotaRequiresAuthPreparation &&
      !candidateHarnessAuth.skipsProviderAuthCooldown
        ? await prepareCooldownProbeAttempt({
            candidate,
            isPrimary,
            requestedModel,
            hasFallbackCandidates,
            hasRemainingCandidate,
            isAgentHarnessPreflightFailure: isAgentHarnessPreflightError(lastError),
            authRuntime,
            authStore,
            candidateAuthProfileIds,
            transientProbeAlreadyUsed: cooldownProbeUsedProviders.has(candidate.provider),
            agentDir: params.agentDir,
            sessionId: params.sessionId,
            lane: params.lane,
            pushSkippedAttempt: (error, reason, authMode) => {
              const rateLimitReset =
                !hasFallbackCandidates && reason === "rate_limit" && authStore
                  ? rateLimit.cooldownReset(candidate, authStore)
                  : undefined;
              pushSkippedAttempt(reason, { error, authMode, ...rateLimitReset });
            },
            observeCandidateDecision,
            onTerminalSessionSuspension: (reason) => {
              if (!params.sessionId) {
                return;
              }
              deferredSuspension.pending = undefined;
              void suspendSession({
                cfg: params.cfg,
                agentId: params.agentId,
                agentDir: params.agentDir,
                sessionId: params.sessionId,
                reason: resolveSessionSuspensionReason(reason),
                failedProvider: candidate.provider,
                failedModel: candidate.model,
              });
            },
          })
        : undefined;
    if (cooldownProbe?.skipCandidate) {
      continue;
    }
    const runOptions = cooldownProbe?.runOptions;
    const attemptedDuringCooldown = cooldownProbe?.attemptedDuringCooldown ?? false;
    const transientProbeProviderForAttempt =
      cooldownProbe?.transientProbeProviderForAttempt ?? null;
    const probeReservation = cooldownProbe?.probeReservation;

    let modelAllowed: boolean;
    try {
      modelAllowed = modelPolicy?.allows(candidateRef) !== false;
    } catch (error) {
      if (probeReservation) {
        releaseProbeAttempt(probeReservation);
      }
      throw error;
    }
    if (!modelAllowed) {
      if (probeReservation) {
        releaseProbeAttempt(probeReservation);
      }
      continue;
    }
    let attemptRun:
      | { success: ModelFallbackRunResult<T>; stopped?: true }
      | {
          error: unknown;
          classifiedResult?: ModelFallbackClassifiedResult<T>;
          exhaustionResult?: ModelFallbackExhaustionResult<T>;
          classificationCode?: string;
        };
    try {
      attemptRun = await runFallbackAttempt({
        run: params.run,
        ...candidate,
        attempts,
        captureHarnessPreflight: true,
        options: {
          ...runOptions,
          ...(attempts.length ? { previousAttempts: attempts.slice() } : {}),
          ...(candidate.configuredFallbackProfileId
            ? { configuredFallbackProfileId: candidate.configuredFallbackProfileId }
            : {}),
          isFinalFallbackAttempt: rateLimit.isFinalAttempt(candidates, i, tlsFailedProviders),
          modelRoutingProvenance: {
            requestedProvider: params.provider,
            requestedModel: params.model,
            stage: isPrimary ? "initial" : "fallback",
            selectionChanged,
            fallbackReason: isPrimary ? undefined : attempts.at(-1)?.reason,
            ...(!isPrimary && isProviderRefusalFallbackAttempt(attempts.at(-1) ?? {})
              ? { fallbackAfterRefusal: true as const }
              : {}),
          },
        },
        deferSessionSuspension: hasRemainingCandidate,
        onDeferredSessionSuspension: (suspension) => {
          deferredSuspension.pending = suspension;
        },
        classifyResult: params.classifyResult,
        ...attemptContext,
        attribution: runAttribution,
        abortSignal: params.abortSignal,
      });
    } catch (error) {
      if (probeReservation && isKnownPreDispatchProbeFailure(error)) {
        releaseProbeAttempt(probeReservation);
      }
      throw error;
    }
    if (
      probeReservation &&
      !("success" in attemptRun) &&
      isKnownPreDispatchProbeFailure(attemptRun.error)
    ) {
      releaseProbeAttempt(probeReservation);
    }
    if ("success" in attemptRun) {
      if (!attemptRun.stopped && !selectionChanged) {
        stickyFallback?.record(candidate, attempts);
      }
      if (!attemptRun.stopped && (i > 0 || attempts.length > 0 || attemptedDuringCooldown)) {
        await observeCandidateDecision("candidate_succeeded", {
          previousAttempts: attempts,
        });
      }
      return attemptRun.success;
    }
    const err = attemptRun.error;
    if (
      !attemptRun.classifiedResult &&
      params.canFallbackAfterError &&
      !(await params.canFallbackAfterError({
        ...candidateRef,
        error: err,
        ...attemptContext,
      }))
    ) {
      throw err;
    }
    if (isAgentHarnessPreflightError(err)) {
      const nextEligibleIndex = resolveHarnessPreflightFallbackIndex({
        error: err,
        candidates,
        currentIndex: i,
        excludedProviders: tlsFailedProviders,
        runtime: {
          cfg: params.cfg,
          agentId: params.agentId,
          sessionKey: params.sessionKey,
          resolveAgentHarnessRuntimeOverride: params.resolveAgentHarnessRuntimeOverride,
        },
      });
      const nextEligibleCandidate =
        nextEligibleIndex === undefined ? undefined : candidates[nextEligibleIndex];
      if (nextEligibleIndex === undefined || !nextEligibleCandidate) {
        throw err;
      }
      lastError = err;
      await recordFailure(err, nextEligibleCandidate);
      i = nextEligibleIndex - 1;
      continue;
    }
    if (attemptRun.classifiedResult) {
      latestClassifiedResult = attemptRun.classifiedResult;
    }
    if (
      attemptRun.exhaustionResult &&
      (!exhaustionResult || attemptRun.exhaustionResult.priority >= exhaustionResult.priority)
    ) {
      exhaustionResult = attemptRun.exhaustionResult;
      exhaustionResultCode = attemptRun.classificationCode;
    }
    const failoverContext = { ...candidateRef, ...runAttribution };
    const transcriptContinuationCause = unwrapTranscriptContinuationCause(err);
    if (transcriptContinuationCause || err instanceof ContextEngineHostIncompatibilityError) {
      if (transcriptContinuationCause) {
        transcriptContinuationCause.cause ??= lastError;
        transcriptRejection ??= { ...candidateRef, error: transcriptContinuationCause };
      }
      const skippedHost =
        transcriptContinuationCause ??
        (err instanceof ContextEngineHostIncompatibilityError ? err : undefined);
      pushSkippedAttempt("route_unavailable", {
        error: skippedHost?.message ?? String(err),
      });
      await observeCandidateDecision("skip_candidate", {
        reason: "route_unavailable",
        code: skippedHost?.code,
        error: skippedHost?.message ?? String(err),
      });
      continue;
    }
    const transcriptStop = isTranscriptNotContinuableError(err);
    const resolution = resolveModelFallbackError(err);
    if (resolution.kind === "coordination" || transcriptStop) {
      logModelFallbackChainStopped({
        reason: transcriptStop ? "transcript_not_continuable" : "local_runtime_coordination",
        ...failoverContext,
        error: err,
        pluginGenerationFailure:
          resolution.kind === "coordination" && !transcriptStop
            ? resolution.pluginGenerationFailure
            : undefined,
      });
      throw err;
    }
    if (transientProbeProviderForAttempt) {
      const probeFailureReason = describeFailoverError(err).reason;
      if (!shouldPreserveTransientCooldownProbeSlot(probeFailureReason)) {
        cooldownProbeUsedProviders.add(transientProbeProviderForAttempt);
      }
    }
    if (isMissingAgentHarnessError(err)) {
      throw err;
    }
    const normalized =
      coerceToFailoverError(err, failoverContext) ??
      (isLikelyContextOverflowError(formatErrorMessage(err))
        ? new FailoverError(formatErrorMessage(err), {
            reason: "context_overflow",
            ...failoverContext,
            cause: err,
          })
        : err);

    if (err instanceof LiveSessionModelSwitchError) {
      selectionChanged = true;
      if (
        hasDifferentLiveSessionRuntimeSelection({
          error: err,
          currentAgentHarnessRuntimeOverride: candidateHarnessAuth.agentHarnessRuntimeOverride,
        }) ||
        hasDifferentLiveSessionAuthProfileSelection({
          error: err,
          currentUserLockedAuthProfileId: userLockedAuthProfileId,
        })
      ) {
        throw err;
      }
      const liveSwitchTargetIndex = resolveLiveSessionModelSwitchRedirectIndex({
        error: err,
        candidates,
        currentIndex: i,
      });
      if (liveSwitchTargetIndex !== null) {
        i = liveSwitchTargetIndex - 1;
        continue;
      }

      const switchMsg = err.message;
      const switchNormalized = new FailoverError(switchMsg, {
        reason: "unknown",
        ...failoverContext,
      });
      lastError = switchNormalized;
      await observeFailedCandidate({
        attempts,
        ...candObs,
        error: switchNormalized,
      });
      continue;
    }

    const isKnownFailover = isFailoverError(normalized);
    if (!isKnownFailover && !hasRemainingCandidate) {
      throw err;
    }

    if (
      isKnownFailover &&
      !isPrimary &&
      params.sessionId &&
      (normalized.reason === "auth" || normalized.reason === "auth_permanent")
    ) {
      markFallbackCandidateSkipped({
        sessionId: params.sessionId,
        ...candidateRef,
        authScope: normalized.profileId?.trim() || candidateAuthScope,
        reason: normalized.reason,
      });
    }

    if (isKnownFailover && normalized.reason === "tls_certificate") {
      tlsFailedProviders.add(candidate.provider);
    }
    candidates = preferContextFitFallbackCandidates({
      candidates,
      failedIndex: i,
      error: normalized,
      cfg: params.cfg,
    });
    const failedNextCandidateIndex = resolveNextFallbackCandidateIndex({
      candidates,
      currentIndex: i,
      excludedProviders: tlsFailedProviders,
    });
    if (
      isPrimary &&
      normalized instanceof FailoverError &&
      normalized.reason === "route_unavailable" &&
      normalized.provider === candidate.provider &&
      normalized.model === candidate.model &&
      !normalized.providerAuthoredUserMessage &&
      normalized.userMessage === MODEL_MEMORY_FAILURE_NOTICE
    ) {
      requestedModelMemoryNotice = MODEL_MEMORY_FAILURE_NOTICE;
    }
    lastError = normalized;
    await recordFailure(normalized, candidates[failedNextCandidateIndex]);
    if (failedNextCandidateIndex > i + 1) {
      i = failedNextCandidateIndex - 1;
    }
  }

  if (
    transcriptRejection &&
    !(exhaustionResult && isProviderRefusalFailoverCode(exhaustionResultCode))
  ) {
    logModelFallbackChainStopped({
      reason: "transcript_not_continuable",
      ...runAttribution,
      ...transcriptRejection,
    });
    throw transcriptRejection.error;
  }

  if (exhaustionResult) {
    const selected =
      latestClassifiedResult && params.mergeExhaustedResult
        ? {
            ...latestClassifiedResult,
            result: params.mergeExhaustedResult({
              latestResult: latestClassifiedResult.result,
              preferredResult: exhaustionResult.result,
            }),
          }
        : exhaustionResult;
    return {
      outcome: "exhausted",
      result: selected.result,
      provider: selected.provider,
      model: selected.model,
      attempts,
      ...(transcriptRejection ? { transcriptRejection: transcriptRejection.error } : {}),
    };
  }

  if (isAgentHarnessPreflightError(lastError)) {
    throw lastError;
  }
  if (attempts.length === 0) {
    assertModelPolicy(modelPolicy, undefined);
  }
  const scope = { cfg: params.cfg, agentDir: params.agentDir, agentId: params.agentId };
  return throwFallbackFailureSummary({
    ...scope,
    attempts,
    candidates,
    lastError,
    requestedModelMemoryNotice,
    label: "models",
    formatAttempt: ({ provider, model, error, reason }) =>
      `${provider}/${model}: ${error}${reason ? ` (${reason})` : ""}`,
    ...(await resolveFallbackCooldownSummary({
      singleModelError: candidates.length === 1 ? lastError : undefined,
      accountReset: rateLimit.cooldownReset,
      authRuntime,
      userLockedAuthProfileId,
      ...scope,
      profileIdsByCandidate,
    })),
    attribution: runAttribution,
    onCliSlotSuspension: params.onCliSlotSuspension,
  });
}
