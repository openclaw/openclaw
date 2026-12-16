import type { EngineConnection } from "../../infra/sql-connection.js";
import { writeConfigMachineStateInDatabase } from "../../state/config-machine-state-write.js";
import { readConfigMachineStateRowInDatabase } from "../../state/config-machine-state.js";
import {
  proactiveOptInKey,
  readDefaultProactiveJobReceiptInDatabase,
} from "../proactive-job-receipt.kernel.js";
import type { CronJob } from "../types.js";
import { updateCronRuntimeRow } from "./row-codec.js";

export function migrateProactiveChecks(
  db: EngineConnection,
  storeKey: string,
  jobs: CronJob[],
  nowMs: number,
) {
  const notices: { jobId: string; key: string; agentId: string }[] = [];
  const byId = new Map(jobs.map((job) => [job.id, job]));
  for (const agentId of new Set(jobs.map((job) => job.agentId))) {
    if (!agentId) {
      continue;
    }
    const receipt = readDefaultProactiveJobReceiptInDatabase(db, storeKey, agentId);
    if (receipt?.phase !== "complete") {
      continue;
    }
    const job = byId.get(receipt.jobId);
    if (!job || job.agentId !== agentId) {
      continue;
    }
    const key = proactiveOptInKey(storeKey, job.id);
    const marker = readConfigMachineStateRowInDatabase(db, key);
    if (marker) {
      if (JSON.parse(marker.value_json) !== "pending") {
        continue;
      }
      if (job.enabled) {
        writeConfigMachineStateInDatabase(db, key, "complete");
        continue;
      }
    } else {
      if (job.enabled === false) {
        writeConfigMachineStateInDatabase(db, key, "complete");
        continue;
      }
      job.enabled = false;
      job.updatedAtMs = nowMs;
      job.state.nextRunAtMs = undefined;
      job.state.startupCatchupAtMs = undefined;
      updateCronRuntimeRow(db, storeKey, job, true);
      writeConfigMachineStateInDatabase(db, key, "pending");
    }
    notices.push({ jobId: job.id, key, agentId });
  }
  return notices;
}
