import { executeSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { SqliteWorkerBackend } from "../../infra/sqlite-worker-contract.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  applySessionGoalOperation,
  createSessionGoalOperationResult,
} from "./goals-operation-policy.js";
import {
  SessionGoalOperationError,
  type SessionGoalManagementCommit,
  type SessionGoalManagementInput,
} from "./goals-operations.types.js";
import type { SessionEntryReplacementPublication } from "./session-accessor.sqlite-entry-cache.types.js";
import { captureSessionEntrySnapshot } from "./session-accessor.sqlite-entry-snapshot.js";
import {
  readSessionEntryRow,
  writeSessionEntry,
  type ResolvedSessionEntryRow,
} from "./session-accessor.sqlite-entry-store.js";
import { prepareSessionEntryReplacementPublication } from "./session-accessor.sqlite-replacement-publication.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope.js";
import { resolveSqliteSessionScope } from "./session-accessor.sqlite-session-row.js";
import { parseCanonicalSqliteSessionEntry } from "./session-entry-json.js";
import {
  bindSessionWorkerBackend,
  transferSessionEntryWorkerCandidate,
  type SessionWorkerDatabaseBinding,
} from "./session-entry-patch.worker.js";
import type { SessionSourcePredicate } from "./session-source-authority.js";
import { readSessionSourceValidation } from "./session-source-predicate.worker.js";
import { mergeSessionEntry } from "./types.js";

export type SessionGoalManagementResult = Omit<
  ReturnType<typeof mutateSessionGoalInDatabase>,
  "previous"
>;
export type SessionGoalManagementCandidate = {
  kind: "session-goal-management";
  publication?: SessionEntryReplacementPublication;
} & (
  | { result: SessionGoalManagementResult; refusedSource?: never }
  | {
      result?: never;
      refusedSource: NonNullable<ReturnType<typeof readSessionSourceValidation>["refusedSource"]>;
    }
);

export type SessionGoalManagementOperations = {
  "session.goal.mutate": {
    input: SessionGoalManagementInput & { sources: SessionSourcePredicate[]; keyed: boolean };
    output: ReturnType<typeof transferSessionEntryWorkerCandidate>;
  };
};

export function bindSqliteWorkerBackend(
  input: { agentId: string },
  bound: SessionWorkerDatabaseBinding,
): SqliteWorkerBackend<SessionGoalManagementOperations> {
  return bindSessionWorkerBackend<SessionGoalManagementOperations>(
    input,
    bound,
    "Goal",
    ({ admit, writeTransaction }, database) => {
      return ({ input: request }) => {
        const commit = (
          current: OpenClawAgentDatabase,
          fresh: ResolvedSessionEntryRow | undefined,
        ) => {
          const validation = readSessionSourceValidation(current, request.sources);
          const { refusedSource } = validation;
          if (refusedSource) {
            const refused: SessionGoalManagementCandidate = {
              kind: "session-goal-management",
              refusedSource,
            };
            transferSessionEntryWorkerCandidate(current, admit, refused);
            throw new Error("Goal source refusal was not rejected");
          }
          if (validation.conversationMatches.length) {
            admit("transaction", {
              kind: "session-entry-patch-validated",
              sourceValidation: validation,
            });
          }
          const { previous, ...result } = mutateSessionGoalInDatabase(current, request, fresh);
          const candidate: SessionGoalManagementCandidate = {
            kind: "session-goal-management",
            result,
            publication:
              previous && result.sessionEntry
                ? prepareSessionEntryReplacementPublication(
                    {
                      previous: new Map([[request.sessionKey, previous]]),
                      current: new Map([[request.sessionKey, result.sessionEntry]]),
                      pendingArchiveRecovery: false,
                      membershipInvalidatedKeys: [],
                      maintenancePlans: [],
                    },
                    current,
                  )
                : undefined,
          };
          return transferSessionEntryWorkerCandidate(current, admit, candidate);
        };
        const { sessionKey } = request;
        const postgres = isPostgresSqlConnection(database.db);
        const window =
          postgres && request.keyed
            ? executeSqliteQueryTakeFirstSync(
                database.db,
                getSessionKysely(database.db)
                  .selectFrom("session_nodes as n")
                  .innerJoin("session_windows as w", "w.session_id", "n.current_session_id")
                  .select([
                    "w.session_scope",
                    "n.entry_json",
                    "n.current_session_id",
                    "n.updated_at",
                  ])
                  .where("n.session_key", "=", sessionKey)
                  .where("w.session_key", "=", sessionKey)
                  .where("w.session_id", "=", request.expectedSessionId),
              )
            : undefined;
        const entry = window && parseCanonicalSqliteSessionEntry(window);
        const keyed =
          window && entry && window.session_scope === resolveSqliteSessionScope(entry, sessionKey);
        return writeTransaction(
          "session.goal.mutate",
          "Goal transaction",
          (current) => {
            const fresh = readSessionEntryRow(
              current,
              sessionKey,
              "full",
              postgres ? true : undefined,
            );
            if (
              keyed &&
              fresh &&
              fresh.row.window?.session_scope !== resolveSqliteSessionScope(fresh.entry, sessionKey)
            ) {
              throw new SessionGoalOperationError(
                "session-rebound",
                "Session changed; refresh before changing its Goal.",
              );
            }
            return commit(current, fresh);
          },
          undefined,
          false,
          keyed ? sessionKey : undefined,
        );
      };
    },
    "Goal management",
  );
}

function mutateSessionGoalInDatabase(
  database: OpenClawAgentDatabase,
  input: SessionGoalManagementInput,
  fresh: ResolvedSessionEntryRow | undefined,
): SessionGoalManagementCommit {
  if (!fresh || fresh.entry.sessionId !== input.expectedSessionId) {
    throw new SessionGoalOperationError(
      "session-rebound",
      "Session changed; refresh before changing its Goal.",
    );
  }
  const { goal, changed } = applySessionGoalOperation(fresh.entry, input.operation, Date.now());
  const result = createSessionGoalOperationResult(input.expectedSessionId, input.operation, goal);
  if (!changed) {
    return { result };
  }
  const sessionEntry = writeSessionEntry(
    database,
    input.sessionKey,
    mergeSessionEntry(fresh.entry, { goal }),
    {
      canonicalPreviousEntry: fresh.entry,
      canonicalPreviousWindow: captureSessionEntrySnapshot(fresh).window,
    },
  );
  return { result, sessionEntry, previous: fresh.entry };
}
