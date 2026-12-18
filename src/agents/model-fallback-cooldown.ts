import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { emitFailoverEvent } from "../infra/diagnostic-events.js";
import { pruneMapToMaxSize } from "../infra/map-size.js";
import { resolveSubscriptionAuthModeForProfiles } from "./auth-profiles/profile-list.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  shouldAllowCooldownProbeForReason,
  shouldUseTransientCooldownProbeSlot,
} from "./failover-policy.js";
import type { FailoverReason } from "./failover/signal.js";
import { isAgentHarnessPreflightError } from "./harness/errors.js";
import {
  resolveProviderEntryApiKeyProfileReference,
  shouldPreferExplicitConfigApiKeyAuth,
} from "./model-auth-provider-config.js";
import { resolveModelProviderAuthConfig } from "./model-auth-provider-route.js";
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

function isProbeThrottleOpen(now: number, throttleKey: string): boolean {
  const lastProbe = lastProbeAttempt.get(throttleKey)?.at ?? 0;
  return now - lastProbe >= MIN_PROBE_INTERVAL_MS;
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

export function resolveModelFallbackAuthProfiles(params: {
  candidate: ModelFallbackCandidate;
  cfg: OpenClawConfig | undefined;
  authRuntime: ModelFallbackAuthRuntime;
  authStore: AuthProfileStore;
  userLockedAuthProfileId?: string;
  workspaceDir?: string;
  readinessMode?: "execution" | "read-only";
  resolveConfiguredAuthProfileId?: (provider: string, model: string) => string | undefined;
}) {
  const { candidate, authRuntime } = params;
  const cfg = resolveModelProviderAuthConfig({
    config: params.cfg,
    provider: candidate.provider,
    modelId: candidate.model,
    workspaceDir: params.workspaceDir,
  });
  const authSelection = {
    cfg,
    store: params.authStore,
    provider: candidate.provider,
    authAliasLookupParams: { config: cfg, workspaceDir: params.workspaceDir },
  };
  const eligiblePin = [params.userLockedAuthProfileId, candidate.configuredFallbackProfileId].find(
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
    shouldPreferExplicitConfigApiKeyAuth(cfg, candidate.provider) &&
    !candidate.configuredFallbackProfileId &&
    !params.resolveConfiguredAuthProfileId?.(candidate.provider, candidate.model) &&
    resolveProviderEntryApiKeyProfileReference(authSelection).kind === "literal";
  const profileOrder = usesExplicitApiKey
    ? undefined
    : authRuntime.resolveAuthProfileOrderWithMetadata({
        ...authSelection,
        forModel: candidate.model,
        readinessMode: params.readinessMode,
        includePendingOAuthRefresh: true,
      });
  let profileIds = profileOrder?.profileIds ?? [];
  if (eligiblePin) {
    profileIds = [...new Set([eligiblePin, ...profileIds])];
  }
  return {
    eligiblePin,
    profileIds,
    authSelection,
    unavailableReason: profileOrder?.unavailableReason,
  };
}

type CooldownProbeDecisionParams = {
  candidate: ModelFallbackCandidate;
  isPrimary: boolean;
  requestedModel: boolean;
  hasFallbackCandidates: boolean;
  authRuntime: ModelFallbackAuthRuntime;
  authStore: AuthProfileStore;
  candidateAuthProfileIds: string[];
  transientProbeAlreadyUsed: boolean;
  agentDir?: string;
  now: number;
};

export function resolveCooldownProbeDecision(
  params: CooldownProbeDecisionParams,
): CooldownDecision | undefined {
  const profileIds = params.candidateAuthProfileIds;
  if (
    profileIds.length === 0 ||
    profileIds.some(
      (id) =>
        !params.authRuntime.isProfileInCooldown(
          params.authStore,
          id,
          undefined,
          params.candidate.model,
        ),
    )
  ) {
    return undefined;
  }
  const decision = resolveCooldownDecision({
    ...params,
    profileIds,
    probeThrottleKey: resolveProbeThrottleKey(params.candidate.provider, params.agentDir),
  });
  if (
    decision.type === "attempt" &&
    shouldAllowCooldownProbeForReason(decision.reason) &&
    shouldUseTransientCooldownProbeSlot(decision.reason) &&
    params.transientProbeAlreadyUsed
  ) {
    return {
      type: "skip",
      reason: decision.reason,
      error: `Provider ${params.candidate.provider} is in cooldown (check already attempted this run)`,
    };
  }
  return decision;
}

export async function prepareCooldownProbeAttempt(
  params: Omit<CooldownProbeDecisionParams, "now"> & {
    hasRemainingCandidate: boolean;
    isAgentHarnessPreflightFailure: boolean;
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
  const profileIds = params.candidateAuthProfileIds;
  const now = Date.now();
  const decision = resolveCooldownProbeDecision({ ...params, now });
  if (!decision) {
    return state;
  }
  const probeThrottleKey = resolveProbeThrottleKey(params.candidate.provider, params.agentDir);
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
  hasFallbackCandidates: boolean;
  now: number;
  probeThrottleKey: string;
  authRuntime: Pick<
    ModelFallbackAuthRuntime,
    "getSoonestCooldownExpiry" | "resolveProfilesUnavailableReason"
  >;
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
  let shouldProbe = params.isPrimary && isProbeThrottleOpen(params.now, params.probeThrottleKey);
  if (shouldProbe && params.hasFallbackCandidates) {
    const soonest = params.authRuntime.getSoonestCooldownExpiry(
      params.authStore,
      params.profileIds,
      { now: params.now, forModel: params.candidate.model },
    );
    shouldProbe = soonest === null || params.now >= soonest - PROBE_MARGIN_MS;
  }

  const isPersistentAuthIssue = inferredReason === "auth" || inferredReason === "auth_permanent";
  if (isPersistentAuthIssue) {
    return {
      type: "skip",
      reason: inferredReason,
      error: `Provider ${params.candidate.provider} has ${inferredReason} issue (skipping all models)`,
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
