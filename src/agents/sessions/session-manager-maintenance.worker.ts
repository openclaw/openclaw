import { prepareTranscriptRewriteSync } from "../../config/sessions/session-accessor.sqlite-branch-rewrite.js";
import type {
  SessionTranscriptContextVersion,
  SessionTranscriptWriteScope,
} from "../../config/sessions/session-accessor.sqlite-contract.js";
import {
  getSessionKysely,
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { replaceTranscriptSuffixEventsSync } from "../../config/sessions/session-accessor.sqlite-transcript-suffix-write.js";
import { replaceSessionWithBranchedTranscriptInTransaction } from "../../config/sessions/session-accessor.sqlite-transcript-write.kernel.js";
import type { SessionMaintenanceOperations } from "../../config/sessions/session-manager-write-contract.js";
import { executeSqliteQuerySync, sqliteStringSet } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { SqliteWorkerCommand } from "../../infra/sqlite-worker-contract.js";
import { runOpenClawAgentWriteTransaction } from "../../state/openclaw-agent-db.js";

type SessionMaintenanceContext = {
  database: EngineConnection;
  admit(stage: "transaction" | "commit"): void;
};

export function executeSessionMaintenance<
  Command extends SqliteWorkerCommand<SessionMaintenanceOperations>,
>(
  command: Command,
  scope: SessionTranscriptWriteScope,
  context: SessionMaintenanceContext,
): SessionMaintenanceOperations[Command["type"]]["output"];
export function executeSessionMaintenance(
  command: SqliteWorkerCommand<SessionMaintenanceOperations>,
  scope: SessionTranscriptWriteScope,
  context: SessionMaintenanceContext,
): SessionMaintenanceOperations[keyof SessionMaintenanceOperations]["output"] {
  // The host retains reconciliation beyond this worker command's lifetime.
  let projectionNeedsReconcile = false;
  const projection = {
    scheduleProjectionReconcile: false,
    onProjectionReconcileNeeded: () => {
      projectionNeedsReconcile = true;
    },
  };
  if (command.type === "session.transcript.branch") {
    return runOpenClawAgentWriteTransaction(
      (database) => {
        context.admit("transaction");
        const result = replaceSessionWithBranchedTranscriptInTransaction(
          database,
          scope,
          command.input.branch,
          command.input.expectedLifecycleRevision,
          undefined,
          projection,
        );
        context.admit("commit");
        return { ...result, projectionNeedsReconcile };
      },
      toDatabaseOptions(resolveSqliteTranscriptScope(scope)),
      { operationLabel: command.type },
    );
  }
  if (command.type === "session.transcript.replaceSuffix") {
    const [expected, next, prefix, mutationAt, startsAtPrefix, retained] = command.input.args;
    let version: SessionTranscriptContextVersion | undefined;
    const replaced = replaceTranscriptSuffixEventsSync(
      scope,
      expected,
      next,
      prefix,
      mutationAt,
      (committed) => {
        version = committed;
      },
      startsAtPrefix,
      retained,
      (stage) => context.admit(stage),
      projection,
    );
    return { replaced, version, projectionNeedsReconcile };
  }
  let version: SessionTranscriptContextVersion | undefined;
  const publish = prepareTranscriptRewriteSync(
    scope,
    () => {},
    command.input.version,
    (stage) => context.admit(stage),
    {
      messagesAlreadyRedacted: true,
      ...projection,
      readReceiptCounts(db, resolved, eventIds) {
        const rows = executeSqliteQuerySync(
          db,
          getSessionKysely(db)
            .selectFrom("session_pending_inputs")
            .select("consumed_event_id")
            .select(({ fn }) => fn.countAll<number>().as("count"))
            .where("session_key", "=", resolved.sessionKey)
            .where("session_id", "=", resolved.sessionId)
            .where("consumed_event_id", "in", sqliteStringSet(eventIds))
            .groupBy("consumed_event_id"),
        ).rows;
        return new Map(
          rows.flatMap((row) =>
            row.consumed_event_id === null
              ? []
              : [[row.consumed_event_id, Number(row.count)] as const],
          ),
        );
      },
    },
  );
  publish(command.input.entries, new Map(command.input.sources), (committed) => {
    version = committed;
  });
  if (!version) {
    throw new Error("Session rewrite did not return its committed version");
  }
  return { version, entries: command.input.entries, projectionNeedsReconcile };
}
