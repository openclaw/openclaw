import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { CODE_MODE_STORE_CUSTOM_TYPE } from "../../agents/code-mode-session-store-replay.js";
import { jsonPathValue } from "../../infra/database-engine/json-values.js";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import {
  readSnapshotEventRows,
  selectActiveTranscriptEventRows,
  selectActiveTranscriptIdentityRows,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { countSettledForkEntries, isCompletedForkEntry } from "./session-parent-fork-completion.js";
import { transcriptEventHeaderReadBytesSql } from "./session-transcript-read-bytes.js";
import {
  readTranscriptPayload,
  transcriptEventModelNavigationSql,
  transcriptEventResetNavigationSql,
} from "./transcript-payload.js";

export type ActiveContextCut = { beforeRawSeq: number; leafId: string | null };

export function readLastCompletedForkCut(
  projection: CurrentTranscriptProjection,
  beforeRawSeq?: number,
): ActiveContextCut | undefined {
  const following: number[] = [];
  for (const row of iterateSqliteQuerySync(
    projection.database.db,
    selectActiveTranscriptEventRows(projection.database)
      .select([
        "active.event_seq",
        transcriptEventModelNavigationSql(projection.database.db, "event").as("navigation_json"),
      ])
      .where("active.session_id", "=", projection.resolved.sessionId)
      .$if(beforeRawSeq !== undefined, (query) =>
        query.where("active.event_seq", "<", beforeRawSeq!),
      )
      .orderBy("active.active_position", "desc"),
  )) {
    const completed: unknown = JSON.parse(row.navigation_json);
    if (!isCompletedForkEntry(completed)) {
      following.push(row.event_seq);
      continue;
    }
    following.reverse();
    const readEntry = (seq: number): unknown =>
      JSON.parse(readTranscriptPayload(readSnapshotEventRows(projection, [seq])[0]!));
    const settled = countSettledForkEntries(
      (function* () {
        for (const seq of following) {
          yield readEntry(seq);
        }
      })(),
    );
    const next = following[settled];
    if (next === undefined) {
      return undefined;
    }
    const last = settled > 0 ? readEntry(following[settled - 1]!) : completed;
    const id = asOptionalRecord(last)?.id;
    return { beforeRawSeq: next, leafId: typeof id === "string" ? id : null };
  }
  return { beforeRawSeq: 0, leafId: null };
}

export function iterateUnindexedForkRows(
  projection: CurrentTranscriptProjection,
  type: string,
  beforeRawSeq?: number,
) {
  const { db } = projection.database;
  const navigation = transcriptEventModelNavigationSql(db, "event");
  return iterateSqliteQuerySync(
    db,
    selectActiveTranscriptEventRows(projection.database)
      .select([
        "event.seq",
        transcriptEventHeaderReadBytesSql("event").as("serialized_bytes"),
        navigation.as("navigation_json"),
      ])
      .where("active.session_id", "=", projection.resolved.sessionId)
      .where(jsonPathValue(db, navigation, sql.lit("$.type")), "=", type)
      .$if(beforeRawSeq !== undefined, (query) =>
        query.where("active.event_seq", "<", beforeRawSeq!),
      )
      .orderBy("active.active_position", "desc"),
  );
}

export function readForkCodeModeStoreRows(
  projection: CurrentTranscriptProjection,
  beforeRawSeq?: number,
): Array<{ seq: number; serialized_bytes: number }> {
  const { db } = projection.database;
  if (projection.hasUnindexedPrefix) {
    return Array.from(iterateUnindexedForkRows(projection, "custom", beforeRawSeq))
      .filter(
        (row) =>
          asOptionalRecord(JSON.parse(row.navigation_json))?.customType ===
          CODE_MODE_STORE_CUSTOM_TYPE,
      )
      .map((row) => ({ seq: row.seq, serialized_bytes: row.serialized_bytes + 1 }));
  }
  return Array.from(
    iterateSqliteQuerySync(
      db,
      selectActiveTranscriptIdentityRows(projection.database)
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "identity.session_id")
            .onRef("event.seq", "=", "identity.seq"),
        )
        .select(["identity.seq", transcriptEventHeaderReadBytesSql("event").as("serialized_bytes")])
        .where("identity.session_id", "=", projection.resolved.sessionId)
        .where("identity.event_type", "=", "custom")
        .where(
          jsonPathValue(
            db,
            transcriptEventResetNavigationSql(db, "event"),
            sql.lit("$.customType"),
          ),
          "=",
          CODE_MODE_STORE_CUSTOM_TYPE,
        )
        .$if(beforeRawSeq !== undefined, (query) =>
          query.where("identity.seq", "<", beforeRawSeq!),
        ),
    ),
    (row) => ({ seq: row.seq, serialized_bytes: row.serialized_bytes + 1 }),
  );
}
