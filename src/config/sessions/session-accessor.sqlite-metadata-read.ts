import { prepareSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { getSessionKysely } from "./session-accessor.sqlite-scope-helpers.js";
import { readTranscriptMutationStateInTransaction } from "./session-accessor.sqlite-transcript-state.js";
import { createTranscriptQueryCache } from "./transcript-v2-reads.js";

const transcriptPresenceQuery = createTranscriptQueryCache((database: EngineConnection) => {
  const db = getSessionKysely(database);
  return prepareSqliteQueryTakeFirstSync<string, { session_id: string }>(database, (parameter) => {
    const sessionId = parameter((value) => value);
    return db
      .selectFrom("transcript_events")
      .select("session_id")
      .where("session_id", "=", sessionId)
      .unionAll(
        db
          .selectFrom("session_transcript_cold_archives")
          .select("session_id")
          .where("session_id", "=", sessionId),
      )
      .limit(1);
  });
});

export function readSessionTranscriptMetadataInDatabase(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
) {
  return {
    present: Boolean(transcriptPresenceQuery(database.db)(sessionId)),
    ...readTranscriptMutationStateInTransaction(database, sessionId),
  };
}
