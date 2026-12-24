import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { FailoverError } from "../agents/failover/error.js";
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
  return binding?.source === "user" && binding.provider === provider
    ? readNonBlankString(binding.profileId)
    : undefined;
}

export function resolveCronSavedSubscriptionId(
  job: Pick<CronStoredJob, "inferenceBinding" | "payload" | "runtimeAuthority">,
  provider: string,
): string | undefined {
  const binding = job.inferenceBinding;
  return job.payload.kind === "agentTurn" &&
    !job.runtimeAuthority &&
    provider === "openai" &&
    binding?.provider === provider &&
    binding.source === "auto" &&
    binding.authRequirement === "subscription"
    ? readNonBlankString(binding.profileId)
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
