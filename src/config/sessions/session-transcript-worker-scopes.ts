import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { isPostgresWriterOperation } from "../../infra/database-engine/writer-operation.js";
import { exchangeSqliteDatabaseAdmission } from "../../infra/sqlite-database-admission-context.js";
import {
  currentSqliteOperationTiming,
  type PostgresOperationTrace,
  withSqliteReaderOwner,
  type SqliteOperationHoldContext,
} from "../../infra/sqlite-reader-lifecycle.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  withAgentCreationClaimWitness,
  type AgentCreationClaimWitness,
} from "../../state/agent-creation-claim.js";
import { prepareAgentDeletionJournalStatus } from "../../state/agent-deletion-journal-status.js";
import type { OpenClawAgentDatabaseReadOnlyScope } from "../../state/openclaw-agent-db-readonly-scope.js";
import type { OpenClawAgentDatabaseReadValidation } from "../../state/openclaw-agent-db-validation-cache.js";
import { sessionHistoryCleanupError } from "./session-history-worker-errors.js";
import {
  assertSessionStoreReadCandidate,
  type SessionStoreReadCustody,
} from "./session-store-read-candidates.js";
import type {
  SessionTranscriptHistoryWorkerInput,
  SessionTranscriptWorkerSuccess,
} from "./session-transcript-worker.types.js";

const MAX_RETAINED_HISTORY_DATABASES = 64;
const log = createSubsystemLogger("sqlite/transaction");
type HistoryScope = {
  database: SessionTranscriptHistoryWorkerInput["database"];
  reader?: OpenClawAgentDatabaseReadOnlyScope;
  writer?: OpenClawAgentDatabaseReadOnlyScope;
  activeTasks: number;
};
const historyDatabaseScopes = new Map<string, HistoryScope>();

function hasRetainedHandle(owner: HistoryScope) {
  return owner.reader?.hasRetainedConnection || owner.writer?.hasRetainedConnection;
}

function closeIdleHistoryScope(key: string, retained: HistoryScope): boolean {
  if (retained.activeTasks > 0) {
    return false;
  }
  retained.reader?.closeIfIdle();
  retained.writer?.closeIfIdle();
  return !hasRetainedHandle(retained) && historyDatabaseScopes.delete(key);
}

export async function withHistoryDatabase<T>(
  database: SessionTranscriptHistoryWorkerInput["database"],
  operationLabel: string,
  operation: () => T | Promise<T>,
  validation?: OpenClawAgentDatabaseReadValidation,
  holdContext?: SqliteOperationHoldContext,
  readCustody?: readonly SessionStoreReadCustody[],
  creation?: { witness: AgentCreationClaimWitness; assertCurrent: () => void },
  postgres?: PostgresOperationTrace,
): Promise<SessionTranscriptWorkerSuccess<T>> {
  if (
    creation &&
    prepareAgentDeletionJournalStatus(creation.witness.statePath, creation.witness.agentId)() ===
      undefined
  ) {
    creation.assertCurrent();
    exchangeSqliteDatabaseAdmission(creation.witness.statePath);
    creation.assertCurrent();
  }
  const key = JSON.stringify(database);
  const endpoint =
    isPostgresWriterOperation() && getDatabaseEngineInput("agent")?.reader ? "writer" : "reader";
  let retained = historyDatabaseScopes.get(key);
  let scope = retained?.[endpoint];
  if (!retained || !scope) {
    const { OpenClawAgentDatabaseReadOnlyScope } =
      await import("../../state/openclaw-agent-db-readonly-scope.js");
    retained = historyDatabaseScopes.get(key);
    if (!retained) {
      retained = { database, activeTasks: 0 };
      historyDatabaseScopes.set(key, retained);
    }
    scope = retained[endpoint] ??= new OpenClawAgentDatabaseReadOnlyScope();
  }
  try {
    let value: T;
    retained.activeTasks++;
    try {
      value = await withSqliteReaderOwner(
        { operation: `sessions.${operationLabel}`, ownerKind: "worker" },
        () => {
          if (postgres) {
            const timing = currentSqliteOperationTiming();
            if (timing) {
              timing.transactions.postgres = postgres;
            }
          }
          const read = () =>
            scope.run(
              {
                ...database,
                validation,
                assertSourceCurrent:
                  readCustody &&
                  (() => {
                    for (const custody of readCustody) {
                      assertSessionStoreReadCandidate(custody.sourcePath, custody.candidates);
                    }
                  }),
              },
              operation,
            );
          return creation
            ? withAgentCreationClaimWitness(creation.witness, creation.assertCurrent, read)
            : read();
        },
        { agentId: database.agentId, ...holdContext },
        log,
      );
    } finally {
      retained.activeTasks--;
    }
    if (!hasRetainedHandle(retained)) {
      if (retained.activeTasks === 0) {
        historyDatabaseScopes.delete(key);
        return { ok: true, value, closedHistoryDatabase: database };
      }
      return { ok: true, value };
    }
    historyDatabaseScopes.delete(key);
    historyDatabaseScopes.set(key, retained);
    if (historyDatabaseScopes.size > MAX_RETAINED_HISTORY_DATABASES) {
      for (const [identity, oldest] of historyDatabaseScopes) {
        if (closeIdleHistoryScope(identity, oldest)) {
          return { ok: true, value, closedHistoryDatabase: oldest.database };
        }
      }
    }
    return { ok: true, value };
  } catch (error) {
    try {
      closeIdleHistoryScope(key, retained);
    } catch (cleanupError) {
      throw sessionHistoryCleanupError(error, cleanupError, "database close");
    }
    throw error;
  }
}

export function closeIdleHistoryDatabaseScopes(): void {
  for (const [identity, retained] of historyDatabaseScopes) {
    closeIdleHistoryScope(identity, retained);
  }
}

export function pruneClosedHistoryDatabaseScopes(): void {
  for (const [identity, retained] of historyDatabaseScopes) {
    if (retained.activeTasks === 0 && !hasRetainedHandle(retained)) {
      historyDatabaseScopes.delete(identity);
    }
  }
}
