import type { EngineConnection } from "../../infra/sql-connection.js";
import { defaultProactiveChecksInDatabase } from "../proactive-job-receipt.kernel.js";
import type { CronJob } from "../types.js";
import { updateCronRuntimeRow } from "./row-codec.js";

export function migrateProactiveChecks(
  db: EngineConnection,
  storeKey: string,
  jobs: CronJob[],
  nowMs: number,
) {
  const byId = new Map(jobs.map((job) => [job.id, job]));
  for (const jobId of defaultProactiveChecksInDatabase(db, storeKey)) {
    const job = byId.get(jobId);
    if (!job || job.state.proactiveOptInApplied) {
      continue;
    }
    const wasEnabled = job.enabled ?? true;
    job.state.proactiveOptInApplied = true;
    if (wasEnabled) {
      job.enabled = false;
      job.updatedAtMs = nowMs;
      job.state.nextRunAtMs = undefined;
      job.state.startupCatchupAtMs = undefined;
      job.state.proactiveOptInPending = true;
    }
    updateCronRuntimeRow(db, storeKey, job, wasEnabled);
  }
}
