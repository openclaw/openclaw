import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { FailoverError } from "../agents/failover/error.js";
import { resolveCronJobEffectiveAgentId, tryResolveCronJobEffectiveAgentId } from "./agent-id.js";
import type { CronStoredJob } from "./types.js";

export type CronInferenceBinding = Readonly<Record<string, unknown>>;

export function normalizeCronInferenceBinding(value: unknown): CronInferenceBinding | undefined {
  return isRecord(value) ? value : undefined;
}

export function clearCronInferenceBindingForUpdate(
  previous: CronStoredJob,
  next: CronStoredJob,
  defaultAgentId: string | undefined,
  explicit = false,
): void {
  if (
    explicit ||
    tryResolveCronJobEffectiveAgentId(previous, defaultAgentId) !==
      resolveCronJobEffectiveAgentId(next, defaultAgentId) ||
    ("model" in previous.payload ? previous.payload.model : undefined) !==
      ("model" in next.payload ? next.payload.model : undefined)
  ) {
    delete next.inferenceBinding;
  }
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

export function isMissingCronPinnedProfile(error: unknown, profileId: string | undefined): boolean {
  return (
    profileId !== undefined &&
    error instanceof FailoverError &&
    error.code === "selected_auth_profile_unavailable" &&
    error.profileId === profileId
  );
}
