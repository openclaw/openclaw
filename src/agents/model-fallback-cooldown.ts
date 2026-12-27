import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { emitFailoverEvent } from "../infra/diagnostic-events.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { resolveSubscriptionAuthModeForProfiles } from "./auth-profiles/profile-list.js";
import { signInAgainMessage } from "./auth-profiles/selection-error.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  shouldAllowCooldownProbeForReason,
  shouldUseTransientCooldownProbeSlot,
} from "./failover-policy.js";
import type { FailoverReason } from "./failover/signal.js";
import { isAgentHarnessPreflightError } from "./harness/errors.js";
import type {
  ModelFallbackAuthRuntime,
  ModelFallbackProbeOptions,
} from "./model-fallback-attempt.js";
import type { ModelFallbackDecisionParams } from "./model-fallback-observation.js";
import type { ModelFallbackCandidate, ModelCandidate } from "./model-fallback.types.js";

type ProbeAttempt = { at: number; token: symbol };

export type ProbeAttemptReservation = Readonly<{
  throttleKey: string;
  token: symbol;
}>;

const lastProbeAttempt = new Map<string, ProbeAttempt>();
const MIN_PROBE_INTERVAL_MS = 30_000;
const PROBE_MARGIN_MS = 2 * 60 * 1000;
const PROBE_SCOPE_DELIMITER = "::";
const MAX_PROBE_KEYS = 256;

function resolveProbeThrottleKey(provider: string, agentDir?: string): string {
  const scope = normalizeOptionalString(agentDir) ?? "";
  return scope ? `${scope}${PROBE_SCOPE_DELIMITER}${provider}` : provider;
}

function markProbeAttempt(now: number, throttleKey: string): ProbeAttemptReservation {
  const token = Symbol("probe-attempt");
  lastProbeAttempt.delete(throttleKey);
  lastProbeAttempt.set(throttleKey, { at: now, token });
  pruneMapToMaxSize(lastProbeAttempt, MAX_PROBE_KEYS);
  return { throttleKey, token };
}

export function releaseProbeAttempt(reservation: ProbeAttemptReservation): void {
  if (lastProbeAttempt.get(reservation.throttleKey)?.token === reservation.token) {
    lastProbeAttempt.delete(reservation.throttleKey);
  }
}

export function isKnownPreDispatchProbeFailure(error: unknown): boolean {
  if (isAgentHarnessPreflightError(error)) {
    return true;
  }
  return (
    error instanceof Error &&
    error.name === "WorkerRunnerUnavailableError" &&
    "providerDispatchStarted" in error &&
    error.providerDispatchStarted === false
  );
}

export type CooldownProbeAttempt = {
  skipCandidate?: true;
  runOptions?: ModelFallbackProbeOptions;
  attemptedDuringCooldown: boolean;
  transientProbeProviderForAttempt: string | null;
  probeReservation?: ProbeAttemptReservation;
};

type CooldownProbeInput = {
  candidate: ModelFallbackCandidate;
  isPrimary: boolean;
  requestedModel: boolean;
  hasFallbackCandidates: boolean;
  authRuntime: Pick<
    ModelFallbackAuthRuntime,
    "isProfileInCooldown" | "getSoonestCooldownExpiry" | "resolveProfilesUnavailableReason"
  >;
  authStore: AuthProfileStore;
  candidateAuthProfileIds: string[];
  agentDir?: string;
};

export function readCooldownProbe(params: CooldownProbeInput) {
  const now = Date.now();
  const profileIds = params.candidateAuthProfileIds;
  const isAnyProfileAvailable = profileIds.some(
    (id) =>
      !params.authRuntime.isProfileInCooldown(params.authStore, id, now, params.candidate.model),
  );
  if (profileIds.length === 0 || isAnyProfileAvailable) {
    return undefined;
  }

  const probeThrottleKey = resolveProbeThrottleKey(params.candidate.provider, params.agentDir);
  const soonest = params.authRuntime.getSoonestCooldownExpiry(params.authStore, profileIds, {
    now,
    forModel: params.candidate.model,
  });
  const probeAt = Math.max(
    (lastProbeAttempt.get(probeThrottleKey)?.at ?? 0) + MIN_PROBE_INTERVAL_MS,
    params.hasFallbackCandidates && soonest !== null ? soonest - PROBE_MARGIN_MS : 0,
  );
  const decision = resolveCooldownDecision({
    candidate: params.candidate,
    isPrimary: params.isPrimary,
    requestedModel: params.requestedModel,
    shouldProbe: params.isPrimary && now >= probeAt,
    now,
    authRuntime: params.authRuntime,
    authStore: params.authStore,
    profileIds,
  });
  const nextChangeAt =
    params.isPrimary && decision.type === "suspend_session"
      ? Math.min(soonest ?? Infinity, probeAt)
      : soonest;
  return { decision, now, probeThrottleKey, nextChangeAt };
}

export async function prepareCooldownProbeAttempt(
  params: CooldownProbeInput & {
    hasRemainingCandidate: boolean;
    isAgentHarnessPreflightFailure: boolean;
    transientProbeAlreadyUsed: boolean;
    sessionId?: string;
    lane?: string;
    pushSkippedAttempt: (error: string, reason: FailoverReason, authMode?: string) => void;
    observeCandidateDecision: (
      decision: ModelFallbackDecisionParams["decision"],
      extra?: Partial<ModelFallbackDecisionParams>,
    ) => Promise<void>;
    onTerminalSessionSuspension: (reason: FailoverReason) => void;
  },
): Promise<CooldownProbeAttempt> {
  const state: CooldownProbeAttempt = {
    attemptedDuringCooldown: false,
    transientProbeProviderForAttempt: null,
  };
  const probe = readCooldownProbe(params);
  if (!probe) {
    return state;
  }
  const { decision, now, probeThrottleKey } = probe;
  const profileIds = params.candidateAuthProfileIds;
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

type CooldownDecision =
  | { type: "skip"; reason: FailoverReason; error: string }
  | { type: "attempt"; reason: FailoverReason; markProbe: boolean }
  | { type: "suspend_session"; reason: FailoverReason };

function resolveCooldownDecision(params: {
  candidate: ModelCandidate;
  isPrimary: boolean;
  requestedModel: boolean;
  shouldProbe: boolean;
  now: number;
  authRuntime: Pick<ModelFallbackAuthRuntime, "resolveProfilesUnavailableReason">;
  authStore: AuthProfileStore;
  profileIds: string[];
}): CooldownDecision {
  const inferredReason =
    params.authRuntime.resolveProfilesUnavailableReason({
      store: params.authStore,
      profileIds: params.profileIds,
      now: params.now,
      forModel: params.candidate.model,
    }) ?? "unknown";
  const { shouldProbe } = params;
  const isPersistentAuthIssue = inferredReason === "auth" || inferredReason === "auth_permanent";
  if (isPersistentAuthIssue) {
    const [profileId] = params.profileIds;
    const singleSignIn =
      params.profileIds.length === 1 &&
      resolveSubscriptionAuthModeForProfiles({
        store: params.authStore,
        profileIds: params.profileIds,
      });
    return {
      type: "skip",
      reason: inferredReason,
      error:
        singleSignIn && profileId
          ? signInAgainMessage(profileId, params.candidate.provider)
          : `Provider ${params.candidate.provider} has ${inferredReason} issue (skipping all models)`,
    };
  }

  const shouldAttemptDespiteCooldown =
    inferredReason === "billing"
      ? params.isPrimary && shouldProbe
      : (params.isPrimary && (!params.requestedModel || shouldProbe)) ||
        (!params.isPrimary && shouldUseTransientCooldownProbeSlot(inferredReason));
  if (!shouldAttemptDespiteCooldown) {
    return {
      type: "suspend_session",
      reason: inferredReason,
    };
  }
  return {
    type: "attempt",
    reason: inferredReason,
    markProbe: params.isPrimary && shouldProbe,
  };
}
