import {
  decodeGatewayOperatorRecoverySource,
  type OperatorRunRecoverySnapshot,
} from "../../gateway/operator-run-recovery-source.codec.js";
import type { CronStoredJob } from "../types.js";
import { isJobEnabled } from "./jobs-scheduling.js";

export type OpenClawIdScheduleLineage = { clawId: string; rootPub: string };
export type ScheduledWorkImpact = (
  lineage: OpenClawIdScheduleLineage,
) => { enabled: number; disabled: number } | null;

export function countOpenClawIdJobs(
  jobs: readonly CronStoredJob[],
  lineage: OpenClawIdScheduleLineage,
) {
  function matches(snapshot: OperatorRunRecoverySnapshot) {
    const authority = snapshot.openclawIdPrincipal?.authority;
    if (authority) {
      return authority.clawId === lineage.clawId && authority.rootPub === lineage.rootPub;
    }
    return snapshot.authPolicy?.browserOrigin?.openclawIdTunnel ? null : false;
  }
  function matchesExecution(job: CronStoredJob) {
    if (job.operatorSource === undefined) {
      return job.requiresOperatorSource ? null : false;
    }
    try {
      return matches(decodeGatewayOperatorRecoverySource(job.operatorSource.source).snapshot);
    } catch {
      return null;
    }
  }
  function matchesStream(job: CronStoredJob) {
    const source = job.streamSandbox?.operatorSource ?? job.streamOperatorSource;
    if (!source) {
      return job.schedule.kind === "stream" ? null : false;
    }
    if (!("kind" in source)) {
      return matches(source);
    }
    if (source.kind === "gateway") {
      return matches(source.snapshot);
    }
    return source.kind === "unavailable" ? null : false;
  }
  const counts = { enabled: 0, disabled: 0 };
  for (const job of jobs) {
    const execution = matchesExecution(job);
    const stream = matchesStream(job);
    if (execution || stream) {
      counts[isJobEnabled(job) ? "enabled" : "disabled"]++;
    } else if (execution === null || stream === null) {
      return null;
    }
  }
  return counts;
}
