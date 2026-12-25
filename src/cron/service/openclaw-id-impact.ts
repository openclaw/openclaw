import {
  sameScheduleLineage,
  type ScheduleLineage,
} from "../../gateway/openclaw-id/schedule-lineage.js";
import type { CronStoredJob } from "../types.js";
import { isJobEnabled } from "./jobs-scheduling.js";

export type OpenClawIdScheduleLineage = ScheduleLineage;
export type ScheduledWorkImpact = (
  lineage: OpenClawIdScheduleLineage,
) => { enabled: number; disabled: number } | null;

export function requiresCronRecreation(job: CronStoredJob) {
  return Boolean(job.streamSandbox);
}

export function suspendedCronProfile(job: CronStoredJob) {
  return job.openClawIdSuspension ? job.ownerProfileId : undefined;
}

export function matchesOpenClawIdJob(job: CronStoredJob, lineage: OpenClawIdScheduleLineage) {
  const own = job.openClawIdLineage;
  return own === "unknown" ? null : own !== undefined && sameScheduleLineage(own, lineage);
}

export function blockedByOpenClawIdReset(
  state: import("./state.js").CronServiceState,
  current: CronStoredJob,
  queued?: CronStoredJob,
) {
  if (current.openClawIdSuspension || queued?.openClawIdSuspension) {
    return true;
  }
  const lineage = state.deps.retiringOpenClawIdLineage?.();
  return (
    lineage !== undefined &&
    (matchesOpenClawIdJob(current, lineage) !== false ||
      (queued !== undefined && matchesOpenClawIdJob(queued, lineage) !== false))
  );
}

export function countOpenClawIdJobs(
  jobs: readonly CronStoredJob[],
  lineage: OpenClawIdScheduleLineage,
) {
  const counts = { enabled: 0, disabled: 0 };
  for (const job of jobs) {
    const affected = matchesOpenClawIdJob(job, lineage);
    if (affected === null) {
      return null;
    }
    if (affected) {
      counts[isJobEnabled(job) ? "enabled" : "disabled"]++;
    }
  }
  return counts;
}
