import { AsyncLocalStorage } from "node:async_hooks";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { readSqliteDatabaseScopedWriteToken } from "../../infra/sqlite-database-admission.js";
import { hasUncommittedSqliteWrites } from "../../infra/sqlite-schema-facts.js";
import type { SessionTranscriptContextVersion } from "./session-transcript-context-version.types.js";
import type { SessionTranscriptProjectionReceipt } from "./session-transcript-projection-facts.types.js";

const projectionReceipts = new AsyncLocalStorage<SessionTranscriptProjectionReceipt | undefined>();

export function withSessionTranscriptProjectionReceipt<T>(
  receipt: SessionTranscriptProjectionReceipt | undefined,
  read: () => T,
): T {
  return projectionReceipts.run(receipt, read);
}

export function readSessionTranscriptProjectionReceipt(
  database: { db: EngineConnection; path: string },
  sessionId: string,
  version?: SessionTranscriptContextVersion,
) {
  const receipt = projectionReceipts.getStore();
  if (
    !receipt ||
    receipt.sessionId !== sessionId ||
    hasUncommittedSqliteWrites(database.db) ||
    (receipt.contextOnly
      ? !version ||
        !receipt.contextStatsVersion ||
        version.generation !== receipt.contextStatsVersion.generation ||
        version.rawSeq !== receipt.contextStatsVersion.rawSeq ||
        version.updatedAt !== receipt.contextStatsVersion.updatedAt
      : readSqliteDatabaseScopedWriteToken(database.db, receipt.writeScopes) !== receipt.writeToken)
  ) {
    return undefined;
  }
  return receipt;
}

export function hasSessionTranscriptEntryReceipt(
  database: { db: EngineConnection; path: string },
  sessionId: string,
  sessionKey: string,
): boolean {
  return (
    readSessionTranscriptProjectionReceipt(database, sessionId)?.entrySessionKey === sessionKey
  );
}
