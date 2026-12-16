import { emitFailoverEvent } from "../infra/diagnostic-events.js";
import { resolveSubscriptionAuthModeForProfiles } from "./auth-profiles/profile-list.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  shouldAllowCooldownProbeForReason,
  shouldUseTransientCooldownProbeSlot,
} from "./failover-policy.js";
import type { FailoverReason } from "./failover/signal.js";
import type {
  ModelFallbackAuthRuntime,
  ModelFallbackProbeOptions,
} from "./model-fallback-attempt.js";
import {
  markProbeAttempt,
  releaseProbeAttempt,
  resolveCooldownDecision,
  resolveProbeThrottleKey,
  type ProbeAttemptReservation,
} from "./model-fallback-cooldown.js";
import type { ModelFallbackDecisionParams } from "./model-fallback-observation.js";
import type { ModelFallbackCandidate } from "./model-fallback.types.js";

type CooldownProbeAttempt = {
  skipCandidate?: true;
  runOptions?: ModelFallbackProbeOptions;
  attemptedDuringCooldown: boolean;
  transientProbeProviderForAttempt: string | null;
  probeReservation?: ProbeAttemptReservation;
};

export async function prepareCooldownProbeAttempt(params: {
  candidate: ModelFallbackCandidate;
  isPrimary: boolean;
  requestedModel: boolean;
  hasFallbackCandidates: boolean;
  hasRemainingCandidate: boolean;
  isAgentHarnessPreflightFailure: boolean;
  authRuntime: ModelFallbackAuthRuntime;
  authStore: AuthProfileStore;
  candidateAuthProfileIds: string[];
  transientProbeAlreadyUsed: boolean;
  agentDir?: string;
  sessionId?: string;
  lane?: string;
  pushSkippedAttempt: (error: string, reason: FailoverReason, authMode?: string) => void;
  observeCandidateDecision: (
    decision: ModelFallbackDecisionParams["decision"],
    extra?: Partial<ModelFallbackDecisionParams>,
  ) => Promise<void>;
  onTerminalSessionSuspension: (reason: FailoverReason) => void;
}): Promise<CooldownProbeAttempt> {
  const state: CooldownProbeAttempt = {
    attemptedDuringCooldown: false,
    transientProbeProviderForAttempt: null,
  };
  const profileIds = params.candidateAuthProfileIds;
  const isAnyProfileAvailable = profileIds.some(
    (id) =>
      !params.authRuntime.isProfileInCooldown(
        params.authStore,
        id,
        undefined,
        params.candidate.model,
      ),
  );
  if (profileIds.length === 0 || isAnyProfileAvailable) {
    return state;
  }

  const now = Date.now();
  const probeThrottleKey = resolveProbeThrottleKey(params.candidate.provider, params.agentDir);
  const decision = resolveCooldownDecision({
    candidate: params.candidate,
    isPrimary: params.isPrimary,
    requestedModel: params.requestedModel,
    hasFallbackCandidates: params.hasFallbackCandidates,
    now,
    probeThrottleKey,
    authRuntime: params.authRuntime,
    authStore: params.authStore,
    profileIds,
  });
  const authMode =
    decision.reason === "billing" ||
    decision.reason === "auth" ||
    decision.reason === "auth_permanent" ||
    decision.reason === "session_expired"
      ? resolveSubscriptionAuthModeForProfiles({ store: params.authStore, profileIds })
      : undefined;

  if (decision.type !== "attempt") {
    const error =
      decision.type === "skip"
        ? decision.error
        : `Provider ${params.candidate.provider} is in cooldown`;
    params.pushSkippedAttempt(error, decision.reason, authMode);
    if (decision.type === "suspend_session" && params.sessionId) {
      const terminalCooldown =
        !params.hasRemainingCandidate && !params.isAgentHarnessPreflightFailure;
      emitFailoverEvent({
        sessionId: params.sessionId,
        lane: params.lane,
        fromProvider: params.candidate.provider,
        fromModel: params.candidate.model,
        reason: decision.reason,
        suspended: terminalCooldown,
      });
      if (terminalCooldown) {
        params.onTerminalSessionSuspension(decision.reason);
      }
    }
    await params.observeCandidateDecision("skip_candidate", {
      reason: decision.reason,
      error,
      profileCount: profileIds.length,
    });
    return { ...state, skipCandidate: true };
  }

  if (shouldAllowCooldownProbeForReason(decision.reason)) {
    const isTransientCooldownReason = shouldUseTransientCooldownProbeSlot(decision.reason);
    if (isTransientCooldownReason && params.transientProbeAlreadyUsed) {
      const error = `Provider ${params.candidate.provider} is in cooldown (check already attempted this run)`;
      params.pushSkippedAttempt(error, decision.reason, authMode);
      await params.observeCandidateDecision("skip_candidate", {
        reason: decision.reason,
        error,
        profileCount: profileIds.length,
      });
      return { ...state, skipCandidate: true };
    }
    state.runOptions = { allowTransientCooldownProbe: true };
    if (isTransientCooldownReason) {
      state.transientProbeProviderForAttempt = params.candidate.provider;
    }
  }

  if (decision.markProbe) {
    // Reserve with the cooldown decision before observers can yield to another turn.
    const reservation = markProbeAttempt(now, probeThrottleKey);
    state.probeReservation = reservation;
    state.runOptions = {
      ...state.runOptions,
      releaseUnstartedProbe: () => releaseProbeAttempt(reservation),
    };
  }
  state.attemptedDuringCooldown = true;
  try {
    await params.observeCandidateDecision("probe_cooldown_candidate", {
      reason: decision.reason,
      allowTransientCooldownProbe: state.runOptions?.allowTransientCooldownProbe,
      profileCount: profileIds.length,
    });
  } catch (error) {
    if (state.probeReservation) {
      releaseProbeAttempt(state.probeReservation);
    }
    throw error;
  }
  return state;
}
