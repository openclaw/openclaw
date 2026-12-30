import { prepareSqliteQueryTakeFirstSync } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { SessionTranscriptWatermark } from "./session-history-read.types.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { readTranscriptContextFacts } from "./session-transcript-context-facts.js";
import { createTranscriptQueryCache, getTranscriptKysely } from "./transcript-v2-reads.js";

export type { SessionTranscriptWatermark } from "./session-history-read.types.js";

type WatermarkDatabase = Pick<
  DB,
  "transcript_events" | "transcript_rewrite_watermarks" | "session_transcript_cold_archives"
>;

const hotWatermarkQuery = createTranscriptQueryCache((database) => {
  const db = getTranscriptKysely<WatermarkDatabase>(database);
  return prepareSqliteQueryTakeFirstSync<
    string,
    { generation: string | null; max_seq: number | null; is_cold: number }
  >(database, (parameter) => {
    const sessionId = parameter((value) => value);
    return db.selectNoFrom((eb) => [
      eb
        .selectFrom("transcript_events")
        .select((inner) => inner.fn.max<number>("seq").as("max_seq"))
        .where("session_id", "=", sessionId)
        .as("max_seq"),
      eb
        .selectFrom("transcript_rewrite_watermarks")
        .select("generation")
        .where("session_id", "=", sessionId)
        .as("generation"),
      eb
        .exists(
          eb
            .selectFrom("session_transcript_cold_archives")
            .select("session_id")
            .where("session_id", "=", sessionId),
        )
        .as("is_cold"),
    ]);
  });
});

export function readSessionTranscriptHotWatermark(
  database: { db: EngineConnection },
  sessionId: string,
  options: { requireHot?: boolean } = {},
): SessionTranscriptWatermark {
  const context = readTranscriptContextFacts(database, sessionId);
  if (context?.cold === false) {
    return { generation: context.version.generation, maxSeq: context.version.rawSeq };
  }
  const row = hotWatermarkQuery(database.db)(sessionId);
  if (options.requireHot && row?.is_cold) {
    throw new SessionTranscriptColdError(sessionId);
  }
  return { generation: row?.generation ?? null, maxSeq: row?.max_seq ?? null };
}
