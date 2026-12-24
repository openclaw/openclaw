import { sql, type InferResult, type RawBuilder } from "kysely";
import { BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE } from "../../../packages/agent-core/src/harness/session/background-result-placement.js";
import type { TranscriptDisplayPosition } from "../../chat/transcript-display-position.js";
import { jsonArrayElements, jsonPathValue } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  prepareSqliteQueryIterator,
  prepareSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import { captureSqliteReaderOwner } from "../../infra/sqlite-reader-lifecycle.js";
import {
  getSqliteReadScopeRevision,
  runSqliteReadOperationSync,
} from "../../infra/sqlite-schema-facts.js";
import {
  assertTransactionUsable,
  runSqliteReadSnapshotSync,
} from "../../infra/sqlite-transaction.js";
import { oversizedTranscriptStandIn } from "../../sessions/transcript-display-row.js";
import type { TranscriptReadWindow } from "../../sessions/transcript-read-window.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type {
  SessionTranscriptContextVersion,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import type { UnindexedHistoryControl } from "./session-accessor.sqlite-history-navigation.types.js";
import type { VisibleHistoryProjection } from "./session-accessor.sqlite-history-projection.types.js";
import type { resolveSqliteTranscriptReadScope } from "./session-accessor.sqlite-scope.js";
import { projectSessionActorContextMetadata } from "./session-actor-context-metadata.js";
import { readSessionActorTransactionState } from "./session-actor-transaction.js";
import { SessionTranscriptColdError } from "./session-transcript-cold-error.js";
import { retainTranscriptContextFacts } from "./session-transcript-context-facts.js";
import type { SessionTranscriptProjectionState } from "./session-transcript-index.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import { readSessionTranscriptProjectionReceipt } from "./session-transcript-projection-facts-scope.js";
import { projectSessionTranscriptFacts } from "./session-transcript-projection-facts.js";
import type {
  SessionTranscriptContextMetadata,
  SessionTranscriptContextStats,
  SessionTranscriptProjectionFacts,
} from "./session-transcript-projection-facts.types.js";
import { transcriptEventHeaderReadBytesSql } from "./session-transcript-read-bytes.js";
import { transcriptPayloadRelation } from "./transcript-payload-read.js";
import {
  readTranscriptPayload,
  transcriptEventDependencyNavigationSql,
  transcriptEventResetNavigationSql,
  transcriptPredicateSql,
  type TranscriptPayloadRecord,
} from "./transcript-payload.js";
import { assertTranscriptV2Coverage, hasTranscriptV2Storage } from "./transcript-v2-read.js";
import { createTranscriptQueryCache, getTranscriptKysely } from "./transcript-v2-reads.js";

type ActiveTranscriptDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  | "session_transcript_active_events"
  | "session_transcript_active_event_facts"
  | "session_transcript_cold_archives"
  | "transcript_rewrite_watermarks"
  | "session_transcript_index_state"
  | "session_windows"
  | "transcript_event_identities"
  | "transcript_events"
>;

type TranscriptReadDatabase = Pick<OpenClawAgentDatabase, "agentId" | "db" | "path">;
type ReadonlyFacts<T> = { readonly [K in keyof T]: ReadonlyFacts<T[K]> };

export type CurrentTranscriptProjection = {
  database: TranscriptReadDatabase;
  generation: string | undefined;
  version: SessionTranscriptContextVersion;
  hasUnindexedPrefix: boolean;
  latestIndexedReset?: ReadonlyFacts<SessionTranscriptProjectionFacts["latestIndexedReset"]>;
  unindexedHistoryControls?: {
    coveredThrough: number;
    rows: readonly UnindexedHistoryControl[];
  };
  resolved: ReturnType<typeof resolveSqliteTranscriptReadScope>;
  state: ReadonlyFacts<SessionTranscriptProjectionState>;
  contextMetadata?: ReadonlyFacts<SessionTranscriptContextMetadata>;
  contextStats?: ReadonlyFacts<SessionTranscriptContextStats>;
  readColdPayload?: (seq: number) => string;
  resolveVisibleHistory?: (projection: CurrentTranscriptProjection) => VisibleHistoryProjection;
};

export type SessionTranscriptMessageEvent = {
  event: TranscriptEvent;
  eventSeq: number;
  seq: number;
  displayPosition?: TranscriptDisplayPosition;
};

export type SessionTranscriptMessageEventPage = {
  olderOffset?: number;
  omittedOversized?: boolean;
  activeLeafEntryId?: string | null;
  deltaCursor?: string;
  displaySource?: string;
  readWindow?: TranscriptReadWindow;
  windowReset?: boolean;
  events: SessionTranscriptMessageEvent[];
  totalMessages: number;
};

export type SessionTranscriptMessageAnchorPage = SessionTranscriptMessageEventPage & {
  found: boolean;
  hasOverreadContext: boolean;
  offset: number;
};

export type SessionTranscriptBoundedMessageTailPage = SessionTranscriptMessageEventPage & {
  hasOversizedMessages?: boolean;
  newestContiguousEventCount: number;
  scannedMessages: number;
  serializedBytes: number;
  snapshot: {
    boundarySeq?: number;
    generation?: string;
    indexedSeq: number;
  };
};

export type SessionTranscriptBoundedMessageTailOptions = {
  maxBytes: number;
  maxMessages: number;
  offset: number;
  readOnly?: boolean;
  oversizedMessageCheck?: { roles: readonly string[]; includeEarlier?: boolean };
};

const EMPTY_PROJECTION_STATE: SessionTranscriptProjectionState = {
  activeEventCount: 0,
  activeMessageCount: 0,
  indexedSeq: -1,
  leafEventId: null,
  needsRebuild: false,
};

export function getActiveTranscriptKysely(database: Pick<TranscriptReadDatabase, "db">) {
  return getTranscriptKysely<ActiveTranscriptDatabase>(database.db);
}

export function createTranscriptIdentityReader(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
) {
  const actor = readSessionActorTransactionState(database, { sessionId });
  const db = getActiveTranscriptKysely(database);
  let read: ReturnType<typeof prepareRead> | undefined;
  const prepareRead = () =>
    prepareSqliteQuerySync<
      string,
      {
        event_id: string | null;
        parent_id: string | null;
        seq: number | null;
        cold: boolean | number;
      }
    >(database.db, (parameter) =>
      db
        .selectFrom(db.selectNoFrom((eb) => eb.val(sessionId).as("session_id")).as("target"))
        .leftJoin("transcript_event_identities as identity", (join) =>
          join.onRef("identity.session_id", "=", "target.session_id").on(
            "identity.event_id",
            "=",
            parameter((eventId) => eventId),
          ),
        )
        .select(["identity.event_id", "identity.parent_id", "identity.seq"])
        .select((eb) =>
          eb
            .exists(
              eb
                .selectFrom("session_transcript_cold_archives")
                .select("session_id")
                .where("session_id", "=", sessionId),
            )
            .as("cold"),
        ),
    );
  return (eventId: string) => {
    if (actor) {
      if (actor.transcript.coldArchive) {
        throw new SessionTranscriptColdError(sessionId);
      }
      const row = actor.transcript.identities.get(eventId);
      if (row || actor.transcript.complete) {
        return row ? { eventId: row.event_id, parentId: row.parent_id, seq: row.seq } : undefined;
      }
    }
    return runSqliteReadOperationSync(database.db, () => {
      assertTransactionUsable(database.db);
      const row = (read ??= prepareRead())(eventId).rows[0]!;
      assertTransactionUsable(database.db);
      if (row.cold) {
        throw new SessionTranscriptColdError(sessionId);
      }
      return row.event_id !== null && row.seq !== null
        ? { eventId: row.event_id, parentId: row.parent_id, seq: row.seq }
        : undefined;
    });
  };
}

export function readTranscriptIdentityByEventId(
  database: Pick<OpenClawAgentDatabase, "db">,
  sessionId: string,
  eventId: string,
): { eventId: string; parentId: string | null; seq: number } | undefined {
  return createTranscriptIdentityReader(database, sessionId)(eventId);
}

export function selectActiveTranscriptIdentityRows(database: Pick<TranscriptReadDatabase, "db">) {
  return getActiveTranscriptKysely(database)
    .selectFrom("transcript_event_identities as identity")
    .innerJoin("session_transcript_active_events as active", (join) =>
      join
        .onRef("active.session_id", "=", "identity.session_id")
        .onRef("active.event_seq", "=", "identity.seq"),
    );
}

export function selectActiveTranscriptEventRows(
  database: Pick<TranscriptReadDatabase, "db">,
  source: "metadata" | "payload" = "payload",
) {
  return getActiveTranscriptKysely(database)
    .selectFrom("session_transcript_active_events as active")
    .crossJoin(
      source === "metadata"
        ? "transcript_events as event"
        : transcriptPayloadRelation(database.db, "event"),
    )
    .whereRef("event.session_id", "=", "active.session_id")
    .whereRef("event.seq", "=", "active.event_seq");
}

export function selectActiveTranscriptMetadataRows(database: Pick<TranscriptReadDatabase, "db">) {
  return getActiveTranscriptKysely(database)
    .selectFrom("session_transcript_active_events as active")
    .leftJoin("session_transcript_active_event_facts as facts", (join) =>
      join
        .onRef("facts.session_id", "=", "active.session_id")
        .onRef("facts.seq", "=", "active.event_seq"),
    )
    .select((eb) => [
      "active.event_seq",
      "active.active_position",
      /* kysely-allow-raw: missing facts alone evaluate the exact native byte-accounting expression. */
      sql<number>`CASE WHEN facts.seq IS NOT NULL THEN facts.serialized_bytes ELSE ${eb
        .selectFrom("transcript_events as event")
        .select(
          /* kysely-allow-raw: legacy byte accounting includes exactly one JSONL separator. */
          sql<number>`${transcriptEventHeaderReadBytesSql("event")} + 1`.as("bytes"),
        )
        .whereRef("event.session_id", "=", "active.session_id")
        .whereRef("event.seq", "=", "active.event_seq")} END`.as("serialized_bytes"),
    ]);
}

export function selectResetPlacementFactsSql(
  database: Pick<TranscriptReadDatabase, "db">,
  sessionId: string,
) {
  const marker = getActiveTranscriptKysely(database)
    .selectFrom("transcript_event_identities as identity")
    .innerJoin("transcript_events as event", (join) =>
      join
        .onRef("event.session_id", "=", "identity.session_id")
        .onRef("event.seq", "=", "identity.seq"),
    )
    .select("identity.seq")
    .where("identity.session_id", "=", sessionId)
    .where("identity.event_type", "=", "custom")
    .where(
      jsonPathValue(
        database.db,
        transcriptEventResetNavigationSql(database.db, "event"),
        sql.lit("$.customType"),
      ),
      "=",
      BACKGROUND_RESULT_PLACEMENT_CUSTOM_TYPE,
    );
  const facts = getActiveTranscriptKysely(database)
    .selectFrom("session_transcript_active_event_facts as facts")
    .select("facts.dependency_navigation_json")
    .where("facts.session_id", "=", sql.ref<string>("transcript_events.session_id")) // kysely-allow-raw: fixed outer column
    .where("facts.seq", "=", sql.ref<number>("transcript_events.seq")); // kysely-allow-raw: fixed outer column
  const eligible = getActiveTranscriptKysely(database)
    .selectFrom("session_transcript_active_events as active")
    .select("active.context_eligible")
    .where("active.session_id", "=", sql.ref<string>("transcript_events.session_id")) // kysely-allow-raw: fixed outer column
    .where("active.event_seq", "=", sql.ref<number>("transcript_events.seq")); // kysely-allow-raw: fixed outer column
  const fallback = transcriptEventDependencyNavigationSql(
    database.db,
    sql.lit(0),
    "transcript_events",
  );
  const type = transcriptPredicateSql(database.db, "navigation_type");
  return /* kysely-allow-raw: facts row first, else the same bodiless projection the facts owner stores. */ sql<
    string | null
  >`CASE WHEN EXISTS ${marker} AND (${type} = 'custom'
      OR (${type} = 'message' AND ${transcriptPredicateSql(database.db, "message_role")} = 'assistant' AND coalesce((${eligible}), 0) = 0))
    THEN coalesce((${facts}), ${fallback}) END`;
}

export function readSnapshotEventRows(
  projection: CurrentTranscriptProjection,
  eventSeqs: readonly number[],
  identitiesOnly = false,
) {
  const sessionId = projection.resolved.sessionId;
  const query = getActiveTranscriptKysely(projection.database)
    .selectFrom(
      identitiesOnly
        ? "transcript_events as event"
        : transcriptPayloadRelation(projection.database.db, "event"),
    )
    .$if(identitiesOnly, (identities) =>
      identities
        .leftJoin("transcript_event_identities as identity", (join) =>
          join
            .onRef("identity.session_id", "=", "event.session_id")
            .onRef("identity.seq", "=", "event.seq"),
        )
        .select([
          "identity.event_id",
          "identity.parent_id",
          "identity.event_type",
          transcriptPredicateSql(projection.database.db, "message_role", "event").as(
            "message_role",
          ),
        ]),
    )
    .select((eb) => [
      "event.seq",
      (identitiesOnly ? eb.val(null) : eb.ref("event.event_json")).as("event_json"),
      (identitiesOnly ? eb.val(null) : eb.ref("event.event_zstd")).as("event_zstd"),
      "event.event_utf8_bytes",
    ])
    .where("event.session_id", "=", sessionId);
  const rows = executeSqliteQuerySync(
    projection.database.db,
    query.where(
      "event.seq",
      "in",
      /* kysely-allow-raw: bind physical sequences already selected in this snapshot. */
      sql<number>`(SELECT CAST(value AS BIGINT) FROM ${jsonArrayElements(projection.database.db, sql.val(JSON.stringify(eventSeqs)))})`,
    ),
  ).rows;
  if (!identitiesOnly && projection.readColdPayload) {
    for (const row of rows) {
      if (row.event_json === null && row.event_zstd === null) {
        row.event_json = projection.readColdPayload(row.seq);
      }
    }
  }
  return rows;
}

type OversizedRowIdentity = {
  event_id?: string | null;
  parent_id?: string | null;
  event_type?: string | null;
  message_role?: string | null;
};

export function readSnapshotEventStandIns(
  projection: CurrentTranscriptProjection,
  eventSeqs: readonly number[],
): Map<number, TranscriptEvent> {
  if (eventSeqs.length === 0) {
    return new Map();
  }
  return new Map(
    readSnapshotEventRows(projection, eventSeqs, true).map((row) => [
      row.seq,
      oversizedRowStandIn(row),
    ]),
  );
}

function oversizedRowStandIn(row: OversizedRowIdentity): TranscriptEvent {
  return oversizedTranscriptStandIn({
    id: row.event_id,
    parentId: row.parent_id,
    type: row.event_type === "message" ? "message" : undefined,
    role: row.message_role,
  });
}

export function readProjectionTranscriptPayload(
  projection: Pick<CurrentTranscriptProjection, "readColdPayload">,
  row: Pick<TranscriptPayloadRecord, "event_json" | "event_zstd" | "event_utf8_bytes">,
  eventSeq: number,
): string {
  return row.event_json === null && row.event_zstd === null && projection.readColdPayload
    ? projection.readColdPayload(eventSeq)
    : readTranscriptPayload(row);
}

export function parseActiveTranscriptMessageRow(
  row: Pick<TranscriptPayloadRecord, "event_json" | "event_zstd" | "event_utf8_bytes"> & {
    event_seq: number;
    message_position: number | null;
    oversized?: number | null;
  } & OversizedRowIdentity,
  projection: Pick<CurrentTranscriptProjection, "readColdPayload">,
): SessionTranscriptMessageEvent {
  if (row.message_position === null) {
    throw new Error("Active transcript message row is missing its message position");
  }
  return {
    event: row.oversized
      ? oversizedRowStandIn({ ...row, event_type: "message" })
      : JSON.parse(readProjectionTranscriptPayload(projection, row, row.event_seq)),
    eventSeq: row.event_seq,
    seq: row.message_position + 1,
  };
}

export type MessageRangeSelection =
  | { positions: number[] }
  | { start: number; endExclusive: number };

type MessageRangeParameters = { sessionId: string; start: number; endExclusive: number };

export function selectMessageRows(
  database: Pick<TranscriptReadDatabase, "db">,
  sessionId: string | RawBuilder<string>,
  selection:
    | { positions: number[] }
    | { start: number | RawBuilder<number>; endExclusive: number | RawBuilder<number> },
  source: "metadata" | "payload" = "payload",
) {
  const query = selectActiveTranscriptEventRows(database, source)
    .where("active.session_id", "=", sessionId)
    .where("active.message_position", "is not", null)
    .orderBy("active.message_position", "asc");
  return "positions" in selection
    ? query.where(
        "active.message_position",
        "in",
        selection.positions.length <= 500
          ? selection.positions
          : sql<number>`(SELECT CAST(value AS BIGINT) FROM ${jsonArrayElements(database.db, sql.val(JSON.stringify(selection.positions)))})` /* kysely-allow-raw: Retained positions are numeric on both engines and use one binding. */,
      )
    : query
        .where("active.message_position", ">=", selection.start)
        .where("active.message_position", "<", selection.endExclusive);
}

export function selectMessagePayload(query: ReturnType<typeof selectMessageRows>) {
  return query.select([
    "active.event_seq",
    "active.message_position",
    "event.event_json",
    "event.event_zstd",
    "event.event_utf8_bytes",
  ]);
}

export function selectBoundedMessagePayload(
  database: Pick<TranscriptReadDatabase, "db">,
  query: ReturnType<typeof selectMessageRows>,
  standInAboveBytes: number,
) {
  return query
    .leftJoin("transcript_event_identities as identity", (join) =>
      join
        .onRef("identity.session_id", "=", "active.session_id")
        .onRef("identity.seq", "=", "active.event_seq"),
    )
    .select((eb) => {
      const oversized = eb(
        eb(transcriptEventHeaderReadBytesSql("event"), "+", 1),
        ">",
        standInAboveBytes,
      );
      return [
        "active.event_seq",
        "active.message_position",
        eb
          .case()
          .when(oversized)
          .then(null)
          .else(eb.ref("event.event_json"))
          .end()
          .as("event_json"),
        "event.event_zstd",
        "event.event_utf8_bytes",
        eb.case().when(oversized).then(1).else(0).end().as("oversized"),
        "identity.event_id",
        "identity.parent_id",
        transcriptPredicateSql(database.db, "message_role", "event").as("message_role"),
      ];
    });
}

export function selectMessageMetadata(query: ReturnType<typeof selectMessageRows>) {
  return query
    .select([
      "active.active_position",
      "active.event_seq",
      "active.message_position",
      /* kysely-allow-raw: byte caps include each event's JSONL newline. */
      sql<number>`${transcriptEventHeaderReadBytesSql("event")} + 1`.as("serialized_bytes"),
    ])
    .$narrowType<{ message_position: number }>();
}

export function selectMessageMetadataWithBoundedPayload(
  query: ReturnType<typeof selectMessageRows>,
  maxBytes: number | RawBuilder<number>,
) {
  return selectMessageMetadata(query).select((eb) => {
    const fits = eb(eb(transcriptEventHeaderReadBytesSql("event"), "+", 1), "<=", maxBytes);
    return [
      eb.case().when(fits).then(eb.ref("event.event_json")).end().as("event_json"),
      eb.case().when(fits).then(eb.ref("event.event_zstd")).end().as("event_zstd"),
      eb
        .case()
        .when("event.event_json", "is", null)
        .then(eb.ref("event.event_utf8_bytes"))
        .end()
        .as("event_utf8_bytes"),
    ];
  });
}

const createMessageRangeReaders = (db: EngineConnection) => {
  const database = { db };
  const rangeRows = (
    parameter: Parameters<Parameters<typeof prepareSqliteQuerySync<MessageRangeParameters>>[1]>[0],
    source: "metadata" | "payload" = "payload",
  ) =>
    selectMessageRows(
      database,
      parameter((params) => params.sessionId),
      {
        start: parameter((params) => params.start),
        endExclusive: parameter((params) => params.endExclusive),
      },
      source,
    );
  const metadata = (direction: "asc" | "desc") =>
    prepareSqliteQueryIterator<
      MessageRangeParameters,
      {
        active_position: number;
        event_seq: number;
        message_position: number;
        serialized_bytes: number;
      }
    >(database.db, (parameter) =>
      selectMessageMetadata(
        rangeRows(parameter, "metadata")
          .clearOrderBy()
          .orderBy("active.message_position", direction),
      ),
    );
  return {
    latest: prepareSqliteQueryTakeFirstSync<
      MessageRangeParameters,
      Parameters<typeof parseActiveTranscriptMessageRow>[0]
    >(database.db, (parameter) =>
      selectMessagePayload(rangeRows(parameter))
        .clearOrderBy()
        .orderBy("active.message_position", "desc")
        .limit(1),
    ),
    messages: prepareSqliteQueryIterator<
      MessageRangeParameters,
      Parameters<typeof parseActiveTranscriptMessageRow>[0]
    >(database.db, (parameter) => selectMessagePayload(rangeRows(parameter))),
    boundedMetadata: prepareSqliteQueryIterator<
      MessageRangeParameters & { maxBytes: number },
      InferResult<ReturnType<typeof selectMessageMetadataWithBoundedPayload>>[number]
    >(database.db, (parameter) =>
      selectMessageMetadataWithBoundedPayload(
        rangeRows(parameter),
        parameter((params) => params.maxBytes),
      ),
    ),
    metadata: metadata("asc"),
    metadataDescending: metadata("desc"),
  };
};

const messageRangeReaders = createTranscriptQueryCache(createMessageRangeReaders);

export function getMessageRangeReaders(database: CurrentTranscriptProjection["database"]) {
  return hasTranscriptV2Storage(database.db)
    ? createMessageRangeReaders(database.db)
    : messageRangeReaders(database.db);
}

function buildProjectionSnapshotQuery(
  database: Pick<TranscriptReadDatabase, "db">,
  sessionId: RawBuilder<string>,
) {
  const db = getActiveTranscriptKysely(database);
  const target = db.selectNoFrom(sessionId.as("session_id")).as("target");
  return db
    .selectFrom(target)
    .leftJoin("session_transcript_index_state as state", "state.session_id", "target.session_id")
    .leftJoin("session_windows as window", "window.session_id", "target.session_id")
    .leftJoin(
      "transcript_rewrite_watermarks as watermark",
      "watermark.session_id",
      "target.session_id",
    )
    .leftJoin("session_transcript_active_events as latest_reset", (join) =>
      join
        .onRef("latest_reset.session_id", "=", "target.session_id")
        .on("latest_reset.event_seq", "=", (eb) =>
          eb
            .selectFrom("transcript_event_identities as reset_identity")
            .innerJoin("session_transcript_active_events as reset_active", (resetJoin) =>
              resetJoin
                .onRef("reset_active.session_id", "=", "reset_identity.session_id")
                .onRef("reset_active.event_seq", "=", "reset_identity.seq"),
            )
            .select("reset_identity.seq")
            .whereRef("reset_identity.session_id", "=", "target.session_id")
            .where("reset_identity.event_type", "=", "reset")
            .orderBy("reset_identity.seq", "desc")
            .limit(1),
        ),
    )
    .leftJoin("transcript_event_identities as latest_reset_identity", (join) =>
      join
        .onRef("latest_reset_identity.session_id", "=", "target.session_id")
        .onRef("latest_reset_identity.seq", "=", "latest_reset.event_seq"),
    )
    .select([
      "watermark.generation",
      "window.transcript_updated_at",
      "state.active_event_count",
      "state.active_message_count",
      "state.indexed_seq",
      "state.leaf_event_id",
      "state.needs_rebuild",
      "latest_reset.active_position as reset_active_position",
      "latest_reset.event_seq as reset_seq",
      "latest_reset_identity.event_id as reset_event_id",
    ])
    .select((eb) => [
      eb
        .selectFrom("transcript_events")
        .select(({ fn }) => fn.max<number | null>("seq").as("latest_seq"))
        .whereRef("transcript_events.session_id", "=", "target.session_id")
        .as("latest_seq"),
      eb
        .exists(
          eb
            .selectFrom("session_transcript_cold_archives")
            .select("session_id")
            .whereRef("session_transcript_cold_archives.session_id", "=", "target.session_id"),
        )
        .as("is_cold"),
      eb
        .exists(
          eb
            .selectFrom("session_transcript_active_events")
            .select("session_id")
            .whereRef("session_transcript_active_events.session_id", "=", "target.session_id")
            .where("context_eligible", "is", null),
        )
        .as("has_unclassified"),
      eb
        .not(
          eb.exists(
            eb
              .selectFrom("transcript_event_identities as identity")
              .select("identity.seq")
              .whereRef("identity.session_id", "=", "target.session_id")
              .where(
                "identity.seq",
                "=",
                eb
                  .selectFrom("transcript_events as first_event")
                  .select("first_event.seq")
                  .whereRef("first_event.session_id", "=", "target.session_id")
                  .orderBy("first_event.seq", "asc")
                  .limit(1),
              ),
          ),
        )
        .as("has_unindexed_prefix"),
    ]);
}

const projectionSnapshotReader = createTranscriptQueryCache((db: EngineConnection) =>
  prepareSqliteQuerySync<
    string,
    InferResult<ReturnType<typeof buildProjectionSnapshotQuery>>[number]
  >(db, (parameter) =>
    buildProjectionSnapshotQuery(
      { db },
      parameter((id) => id),
    ),
  ),
);

function readProjectionSnapshot(database: TranscriptReadDatabase, sessionId: string) {
  const actor = readSessionActorTransactionState(database, { sessionId });
  if (actor?.transcript.complete) {
    return {
      ...projectSessionTranscriptFacts(actor),
      contextMetadata: projectSessionActorContextMetadata(actor),
      contextStats: actor.transcript.contextStats,
    };
  }
  const retained = readSessionTranscriptProjectionReceipt(database, sessionId);
  if (retained?.facts && !retained.contextOnly) {
    return { ...retained.facts, contextStats: retained.contextStats };
  }
  const row = projectionSnapshotReader(database.db)(sessionId).rows[0]!;
  const accounting = readSessionTranscriptProjectionReceipt(database, sessionId, {
    generation: row.generation ?? null,
    rawSeq: row.latest_seq,
    updatedAt: row.transcript_updated_at ?? null,
  });
  return {
    cold: Boolean(row.is_cold),
    contextMetadata: retained?.facts?.contextMetadata,
    contextStats: actor?.transcript.contextStats ?? accounting?.contextStats,
    generation: row.generation ?? undefined,
    updatedAt: row.transcript_updated_at ?? null,
    hasUnclassified: Boolean(row.has_unclassified),
    latestIndexedReset:
      typeof row.reset_seq === "number" &&
      typeof row.reset_active_position === "number" &&
      typeof row.reset_event_id === "string"
        ? {
            active_position: row.reset_active_position,
            event_id: row.reset_event_id,
            event_type: "reset" as const,
            seq: row.reset_seq,
          }
        : null,
    hasUnindexedPrefix: Boolean(row.has_unindexed_prefix),
    latestSeq: row.latest_seq,
    ...(typeof row.indexed_seq === "number"
      ? {
          state: {
            activeEventCount: row.active_event_count ?? 0,
            activeMessageCount: row.active_message_count ?? 0,
            indexedSeq: row.indexed_seq,
            leafEventId: row.leaf_event_id,
            needsRebuild: row.needs_rebuild !== 0,
          },
        }
      : {}),
  };
}

export function readCurrentProjectionSnapshot<T>(
  database: TranscriptReadDatabase,
  resolved: CurrentTranscriptProjection["resolved"],
  read: (projection: CurrentTranscriptProjection, cold: boolean) => T,
  prepared?: SessionTranscriptProjectionFacts & { contextStats?: SessionTranscriptContextStats },
  options: { allowCold?: boolean } = {},
) {
  const diagnostics: Record<string, string | number> = { sessionId: resolved.sessionId };
  const readerOperation = captureSqliteReaderOwner()?.operation;
  if (readerOperation) {
    diagnostics.readerOperation = readerOperation;
  }
  const readSnapshot = () => {
    assertTranscriptV2Coverage(database.db, resolved.sessionId);
    const snapshot = prepared ?? readProjectionSnapshot(database, resolved.sessionId);
    if (snapshot.state) {
      diagnostics.activeEvents = snapshot.state.activeEventCount;
      diagnostics.activeMessages = snapshot.state.activeMessageCount;
      diagnostics.indexedSeq = snapshot.state.indexedSeq;
    }
    if (
      snapshot.cold &&
      (!options.allowCold ||
        snapshot.latestSeq === null ||
        !snapshot.state ||
        snapshot.state.needsRebuild ||
        snapshot.state.indexedSeq !== snapshot.latestSeq ||
        snapshot.hasUnclassified)
    ) {
      throw new SessionTranscriptColdError(resolved.sessionId);
    }
    const version = {
      generation: snapshot.generation ?? null,
      rawSeq: snapshot.latestSeq,
      updatedAt: snapshot.updatedAt,
    };
    retainTranscriptContextFacts(
      database,
      resolved.sessionId,
      version,
      getSqliteReadScopeRevision(database.db),
      snapshot.cold,
    );
    const empty = snapshot.latestSeq === null;
    const state = empty ? EMPTY_PROJECTION_STATE : snapshot.state;
    if (
      !state ||
      state.needsRebuild ||
      (!empty && (state.indexedSeq !== snapshot.latestSeq || snapshot.hasUnclassified))
    ) {
      return { kind: "unavailable" as const };
    }
    return {
      kind: "value" as const,
      value: read(
        {
          database,
          generation: snapshot.generation,
          version,
          hasUnindexedPrefix: !empty && snapshot.hasUnindexedPrefix,
          latestIndexedReset: empty ? null : snapshot.latestIndexedReset,
          resolved,
          state,
          contextMetadata: snapshot.contextMetadata,
          contextStats: snapshot.contextStats,
        },
        snapshot.cold,
      ),
    };
  };
  return database.db.isTransaction
    ? readSnapshot()
    : runSqliteReadSnapshotSync(database.db, readSnapshot, {
        databaseLabel: database.path,
        operationLabel: "sessions.history.read",
        diagnosticContext: diagnostics,
      });
}

export function withBorrowedProjectionSnapshot<T>(
  database: TranscriptReadDatabase,
  resolved: CurrentTranscriptProjection["resolved"],
  read: (projection: CurrentTranscriptProjection) => T,
): T {
  if (!database.db.isTransaction) {
    throw new Error("Transcript projection lost its borrowed transaction");
  }
  const result = readCurrentProjectionSnapshot(database, resolved, read);
  if (result.kind === "value") {
    return result.value;
  }
  throw new SessionTranscriptProjectionUnavailableError(resolved.sessionId);
}
