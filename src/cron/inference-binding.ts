import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { FailoverError } from "../agents/failover/error.js";
import type { CronStoredJob } from "./types.js";

/**
 * An inference account that older releases recorded on a job. Rows keep it as stored. Only an
 * explicit selection (`source: "user"`) still applies: it pins the job's account on its
 * provider while that profile exists. Automatic records are ignored.
 */
export type CronInferenceBinding = Readonly<Record<string, unknown>>;

/** Stored rows load whatever older releases wrote; reading never rejects a job. */
export function normalizeCronInferenceBinding(value: unknown): CronInferenceBinding | undefined {
  return isRecord(value) ? value : undefined;
}

/** The account that an explicit selection recorded by an older release pins on `provider`. */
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

/** Whether `error` says that `profileId`, a pin the run asked for, names a profile that is gone. */
export function isMissingCronPinnedProfile(error: unknown, profileId: string | undefined): boolean {
  return (
    profileId !== undefined &&
    error instanceof FailoverError &&
    error.code === "selected_auth_profile_unavailable" &&
    error.profileId === profileId
  );
}
