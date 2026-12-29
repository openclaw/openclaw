import type { EngineConnection } from "../../infra/sql-connection.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import {
  publishSqliteCommittedState,
  stageSqliteTransactionState,
} from "../../infra/sqlite-post-commit.js";
import { getAdmittedSqliteSchemaFacts } from "../../infra/sqlite-schema-facts.js";
import type {
  SessionEntryCacheDatabase,
  SessionEntryCacheSnapshot,
} from "./session-accessor.sqlite-entry-cache.types.js";
import {
  cacheValidityTokensEqual,
  readSessionEntryCacheValidityToken,
  type SqliteSessionEntryRevision,
} from "./session-accessor.sqlite-entry-revision.js";
import type { SessionParticipantProjection } from "./session-membership-facts.types.js";

export type SqliteSessionEntryCache = SessionEntryCacheSnapshot & {
  validityToken: SqliteSessionEntryRevision;
};

export const sessionEntryCaches = new WeakMap<EngineConnection, SqliteSessionEntryCache>();

export function publishTrackedCacheUpdate(
  database: SessionEntryCacheDatabase,
  publish: () => void,
  stage?: () => () => void,
  invalidateFacts?: () => void,
): boolean {
  let settle: (() => void) | undefined;
  const commit = () => {
    publish();
    settle?.();
  };
  const invalidate = () => {
    sessionEntryCaches.delete(database.db);
    invalidateFacts?.();
    settle?.();
  };
  if (
    stageSqliteTransactionState(
      isPostgresSqlConnection(database.db) ? database.db.anchor : database.db,
      {
        stage: () => {
          settle = stage?.();
        },
        rollback: () => settle?.(),
        commit,
        invalidate,
      },
    )
  ) {
    return true;
  }
  if (database.db.isTransaction) {
    throw new Error(
      "SQLite session entry writes must use runOpenClawAgentWriteTransaction for cache publication",
    );
  }
  publishSqliteCommittedState({ installFacts: commit, invalidate, notify() {} });
  return false;
}

export function readCurrentSessionEntryCacheParticipants(
  database: EngineConnection,
  sessionKey: string,
): SessionParticipantProjection | undefined {
  const cached = sessionEntryCaches.get(database);
  const entry = cached?.entries.get(sessionKey);
  if (
    !cached ||
    !entry ||
    !getAdmittedSqliteSchemaFacts(database) ||
    !cacheValidityTokensEqual(cached.validityToken, readSessionEntryCacheValidityToken(database))
  ) {
    return undefined;
  }
  return entry.participants
    ? {
        participants: entry.participants.map(({ identity }) => ({ identity: { ...identity } })),
        participantCount: entry.participantCount,
      }
    : {};
}
