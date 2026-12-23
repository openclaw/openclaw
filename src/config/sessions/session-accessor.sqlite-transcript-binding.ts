import { executeSqliteQueryTakeFirstSync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { CurrentTranscriptProjection } from "./session-accessor.sqlite-projection-read.js";
import type { SessionHistoryTranscriptBinding } from "./session-history-types.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";

export function readSessionTranscriptBindingFromProjection(
  projection: CurrentTranscriptProjection,
  ancestorOfSessionId?: string,
): SessionHistoryTranscriptBinding | undefined {
  resolveSqliteSessionTranscriptReadFence({
    database: projection.database,
    ...projection.resolved,
  });
  return readSessionTranscriptBinding(
    projection.database.db,
    projection.resolved.sessionId,
    ancestorOfSessionId,
  );
}

export function readSessionTranscriptBinding(
  connection: EngineConnection,
  sessionId: string,
  ancestorOfSessionId?: string,
): SessionHistoryTranscriptBinding | undefined {
  const db = getNodeSqliteKysely<Pick<DB, "session_windows">>(connection);
  let query = db
    .selectFrom("session_windows")
    .select("session_key")
    .where("session_id", "=", sessionId);
  if (ancestorOfSessionId && ancestorOfSessionId !== sessionId) {
    const chain = db
      .withRecursive("lineage", (q) =>
        q
          .selectFrom("session_windows")
          .select(["session_id", "session_key", "previous_session_id"])
          .where("session_id", "=", ancestorOfSessionId)
          .union(
            q
              .selectFrom("session_windows as prior")
              .innerJoin("lineage as next", (join) =>
                join
                  .onRef("prior.session_id", "=", "next.previous_session_id")
                  .onRef("prior.session_key", "=", "next.session_key"),
              )
              .select(["prior.session_id", "prior.session_key", "prior.previous_session_id"])
              .where("next.session_id", "!=", sessionId),
          ),
      )
      .selectFrom("lineage")
      .select("session_id");
    query = query.where("session_id", "in", chain);
  }
  const owner = executeSqliteQueryTakeFirstSync(connection, query);
  if (!owner) {
    return undefined;
  }
  return { sessionId, sessionKey: owner.session_key };
}
