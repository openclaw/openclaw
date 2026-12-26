import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { classifyOAuthRefreshFailureError } from "../agents/auth-profiles/oauth-refresh-failure.js";
import { FailoverError } from "../agents/failover/error.js";
import type { FallbackAttempt } from "../agents/model-fallback.types.js";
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
  provider: string,
  selectedProfileId: string | undefined,
): string | undefined {
  const binding = job?.inferenceBinding;
  return job?.payload.kind === "agentTurn" &&
    !job.runtimeAuthority &&
    binding?.provider === provider &&
    (binding.source === "user" || (binding.source === "auto" && !selectedProfileId)) &&
    binding.authRequirement === "subscription" &&
    typeof binding.profileId === "string"
    ? binding.profileId.trim() || undefined
    : undefined;
}

export function resolveCronFallbackAuth(
  job: CronStoredJob | undefined,
  current: { provider: string; authProfileId?: string },
  provider: string,
  fallbackProfileId?: string,
) {
  if (!job || (provider === current.provider && !fallbackProfileId)) {
    return undefined;
  }
  const saved = resolveCronSubscriptionPin(job, provider, undefined);
  if (!saved) {
    return undefined;
  }
  if (
    provider === current.provider &&
    (job.inferenceBinding?.source !== "auto" || current.authProfileId !== saved)
  ) {
    return undefined;
  }
  return { authProfileId: fallbackProfileId ?? saved, authProfileIdSource: "user" as const };
}

export function resolveCronFallbackStop(job: CronStoredJob | undefined) {
  if (job?.inferenceBinding?.authRequirement !== "subscription") {
    return undefined;
  }
  return (attempt: FallbackAttempt, error: unknown) => {
    const saved = resolveCronSubscriptionPin(job, attempt.provider, undefined);
    if (!saved) {
      return false;
    }
    const signInFailed = attempt.reason === "auth" || attempt.reason === "auth_permanent";
    if (error instanceof FailoverError && error.profileId && error.profileId !== saved) {
      return false;
    }
    return signInFailed || classifyOAuthRefreshFailureError(error) !== null;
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
