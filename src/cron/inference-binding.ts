import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { classifyOAuthRefreshFailureError } from "../agents/auth-profiles/oauth-refresh-failure.js";
import { createSelectedAuthProfileUnavailableError } from "../agents/auth-profiles/selection-error.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { FailoverError } from "../agents/failover/error.js";
import type { FallbackAttempt, ModelFallbackCandidate } from "../agents/model-fallback.types.js";
import { refuseMissingCronPinnedAccount } from "../gateway/operator-refusal.js";
import { isDetachedCronSessionTarget } from "./session-target.js";
import type { CronStoredJob } from "./types.js";

export type CronInferenceBinding = Readonly<Record<string, unknown>>;

export function normalizeCronInferenceBinding(value: unknown): CronInferenceBinding | undefined {
  return isRecord(value) ? value : undefined;
}

export function resolveCronLegacyPinnedProfileId(
  job: Pick<CronStoredJob, "inferenceBinding"> | undefined,
  provider: string,
): string | undefined {
  const binding = job?.inferenceBinding;
  return binding?.source === "user" &&
    binding.provider === provider &&
    typeof binding.profileId === "string" &&
    binding.profileId.trim()
    ? binding.profileId
    : undefined;
}

export function resolveCronSubscriptionPin(
  job: CronStoredJob | undefined,
  provider: string | undefined,
  selectedProfileId?: string,
): string | undefined {
  const binding = job?.inferenceBinding;
  return job?.payload.kind === "agentTurn" &&
    !job.runtimeAuthority &&
    typeof binding?.provider === "string" &&
    (provider === undefined || binding.provider === provider) &&
    (binding.source === "user" || (binding.source === "auto" && !selectedProfileId)) &&
    binding.authRequirement === "subscription" &&
    typeof binding.profileId === "string"
    ? binding.profileId.trim() || undefined
    : undefined;
}

export function resolveCronFallbackAuth(
  job: CronStoredJob | undefined,
  current: { provider: string },
  provider: string,
  fallbackProfileId?: string,
) {
  if (
    provider === current.provider &&
    (!fallbackProfileId ||
      (job?.inferenceBinding?.source === "user" && !isDetachedCronSessionTarget(job.sessionTarget)))
  ) {
    return undefined;
  }
  const saved = resolveCronSubscriptionPin(job, fallbackProfileId ? undefined : provider);
  return saved
    ? { authProfileId: fallbackProfileId ?? saved, authProfileIdSource: "user" as const }
    : undefined;
}

export function resolveCronFallbackPolicy(
  job: CronStoredJob | undefined,
  current: { provider: string; authProfileId?: string },
) {
  if (job?.inferenceBinding?.authRequirement !== "subscription") {
    return undefined;
  }
  const stopAfterAttempt = (attempt: FallbackAttempt, error: unknown, pin?: string) => {
    const saved = resolveCronSubscriptionPin(job, attempt.provider);
    const failed = error instanceof FailoverError ? (error.profileId ?? pin) : pin;
    if (!saved || (failed && failed !== saved)) {
      return false;
    }
    return (
      attempt.reason === "auth" ||
      attempt.reason === "auth_permanent" ||
      classifyOAuthRefreshFailureError(error) !== null
    );
  };
  return {
    stopAfterAttempt,
    resolveCandidatePin: (candidate: ModelFallbackCandidate, store?: AuthProfileStore) => {
      const pin = resolveCronFallbackAuth(
        job,
        current,
        candidate.provider,
        candidate.configuredFallbackProfileId,
      )?.authProfileId;
      const saved = resolveCronSubscriptionPin(job, candidate.provider);
      if (
        saved &&
        (pin ?? current.authProfileId) === saved &&
        store?.profiles[saved]?.type === "api_key"
      ) {
        throw refuseMissingCronPinnedAccount(
          createSelectedAuthProfileUnavailableError({
            provider: candidate.provider,
            modelId: candidate.model,
            profileId: saved,
          }),
        );
      }
      return pin;
    },
  };
}

export function isMissingCronPinnedProfile(error: unknown, profileId: string | undefined): boolean {
  return (
    profileId !== undefined &&
    error instanceof FailoverError &&
    error.code === "selected_auth_profile_unavailable" &&
    error.profileId === profileId
  );
}
