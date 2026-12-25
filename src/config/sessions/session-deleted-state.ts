import { performance } from "node:perf_hooks";
import {
  runOpenClawAgentWriteTransaction,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import {
  captureOpenClawAgentDatabaseExecutionAsync,
  supportsOpenClawAgentDatabaseExecution,
} from "../../state/openclaw-agent-execution.js";
import { resolveSessionReclamationDatabaseOptions } from "./session-accessor.sqlite-reclamation.js";
import { runExclusiveSqliteSessionWrite } from "./session-accessor.sqlite-scope.js";
import { withSqliteMutationWorkerLifetime } from "./session-accessor.sqlite-worker-request.js";
import {
  deleteDetachedSessionStateUnitInTransaction,
  type DeletedSessionStateProgress,
  type DeletedSessionStateUnit,
} from "./session-deleted-state.kernel.js";
import { createSessionWorkerExecutionSource } from "./session-worker-execution-source.js";

const INITIAL_UNIT_ROWS = 256;
const MAX_UNIT_ROWS = 2_048;
const TARGET_UNIT_MS = 25;

export async function finishDeletedSessionState(
  options: OpenClawAgentDatabaseOptions,
  params: { sessionId?: string; assertCurrent?: () => void; signal?: AbortSignal } = {},
): Promise<boolean> {
  const databaseOptions = resolveSessionReclamationDatabaseOptions(options);
  return await withSqliteMutationWorkerLifetime(
    databaseOptions,
    async (lifetime) => {
      const assertCurrent = () => {
        lifetime.assertCurrent();
        params.assertCurrent?.();
      };
      const execution = supportsOpenClawAgentDatabaseExecution(databaseOptions)
        ? await captureOpenClawAgentDatabaseExecutionAsync(databaseOptions)
        : undefined;
      const source = createSessionWorkerExecutionSource(
        assertCurrent,
        "Deleted session cleanup retired",
      );
      const run = async (
        input: DeletedSessionStateUnit,
      ): Promise<DeletedSessionStateProgress & { elapsedMs: number }> => {
        if (execution) {
          const result = await execution.runExisting(source, (worker) =>
            worker.execute(
              { type: "session.deletedState.sweep", input },
              { signal: lifetime.signal },
            ),
          );
          if (!result) {
            throw new Error("Deleted session cleanup lost its database");
          }
          return result;
        }
        assertCurrent();
        const startedAt = performance.now();
        const progress = runOpenClawAgentWriteTransaction(
          (database) => deleteDetachedSessionStateUnitInTransaction(database, input),
          databaseOptions,
          { operationLabel: "session.deleted-state.sweep" },
        );
        return { ...progress, elapsedMs: performance.now() - startedAt };
      };
      const budget = { deferredMs: 0 };
      let maxRows = INITIAL_UNIT_ROWS;
      let removed = false;
      try {
        for (;;) {
          assertCurrent();
          const unit = await runExclusiveSqliteSessionWrite(
            databaseOptions,
            () => run({ sessionId: params.sessionId, maxRows }),
            "session.deleted-state.sweep",
            undefined,
            execution ? budget : "foreground",
            lifetime.signal,
          );
          removed ||= unit.rows > 0;
          if (!unit.hasMore) {
            return removed;
          }
          if (unit.rows > 1) {
            maxRows = Math.min(
              MAX_UNIT_ROWS,
              maxRows * 2,
              Math.max(1, Math.floor((unit.rows * TARGET_UNIT_MS) / Math.max(1, unit.elapsedMs))),
            );
          }
        }
      } finally {
        await execution?.release();
      }
    },
    params.signal,
  );
}
