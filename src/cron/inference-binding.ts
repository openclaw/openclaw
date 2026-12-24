import { resolveSessionAuthProfilePreference } from "../agents/auth-profiles/selection-preference.js";
import { FailoverError } from "../agents/failover/error.js";
import type { CronStoredJob } from "./types.js";

export type CronInferenceBinding = Readonly<Record<string, unknown>>;

export function resolveCronLegacyPinnedProfileId(
  job: Pick<CronStoredJob, "inferenceBinding"> | undefined,
  provider: string,
  model?: Omit<Parameters<typeof resolveSessionAuthProfilePreference>[0], "provider">,
): string | undefined {
  const binding = job?.inferenceBinding;
  const savedChatGPT =
    binding?.source === "auto" &&
    binding.provider === "openai" &&
    binding.authRequirement === "subscription" &&
    model &&
    !resolveSessionAuthProfilePreference({ ...model, provider });
  return (binding?.source === "user" || savedChatGPT) &&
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
