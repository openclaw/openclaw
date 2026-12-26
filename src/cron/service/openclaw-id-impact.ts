import type { ScheduleLineage } from "../../gateway/openclaw-id/schedule-lineage.js";
import { listResidentOpenClawIdProfileIds } from "../../state/user-profile-list.js";
import { resolveScheduledRequester } from "../execution-context.js";
import type { CronStoredJob } from "../types.js";
import { isJobEnabled } from "./jobs-scheduling.js";

export type OpenClawIdScheduleLineage = ScheduleLineage;
export type ScheduledWorkImpact = () => { enabled: number; disabled: number } | null;

export function requiresCronRecreation(job: CronStoredJob) {
  return Boolean(job.streamSandbox);
}

export function suspendedCronProfile(job: CronStoredJob) {
  return job.openClawIdSuspension ? job.ownerProfileId : undefined;
}

export function selectOpenClawIdJobs(
  jobs: readonly CronStoredJob[],
  profileIds = listResidentOpenClawIdProfileIds(),
) {
  return (
    profileIds &&
    jobs.filter((job) => {
      const requester = resolveScheduledRequester(job);
      return requester.kind === "profile" && profileIds.has(requester.profileId);
    })
  );
}

export function blockedByOpenClawIdReset(
  state: import("./state.js").CronServiceState,
  current: CronStoredJob,
  queued?: CronStoredJob,
) {
  if (current.openClawIdSuspension || queued?.openClawIdSuspension) {
    return true;
  }
  return (
    state.deps.retiringOpenClawIdLineage?.() !== undefined &&
    selectOpenClawIdJobs(queued ? [current, queued] : [current])?.length !== 0
  );
}

export function countOpenClawIdJobs(jobs: readonly CronStoredJob[]) {
  const affected = selectOpenClawIdJobs(jobs);
  if (!affected) {
    return null;
  }
  const enabled = affected.filter(isJobEnabled).length;
  return { enabled, disabled: affected.length - enabled };
}
