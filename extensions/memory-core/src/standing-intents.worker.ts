import {
  admitStoreSearch,
  type SearchSchema,
  type EngineConnection,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import {
  DatabaseSearchCapabilityUnavailableError,
  isPostgresSqlConnection,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  bindSqliteWorkerDatabase,
  ensureOpenClawAgentStandingIntentsSchema,
  runSqliteImmediateTransactionSync,
  withSqlitePostCommitPublications,
  type SqliteWorkerBackend,
  type SynchronousSqliteCallback,
} from "openclaw/plugin-sdk/sqlite-worker-runtime";
import {
  cancelStandingIntentInDatabase,
  createStandingIntentInDatabase,
  getStandingIntentLifecycleDeadline,
  hasNoActiveStandingIntents,
  invalidateStandingIntentLifecycle,
  listStandingIntentsInDatabase,
  maintainStandingIntentLifecycle,
  matchStandingIntentsInDatabase,
} from "./standing-intents-kernel.js";
import type { StandingIntentWorkerOperations } from "./standing-intents-model.js";
import { standingIntentSearchSchema } from "./standing-intents-search.js";

export function bindSqliteWorkerBackend(
  _input: undefined,
  context: {
    database: EngineConnection;
    admit(stage: "transaction" | "commit"): void;
    admitSearchExtensions?: (definitions: Readonly<Record<string, SearchSchema>>) => void;
  },
): SqliteWorkerBackend<StandingIntentWorkerOperations> {
  const db = context.database;
  const transact = <T>(run: SynchronousSqliteCallback<T>): T => {
    try {
      return runSqliteImmediateTransactionSync(db, run, {
        withCommit(commit) {
          context.admit("commit");
          commit();
        },
      });
    } catch (error) {
      invalidateStandingIntentLifecycle(db);
      throw error;
    }
  };
  if (isPostgresSqlConnection(db)) {
    const definition = standingIntentSearchSchema(db);
    try {
      admitStoreSearch(db, definition);
    } catch (error) {
      if (
        !(error instanceof DatabaseSearchCapabilityUnavailableError) ||
        !context.admitSearchExtensions
      ) {
        throw error;
      }
      context.admitSearchExtensions({ "memory.standing-intents": definition });
    }
  } else {
    withSqlitePostCommitPublications(db, () =>
      ensureOpenClawAgentStandingIntentsSchema(db, transact),
    );
  }
  return bindSqliteWorkerDatabase<StandingIntentWorkerOperations>(db, {
    execute(command) {
      const result = <T>(value: T) => ({
        value,
        nextDueAt: getStandingIntentLifecycleDeadline(db),
      });
      if (command.type === "match" && hasNoActiveStandingIntents(db)) {
        return result([]);
      }
      return transact<
        StandingIntentWorkerOperations[keyof StandingIntentWorkerOperations]["output"]
      >(() => {
        if (command.type === "create") {
          return result(createStandingIntentInDatabase(db, command.input));
        }
        if (command.type === "list") {
          return result(listStandingIntentsInDatabase(db, command.input));
        }
        if (command.type === "sweep") {
          return result(maintainStandingIntentLifecycle(db, command.input.nowMs ?? Date.now()));
        }
        if (command.type === "cancel") {
          return result(cancelStandingIntentInDatabase(db, command.input));
        }
        return result(matchStandingIntentsInDatabase(db, command.input));
      });
    },
  });
}
