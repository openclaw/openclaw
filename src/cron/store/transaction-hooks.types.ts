import type { EngineConnection } from "../../infra/sql-connection.js";
import type { CronRunReceiptWriteSchema } from "./run-receipt-write-admission.js";

export type CronStoreTransactionHooks = {
  beforeWrite?: (db: EngineConnection, receiptSchema: CronRunReceiptWriteSchema) => undefined;
  afterWrite?: (db: EngineConnection, receiptSchema: CronRunReceiptWriteSchema) => undefined;
  afterCommit?: () => undefined;
};

export type CronAdmittedStoreTransactionHooks = {
  hooks: CronStoreTransactionHooks;
  receiptSchema: CronRunReceiptWriteSchema;
};
