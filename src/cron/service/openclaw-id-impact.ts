import {
  sameScheduleLineage,
  type ScheduleLineage,
} from "../../gateway/openclaw-id/schedule-lineage.js";
import {
  decodeGatewayOperatorRecoverySource,
  gatewayOperatorSnapshot,
  type OperatorRunRecoverySnapshot,
} from "../../gateway/operator-run-recovery-source.codec.js";
import type { CronStoredJob } from "../types.js";
import { isJobEnabled } from "./jobs-scheduling.js";

export type OpenClawIdScheduleLineage = ScheduleLineage;
export type ScheduledWorkImpact = (
  lineage: OpenClawIdScheduleLineage,
) => { enabled: number; disabled: number } | null;

function cronStreamRequester(job: CronStoredJob) {
  const source = job.streamSandbox?.operatorSource ?? job.streamOperatorSource;
  if (!source || !("kind" in source)) {
    return source;
  }
  return source.kind === "gateway" ? source.snapshot : source;
}

export function requiresCronRecreation(job: CronStoredJob) {
  return Boolean(job.streamSandbox);
}

export function suspendedCronProfile(job: CronStoredJob) {
  if (!job.openClawIdSuspension) {
    return undefined;
  }
  const stream = cronStreamRequester(job);
  const streamProfile = stream && !("kind" in stream) ? stream.profileId : undefined;
  const profile = job.operatorSource?.source.snapshot.profileId ?? streamProfile;
  if (
    (streamProfile && streamProfile !== profile) ||
    (job.ownerProfileId && job.ownerProfileId !== profile)
  ) {
    return undefined;
  }
  return profile;
}

export function matchesOpenClawIdJob(job: CronStoredJob, lineage: OpenClawIdScheduleLineage) {
  function matches(snapshot: OperatorRunRecoverySnapshot) {
    const authority = snapshot.openclawIdPrincipal?.authority;
    if (authority) {
      return sameScheduleLineage(authority, lineage);
    }
    return snapshot.authPolicy?.browserOrigin?.openclawIdTunnel ? null : false;
  }
  function matchesExecution() {
    if (job.operatorSource === undefined) {
      return job.requiresOperatorSource ? null : false;
    }
    try {
      const snapshot = gatewayOperatorSnapshot(
        decodeGatewayOperatorRecoverySource(job.operatorSource.source),
      );
      return snapshot ? matches(snapshot) : false;
    } catch {
      return null;
    }
  }
  function matchesStream() {
    const source = cronStreamRequester(job);
    if (!source) {
      return job.schedule.kind === "stream" ? null : false;
    }
    if (!("kind" in source)) {
      return matches(source);
    }
    return source.kind === "unavailable" ? null : false;
  }
  const execution = matchesExecution();
  const stream = matchesStream();
  return execution || stream ? true : execution === null || stream === null ? null : false;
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
