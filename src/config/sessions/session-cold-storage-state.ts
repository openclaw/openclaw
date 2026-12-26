import { createSqliteQueryCache, prepareSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { runSqliteReadOperationSync } from "../../infra/sqlite-schema-facts.js";
import {
  assertTransactionUsable,
  runSqliteReadSnapshotSync,
} from "../../infra/sqlite-transaction.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { SessionColdArchive } from "./session-accessor.sqlite-archive-types.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { readTranscriptContextFacts } from "./session-transcript-context-facts.js";
import {
  assertTranscriptHostAccess,
  readTranscriptStorageFacts,
} from "./session-transcript-storage-facts.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";

export const sessionColdArchiveMetadataColumns = [
  "session_id",
  "generation",
  "archive_name",
  "archive_sha256",
  "event_count",
  "raw_bytes",
  "archive_bytes",
  "last_seq",
  "archived_at",
  "storage",
] as const;

function createColdTranscriptQueries(db: EngineConnection) {
  const kysely = getTranscriptKysely<DB>(db);
  return {
    metadata: prepareSqliteQuerySync<string, Omit<SessionColdArchive, "archive_blob">>(
      db,
      (parameter) =>
        kysely
          .selectFrom("session_transcript_cold_archives")
          .select(sessionColdArchiveMetadataColumns)
          .where(
            "session_id",
            "=",
            parameter((sessionId) => sessionId),
          ),
    ),
  };
}

const getColdTranscriptQueries = createSqliteQueryCache(createColdTranscriptQueries);

export function readSessionColdTranscript(
  db: EngineConnection,
  sessionId: string,
): Omit<SessionColdArchive, "archive_blob"> | undefined {
  const actor = readSessionActorTransactionState({ db }, { sessionId });
  if (actor) {
    return actor.transcript.coldArchive && { ...actor.transcript.coldArchive };
  }
  return getColdTranscriptQueries(db).metadata(sessionId).rows[0];
}

export function assertSessionTranscriptHot(db: EngineConnection, sessionId: string): void {
  const actor = readSessionActorTransactionState({ db }, { sessionId });
  if (actor) {
    if (actor.transcript.coldArchive) {
      throw new SessionTranscriptColdError(sessionId);
    }
    return;
  }
  assertTranscriptHostAccess(db, sessionId);
  const context = readTranscriptContextFacts({ db }, sessionId);
  if (context?.cold === false) {
    return;
  }
  if (context?.cold || readTranscriptStorageFacts(db, sessionId).cold) {
    throw new SessionTranscriptColdError(sessionId);
  }
}

export function readHotSessionTranscriptSnapshot<T>(
  database: { db: EngineConnection },
  sessionId: string,
  purpose:
    | "identity"
    | "header"
    | "tail"
    | "incremental"
    | "checkpoint"
    | "events"
    | "raw rows"
    | "storage rows"
    | "presence"
    | "match",
  read: () => T,
): T {
  const { db } = database;
  if (db.isTransaction) {
    assertTransactionUsable(db);
    const result = runSqliteReadOperationSync(db, () => {
      assertSessionTranscriptHot(db, sessionId);
      return read();
    });
    assertTransactionUsable(db);
    return result;
  }
  return runSqliteReadSnapshotSync(
    db,
    () => {
      assertSessionTranscriptHot(db, sessionId);
      return read();
    },
    { operationLabel: `session transcript ${purpose} read` },
  );
}
