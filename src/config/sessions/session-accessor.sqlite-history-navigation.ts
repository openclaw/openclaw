import { toUSVString } from "node:util";
import { sql, type Expression, type RawBuilder, type SqlBool } from "kysely";
import {
  jsonNativeFieldsValid,
  jsonObjectStringEntries,
} from "../../infra/database-engine/json-values.js";
import { engineStringPosition } from "../../infra/database-engine/scalar.js";
import { iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import type {
  UnindexedActiveTranscriptNavigation,
  UnindexedTranscriptNavigation,
} from "./session-accessor.sqlite-history-navigation.types.js";
import {
  getActiveTranscriptKysely,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import {
  projectTranscriptNavigationForReadSql,
  readTranscriptNavigation,
} from "./session-transcript-navigation.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { transcriptEventNavigationSql, transcriptPredicateSql } from "./transcript-payload.js";

const NAVIGATION_READ_BATCH_SIZE = 128;

function navigationCandidatesSql(
  database: EngineConnection,
  identitySeq: Expression<number | null>,
  event: Expression<string>,
  navigationValid: Expression<number>,
  eventIds: readonly string[] | undefined,
): RawBuilder<SqlBool> {
  const member =
    /* kysely-allow-raw: fixed member alias in the candidate enumeration below. */ sql.ref<string>(
      "member.value",
    );
  const match =
    eventIds === undefined || eventIds.length > 32
      ? /* kysely-allow-raw: keep the member guard; callers filter large sets without a quadratic scan. */ sql<SqlBool>`true`
      : /* kysely-allow-raw: bound substrings only narrow candidates before exact JavaScript matching. */ sql<SqlBool>`(${sql.join(
          eventIds.map((id) => sql`${engineStringPosition(database, member, sql.val(id))} > 0`),
          sql` OR `,
        )})`;
  return /* kysely-allow-raw: decoded members only narrow unindexed candidates; JavaScript owns exact matching. */ sql<SqlBool>`CASE WHEN ${identitySeq} IS NOT NULL THEN false
    WHEN ${navigationValid} = 1 AND ${jsonNativeFieldsValid(database, event)} THEN EXISTS (
      SELECT 1 FROM ${jsonObjectStringEntries(database, event)} AS member
      WHERE member.key = ${"id"} AND ${match}
    ) ELSE true END`;
}

export function canFilterTranscriptEventId(id: string): boolean {
  return toUSVString(id) === id && !id.includes("\0");
}

function canFilterEventIds(eventIds: readonly string[] | undefined): eventIds is readonly string[] {
  return eventIds !== undefined && eventIds.every(canFilterTranscriptEventId);
}

function unindexedNavigationQuery(
  projection: CurrentTranscriptProjection,
  eventIds: readonly string[] | undefined,
) {
  const event = transcriptEventNavigationSql(projection.database.db, "event");
  return getActiveTranscriptKysely(projection.database)
    .selectFrom("transcript_events as event")
    .leftJoin("transcript_event_identities as identity", (join) =>
      join
        .onRef("identity.session_id", "=", "event.session_id")
        .onRef("identity.seq", "=", "event.seq"),
    )
    .select([
      "event.seq as event_seq",
      /* kysely-allow-raw: stored validity preserves the raw overdepth/invalid parser fallback. */
      sql<string>`CASE WHEN event.navigation_valid = 1 THEN ${projectTranscriptNavigationForReadSql(projection.database.db, event)} ELSE ${event} END`.as(
        "event_json",
      ),
      /* kysely-allow-raw: preserve original event byte costs while reading navigation only. */
      sql<number>`${transcriptEventReadBytesSql("event")} + 1`.as("serialized_bytes"),
    ])
    .where("event.session_id", "=", projection.resolved.sessionId)
    .where("identity.seq", "is", null)
    .$if(eventIds !== undefined, (filtered) =>
      filtered.where((eb) =>
        navigationCandidatesSql(
          projection.database.db,
          eb.ref("identity.seq"),
          event,
          eb.ref("event.navigation_valid"),
          canFilterEventIds(eventIds) ? eventIds : undefined,
        ),
      ),
    );
}

function* navigationRows<Row extends { event_json: string }>(
  readPage: (after: number | undefined) => Iterable<Row>,
  position: (row: Row) => number,
) {
  // PostgreSQL buffers each query. Batch within the caller's admitted snapshot,
  // advancing past database rows even when the navigation parser skips them.
  let after: number | undefined;
  for (;;) {
    let count = 0;
    for (const row of readPage(after)) {
      after = position(row);
      count++;
      const { event_json, ...metadata } = row;
      const event = readTranscriptNavigation(event_json);
      if (event) {
        yield { ...metadata, event };
      }
    }
    if (count < NAVIGATION_READ_BATCH_SIZE) {
      return;
    }
  }
}

export function* iterateUnindexedTranscriptNavigation(
  projection: CurrentTranscriptProjection,
  options: {
    afterRawSeq?: number;
    maxRawSeq?: number;
    eventIds?: readonly string[];
    controlsOnly?: boolean;
  } = {},
): IterableIterator<UnindexedTranscriptNavigation> {
  if ((!projection.hasUnindexedPrefix && !options.eventIds) || options.eventIds?.length === 0) {
    return;
  }
  const query = unindexedNavigationQuery(projection, options.eventIds)
    .$if(options.controlsOnly === true, (filtered) =>
      filtered.where((eb) =>
        eb
          .case()
          .when("identity.seq", "is not", null)
          .then(false)
          .else(
            eb.or([
              eb(
                transcriptPredicateSql(projection.database.db, "navigation_valid", "event"),
                "=",
                0,
              ),
              eb(
                transcriptPredicateSql(projection.database.db, "navigation_last_type", "event"),
                "in",
                ["reset", "compaction", "custom_message"],
              ),
            ]),
          )
          .end(),
      ),
    )
    .where("event.seq", "<=", options.maxRawSeq ?? projection.state.indexedSeq)
    .$if(options.afterRawSeq !== undefined, (filtered) =>
      filtered.where("event.seq", ">", options.afterRawSeq!),
    )
    .orderBy("event.seq", "asc");
  yield* navigationRows(
    (after) =>
      iterateSqliteQuerySync(
        projection.database.db,
        query
          .$if(after !== undefined, (page) => page.where("event.seq", ">", after!))
          .limit(NAVIGATION_READ_BATCH_SIZE),
      ),
    (row) => row.event_seq,
  );
}

export function* iterateUnindexedActiveTranscriptNavigation(
  projection: CurrentTranscriptProjection,
  options: {
    fromActivePosition?: number;
    beforeActivePosition?: number;
    maxRawSeq?: number;
    first?: boolean;
    eventIds?: readonly string[];
  } = {},
): IterableIterator<UnindexedActiveTranscriptNavigation> {
  if (
    (!projection.hasUnindexedPrefix && options.fromActivePosition === undefined) ||
    options.eventIds?.length === 0
  ) {
    return;
  }
  const query = unindexedNavigationQuery(projection, options.eventIds)
    .innerJoin("session_transcript_active_events as active", (join) =>
      join
        .onRef("event.session_id", "=", "active.session_id")
        .onRef("event.seq", "=", "active.event_seq"),
    )
    .select(["active.active_position", "active.message_position"])
    .where("active.event_seq", "<=", options.maxRawSeq ?? projection.state.indexedSeq)
    .$if(options.fromActivePosition !== undefined, (filtered) =>
      filtered.where("active.active_position", ">=", options.fromActivePosition!),
    )
    .$if(options.beforeActivePosition !== undefined, (filtered) =>
      filtered.where("active.active_position", "<", options.beforeActivePosition!),
    )
    .orderBy("active.active_position", options.first ? "asc" : "desc");
  yield* navigationRows(
    (after) =>
      iterateSqliteQuerySync(
        projection.database.db,
        query
          .$if(after !== undefined, (page) =>
            page.where("active.active_position", options.first ? ">" : "<", after!),
          )
          .limit(NAVIGATION_READ_BATCH_SIZE),
      ),
    (row) => row.active_position,
  );
}

export function findUnindexedActiveTranscriptEntry(
  projection: CurrentTranscriptProjection,
  eventId: string,
): UnindexedActiveTranscriptNavigation | undefined {
  for (const row of iterateUnindexedActiveTranscriptNavigation(projection, {
    fromActivePosition: 0,
    eventIds: [eventId],
  })) {
    if (typeof row.event.id === "string" && row.event.id.trim() === eventId) {
      return row;
    }
  }
  return undefined;
}
