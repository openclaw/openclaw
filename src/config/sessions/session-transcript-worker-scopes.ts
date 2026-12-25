import {
  currentHostedWorkerEndpoint,
  type HostedWorkerEndpoint,
} from "../../infra/shared-worker-host-endpoint.js";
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
  scope: OpenClawAgentDatabaseReadOnlyScope;
  activeTasks: number;
  users: Set<HostedWorkerEndpoint | undefined>;
};
const historyDatabaseScopes = new Map<string, HistoryScope>();

function closeIdleHistoryScope(key: string, retained: HistoryScope): boolean {
  if (retained.activeTasks > 0) {
    return false;
  }
  retained.scope.closeIfIdle();
  return !retained.scope.hasRetainedConnection && historyDatabaseScopes.delete(key);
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
  let retained = historyDatabaseScopes.get(key);
  if (!retained) {
    const { OpenClawAgentDatabaseReadOnlyScope } =
      await import("../../state/openclaw-agent-db-readonly-scope.js");
    retained = historyDatabaseScopes.get(key);
    if (!retained) {
      retained = {
        database,
        scope: new OpenClawAgentDatabaseReadOnlyScope(),
        activeTasks: 0,
        users: new Set(),
      };
      historyDatabaseScopes.set(key, retained);
    }
  }
  const { scope } = retained;
  retained.users.add(currentHostedWorkerEndpoint());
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
    if (!scope.hasRetainedConnection) {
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
  const stopping = currentHostedWorkerEndpoint();
  for (const [identity, retained] of historyDatabaseScopes) {
    retained.users.delete(stopping);
    if (retained.users.size === 0) {
      closeIdleHistoryScope(identity, retained);
    }
  }
}

export function pruneClosedHistoryDatabaseScopes(): void {
  for (const [identity, retained] of historyDatabaseScopes) {
    if (retained.activeTasks === 0 && !retained.scope.hasRetainedConnection) {
      historyDatabaseScopes.delete(identity);
    }
  }
}
