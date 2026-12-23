import type { Selectable } from "kysely";
import {
  executeSqliteQuerySync,
  getNodeSqliteKysely,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { normalizeSqliteNumber } from "../../infra/sqlite-number.js";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { readAgentDeletionJournalInDatabase } from "../../state/agent-deletion-journal.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import type { DB as OpenClawStateDatabase } from "../../state/openclaw-state-db.generated.js";
import { hasCanonicalCronDeliveryMode } from "./delivery-codec.js";
import { loadedCronStoreFromRows, loadCronRows } from "./row-codec.js";
import type {
  CronRunReceipt,
  CronRunReceiptCurrentFacts,
  CronRunReceiptCurrentReadCommand,
  CronRunReceiptHandle,
  CronRunReceiptRecoveryCandidate,
  CronRunReceiptStatus,
  CronRunWindows,
  CronRunWindowsReadCommand,
} from "./run-receipt.types.js";

export type CronRunReceiptDatabase = Pick<OpenClawStateDatabase, "cron_run_receipts">;
export type CronRunReceiptRow = Selectable<CronRunReceiptDatabase["cron_run_receipts"]>;

function isReceiptStatus(value: string): value is CronRunReceiptStatus {
  return (
    value === "running" ||
    value === "ok" ||
    value === "error" ||
    value === "skipped" ||
    value === "interrupted" ||
    value === "superseded"
  );
}

export function receiptFromRow(row: CronRunReceiptRow): CronRunReceipt {
  if (!isReceiptStatus(row.status)) {
    throw new Error(`invalid cron run receipt status ${row.status}`);
  }
  return {
    receiptId: row.receipt_id,
    storeKey: row.store_key,
    jobId: row.job_id,
    configRevision: row.config_revision,
    agentId: row.agent_id,
    ...(row.request_run_id ? { requestRunId: row.request_run_id } : {}),
    status: row.status,
    ownerPid: row.owner_pid,
    ownerStartTime: row.owner_start_time,
    startedAtMs: row.started_at_ms,
    finishedAtMs: row.finished_at_ms,
    ...(row.error_text ? { error: row.error_text } : {}),
    ...(row.delivery_attempt_state === "not-started" ? { deliveryNotStarted: true as const } : {}),
  };
}

export function receiptHandle(receipt: CronRunReceipt): CronRunReceiptHandle {
  return {
    receiptId: receipt.receiptId,
    storeKey: receipt.storeKey,
    jobId: receipt.jobId,
    configRevision: receipt.configRevision,
    agentId: receipt.agentId,
    ownerPid: receipt.ownerPid,
    ownerStartTime: receipt.ownerStartTime,
    startedAtMs: receipt.startedAtMs,
  };
}

function matchesCronRunReceiptOwner(
  current: CronRunReceiptHandle | undefined,
  expected: CronRunReceiptCurrentReadCommand["handle"],
): boolean {
  return (
    current !== undefined &&
    current.receiptId === expected.receiptId &&
    current.ownerPid === expected.ownerPid &&
    current.ownerStartTime === expected.ownerStartTime
  );
}

export function readCronRunReceiptCurrentFactsInDatabase(
  database: EngineConnection,
  command: CronRunReceiptCurrentReadCommand,
): CronRunReceiptCurrentFacts {
  return runSqliteReadSnapshotSync(database, () => {
    const { handle } = command;
    const deletionBlocked =
      command.includeAvailability &&
      Boolean(readAgentDeletionJournalInDatabase({ db: database }, handle.agentId, "runtime"));
    let receipt: CronRunReceiptHandle | undefined;
    try {
      receipt = readActiveCronRunReceiptsInDatabase(database, handle.storeKey, [handle.jobId])[0];
    } catch (error) {
      if (!(error instanceof Error) || error.message !== "no such table: cron_run_receipts") {
        throw error;
      }
    }
    const job =
      command.includeJob && matchesCronRunReceiptOwner(receipt, handle)
        ? loadedCronStoreFromRows(loadCronRows(database, handle.storeKey, new Set([handle.jobId])))
            .store.jobs[0]
        : undefined;
    return {
      receipt,
      job: job
        ? {
            agentId: job.agentId,
            sessionKey: job.sessionKey,
            hasCanonicalDeliveryMode: hasCanonicalCronDeliveryMode(job.delivery),
          }
        : undefined,
      deletionBlocked,
    };
  });
}

export function readActiveCronRunReceiptsInDatabase(
  database: EngineConnection,
  storeKey: string | undefined,
  jobIds: readonly string[],
): CronRunReceiptRecoveryCandidate[] {
  let query = getNodeSqliteKysely<CronRunReceiptDatabase>(database)
    .selectFrom("cron_run_receipts")
    .selectAll()
    .where("status", "=", "running")
    .where("job_id", "in", sqliteStringSet(jobIds));
  if (storeKey !== undefined) {
    query = query.where("store_key", "=", storeKey);
  }
  const rows = executeSqliteQuerySync(database, query).rows;
  const selected = new Set(jobIds);
  return rows
    .filter((row) => selected.has(row.job_id))
    .map((row) => receiptHandle(receiptFromRow(row)));
}

export function readCronRunWindowsInDatabase(
  database: EngineConnection,
  command: Pick<CronRunWindowsReadCommand, "jobIds" | "sessionKeys">,
): CronRunWindows {
  if (
    command.jobIds.length === 0 ||
    !tableExists(database, "cron_run_receipts") ||
    !tableExists(database, "task_runs")
  ) {
    return { open: [], finished: [] };
  }
  return runSqliteReadSnapshotSync(database, () => ({
    open: readActiveCronRunReceiptsInDatabase(database, undefined, command.jobIds).map(
      ({ jobId, startedAtMs }) => ({ jobId, startedAtMs }),
    ),
    finished: executeSqliteQuerySync(
      database,
      getNodeSqliteKysely<Pick<OpenClawStateDatabase, "task_runs">>(database)
        .selectFrom("task_runs")
        .select(["child_session_key", "started_at", "ended_at"])
        .where("runtime", "=", "cron")
        .where("source_id", "in", sqliteStringSet(command.jobIds))
        .where("child_session_key", "in", sqliteStringSet(command.sessionKeys)),
    ).rows.flatMap((row) => {
      const startedAtMs = normalizeSqliteNumber(row.started_at);
      const finishedAtMs = normalizeSqliteNumber(row.ended_at);
      return row.child_session_key && startedAtMs !== undefined && finishedAtMs !== undefined
        ? [{ sessionKey: row.child_session_key, startedAtMs, finishedAtMs }]
        : [];
    }),
  }));
}
