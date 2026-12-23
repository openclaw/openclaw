import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { FailoverError } from "../agents/failover/error.js";
import type { CronStoredJob } from "./types.js";

export type CronInferenceBinding = Readonly<Record<string, unknown>>;

export function normalizeCronInferenceBinding(value: unknown): CronInferenceBinding | undefined {
  return isRecord(value) ? value : undefined;
}

export function resolveCronLegacyPinnedProfileId(
  job: Pick<CronStoredJob, "inferenceBinding"> | undefined,
  provider: string,
  configuredProfileId?: string,
): string | undefined {
  const binding = job?.inferenceBinding;
  const savedChatGPT =
    binding?.source === "auto" &&
    binding.provider === "openai" &&
    binding.authRequirement === "subscription";
  return (binding?.source === "user" || (savedChatGPT && !configuredProfileId)) &&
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
