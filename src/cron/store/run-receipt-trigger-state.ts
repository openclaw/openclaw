import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateDatabase } from "../../state/openclaw-state-db.generated.js";
import { getOpenClawStateFeatureSchemaSql } from "../../state/openclaw-state-feature-schema.js";
import { loadedCronStoreFromRows, loadCronRows } from "./row-codec.js";
import type { CronRunReceiptHandle } from "./run-receipt.types.js";

type CronRunTriggerStateDatabase = Pick<
  OpenClawStateDatabase,
  "cron_run_receipts" | "cron_run_trigger_state_retirements"
>;
type CronRunReceiptStateWriter = Pick<
  CronRunReceiptHandle,
  "receiptId" | "storeKey" | "jobId" | "startedAtMs"
>;
const RETIREMENTS_TABLE = "cron_run_trigger_state_retirements";

function query(database: EngineConnection) {
  return getNodeSqliteKysely<CronRunTriggerStateDatabase>(database);
}

function stateWriterQuery(database: EngineConnection, handle: CronRunReceiptStateWriter) {
  return query(database)
    .selectFrom("cron_run_receipts")
    .where("cron_run_receipts.receipt_id", "=", handle.receiptId)
    .where("cron_run_receipts.store_key", "=", handle.storeKey)
    .where("cron_run_receipts.job_id", "=", handle.jobId)
    .where("cron_run_receipts.started_at_ms", "=", handle.startedAtMs);
}

function ensureRetirementsTable(database: EngineConnection): void {
  if (tableExists(database, RETIREMENTS_TABLE)) {
    return;
  }
  // sqlite-allow-raw -- Canonical first-use DDL rolls back with the owning edit.
  database.exec(
    getOpenClawStateFeatureSchemaSql(RETIREMENTS_TABLE, {
      errorMessage: "OpenClaw cron run trigger-state retirement schema is missing.",
    }),
  );
}

export function retireCronRunTriggerStateInDatabase(params: {
  database: EngineConnection;
  handle: CronRunReceiptStateWriter;
}): void {
  const { database, handle } = params;
  const receipt = executeSqliteQueryTakeFirstSync(
    database,
    stateWriterQuery(database, handle).select(["receipt_id", "started_at_ms"]),
  );
  if (!receipt) {
    return;
  }
  const job = loadedCronStoreFromRows(
    loadCronRows(database, handle.storeKey, new Set([handle.jobId])),
  ).store.jobs[0];
  if (
    job?.state.runningAtMs !== receipt.started_at_ms ||
    (job.state.runningReceiptId !== undefined && job.state.runningReceiptId !== receipt.receipt_id)
  ) {
    return;
  }
  ensureRetirementsTable(database);
  executeSqliteQuerySync(
    database,
    query(database)
      .insertInto(RETIREMENTS_TABLE)
      .values({ receipt_id: receipt.receipt_id })
      .onConflict((conflict) => conflict.column("receipt_id").doNothing()),
  );
}

export function isCronRunTriggerStateRetiredInDatabase(params: {
  database: EngineConnection;
  handle: CronRunReceiptStateWriter;
}): boolean {
  const { database, handle } = params;
  if (!tableExists(database, RETIREMENTS_TABLE)) {
    return false;
  }
  return (
    executeSqliteQueryTakeFirstSync(
      database,
      stateWriterQuery(database, handle)
        .innerJoin(
          RETIREMENTS_TABLE,
          `${RETIREMENTS_TABLE}.receipt_id`,
          "cron_run_receipts.receipt_id",
        )
        .select("cron_run_receipts.receipt_id"),
    ) !== undefined
  );
}
