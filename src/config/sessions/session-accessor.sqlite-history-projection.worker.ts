import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { engineIndexHint } from "../../infra/database-engine/index-hint.js";
import { registerNodeSqliteDisposeCallback } from "../../infra/kysely-sync-cache-state.js";
import { createSqliteQueryCache, executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { sqlPublicationAnchor } from "../../infra/sql-connection.js";
import { hasUncommittedSqliteWrites } from "../../infra/sqlite-schema-facts.js";
import { isVisibleHistoryNonMessageEventSql } from "./session-accessor.sqlite-history-interval.js";
import { buildVisibleHistoryProjection } from "./session-accessor.sqlite-history-projection.js";
import type {
  VisibleHistoryBoundary,
  VisibleHistoryProjection,
} from "./session-accessor.sqlite-history-projection.types.js";
import {
  getActiveTranscriptKysely,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { prepareSessionTranscriptProjectionAppend } from "./session-transcript-projection-append.js";
import { transcriptEventHeaderReadBytesSql } from "./session-transcript-read-bytes.js";
import { transcriptEventResetNavigationSql, transcriptPredicateSql } from "./transcript-payload.js";
import { isSessionTranscriptSideAppendEntry } from "./transcript-tree.js";

type CachedHistoryProjection = {
  generation: string;
  state: CurrentTranscriptProjection["state"];
  history: VisibleHistoryProjection;
};

const MAX_WORKER_HISTORY_PROJECTIONS = 512;

const historyProjections = createSqliteQueryCache((database) => {
  const sessions = new Map<string, CachedHistoryProjection>();
  registerNodeSqliteDisposeCallback(sqlPublicationAnchor(database), () => sessions.clear());
  return sessions;
});

function appendHistoryBoundaries(
  history: VisibleHistoryProjection,
  boundaries: Iterable<VisibleHistoryBoundary>,
) {
  for (const boundary of boundaries) {
    history.boundaries.push(boundary);
    history.boundariesById.set(boundary.eventId, boundary);
    history.boundariesBySeq.set(boundary.eventSeq, boundary);
  }
}

function extendVisibleHistoryProjection(
  projection: CurrentTranscriptProjection,
  cached: CachedHistoryProjection,
): VisibleHistoryProjection | undefined {
  const database = projection.database;
  const db = getActiveTranscriptKysely(database);
  const rows = executeSqliteQuerySync(
    database.db,
    db
      .selectFrom("transcript_events as event")
      .leftJoin("session_transcript_active_events as active", (join) =>
        join
          .onRef("active.session_id", "=", "event.session_id")
          .onRef("active.event_seq", "=", "event.seq"),
      )
      .leftJoin(
        db
          .selectFrom("transcript_event_identities")
          .select(["session_id", "event_id", "event_type", "seq"])
          .modifyEnd(engineIndexHint(database.db, "idx_agent_transcript_event_identity_sequence"))
          .as("identity"),
        (join) =>
          join
            .onRef("identity.session_id", "=", "event.session_id")
            .onRef("identity.seq", "=", "event.seq"),
      )
      .select((eb) => [
        "event.seq",
        transcriptPredicateSql(database.db, "navigation_valid", "event").as("navigation_valid"),
        "active.message_position",
        "identity.event_id",
        transcriptEventResetNavigationSql(database.db, "event").as("event_json"),
        isVisibleHistoryNonMessageEventSql(
          eb.ref("identity.event_type"),
          transcriptPredicateSql(database.db, "navigation_display", "event"),
          transcriptPredicateSql(database.db, "navigation_custom_type", "event"),
          transcriptPredicateSql(database.db, "navigation_valid", "event"),
        ).as("visible"),
        /* kysely-allow-raw: retain the original byte cap without loading new message bodies. */
        sql<number>`${transcriptEventHeaderReadBytesSql("event")} + 1`.as("serialized_bytes"),
      ])
      .where("event.session_id", "=", projection.resolved.sessionId)
      .where("event.seq", ">", cached.state.indexedSeq)
      .where("event.seq", "<=", projection.state.indexedSeq)
      .orderBy("event.seq", "asc"),
  ).rows;
  let cursor = cached.state;
  const history = cached.history;
  const messageOffset = history.total - history.boundaries.length - cursor.activeMessageCount;
  const appended: VisibleHistoryBoundary[] = [];
  for (const row of rows) {
    if (row.navigation_valid === 0) {
      return undefined;
    }
    const event: unknown = JSON.parse(row.event_json);
    if (!isRecord(event) || event.type === "reset" || isSessionTranscriptSideAppendEntry(event)) {
      return undefined;
    }
    if (row.message_position === null) {
      delete event.message;
    }
    const append = prepareSessionTranscriptProjectionAppend({
      cursor,
      event,
      eventId: row.event_id,
      seq: row.seq,
      createdAt: 0,
    });
    if (!append) {
      return undefined;
    }
    cursor = { ...append.cursor, needsRebuild: false };
    if (row.visible) {
      const messagePosition = messageOffset + cursor.activeMessageCount;
      appended.push({
        displayPosition: messagePosition + history.boundaries.length + appended.length,
        eventId: row.event_id ?? "",
        eventSeq: row.seq,
        messagePosition,
        serializedBytes: row.serialized_bytes,
      });
    }
  }
  appendHistoryBoundaries(history, appended);
  history.total += cursor.activeMessageCount - cached.state.activeMessageCount + appended.length;
  return history;
}

export function resolveWorkerVisibleHistoryProjection(
  projection: CurrentTranscriptProjection,
): VisibleHistoryProjection {
  if (
    !projection.generation ||
    projection.hasUnindexedPrefix ||
    hasUncommittedSqliteWrites(projection.database.db)
  ) {
    return buildVisibleHistoryProjection(projection);
  }
  const sessions = historyProjections(projection.database.db);
  const key = JSON.stringify([projection.resolved.agentId, projection.resolved.sessionId]);
  const cached = sessions.get(key);
  let history: VisibleHistoryProjection | undefined;
  if (cached?.generation === projection.generation) {
    if (cached.state.indexedSeq === projection.state.indexedSeq) {
      sessions.delete(key);
      sessions.set(key, cached);
      return cached.history;
    }
    if (cached.state.indexedSeq < projection.state.indexedSeq) {
      history = extendVisibleHistoryProjection(projection, cached);
    }
  }
  history ??= buildVisibleHistoryProjection(projection);
  sessions.delete(key);
  sessions.set(key, {
    generation: projection.generation,
    state: { ...projection.state },
    history,
  });
  pruneMapToMaxSize(sessions, MAX_WORKER_HISTORY_PROJECTIONS);
  return history;
}
