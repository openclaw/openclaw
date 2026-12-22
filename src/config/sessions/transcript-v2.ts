import { randomUUID } from "node:crypto";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  getNodeSqliteKysely,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import {
  ensureTranscriptV2Schema,
  TRANSCRIPT_V2_HEADS,
  type TranscriptV2Database,
} from "../../state/openclaw-agent-transcript-v2-schema.js";
import { tableExists } from "../../state/openclaw-state-db-schema-helpers.js";
import { projectSessionTranscriptReportFacts } from "./session-transcript-report-facts.js";
import { readTranscriptPayloadNavigation } from "./transcript-payload-navigation.js";
import { readTranscriptPayload } from "./transcript-payload-read.js";
import type { TranscriptPayloadRecord } from "./transcript-payload.js";
import { hasTranscriptV2Storage } from "./transcript-v2-read.js";

export function prepareTranscriptV2Payload(
  database: EngineConnection,
  eventJson: string,
  event: unknown,
  payload: TranscriptPayloadRecord,
): TranscriptPayloadRecord | undefined {
  if (
    typeof event !== "object" ||
    event === null ||
    !("type" in event) ||
    event.type !== "message"
  ) {
    return undefined;
  }
  const navigation =
    payload.navigation_json ??
    readTranscriptPayloadNavigation(
      database,
      eventJson,
      JSON.stringify(projectSessionTranscriptReportFacts(event)),
    );
  if (!navigation || !payload.event_utf8_bytes) {
    return undefined;
  }
  return { ...payload, event_json: null, event_zstd: null, navigation_json: navigation };
}

export type TranscriptStorageCreation = { transcriptStorage?: "v2"; transcriptSourceId?: string };

export function replaceTranscriptV2Payload(
  database: EngineConnection,
  sessionId: string,
  seq: number,
  payload: TranscriptPayloadRecord,
): void {
  releaseTranscriptV2Position(database, sessionId, seq);
  insertTranscriptV2Payloads(database, sessionId, [{ seq, payload }]);
}

export function insertTranscriptV2Payloads(
  database: EngineConnection,
  sessionId: string,
  rows: readonly { seq: number; payload: TranscriptPayloadRecord }[],
): void {
  if (!rows.length) {
    return;
  }
  const db = getNodeSqliteKysely<TranscriptV2Database>(database);
  const block = randomUUID();
  const spans: TranscriptV2Database["transcript_v2_spans"][] = [];
  const cells = rows.map(({ seq, payload }) => {
    if (!payload.event_utf8_bytes) {
      throw new Error("Missing V2 replacement byte length");
    }
    const last = spans.at(-1);
    if (last && last.end_seq === seq) {
      last.end_seq++;
    } else {
      spans.push({ session_id: sessionId, first_seq: seq, end_seq: seq + 1, block_id: block });
    }
    return {
      block_id: block,
      seq,
      event_json: payload.event_json,
      event_zstd: payload.event_zstd,
      event_utf8_bytes: payload.event_utf8_bytes,
    };
  });
  executeSqliteQuerySync(database, db.insertInto("transcript_v2_cells").values(cells));
  executeSqliteQuerySync(database, db.insertInto("transcript_v2_spans").values(spans));
}

export function releaseTranscriptV2Position(
  database: EngineConnection,
  sessionId: string,
  seq: number,
): void {
  releaseTranscriptV2Range(database, sessionId, seq, seq + 1);
}

export function releaseTranscriptV2Range(
  database: EngineConnection,
  sessionId: string,
  first: number,
  end: number,
): void {
  if (!hasTranscriptV2Storage(database)) {
    return;
  }
  const db = getNodeSqliteKysely<TranscriptV2Database>(database);
  const spans = executeSqliteQuerySync(
    database,
    db
      .selectFrom("transcript_v2_spans")
      .selectAll()
      .where("session_id", "=", sessionId)
      .where("first_seq", "<", end)
      .where("end_seq", ">", first),
  ).rows;
  for (const span of spans) {
    if (span.first_seq >= first && span.end_seq <= end) {
      executeSqliteQuerySync(
        database,
        db
          .deleteFrom("transcript_v2_spans")
          .where("session_id", "=", sessionId)
          .where("first_seq", "=", span.first_seq),
      );
      continue;
    }
    if (span.first_seq < first && span.end_seq > end) {
      executeSqliteQuerySync(
        database,
        db.insertInto("transcript_v2_spans").values({ ...span, first_seq: end }),
      );
    }
    executeSqliteQuerySync(
      database,
      db
        .updateTable("transcript_v2_spans")
        .set(span.first_seq < first ? { end_seq: first } : { first_seq: end })
        .where("session_id", "=", sessionId)
        .where("first_seq", "=", span.first_seq),
    );
    executeSqliteQuerySync(
      database,
      db
        .deleteFrom("transcript_v2_cells")
        .where("block_id", "=", span.block_id)
        .where("seq", ">=", Math.max(first, span.first_seq))
        .where("seq", "<", Math.min(end, span.end_seq))
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("transcript_v2_spans as owner")
                .select("owner.session_id")
                .whereRef("owner.block_id", "=", "transcript_v2_cells.block_id")
                .whereRef("owner.first_seq", "<=", "transcript_v2_cells.seq")
                .whereRef("owner.end_seq", ">", "transcript_v2_cells.seq"),
            ),
          ),
        ),
    );
  }
}

export function truncateTranscriptV2(
  database: EngineConnection,
  sessionId: string,
  nextSeq: number,
): void {
  if (!hasTranscriptV2Storage(database)) {
    return;
  }
  const db = getNodeSqliteKysely<TranscriptV2Database>(database);
  const head = executeSqliteQueryTakeFirstSync(
    database,
    db.selectFrom("transcript_v2_heads").select("next_seq").where("session_id", "=", sessionId),
  );
  if (!head) {
    return;
  }
  if (nextSeq < 0 || nextSeq > head.next_seq) {
    throw new Error("Invalid V2 transcript cut");
  }
  const shortened = executeSqliteQueryTakeFirstSync(
    database,
    db
      .selectFrom("transcript_v2_spans")
      .selectAll()
      .where("session_id", "=", sessionId)
      .where("first_seq", "<", nextSeq)
      .where("end_seq", ">", nextSeq),
  );
  executeSqliteQuerySync(
    database,
    db
      .deleteFrom("transcript_v2_spans")
      .where("session_id", "=", sessionId)
      .where("first_seq", ">=", nextSeq),
  );
  if (shortened) {
    executeSqliteQuerySync(
      database,
      db
        .updateTable("transcript_v2_spans")
        .set({ end_seq: nextSeq })
        .where("session_id", "=", sessionId)
        .where("first_seq", "=", shortened.first_seq),
    );
    executeSqliteQuerySync(
      database,
      db
        .deleteFrom("transcript_v2_cells")
        .where("block_id", "=", shortened.block_id)
        .where("seq", ">=", nextSeq)
        .where("seq", "<", shortened.end_seq)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("transcript_v2_spans as owner")
                .select("owner.session_id")
                .whereRef("owner.block_id", "=", "transcript_v2_cells.block_id")
                .whereRef("owner.first_seq", "<=", "transcript_v2_cells.seq")
                .whereRef("owner.end_seq", ">", "transcript_v2_cells.seq"),
            ),
          ),
        ),
    );
  }
  executeSqliteQuerySync(
    database,
    db
      .updateTable("transcript_v2_heads")
      .set({ next_seq: nextSeq, tail_block: randomUUID() })
      .where("session_id", "=", sessionId),
  );
}

export function openTranscriptV2Writer(
  database: EngineConnection,
  sessionId: string,
  seq: number,
  creation: TranscriptStorageCreation,
) {
  const initializing = seq === 0 && creation.transcriptStorage === "v2";
  if (isPostgresSqlConnection(database)) {
    if (initializing) {
      throw new Error("Experimental V2 transcripts require SQLite");
    }
    return undefined;
  }
  if (initializing) {
    ensureTranscriptV2Schema(database);
  } else if (!tableExists(database, TRANSCRIPT_V2_HEADS)) {
    return undefined;
  }
  const db = getNodeSqliteKysely<TranscriptV2Database>(database);
  if (initializing) {
    executeSqliteQuerySync(
      database,
      db
        .insertInto("transcript_v2_heads")
        .values({ session_id: sessionId, next_seq: 0, tail_block: randomUUID() })
        .onConflict((c) => c.column("session_id").doNothing()),
    );
  }
  const head = executeSqliteQueryTakeFirstSync(
    database,
    db
      .selectFrom("transcript_v2_heads")
      .select(["next_seq", "tail_block"])
      .where("session_id", "=", sessionId),
  );
  if (!head) {
    return undefined;
  }
  if (head.next_seq !== seq) {
    throw new Error("Incomplete V2 transcript: unexpected append position");
  }
  const source =
    initializing && creation.transcriptSourceId !== sessionId
      ? creation.transcriptSourceId
      : undefined;
  const tail = head.tail_block;
  let next = seq;
  let last =
    seq > 0
      ? executeSqliteQueryTakeFirstSync(
          database,
          db
            .selectFrom("transcript_v2_spans")
            .select(["first_seq", "end_seq", "block_id"])
            .where("session_id", "=", sessionId)
            .orderBy("first_seq", "desc")
            .limit(1),
        )
      : undefined;
  return (
    position: number,
    eventJson: string,
    payload: TranscriptPayloadRecord,
    shared: boolean,
  ) => {
    if (position !== next) {
      throw new Error("Noncontiguous V2 transcript append");
    }
    next++;
    executeSqliteQuerySync(
      database,
      db
        .updateTable("transcript_v2_heads")
        .set({ next_seq: next })
        .where("session_id", "=", sessionId),
    );
    if (!shared) {
      return;
    }
    if (!payload.event_utf8_bytes) {
      throw new Error("Missing V2 transcript byte length");
    }
    const existing = source
      ? executeSqliteQueryTakeFirstSync(
          database,
          db
            .selectFrom("transcript_v2_spans as span")
            .innerJoin("transcript_v2_cells as cell", (join) =>
              join.onRef("cell.block_id", "=", "span.block_id").on("cell.seq", "=", position),
            )
            .select([
              "cell.block_id",
              "cell.event_json",
              "cell.event_zstd",
              "cell.event_utf8_bytes",
            ])
            .where("span.session_id", "=", source)
            .where("span.first_seq", "<=", position)
            .where("span.end_seq", ">", position),
        )
      : undefined;
    const block =
      existing && readTranscriptPayload(existing) === eventJson ? existing.block_id : tail;
    if (block === tail) {
      executeSqliteQuerySync(
        database,
        db.insertInto("transcript_v2_cells").values({
          block_id: block,
          seq: position,
          event_json: payload.event_json,
          event_zstd: payload.event_zstd,
          event_utf8_bytes: payload.event_utf8_bytes,
        }),
      );
    }
    if (last && last.end_seq === position && last.block_id === block) {
      executeSqliteQuerySync(
        database,
        db
          .updateTable("transcript_v2_spans")
          .set({ end_seq: next })
          .where("session_id", "=", sessionId)
          .where("first_seq", "=", last.first_seq),
      );
      last.end_seq = next;
    } else {
      last = { first_seq: position, end_seq: next, block_id: block };
      executeSqliteQuerySync(
        database,
        db.insertInto("transcript_v2_spans").values({ session_id: sessionId, ...last }),
      );
    }
  };
}
