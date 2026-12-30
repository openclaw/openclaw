import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { RunEntryCandidateOptions } from "../agents/embedded-agent-runner/run-entry.types.js";
import { FailoverError } from "../agents/failover/error.js";
import type { SavedSubscription } from "../agents/provider-model-route-auth.js";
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

export function resolveCronSavedSubscription(
  job: CronStoredJob | undefined,
  provider: string,
  attempt: RunEntryCandidateOptions,
): SavedSubscription | undefined {
  const binding = job?.inferenceBinding;
  if (
    !job ||
    attempt.authProfileId ||
    attempt.isFallbackRetry ||
    attempt.modelRoutingProvenance.stage !== "initial" ||
    job.payload.kind !== "agentTurn" ||
    job.runtimeAuthority ||
    job.useTransferredOwnerAccount ||
    binding?.source !== "auto" ||
    binding.provider !== provider
  ) {
    return undefined;
  }
  const { profileId, authRequirement } = binding;
  return typeof profileId === "string" &&
    profileId.trim() &&
    (authRequirement === "subscription" || authRequirement === "api-key")
    ? { profileId: profileId.trim(), authRequirement }
    : undefined;
}

export function isMissingCronPinnedProfile(error: unknown, profileId: string | undefined): boolean {
  return (
    profileId !== undefined &&
    error instanceof FailoverError &&
    error.code === "selected_auth_profile_unavailable" &&
    error.profileId === profileId
  );
}
