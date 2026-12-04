import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { FailoverError } from "../agents/failover/error.js";
import { splitTrailingAuthProfile } from "../agents/model-ref-profile.js";
import type { CronStoredJob } from "./types.js";

/**
 * An inference account that older releases recorded on a job. Rows keep it as stored. Only an
 * explicit selection (`source: "user"`) still applies: it pins the job's account on its
 * provider, like `model@profile`. Automatic records are ignored.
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

/**
 * Whether `error` says the job's own pinned account (`model@profile` or an older explicit
 * selection) no longer exists. Agent-configured pins are not the job's and keep their own error.
 */
export function isMissingCronPinnedAccount(
  job: Pick<CronStoredJob, "inferenceBinding" | "payload">,
  error: unknown,
): boolean {
  if (!(error instanceof FailoverError) || error.code !== "selected_auth_profile_unavailable") {
    return false;
  }
  const payloadModel = job.payload.kind === "agentTurn" ? job.payload.model : undefined;
  const jobPins = [
    job.inferenceBinding?.source === "user" ? job.inferenceBinding.profileId : undefined,
    payloadModel ? splitTrailingAuthProfile(payloadModel).profile : undefined,
  ];
  return Boolean(error.profileId) && jobPins.includes(error.profileId);
}
