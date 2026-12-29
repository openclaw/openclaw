import {
  sameScheduleLineage,
  type ScheduleLineage,
} from "../../gateway/openclaw-id/schedule-lineage.js";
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
  lineage?: ScheduleLineage,
) {
  return jobs.filter(
    ({ accessSource: source }) =>
      source?.kind === "openclaw-id" &&
      (!lineage || !source.lineage || sameScheduleLineage(source.lineage, lineage)),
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
  const lineage = state.deps.retiringOpenClawIdLineage?.();
  return (
    lineage !== undefined &&
    selectOpenClawIdJobs(queued ? [current, queued] : [current], lineage).length > 0
  );
}

export function countOpenClawIdJobs(jobs: readonly CronStoredJob[]) {
  const affected = selectOpenClawIdJobs(jobs);
  const enabled = affected.filter(isJobEnabled).length;
  return { enabled, disabled: affected.length - enabled };
}
