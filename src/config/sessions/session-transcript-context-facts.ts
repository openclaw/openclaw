import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  getSqliteReadScopeRevision,
  type SqliteReadScopeRevision,
} from "../../infra/sqlite-schema-facts.js";
import type { SessionTranscriptContextVersion } from "./session-accessor.sqlite-contract.js";

type TranscriptDatabase = { db: EngineConnection };

const contextFacts = new WeakMap<
  EngineConnection,
  {
    sessionId: string;
    revision: SqliteReadScopeRevision;
    version: SessionTranscriptContextVersion;
    cold?: boolean;
  }
>();

export function readTranscriptContextFacts(database: TranscriptDatabase, sessionId: string) {
  const revision = database.db.isTransaction ? getSqliteReadScopeRevision(database.db) : undefined;
  const retained = contextFacts.get(database.db);
  return revision && retained?.revision === revision && retained.sessionId === sessionId
    ? retained
    : undefined;
}

export function retainTranscriptContextFacts(
  database: TranscriptDatabase,
  sessionId: string,
  version: SessionTranscriptContextVersion,
  revision: SqliteReadScopeRevision | undefined,
  cold?: boolean,
) {
  if (database.db.isTransaction && revision) {
    contextFacts.set(database.db, { sessionId, revision, version: { ...version }, cold });
  }
}
