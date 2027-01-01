import { isGatewayMainThread } from "../../infra/database-engine/admission-scope.js";
import {
  createSqliteQueryCache,
  getNodeSqliteKysely,
  prepareSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  readSqliteDatabaseScopedWriteToken,
  sqliteSessionIdWriteScope,
} from "../../infra/sqlite-database-admission.js";
import {
  getSqliteReadScopeRevision,
  runSqliteReadOperationSync,
  type SqliteReadScopeRevision,
} from "../../infra/sqlite-schema-facts.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  TRANSCRIPT_V2_HEADS,
  type TranscriptV2Database,
} from "../../state/openclaw-agent-transcript-v2-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { SharedTranscriptSyncAccessError } from "./shared-transcript-error.js";

type StorageDatabase = Pick<DB, "session_transcript_cold_archives"> &
  Pick<TranscriptV2Database, "transcript_v2_heads">;
type TranscriptStorageFacts = { cold: boolean; shared: boolean };
type RetainedStorageFacts = TranscriptStorageFacts & {
  revision: SqliteReadScopeRevision;
  token?: string;
};

function createStorageQueries(db: EngineConnection, includeShared: boolean) {
  const kysely = getNodeSqliteKysely<StorageDatabase>(db);
  return {
    facts: new Map<string, RetainedStorageFacts>(),
    marker: prepareSqliteQuerySync<string, { shared: number }>(db, (parameter) => {
      const cold = kysely
        .selectFrom("session_transcript_cold_archives")
        .select((eb) => eb.lit<number>(0).as("shared"))
        .where(
          "session_id",
          "=",
          parameter((sessionId) => sessionId),
        );
      return includeShared
        ? cold.unionAll(
            kysely
              .selectFrom("transcript_v2_heads")
              .select((eb) => eb.lit<number>(1).as("shared"))
              .where(
                "session_id",
                "=",
                parameter((sessionId) => sessionId),
              ),
          )
        : cold;
    }),
  };
}

const coldQueries = createSqliteQueryCache((db) => createStorageQueries(db, false));
const hostQueries = createSqliteQueryCache((db) => createStorageQueries(db, true));

function checksSharedStorage(db: EngineConnection): boolean {
  return isGatewayMainThread() && tableExists(db, TRANSCRIPT_V2_HEADS);
}

export function readTranscriptStorageFacts(
  db: EngineConnection,
  sessionId: string,
): TranscriptStorageFacts {
  return runSqliteReadOperationSync(db, () => {
    const queries = (checksSharedStorage(db) ? hostQueries : coldQueries)(db);
    const revision = getSqliteReadScopeRevision(db);
    const token =
      revision !== undefined && revision.snapshot === undefined && !db.isTransaction
        ? readSqliteDatabaseScopedWriteToken(db, [sqliteSessionIdWriteScope(sessionId)])
        : undefined;
    const retained = queries.facts.get(sessionId);
    if (
      retained &&
      ((revision !== undefined && retained.revision === revision) ||
        (token !== undefined && retained.token === token))
    ) {
      return retained;
    }
    const { rows } = queries.marker(sessionId);
    const facts = {
      cold: rows.some((row) => row.shared === 0),
      shared: rows.some((row) => row.shared === 1),
    };
    if (revision) {
      queries.facts.delete(sessionId);
      queries.facts.set(sessionId, { ...facts, revision, token });
      pruneMapToMaxSize(queries.facts, 128);
    }
    return facts;
  });
}

/** Whether the Gateway's main thread must refuse this chat because it uses V2 storage. */
export function isSharedTranscriptOnHost(db: EngineConnection, sessionId: string): boolean {
  return checksSharedStorage(db) && readTranscriptStorageFacts(db, sessionId).shared;
}

export function assertTranscriptHostAccess(db: EngineConnection, sessionId: string): void {
  if (isSharedTranscriptOnHost(db, sessionId)) {
    throw new SharedTranscriptSyncAccessError();
  }
}
