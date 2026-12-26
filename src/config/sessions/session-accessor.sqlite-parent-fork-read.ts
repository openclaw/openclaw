import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import { CODE_MODE_STORE_CUSTOM_TYPE } from "../../agents/code-mode-session-store-replay.js";
import { jsonPathValue } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import {
  createTranscriptIdentityReader,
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
  copiedIds: ReadonlySet<string>,
) {
  const latest = new Map<string, { seq: number; entry: unknown }>();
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
    if (isIndexedSessionEntry(entry) && entry.type === "label" && copiedIds.has(entry.targetId)) {
      latest.set(entry.targetId, { seq: row.seq, entry });
    }
  }
  const readIdentity = createTranscriptIdentityReader(database, resolved.sessionId);
  for (const [targetId, { seq, entry }] of latest) {
    if ((readIdentity(targetId)?.seq ?? Infinity) < seq) {
      yield entry;
    }
  }
}

export function* iterateForkCustomRows(
  projection: CurrentTranscriptProjection,
  beforeRawSeq?: number,
  carryAll = false,
): Generator<{ seq: number; serialized_bytes: number }> {
  const { db } = projection.database;
  const storedType = jsonPathValue(
    db,
    /* kysely-allow-raw: fixed stored dependency navigation column. */
    sql.ref("facts.dependency_navigation_json"),
    sql.lit("$.customType"),
  );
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
            transcriptEventModelNavigationSql(db, "event").as("navigation_json"),
          ])
          .where("identity.session_id", "=", projection.resolved.sessionId)
          .where("identity.event_type", "=", "custom")
          .where((eb) =>
            eb.or([
              eb(storedType, "is", null),
              carryAll
                ? eb(storedType, "not in", SKIPPED_CUSTOM_TYPES)
                : eb(storedType, "=", CODE_MODE_STORE_CUSTOM_TYPE),
            ]),
          )
          .$if(beforeRawSeq !== undefined, (query) =>
            query.where("identity.seq", "<", beforeRawSeq!),
          ),
      );
  for (const row of rows) {
    const customType = asOptionalRecord(JSON.parse(row.navigation_json))?.customType;
    if (
      carryAll
        ? typeof customType !== "string" || !SKIPPED_CUSTOM_TYPES.includes(customType)
        : customType === CODE_MODE_STORE_CUSTOM_TYPE
    ) {
      yield { seq: row.seq, serialized_bytes: row.serialized_bytes + 1 };
    }
  }
}
