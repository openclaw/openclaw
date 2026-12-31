import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { CODE_MODE_STORE_CUSTOM_TYPE } from "../../agents/code-mode-session-store-replay.js";
import { jsonNativeFieldsValid, jsonPathValue } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import {
  getActiveTranscriptKysely,
  readSnapshotEventRows,
  selectActiveTranscriptEventRows,
  selectActiveTranscriptIdentityRows,
  type CurrentTranscriptProjection,
} from "./session-accessor.sqlite-projection-read.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import { countSettledForkEntries, isCompletedForkEntry } from "./session-parent-fork-completion.js";
import { transcriptEventHeaderReadBytesSql } from "./session-transcript-read-bytes.js";
import {
  readTranscriptPayload,
  transcriptEventJsonSql,
  transcriptEventModelNavigationSql,
  transcriptPredicateSql,
} from "./transcript-payload.js";

const SKIPPED_CUSTOM_TYPES = [
  BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
  "openclaw.cache-ttl",
  "openclaw.system-prompt",
];

export type ActiveContextCut = { beforeRawSeq: number; leafId: string | null };

export function hasActiveTranscriptLabel(projection: CurrentTranscriptProjection): boolean {
  return (
    executeSqliteQueryTakeFirstSync(
      projection.database.db,
      selectActiveTranscriptIdentityRows(projection.database)
        .select("identity.seq")
        .where("identity.session_id", "=", projection.resolved.sessionId)
        .where("identity.event_type", "=", "label")
        .limit(1),
    ) !== undefined
  );
}

export function hasForkRowsStoredBeforeParents(projection: CurrentTranscriptProjection): boolean {
  const { db } = projection.database;
  return (
    executeSqliteQueryTakeFirstSync(
      db,
      getActiveTranscriptKysely(projection.database)
        .selectFrom((eb) =>
          eb
            .selectFrom("session_transcript_active_events")
            .select((row) => [
              "event_seq",
              row.fn
                .agg<number | null>("lag", ["event_seq"])
                .over((window) => window.orderBy("active_position"))
                .as("parent_seq"),
            ])
            .where("session_id", "=", projection.resolved.sessionId)
            .as("active"),
        )
        .select("active.event_seq")
        .whereRef("active.event_seq", "<", "active.parent_seq")
        .limit(1),
    ) !== undefined
  );
}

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

export function* iterateUnindexedForkRows(
  projection: CurrentTranscriptProjection,
  type: string,
  beforeRawSeq?: number,
) {
  const { db } = projection.database;
  const storedType = transcriptPredicateSql(db, "navigation_last_type", "event");
  for (const row of iterateSqliteQuerySync(
    db,
    selectActiveTranscriptEventRows(projection.database)
      .select([
        "event.seq",
        transcriptEventHeaderReadBytesSql("event").as("serialized_bytes"),
        transcriptEventModelNavigationSql(db, "event").as("navigation_json"),
      ])
      .where("active.session_id", "=", projection.resolved.sessionId)
      .where((eb) => eb.or([eb(storedType, "is", null), eb(storedType, "=", type)]))
      .$if(beforeRawSeq !== undefined, (query) =>
        query.where("active.event_seq", "<", beforeRawSeq!),
      )
      .orderBy("active.active_position", "desc"),
  )) {
    if (asOptionalRecord(JSON.parse(row.navigation_json))?.type === type) {
      yield row;
    }
  }
}

export function* iterateForkLabels(
  { database, resolved }: CurrentTranscriptProjection,
  positions: ReadonlyMap<unknown, number>,
) {
  for (const row of iterateSqliteQuerySync(
    database.db,
    getActiveTranscriptKysely(database)
      .selectFrom("transcript_event_identities as identity")
      .innerJoin("transcript_events as event", (join) =>
        join
          .onRef("event.session_id", "=", "identity.session_id")
          .onRef("event.seq", "=", "identity.seq"),
      )
      .select(["identity.seq", transcriptEventJsonSql(database.db, "event").as("event_json")])
      .where("identity.session_id", "=", resolved.sessionId)
      .where("identity.event_type", "=", "label")
      .orderBy("identity.seq", "asc"),
  )) {
    const entry: unknown = JSON.parse(row.event_json);
    if (
      isIndexedSessionEntry(entry) &&
      entry.type === "label" &&
      (positions.get(entry.targetId) ?? -1) < row.seq
    ) {
      yield entry;
    }
  }
}

export function* iterateForkCustomRows(
  projection: CurrentTranscriptProjection,
  beforeRawSeq?: number,
  carryAll = false,
  older?: { beforePosition: number; limit: number },
): Generator<{ seq: number; serialized_bytes: number }> {
  const { db } = projection.database;
  const skipped = [...SKIPPED_CUSTOM_TYPES, ...(older ? [CODE_MODE_STORE_CUSTOM_TYPE] : [])];
  const navigation = transcriptEventModelNavigationSql(db, "event");
  const path = sql.lit("$.customType");
  const position =
    /* kysely-allow-raw: unary plus keeps SQLite on the custom entry index. */
    sql<number>`+${/* kysely-allow-raw: fixed column. */ sql.ref("active.active_position")}`;
  const storedType = sql`coalesce(${jsonPathValue(db, /* kysely-allow-raw: fixed column. */ sql.ref("facts.dependency_navigation_json"), path)},
      CASE WHEN ${jsonNativeFieldsValid(db, navigation)} THEN ${jsonPathValue(db, navigation, path)} END)`;
  const rows = projection.hasUnindexedPrefix
    ? iterateUnindexedForkRows(projection, "custom", beforeRawSeq)
    : iterateSqliteQuerySync(
        db,
        selectActiveTranscriptIdentityRows(projection.database)
          .innerJoin("transcript_events as event", (join) =>
            join
              .onRef("event.session_id", "=", "identity.session_id")
              .onRef("event.seq", "=", "identity.seq"),
          )
          .leftJoin("session_transcript_active_event_facts as facts", (join) =>
            join
              .onRef("facts.session_id", "=", "identity.session_id")
              .onRef("facts.seq", "=", "identity.seq"),
          )
          .select([
            "identity.seq",
            transcriptEventHeaderReadBytesSql("event").as("serialized_bytes"),
            navigation.as("navigation_json"),
          ])
          .where("identity.session_id", "=", projection.resolved.sessionId)
          .where("identity.event_type", "=", "custom")
          .where((eb) =>
            eb.or([
              eb(storedType, "is", null),
              carryAll
                ? eb(storedType, "not in", skipped)
                : eb(storedType, "=", CODE_MODE_STORE_CUSTOM_TYPE),
            ]),
          )
          .$if(beforeRawSeq !== undefined, (query) =>
            query.where("identity.seq", "<", beforeRawSeq!),
          )
          .$if(older !== undefined, (query) =>
            query.where(position, "<", older!.beforePosition).limit(older!.limit),
          ),
      );
  for (const row of rows) {
    const customType = asOptionalRecord(JSON.parse(row.navigation_json))?.customType;
    if (
      carryAll
        ? typeof customType !== "string" || !skipped.includes(customType)
        : customType === CODE_MODE_STORE_CUSTOM_TYPE
    ) {
      yield { seq: row.seq, serialized_bytes: row.serialized_bytes + 1 };
    }
  }
}
