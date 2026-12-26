import { prepareSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import {
  withOpenClawAgentDatabaseReadOnly,
  type OpenClawAgentReadOnlyDatabase,
} from "../../state/openclaw-agent-db-readonly.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { SessionTranscriptReadScope } from "./session-accessor.sqlite-contract.js";
import { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-read-scope.js";
import { toDatabaseOptions } from "./session-accessor.sqlite-scope-helpers.js";
import type { SessionTranscriptWatermark } from "./session-accessor.sqlite-transcript-watermark-read.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import { readTranscriptContextFacts } from "./session-transcript-context-facts.js";
import { createTranscriptQueryCache, getTranscriptKysely } from "./transcript-v2-reads.js";

const retainedWatermarkQuery = createTranscriptQueryCache((database) => {
  const db = getTranscriptKysely<DB>(database);
  return prepareSqliteQueryTakeFirstSync<
    string,
    { generation: string | null; max_seq: number | null }
  >(database, (parameter) => {
    const sessionId = parameter((value) => value);
    return db.selectNoFrom((eb) => [
      eb.fn
        .coalesce(
          eb
            .selectFrom("session_transcript_cold_archives")
            .select("last_seq")
            .where("session_id", "=", sessionId),
          eb
            .selectFrom("transcript_events")
            .select((inner) => inner.fn.max<number>("seq").as("max_seq"))
            .where("session_id", "=", sessionId),
        )
        .as("max_seq"),
      eb
        .selectFrom("transcript_rewrite_watermarks")
        .select("generation")
        .where("session_id", "=", sessionId)
        .as("generation"),
    ]);
  });
});

export function readSessionTranscriptWatermarkInDatabase(
  database: OpenClawAgentReadOnlyDatabase,
  sessionId: string,
): SessionTranscriptWatermark {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor) {
    return { ...actor.hot.transcript.watermark };
  }
  const context = readTranscriptContextFacts(database, sessionId);
  if (context) {
    return { generation: context.version.generation, maxSeq: context.version.rawSeq };
  }
  const row = retainedWatermarkQuery(database.db)(sessionId);
  return { generation: row?.generation ?? null, maxSeq: row?.max_seq ?? null };
}

export function readSessionTranscriptWatermark(
  scope: SessionTranscriptReadScope,
): SessionTranscriptWatermark {
  const resolved = resolveSqliteTranscriptReadScope(scope);
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) => readSessionTranscriptWatermarkInDatabase(database, resolved.sessionId),
    toDatabaseOptions(resolved),
  );
  return result.found ? result.value : { generation: null, maxSeq: null };
}
