import { createHash } from "node:crypto";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import {
  runSqliteReadOnlyWorker,
  withSqliteReadOnlyWorkerScope,
} from "../../infra/sqlite-readonly-worker.js";
import { serveWorkerTasks } from "../../infra/worker-task-server.js";
import { stateEngineInput } from "../../state/openclaw-state-db-engine-input.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { cronRunRecordToRunLogEntry } from "../run-history-detail.js";
import { serializeCronLoadError } from "./load-error.js";
import { loadCronStoreFromDatabase } from "./load.kernel.js";
import {
  createCronInspectionReader,
  type CronReadOnlyRequest,
  type CronReadOnlyResult,
  type CronRunHistoryBinding,
  type CronRunHistorySelector,
} from "./read-only.types.js";
import {
  readCronRunHistoryBindingInDatabase,
  readCronRunHistoryCandidatesInDatabase,
  readCronRunHistoryPageInDatabase,
  readCronRunHistoryRecordsInDatabase,
} from "./run-history-read.worker.js";
import type { CronRunRecord } from "./run-history.types.js";

const { inspectJobs, inspectOwnerRows } = createCronInspectionReader(
  (db, query) => executeSqliteQuerySync(db, query).rows,
);

function selectTranscriptBinding(
  records: CronRunRecord[],
  storeKey: string,
  selector: CronRunHistorySelector,
): CronRunHistoryBinding | undefined {
  let selected:
    | { record: CronRunRecord; entry: NonNullable<ReturnType<typeof cronRunRecordToRunLogEntry>> }
    | undefined;
  for (const record of records) {
    const entry = cronRunRecordToRunLogEntry(record);
    if (
      !entry ||
      (selector.runId && entry.runId !== selector.runId) ||
      (selector.runAtMs !== undefined && entry.runAtMs !== selector.runAtMs)
    ) {
      continue;
    }
    if (selected) {
      return undefined;
    }
    selected = { record, entry };
  }
  if (!selected) {
    return undefined;
  }
  const { record, entry } = selected;
  if (!entry.sessionKey || !entry.sessionId) {
    return undefined;
  }
  return {
    binding: createHash("sha256")
      .update(
        JSON.stringify([
          storeKey,
          record.id,
          record.runId,
          entry.jobId,
          entry.runId,
          entry.runAtMs,
          entry.sessionKey,
          entry.sessionId,
          record.agentId,
        ]),
      )
      .digest("base64url"),
    sessionKey: entry.sessionKey,
    sessionId: entry.sessionId,
    agentId: record.agentId,
  };
}

serveWorkerTasks<CronReadOnlyResult, CronReadOnlyRequest>(async (input, _channel, control) => {
  try {
    if (input.history?.taskIds && input.history.taskIds.length > 200) {
      throw new Error(
        "Cron read-only worker requires a database location and an optional store key",
      );
    }
    const { location, storeKey, stagingRoot } = input;
    const jobNameById = input.history?.jobNameById;
    const postgres = stateEngineInput() !== undefined;
    const stateRead =
      postgres || stagingRoot || input.inspect || (input.history && storeKey !== undefined)
        ? await import("../../state/openclaw-state-db-read-connection.js")
        : undefined;
    return await control.runNativeSection(() =>
      withSqliteReadOnlyWorkerScope(
        async () => {
          const connection = postgres
            ? stateRead!.openOpenClawStateReadConnection(location, location)
            : stagingRoot
              ? stateRead!.openOpenClawStateReadConnection(
                  location,
                  await runSqliteReadOnlyWorker(location, {
                    mode: "sync",
                    stagingRoot,
                    signal: control.signal,
                  }),
                  undefined,
                  stagingRoot,
                )
              : undefined;
          const db =
            connection?.database.db ?? openNodeSqliteDatabase(location, { readOnly: true });
          try {
            if (input.inspect) {
              stateRead!.assertStateReadSchema(db, location);
              return {
                ok: true,
                owners:
                  input.inspect === "owners" && storeKey !== undefined
                    ? inspectOwnerRows(db, storeKey)
                    : undefined,
              } satisfies CronReadOnlyResult;
            }
            if (input.history && storeKey !== undefined) {
              stateRead!.assertStateReadSchema(db, location);
              if (input.history.taskIds) {
                return {
                  ok: true,
                  history: readCronRunHistoryRecordsInDatabase(
                    db,
                    storeKey,
                    input.history.taskIds,
                    input.history.view === "summary" ? "summary" : "full",
                  ),
                } satisfies CronReadOnlyResult;
              }
              if (input.history.transcript) {
                const bindingRecords = readCronRunHistoryBindingInDatabase(
                  db,
                  storeKey,
                  input.history.jobId,
                  input.history.transcript,
                );
                return {
                  ok: true,
                  binding: selectTranscriptBinding(
                    bindingRecords,
                    storeKey,
                    input.history.transcript,
                  ),
                } satisfies CronReadOnlyResult;
              }
              if (input.history.page) {
                return {
                  ok: true,
                  candidates: {
                    records: [],
                    hydratedPage: readCronRunHistoryPageInDatabase(
                      db,
                      storeKey,
                      input.history.jobId,
                      input.history.query,
                      jobNameById,
                      input.history.page,
                    ),
                  },
                } satisfies CronReadOnlyResult;
              }
              const candidates = readCronRunHistoryCandidatesInDatabase(
                db,
                storeKey,
                input.history.jobId,
                input.history.query,
                jobNameById,
              );
              return {
                ok: true,
                candidates,
              } satisfies CronReadOnlyResult;
            }
            return {
              ok: true,
              inventory: storeKey === undefined ? inspectJobs(db) : undefined,
              loaded:
                storeKey !== undefined && tableExists(db, "cron_jobs")
                  ? loadCronStoreFromDatabase(db, storeKey)
                  : undefined,
            } satisfies CronReadOnlyResult;
          } finally {
            if (connection) {
              connection.close();
            } else {
              db.close();
            }
          }
        },
        { signal: control.signal, deadlineOwnedByCaller: true },
      ),
    );
  } catch (error) {
    return { ok: false, error: serializeCronLoadError(error) };
  }
});
