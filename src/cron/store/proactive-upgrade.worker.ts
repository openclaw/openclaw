import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { ConfigMachineStateDatabase } from "../../state/config-machine-state-row.js";
import { decodeDefaultProactiveJobReceipt } from "../proactive-job-receipt.kernel.js";
import { isJobEnabled } from "../service/jobs-scheduling.js";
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
    const wasEnabled = isJobEnabled(job);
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

function* defaultProactiveChecksInDatabase(db: EngineConnection, storeKey: string) {
  const prefix = `automation-default:${storeKey}:`;
  const query = getNodeSqliteKysely<ConfigMachineStateDatabase>(db)
    .selectFrom("config_machine_state")
    .select(["state_key", "value_json"])
    .where("state_key", ">=", prefix)
    .where("state_key", "<", `automation-default:${storeKey};`);
  for (const row of executeSqliteQuerySync(db, query).rows) {
    const agentId = row.state_key.slice(prefix.length);
    if (!agentId || agentId.includes(":")) {
      continue;
    }
    const receipt = decodeDefaultProactiveJobReceipt(JSON.parse(row.value_json));
    if (receipt?.phase === "complete") {
      yield receipt.jobId;
    }
  }
}
