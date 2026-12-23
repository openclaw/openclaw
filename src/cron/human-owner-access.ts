import { captureRuntimeConfigAsyncReader } from "../config/config.js";
import {
  assertScheduledRequesterSignIn,
  type ScheduledRequester,
} from "../gateway/operator-admission.js";
import { OperatorRefusalError } from "../gateway/operator-refusal.js";
import { UserProfileNotFoundError } from "../state/user-profiles-schema.js";
import { resolveScheduledRequester } from "./execution-context.js";
import { CronHumanOwnerUnavailableError } from "./human-owner.js";
import type { CronStoredJob } from "./types.js";

/**
 * Saved operator sources are checked by their own admission, and a deleted profile by the
 * human owner check.
 */
export function assertCronOwnerAccess(job: CronStoredJob): Promise<void> | undefined {
  if (job.operatorSource) {
    return undefined;
  }
  const requester = resolveScheduledRequester(job);
  return requester.kind === "profile" || (requester.kind === "channel" && requester.profileId)
    ? assertRequesterAccess(requester)
    : undefined;
}

/**
 * False while the owner's access cannot be checked. Work that cannot be repeated, such as an
 * event or a finished command, waits for this before it is handed to a run.
 */
export async function isCronOwnerAccessKnown(job: CronStoredJob): Promise<boolean> {
  try {
    await assertCronOwnerAccess(job);
    return true;
  } catch (error) {
    return !(error instanceof CronHumanOwnerUnavailableError && error.retryable);
  }
}

async function assertRequesterAccess(requester: ScheduledRequester): Promise<void> {
  try {
    await assertScheduledRequesterSignIn(await captureRuntimeConfigAsyncReader()(), requester);
  } catch (error) {
    if (error instanceof OperatorRefusalError) {
      if (error.cause instanceof UserProfileNotFoundError) {
        return;
      }
      throw new CronHumanOwnerUnavailableError("automation-owner-access-ended");
    }
    // Whatever stopped the check, the owner's access is not known, so nothing may start.
    throw new CronHumanOwnerUnavailableError("automation-owner-access-unavailable", true);
  }
}
