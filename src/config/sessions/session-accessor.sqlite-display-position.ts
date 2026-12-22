import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import type { TranscriptDisplayPosition } from "../../chat/transcript-display-position.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  sqliteStringSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { readNestedToolActivity } from "../../sessions/nested-tool-activity.js";
import {
  createTranscriptDisplayPositionFromActivity,
  createTranscriptDisplaySource,
} from "../../sessions/transcript-display-position.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import {
  canFilterTranscriptEventId,
  iterateUnindexedTranscriptNavigation,
} from "./session-accessor.sqlite-history-navigation.js";
import {
  getActiveTranscriptKysely,
  readProjectionTranscriptPayload,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { findSessionTranscriptHeader } from "./session-entry-codec.js";
import { resolveSqliteSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { readInheritedThrough } from "./transcript-header.js";
import { transcriptPayloadRelation } from "./transcript-payload-read.js";
import { transcriptPredicateSql } from "./transcript-payload.js";

export function readTranscriptDisplaySource(
  projection: CurrentTranscriptProjection,
): string | undefined {
  const generation = projection.generation;
  return generation
    ? createTranscriptDisplaySource([
        "sqlite",
        projection.database.path,
        projection.resolved.agentId,
        projection.resolved.sessionId,
        generation,
      ])
    : undefined;
}

export function positionTranscriptDisplayEvents<
  T extends { event: TranscriptEvent; eventSeq: number },
>(
  projection: CurrentTranscriptProjection,
  source: string | undefined,
  events: T[],
  indexedSeq = projection.state.indexedSeq,
): Array<T & { displayPosition?: TranscriptDisplayPosition }> {
  if (!source || events.length === 0) {
    return events;
  }
  const activities = events.map(
    ({ event }) => readNestedToolActivity(asOptionalRecord(event)?.message)?.details,
  );
  const anchors = [...new Set(activities.flatMap((activity) => activity?.afterEntryId ?? []))];
  const beforeRawSeq = resolveSqliteSessionTranscriptReadFence({
    database: projection.database,
    ...projection.resolved,
  })?.beforeRawSeq;
  const maxSeq = Math.min(indexedSeq, beforeRawSeq === undefined ? Infinity : beforeRawSeq - 1);
  const transcript = getActiveTranscriptKysely(projection.database)
    .selectFrom(transcriptPayloadRelation(projection.database.db, "transcript_events"))
    .select(["seq", "event_json", "event_zstd", "event_utf8_bytes"])
    .where("session_id", "=", projection.resolved.sessionId)
    .where("seq", "<=", maxSeq)
    .orderBy("seq", "asc");
  const first = executeSqliteQueryTakeFirstSync(
    projection.database.db,
    transcript
      .select([
        transcriptPredicateSql(projection.database.db, "navigation_last_type").as("header_type"),
        transcriptPredicateSql(projection.database.db, "navigation_valid").as("header_valid"),
      ])
      .limit(1),
  );
  let header: ReturnType<typeof findSessionTranscriptHeader>;
  if (first) {
    if (first.header_type === "session" || first.header_valid === 0) {
      header = findSessionTranscriptHeader([
        JSON.parse(readProjectionTranscriptPayload(projection, first, first.seq)),
      ]);
    }
    const headerless =
      !projection.state.needsRebuild &&
      projection.state.activeEventCount === projection.state.indexedSeq - first.seq + 1;
    if (!header && !headerless) {
      const candidates = transcript.where((eb) =>
        eb.or([
          eb(
            transcriptPredicateSql(projection.database.db, "navigation_last_type"),
            "=",
            "session",
          ),
          eb(transcriptPredicateSql(projection.database.db, "navigation_valid"), "=", 0),
        ]),
      );
      let after = first.seq;
      while (!header) {
        const row = executeSqliteQueryTakeFirstSync(
          projection.database.db,
          candidates.where("seq", ">", after).limit(1),
        );
        if (!row) {
          break;
        }
        after = row.seq;
        header = findSessionTranscriptHeader([
          JSON.parse(readProjectionTranscriptPayload(projection, row, row.seq)),
        ]);
      }
    }
  }
  const [through] = readInheritedThrough(header);
  if (through) {
    anchors.push(through);
  }
  const sequences = new Map<string, number>();
  const indexedAnchors = isPostgresSqlConnection(projection.database.db)
    ? anchors.filter(canFilterTranscriptEventId)
    : anchors;
  if (indexedAnchors.length > 0) {
    const rows = executeSqliteQuerySync(
      projection.database.db,
      getActiveTranscriptKysely(projection.database)
        .selectFrom(
          /* kysely-allow-raw: drive key lookups from requested IDs instead of the sequence range. */
          sql<{ value: string }>`${sqliteStringSet(indexedAnchors)}`.as("requested"),
        )
        .crossJoin("transcript_event_identities as identity")
        .select(["identity.event_id", "identity.seq"])
        .where("identity.session_id", "=", projection.resolved.sessionId)
        .whereRef("identity.event_id", "=", "requested.value")
        .where("identity.seq", "<=", maxSeq),
    ).rows;
    for (const row of rows) {
      sequences.set(row.event_id, row.seq);
    }
  }
  if (projection.hasUnindexedPrefix) {
    const missing = new Set(anchors.filter((id) => !sequences.has(id)));
    if (missing.size > 0) {
      for (const row of iterateUnindexedTranscriptNavigation(projection, {
        eventIds: [...missing],
        maxRawSeq: maxSeq,
      })) {
        const id = typeof row.event.id === "string" ? row.event.id.trim() : undefined;
        if (id !== undefined && missing.has(id)) {
          sequences.set(id, row.event_seq);
        }
      }
    }
  }
  return events.map((row, index) => ({
    ...row,
    displayPosition: createTranscriptDisplayPositionFromActivity(
      source,
      row.eventSeq,
      activities[index],
      (id) => sequences.get(id),
      through ? sequences.get(through) : undefined,
    ),
  }));
}
