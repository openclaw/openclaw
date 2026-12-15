import { emitFailoverEvent } from "../infra/diagnostic-events.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { createLazyImportLoader } from "../shared/lazy-promise.js";
import {
  assertAdmittedRunOperatorAuthority,
  assertOperatorModelAllowed,
} from "./admitted-run-context.js";
import { externalCliDiscoveryScoped } from "./auth-profiles/external-cli-discovery.js";
import { hasAnyAuthProfileStoreSourceAsync } from "./auth-profiles/source-check.js";
import {
  FailoverError,
  coerceToFailoverError,
  describeFailoverError,
  isFailoverError,
  isNonProviderRuntimeCoordinationError,
} from "./failover-error.js";
import { shouldPreserveTransientCooldownProbeSlot } from "./failover-policy.js";
import { MODEL_MEMORY_FAILURE_NOTICE } from "./failover/assistant-request-failure-copy.js";
import { isLikelyContextOverflowError } from "./failover/classify.js";
import { CLI_USAGE_LIMIT_HELD_ERROR_CODE } from "./failover/error.js";
import type { FailoverReason } from "./failover/signal.js";
import {
  getFallbackCandidateSkipReason,
  isFallbackCandidateSkipped,
  markFallbackCandidateSkipped,
} from "./fallback-skip-cache.js";
import { isAgentHarnessPreflightError, isMissingAgentHarnessError } from "./harness/errors.js";
import { LiveSessionModelSwitchError } from "./live-model-switch-error.js";
import {
  resolveProviderEntryApiKeyProfileReference,
  shouldPreferExplicitConfigApiKeyAuth,
} from "./model-auth-provider-config.js";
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
import {
  preferContextFitFallbackCandidates,
  resolveModelCandidateChain,
} from "./model-fallback-candidates.js";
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
import { prepareModelFallbackRateLimit } from "./model-fallback-rate-limit.js";
import type { RunWithModelFallbackParams } from "./model-fallback-runner.types.js";
import { takeStickySessionFallback } from "./model-fallback-sticky.js";
import { TranscriptContinuationUnsupportedError } from "./model-fallback-transcript-continuation.js";
import {
  isProviderRefusalFallbackAttempt,
  MODEL_FALLBACK_SKIPPED_CODE,
  type FallbackAttempt,
  type ModelCandidate,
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
  const plannedCandidates = resolveModelCandidateChain({
    cfg: params.cfg,
    agentId: params.agentId,
    provider: params.provider,
    model: params.model,
    fallbacksOverride: params.fallbacksOverride,
    requestedRouteResolution: params.requestedRouteResolution,
    manifestPlugins: params.manifestPlugins,
  });
  const operatorModelPolicy = operatorAuthority?.modelPolicy;
  let candidates = operatorModelPolicy
    ? plannedCandidates.filter(operatorModelPolicy.allows)
    : plannedCandidates;
  if (operatorModelPolicy && candidates.length === 0) {
    assertOperatorModelAllowed(operatorAuthority, undefined);
  }
  const stickyFallback = takeStickySessionFallback(params, candidates);
  candidates = stickyFallback?.candidates ?? candidates;
  await params.prepareCandidateChain?.(candidates);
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
          providerIds: candidates.map((candidate) => candidate.provider),
          ...(userLockedAuthProfileId ? { profileIds: [userLockedAuthProfileId] } : {}),
        }),
      })
    : null;
  const rateLimit = prepareModelFallbackRateLimit(candidates, { ...params, authStore });
  candidates = rateLimit.candidates;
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
  const cooldownProbeUsedProviders = new Set<string>();
  const tlsFailedProviders = new Set<string>();
  // A CLI start held back for a plan limit moves to the end of the chain once, as a final attempt,
  // so it still runs whenever nothing after it answers.
  const heldCandidateRetries = new Set<ModelCandidate>();
  // A certificate failure excludes the rest of its provider, but a held retry is a CLI route that
  // was never dispatched this turn, so another transport's certificate failure leaves it eligible.
  // A sibling CLI route's own certificate failure does not exclude it either, so it may spend one
  // more start.
  const isTlsExcluded = (candidate: ModelCandidate) =>
    tlsFailedProviders.has(candidate.provider) && !heldCandidateRetries.has(candidate);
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
  const requestedCandidate = candidates.find((candidate) => candidate.routeOrigin === "requested");
  const runAttribution = { runId: params.runId, sessionId: params.sessionId, lane: params.lane };
  const runObs = {
    ...runAttribution,
    requestedProvider: params.provider,
    requestedModel: params.model,
    fallbackConfigured: hasFallbackCandidates,
  };

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates.at(i);
    if (!candidate) {
      throw new Error(`Missing model fallback candidate at index ${i}`);
    }
    if (isTlsExcluded(candidate)) {
      continue;
    }
    const candidateRef = { provider: candidate.provider, model: candidate.model };
    if (operatorAuthority?.modelPolicy?.allows(candidateRef) === false) {
      continue;
    }
    const nextCandidateIndex = resolveNextFallbackCandidateIndex({
      candidates,
      currentIndex: i,
      isExcluded: isTlsExcluded,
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
    const isPrimary = candidate.routeOrigin === "requested";
    const requestedModel =
      requestedCandidate !== undefined &&
      candidate.provider === requestedCandidate.provider &&
      candidate.model === requestedCandidate.model;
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
    const pushSkippedAttempt = (
      reason: FailoverReason,
      details: Omit<FallbackAttempt, "provider" | "model" | "reason" | "code">,
    ) => attempts.push({ ...candidateRef, ...details, reason, code: MODEL_FALLBACK_SKIPPED_CODE });
    const recordFailure = async (error: unknown, next: ModelFallbackCandidate | undefined) => {
      await observeFailedCandidate({ attempts, ...candObs, error, nextCandidate: next });
      await params.onError?.({ ...candidateRef, error, ...attemptContext });
    };

    let candidateAuthProfileIds: string[] | undefined;
    let quotaRequiresAuthPreparation = false;
    let eligiblePin: string | undefined;
    if (authRuntime && authStore) {
      const authSelection = { cfg: params.cfg, store: authStore, provider: candidate.provider };
      eligiblePin = [userLockedAuthProfileId, candidate.configuredFallbackProfileId].find(
        (profileId) =>
          profileId &&
          authRuntime.resolveAuthProfileEligibility({
            ...authSelection,
            profileId,
            includePendingOAuthRefresh: true,
          }).eligible,
      );
      const usesExplicitApiKey =
        !eligiblePin &&
        shouldPreferExplicitConfigApiKeyAuth(params.cfg, candidate.provider) &&
        !candidate.configuredFallbackProfileId &&
        !params.resolveConfiguredAuthProfileId?.(candidate.provider, candidate.model) &&
        resolveProviderEntryApiKeyProfileReference(authSelection).kind === "literal";
      let profileIds = usesExplicitApiKey
        ? []
        : authRuntime.resolveAuthProfileOrder({
            ...authSelection,
            forModel: candidate.model,
            includePendingOAuthRefresh: true,
          });
      if (eligiblePin) {
        profileIds = [...new Set([eligiblePin, ...profileIds])];
      }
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
    let isFinalFallbackAttempt: boolean;
    try {
      const policy = operatorAuthority?.modelPolicy;
      modelAllowed = policy?.allows(candidateRef) !== false;
      // `allows` already drops held retries, so the plain certificate set is enough for finality.
      isFinalFallbackAttempt =
        heldCandidateRetries.has(candidate) ||
        rateLimit.isFinalAttempt(
          candidates,
          i,
          tlsFailedProviders,
          // A held-back copy never makes the candidate before it non-final.
          (next) => !heldCandidateRetries.has(next) && policy?.allows(next) !== false,
        );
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
        };
    try {
      attemptRun = await runFallbackAttempt({
        run: params.run,
        ...candidate,
        attempts,
        captureHarnessPreflight: true,
        options: {
          ...runOptions,
          ...(candidate.configuredFallbackProfileId
            ? { configuredFallbackProfileId: candidate.configuredFallbackProfileId }
            : {}),
          isFinalFallbackAttempt,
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
        isExcluded: isTlsExcluded,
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
    }
    const failoverContext = { ...candidateRef, ...runAttribution };
    if (err instanceof TranscriptContinuationUnsupportedError) {
      transcriptRejection ??= { ...candidateRef, error: err };
      pushSkippedAttempt("route_unavailable", { error: err.message });
      await observeCandidateDecision("skip_candidate", {
        reason: "route_unavailable",
        code: err.code,
        error: err.message,
      });
      continue;
    }
    const transcriptStop = isTranscriptNotContinuableError(err);
    if (isNonProviderRuntimeCoordinationError(err) || transcriptStop) {
      logModelFallbackChainStopped({
        reason: transcriptStop ? "transcript_not_continuable" : "local_runtime_coordination",
        ...failoverContext,
        error: err,
      });
      throw err;
    }
    const heldForUsageLimit = isFailoverError(err) && err.code === CLI_USAGE_LIMIT_HELD_ERROR_CODE;
    if (transientProbeProviderForAttempt && !heldForUsageLimit) {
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
    if (heldForUsageLimit && !heldCandidateRetries.has(candidate)) {
      const retry = { ...candidate };
      heldCandidateRetries.add(retry);
      candidates = [...candidates, retry];
    }
    const contextFit = preferContextFitFallbackCandidates({
      candidates,
      failedIndex: i,
      error: normalized,
      cfg: params.cfg,
    });
    // Held-back retries stay behind every untried fallback, whatever context-fit ordering does.
    const untried = contextFit.slice(i + 1);
    candidates = [
      ...contextFit.slice(0, i + 1),
      ...untried.filter((next) => !heldCandidateRetries.has(next)),
      ...untried.filter((next) => heldCandidateRetries.has(next)),
    ];
    const failedNextCandidateIndex = resolveNextFallbackCandidateIndex({
      candidates,
      currentIndex: i,
      isExcluded: isTlsExcluded,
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

  if (transcriptRejection) {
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
    };
  }

  if (isAgentHarnessPreflightError(lastError)) {
    throw lastError;
  }
  if (operatorAuthority?.modelPolicy && attempts.length === 0) {
    assertOperatorModelAllowed(operatorAuthority, undefined);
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
  });
}
