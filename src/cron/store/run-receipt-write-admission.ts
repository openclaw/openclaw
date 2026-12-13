import type { EngineConnection } from "../../infra/sql-connection.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";

export type CronRunReceiptWriteSchema = Readonly<{
  executionOwnerLifecycleBindings: boolean;
  cronRunReceipts: boolean;
}>;

export function prepareCronRunReceiptWriteSchema(db: EngineConnection): CronRunReceiptWriteSchema {
  if (!db.isTransaction) {
    throw new Error("Cron receipt schema admission requires the owning write transaction");
  }
  return {
    executionOwnerLifecycleBindings: tableExists(db, "execution_owner_lifecycle_bindings"),
    cronRunReceipts: tableExists(db, "cron_run_receipts"),
  };
}
