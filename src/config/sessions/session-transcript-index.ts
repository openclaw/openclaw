import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expressionBuilder, sql, type Expression } from "kysely";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  prepareSqliteQuerySync,
  sqliteNumberSet,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection, type EngineConnection } from "../../infra/sql-connection.js";
import {
  sqliteSessionIdWriteScope,
  withSqliteDatabaseWriteScope,
  withoutSqliteDatabaseWriteScope,
} from "../../infra/sqlite-database-admission.js";
import type { DB as OpenClawAgentKyselyDatabase } from "../../state/openclaw-agent-db.generated.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import {
  readSessionActorTransactionState,
  writableSessionActorMap,
} from "./session-actor-transaction.js";
import { matchesDeletedSessionStateKey } from "./session-deleted-state-key.js";
import { createSessionTranscriptActiveFactsInserter } from "./session-transcript-active-facts.js";
import {
  createSessionTranscriptFtsInserter,
  deleteSessionTranscriptFtsRowsInTransaction,
} from "./session-transcript-fts.js";
import {
  createPostgresProjectionFlusher,
  type TranscriptWindowPostimage,
  type TranscriptWindowUpdate,
} from "./session-transcript-index-postgres.js";
import { readTranscriptNavigation } from "./session-transcript-navigation.js";
import {
  extractTranscriptIndexEntry,
  prepareSessionTranscriptProjectionAppend,
  type SessionTranscriptProjectionState,
  type TranscriptIndexAppend,
  type TranscriptIndexEntry,
} from "./session-transcript-projection-append.js";
import {
  visitSessionTranscriptProjection,
  type PreparedSessionTranscriptProjection,
} from "./session-transcript-projection-rebuild.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { transcriptEventJsonSql } from "./transcript-payload-read.js";
import {
  TRANSCRIPT_INSERT_BATCH_SIZE,
  transcriptEventNavigationSql,
} from "./transcript-payload.js";
import {
  isCanonicalSessionTranscriptEntry,
  isSessionTranscriptSideAppendEntry,
  parseSessionTranscriptTreeEntry,
} from "./transcript-tree.js";
import { isolateTranscriptRows } from "./transcript-v2-ranges.js";
import { isTranscriptV2 } from "./transcript-v2-read.js";
import { getTranscriptKysely } from "./transcript-v2-reads.js";
type TranscriptIndexDatabase = Pick<
  OpenClawAgentKyselyDatabase,
  | "session_windows"
  | "transcript_event_identities"
  | "session_transcript_active_events"
  | "session_transcript_cold_archives"
  | "session_transcript_fts_rows"
  | "session_transcript_index_state"
  | "transcript_events"
>;

export type { SessionTranscriptProjectionState } from "./session-transcript-projection-append.js";

type SessionTranscriptIndexProjectionRow =
  PreparedSessionTranscriptProjection["activeRows"][number] & {
    ftsEntry?: TranscriptIndexEntry;
  };

export type SessionTranscriptIndexProjection = {
  activeMessageCount: number;
  activeRows: SessionTranscriptIndexProjectionRow[];
  indexedSeq: number;
  leafEventId: string | null;
};

export const SYNC_REBUILD_MAX_ROWS = 4_000;
export const SYNC_REBUILD_MAX_BYTES = 4 * 1024 * 1024;
const REBUILD_FTS_BATCH_MAX_BYTES = 256 * 1024;
const OPENING_SCAN_ROWS = 64;

function getIndexKysely(db: EngineConnection) {
  return getTranscriptKysely<TranscriptIndexDatabase>(db);
}

export function shouldRebuildSessionTranscriptIndexSynchronously(
  db: EngineConnection,
  sessionId: string,
  events: readonly unknown[] = [],
): boolean {
  if (events.length > SYNC_REBUILD_MAX_ROWS) {
    return false;
  }
  const kysely = getIndexKysely(db);
  const stored = executeSqliteQueryTakeFirstSync(
    db,
    kysely
      .selectFrom(
        kysely
          .selectFrom("transcript_events")
          .select(transcriptEventReadBytesSql().as("event_bytes"))
          .where("session_id", "=", sessionId)
          .limit(SYNC_REBUILD_MAX_ROWS - events.length + 1)
          .as("stored"),
      )
      .select((eb) => [
        eb.fn.countAll<number>().as("event_count"),
        eb.cast<number | null>(eb.fn.sum("stored.event_bytes"), "bigint").as("event_bytes"),
      ]),
  );
  if ((stored?.event_count ?? 0) + events.length > SYNC_REBUILD_MAX_ROWS) {
    return false;
  }
  let bytes = stored?.event_bytes ?? 0;
  if (bytes > SYNC_REBUILD_MAX_BYTES) {
    return false;
  }
  for (const event of events) {
    bytes += Buffer.byteLength(JSON.stringify(event), "utf8");
    if (bytes > SYNC_REBUILD_MAX_BYTES) {
      return false;
    }
  }
  return true;
}

export function selectSessionTranscriptProjectionState(
  db: EngineConnection,
  sessionId: string | Expression<string>,
) {
  return getIndexKysely(db)
    .selectFrom("session_transcript_index_state")
    .select([
      "active_event_count",
      "active_message_count",
      "indexed_seq",
      "leaf_event_id",
      "needs_rebuild",
    ])
    .select((eb) =>
      eb
        .exists(
          eb
            .selectFrom("session_transcript_active_events")
            .select("session_id")
            .where("session_id", "=", sessionId)
            .where("context_eligible", "is", null)
            .limit(1),
        )
        .as("has_unclassified"),
    )
    .where("session_id", "=", sessionId);
}

function readSessionTranscriptProjectionState(
  db: EngineConnection,
  sessionId: string,
): (SessionTranscriptProjectionState & { hasUnclassifiedEvents: boolean }) | undefined {
  const actor = readSessionActorTransactionState({ db }, { sessionId });
  if (actor) {
    return actor.transcript.projection && { ...actor.transcript.projection };
  }
  const row = executeSqliteQueryTakeFirstSync(
    db,
    selectSessionTranscriptProjectionState(db, sessionId),
  );
  if (!row) {
    return undefined;
  }
  return {
    activeEventCount: row.active_event_count,
    activeMessageCount: row.active_message_count,
    indexedSeq: row.indexed_seq,
    leafEventId: row.leaf_event_id,
    needsRebuild: row.needs_rebuild !== 0,
    hasUnclassifiedEvents: Boolean(row.has_unclassified),
  };
}

function hasInvalidProjectionPositions(
  db: EngineConnection,
  sessionId: string | Expression<string>,
  eventCount: Expression<number | null>,
  messageCount: Expression<number | null>,
) {
  const kysely = getIndexKysely(db);
  const eb = expressionBuilder<TranscriptIndexDatabase>();
  const active = kysely
    .selectFrom("session_transcript_active_events")
    .select("session_id")
    .where("session_id", "=", sessionId);
  return eb.and([
    eb.not(
      eb.exists(
        kysely
          .selectFrom("session_transcript_cold_archives")
          .select("session_id")
          .where("session_id", "=", sessionId),
      ),
    ),
    eb.or([
      eb.exists(active.where("active_position", ">=", eventCount)),
      eb.exists(active.where("message_position", ">=", messageCount)),
      eb(active.clearSelect().select(eb.fn.countAll<number>().as("row_count")), "<", eventCount),
    ]),
  ]);
}

export function selectSessionTranscriptIndexStatus(
  db: EngineConnection,
  sessionId: string | Expression<string>,
  options: { checkPositions?: boolean } = {},
) {
  const kysely = getIndexKysely(db);
  const postgres = isPostgresSqlConnection(db);
  const distinct = postgres ? "is distinct from" : "is not";
  return kysely
    .selectFrom(
      kysely
        .selectFrom("transcript_events")
        .select("seq")
        .where("session_id", "=", sessionId)
        .orderBy("seq", "desc")
        .limit(1)
        .as("latest"),
    )
    .leftJoin(selectSessionTranscriptProjectionState(db, sessionId).as("state"), (join) =>
      join.onTrue(),
    )
    .select("latest.seq as latestSeq")
    .select((eb) =>
      eb
        .or([
          eb("state.needs_rebuild", distinct, 0),
          eb("state.indexed_seq", distinct, eb.ref("latest.seq")),
          eb("state.has_unclassified", "=", postgres ? sql.lit(true) : 1),
          ...(options.checkPositions
            ? [
                hasInvalidProjectionPositions(
                  db,
                  sessionId,
                  eb.ref("state.active_event_count"),
                  eb.ref("state.active_message_count"),
                ),
              ]
            : []),
        ])
        .as("needs_reconcile"),
    );
}

function readSessionTranscriptIndexStatus(db: EngineConnection, sessionId: string) {
  const row = executeSqliteQueryTakeFirstSync(
    db,
    selectSessionTranscriptIndexStatus(db, sessionId),
  );
  return row ? { needsReconcile: Boolean(row.needs_reconcile) } : undefined;
}

export function sessionTranscriptIndexNeedsReconcile(
  db: EngineConnection,
  sessionId: string,
): boolean {
  return readSessionTranscriptIndexStatus(db, sessionId)?.needsReconcile ?? false;
}

function createWatermarkWriter(db: EngineConnection, sessionId: string, updateExisting = false) {
  const write = prepareSqliteQuerySync<SessionTranscriptProjectionState & { updatedAt: number }>(
    db,
    (parameter) => {
      const kysely = getIndexKysely(db);
      const values = {
        active_event_count: parameter((row) => row.activeEventCount),
        active_message_count: parameter((row) => row.activeMessageCount),
        indexed_seq: parameter((row) => row.indexedSeq),
        leaf_event_id: parameter((row) => row.leafEventId),
        needs_rebuild: parameter((row) => (row.needsRebuild ? 1 : 0)),
        updated_at: parameter((row) => row.updatedAt),
      };
      return updateExisting
        ? kysely
            .updateTable("session_transcript_index_state")
            .set(values)
            .where("session_id", "=", sessionId)
        : kysely
            .insertInto("session_transcript_index_state")
            .values({ session_id: sessionId, ...values })
            .onConflict((conflict) => conflict.column("session_id").doUpdateSet(values));
    },
  );
  return (row: SessionTranscriptProjectionState & { updatedAt: number }) =>
    withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => write(row));
}

function createActiveEventInserter(db: EngineConnection, sessionId: string) {
  type ActiveRow = PreparedSessionTranscriptProjection["activeRows"][number];
  const prepare = (count: number) =>
    prepareSqliteQuerySync<readonly ActiveRow[]>(db, (parameter) =>
      getIndexKysely(db)
        .insertInto("session_transcript_active_events")
        .values(
          Array.from({ length: count }, (_, index) => ({
            session_id: sessionId,
            active_position: parameter((rows) => rows[index]!.activePosition),
            context_eligible: parameter((rows) => rows[index]!.contextEligible),
            event_seq: parameter((rows) => rows[index]!.eventSeq),
            message_position: parameter((rows) => rows[index]!.messagePosition),
          })),
        ),
    );
  const inserts = new Map<number, ReturnType<typeof prepare>>();
  const insertFacts = createSessionTranscriptActiveFactsInserter(db, sessionId);
  return (rows: readonly ActiveRow[]) => {
    for (let offset = 0; offset < rows.length; offset += TRANSCRIPT_INSERT_BATCH_SIZE) {
      const chunk = rows.slice(offset, offset + TRANSCRIPT_INSERT_BATCH_SIZE);
      const write = inserts.get(chunk.length) ?? prepare(chunk.length);
      if (!inserts.has(chunk.length)) {
        inserts.set(chunk.length, write);
      }
      withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () => {
        write(chunk);
        insertFacts(chunk);
      });
    }
  };
}

function deleteActiveEventRows(db: EngineConnection, sessionId: string, fromPosition = 0): void {
  withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () =>
    executeSqliteQuerySync(
      db,
      getIndexKysely(db)
        .deleteFrom("session_transcript_active_events")
        .where("session_id", "=", sessionId)
        .where("active_position", ">=", fromPosition),
    ),
  );
}

export type TranscriptPathSelection = { selected?: boolean };

export function isUnreadableTranscriptError(error: unknown): boolean {
  return (
    error instanceof SyntaxError ||
    (error instanceof Error && error.name === "SessionTranscriptCorruptionError")
  );
}

function entrySelectsPath(entry: unknown): boolean {
  return (
    isCanonicalSessionTranscriptEntry(entry) &&
    parseSessionTranscriptTreeEntry(entry)?.leafId !== undefined
  );
}

function indexHasSelectedPath(db: EngineConnection, sessionId: string): boolean {
  const readEvent = (seq: number) =>
    readTranscriptEventAtSeqInTransaction({ db }, sessionId, seq)?.event;
  try {
    const opening = readEvent(0);
    const first = isRecord(opening) && opening.type === "session" ? readEvent(1) : opening;
    if (entrySelectsPath(first)) {
      return true;
    }
    for (const row of executeSqliteQuerySync(
      db,
      getIndexKysely(db)
        .selectFrom("session_transcript_active_events as active")
        .innerJoin("transcript_events as event", (join) =>
          join
            .onRef("event.session_id", "=", "active.session_id")
            .onRef("event.seq", "=", "active.event_seq"),
        )
        .select("active.message_position")
        .select(transcriptEventNavigationSql(db, "event").as("navigation_json"))
        .where("active.session_id", "=", sessionId)
        .orderBy("active.active_position")
        .limit(OPENING_SCAN_ROWS),
    ).rows) {
      if (entrySelectsPath(readTranscriptNavigation(row.navigation_json))) {
        return true;
      }
      if (row.message_position !== null) {
        return false;
      }
    }
    return false;
  } catch (error) {
    if (isUnreadableTranscriptError(error)) {
      return false;
    }
    throw error;
  }
}

function prepareSideEntryAppend(
  cursor: SessionTranscriptProjectionState,
  params: TranscriptIndexAppend,
): ReturnType<typeof prepareSessionTranscriptProjectionAppend> {
  return params.seq === cursor.indexedSeq + 1 && cursor.leafEventId !== null && params.eventId
    ? { cursor: { ...cursor, indexedSeq: params.seq, leafEventId: params.eventId } }
    : undefined;
}

export function createTranscriptIndexAppenderInTransaction(
  db: EngineConnection,
  sessionId: string,
  prepared?: { state: ReturnType<typeof readSessionTranscriptProjectionState> },
  pathSelection: TranscriptPathSelection = {},
): {
  append: (params: TranscriptIndexAppend) => boolean;
  repoint: (
    apply: (
      state: Readonly<SessionTranscriptProjectionState>,
    ) => SessionTranscriptProjectionState | undefined,
    options: { requireSelectedPath: boolean },
  ) => boolean;
  flushRows: () => void;
  flush: (windowUpdate?: TranscriptWindowUpdate) => TranscriptWindowPostimage | undefined;
  readPostimage: () =>
    | { state: Readonly<SessionTranscriptProjectionState>; flushed: boolean; forward: boolean }
    | undefined;
} {
  const actor = readSessionActorTransactionState({ db }, { sessionId });
  const initial = prepared ? prepared.state : readSessionTranscriptProjectionState(db, sessionId);
  let watermark: SessionTranscriptProjectionState | undefined = initial;
  const hasUnclassifiedEvents = initial?.hasUnclassifiedEvents ?? false;
  let insertActiveEvent: ReturnType<typeof createActiveEventInserter> | undefined;
  let insertFts: ReturnType<typeof createSessionTranscriptFtsInserter> | undefined;
  let updateWatermark: ReturnType<typeof createWatermarkWriter> | undefined;
  let persisted = initial !== undefined;
  let pendingUpdatedAt: number | undefined;
  let forward = true;
  const hasSelectedPath = () => (pathSelection.selected ??= indexHasSelectedPath(db, sessionId));
  const pendingActiveRows: PreparedSessionTranscriptProjection["activeRows"] = [];
  const pendingFtsRows: TranscriptIndexEntry[] = [];
  const flushPostgres = isPostgresSqlConnection(db)
    ? createPostgresProjectionFlusher(db, sessionId)
    : undefined;
  const flushRows = () => {
    if (flushPostgres) {
      flushPostgres({ activeRows: pendingActiveRows, ftsRows: pendingFtsRows }, persisted);
      pendingActiveRows.length = 0;
      pendingFtsRows.length = 0;
      return;
    }
    if (pendingActiveRows.length > 0) {
      insertActiveEvent ??= createActiveEventInserter(db, sessionId);
      insertActiveEvent(pendingActiveRows);
      pendingActiveRows.length = 0;
    }
    if (pendingFtsRows.length > 0) {
      insertFts ??= createSessionTranscriptFtsInserter(db, sessionId);
      insertFts(pendingFtsRows);
      pendingFtsRows.length = 0;
    }
  };
  const markDirty = (current: SessionTranscriptProjectionState) => {
    watermark = { ...current, needsRebuild: true };
    pendingUpdatedAt = Date.now();
    if (actor) {
      actor.transcript.contextStats = undefined;
      actor.transcript.projection = {
        ...watermark,
        hasUnclassifiedEvents,
      };
    }
  };
  const appendEvent = (params: TranscriptIndexAppend) => {
    if ((!watermark && params.seq !== 0) || watermark?.needsRebuild) {
      return true;
    }
    const isSideEntry = isSessionTranscriptSideAppendEntry(params.event);
    if (watermark && hasUnclassifiedEvents) {
      markDirty(watermark);
      return true;
    }
    const append =
      watermark && isSideEntry && hasSelectedPath()
        ? prepareSideEntryAppend(watermark, params)
        : prepareSessionTranscriptProjectionAppend({
            ...params,
            cursor: watermark ?? {
              activeEventCount: 0,
              activeMessageCount: 0,
              indexedSeq: -1,
              leafEventId: null,
            },
          });
    if (!append) {
      if (watermark) {
        markDirty(watermark);
      }
      return true;
    }
    if (append.ftsRow) {
      pendingFtsRows.push(append.ftsRow);
    }
    if (append.activeRow) {
      pendingActiveRows.push(append.activeRow);
      if (actor) {
        actor.transcript.active = writableSessionActorMap(actor.transcript.active);
      }
      actor?.transcript.active.set(params.seq, {
        session_id: sessionId,
        active_position: append.activeRow.activePosition,
        context_eligible: append.activeRow.contextEligible,
        event_seq: append.activeRow.eventSeq,
        message_position: append.activeRow.messagePosition,
      });
    }
    forward &&= !isSideEntry;
    const nextWatermark = {
      ...append.cursor,
      needsRebuild: false,
      updatedAt: params.createdAt,
    };
    watermark = nextWatermark;
    pendingUpdatedAt = params.createdAt;
    if (actor) {
      actor.transcript.projection = { ...nextWatermark, hasUnclassifiedEvents: false };
    }
    return false;
  };
  return {
    append: appendEvent,
    repoint(apply, { requireSelectedPath }) {
      if (
        !watermark ||
        watermark.needsRebuild ||
        hasUnclassifiedEvents ||
        pendingUpdatedAt !== undefined ||
        (requireSelectedPath && !hasSelectedPath())
      ) {
        return false;
      }
      const next = apply(watermark);
      if (!next) {
        return false;
      }
      watermark = next;
      forward = false;
      if (actor) {
        actor.transcript.projection = { ...next, hasUnclassifiedEvents: false };
      }
      return true;
    },
    flushRows,
    flush(windowUpdate) {
      if (flushPostgres) {
        const next =
          pendingUpdatedAt !== undefined && watermark
            ? { ...watermark, updatedAt: pendingUpdatedAt }
            : undefined;
        const postimage = flushPostgres(
          { activeRows: pendingActiveRows, ftsRows: pendingFtsRows, watermark: next },
          persisted,
          windowUpdate,
        );
        pendingActiveRows.length = 0;
        pendingFtsRows.length = 0;
        if (next) {
          persisted = true;
          pendingUpdatedAt = undefined;
        }
        return postimage;
      }
      flushRows();
      if (pendingUpdatedAt === undefined || !watermark) {
        return undefined;
      }
      const write = persisted
        ? (updateWatermark ??= createWatermarkWriter(db, sessionId, true))
        : createWatermarkWriter(db, sessionId);
      write({ ...watermark, updatedAt: pendingUpdatedAt });
      persisted = true;
      pendingUpdatedAt = undefined;
      return undefined;
    },
    readPostimage() {
      if (!watermark || watermark.needsRebuild || hasUnclassifiedEvents) {
        return undefined;
      }
      return {
        state: watermark,
        flushed: persisted && pendingUpdatedAt === undefined && pendingActiveRows.length === 0,
        forward,
      };
    },
  };
}

export function markSessionTranscriptIndexDirtyInTransaction(
  db: EngineConnection,
  sessionId: string,
): SessionTranscriptProjectionState {
  const now = Date.now();
  const watermark = readSessionTranscriptProjectionState(db, sessionId);
  const dirty = {
    activeEventCount: watermark?.activeEventCount ?? 0,
    activeMessageCount: watermark?.activeMessageCount ?? 0,
    indexedSeq: watermark?.indexedSeq ?? -1,
    leafEventId: watermark?.leafEventId ?? null,
    needsRebuild: true,
  };
  createWatermarkWriter(db, sessionId)({ ...dirty, updatedAt: now });
  const actor = readSessionActorTransactionState({ db }, { sessionId });
  if (actor) {
    actor.transcript.contextStats = undefined;
    actor.transcript.projection = {
      ...dirty,
      hasUnclassifiedEvents: actor.transcript.projection?.hasUnclassifiedEvents ?? false,
    };
  }
  return dirty;
}

export function deleteSessionTranscriptIndexInTransaction(
  db: EngineConnection,
  sessionId: string,
): void {
  isolateTranscriptRows(db, sessionId, { firstSeq: 1, removed: "projection" });
  deleteSessionTranscriptFtsRowsInTransaction(db, sessionId);
  deleteActiveEventRows(db, sessionId);
  withSqliteDatabaseWriteScope(db, [sqliteSessionIdWriteScope(sessionId)], () =>
    executeSqliteQuerySync(
      db,
      getIndexKysely(db)
        .deleteFrom("session_transcript_index_state")
        .where("session_id", "=", sessionId),
    ),
  );
}

export function replaceSessionTranscriptIndexSuffixInTransaction(
  db: EngineConnection,
  sessionId: string,
  params: {
    unchangedBeforeSeq: number;
    previous?: SessionTranscriptIndexProjection;
    next: SessionTranscriptIndexProjection;
    removedMessageIds?: readonly string[];
    retainedActiveCount?: number;
  },
): SessionTranscriptProjectionState {
  const kysely = getIndexKysely(db);
  const incremental = params.retainedActiveCount !== undefined;
  let retainedCount: number;
  if (incremental) {
    retainedCount = params.retainedActiveCount!;
  } else {
    const previous = params.previous;
    if (!previous) {
      throw new Error(`Missing previous transcript projection: ${sessionId}`);
    }
    const sameRow = (
      current: SessionTranscriptIndexProjectionRow | undefined,
      expected: SessionTranscriptIndexProjectionRow | undefined,
    ): boolean =>
      current?.activePosition === expected?.activePosition &&
      current?.contextEligible === expected?.contextEligible &&
      current?.eventSeq === expected?.eventSeq &&
      current?.messagePosition === expected?.messagePosition;
    const previousPrefix = previous.activeRows.filter(
      (row) => row.eventSeq < params.unchangedBeforeSeq,
    );
    const prefixCount = params.next.activeRows.findIndex(
      (row) => row.eventSeq >= params.unchangedBeforeSeq,
    );
    retainedCount = prefixCount < 0 ? params.next.activeRows.length : prefixCount;
    if (
      retainedCount !== previousPrefix.length ||
      params.next.activeRows
        .slice(0, retainedCount)
        .some((row, index) => !sameRow(previousPrefix[index], row))
    ) {
      throw new Error(
        `Transcript projection prefix changed before suffix replacement: ${sessionId}`,
      );
    }
  }

  const removedMessageIds = incremental
    ? (params.removedMessageIds ?? [])
    : [
        ...new Set(
          params
            .previous!.activeRows.slice(retainedCount)
            .flatMap((row) => (row.ftsEntry ? [row.ftsEntry.messageId] : [])),
        ),
      ];
  const rowsToInsert = incremental
    ? params.next.activeRows
    : params.next.activeRows.slice(retainedCount);
  if (isTranscriptV2(db, sessionId)) {
    const removed = executeSqliteQueryTakeFirstSync(
      db,
      kysely
        .selectFrom("session_transcript_active_events")
        .select((eb) => eb.fn.min<number | null>("event_seq").as("first_seq"))
        .where("session_id", "=", sessionId)
        .where("active_position", ">=", retainedCount),
    );
    const firstSeq = Math.min(
      removed?.first_seq ?? Infinity,
      ...rowsToInsert.slice(0, 1).map((row) => row.eventSeq),
    );
    if (Number.isFinite(firstSeq)) {
      isolateTranscriptRows(db, sessionId, { firstSeq, removed: "projection" });
    }
  }
  if (removedMessageIds.length > 0) {
    deleteSessionTranscriptFtsRowsInTransaction(db, sessionId, { messageIds: removedMessageIds });
  }
  deleteActiveEventRows(db, sessionId, retainedCount);

  const insertActive = createActiveEventInserter(db, sessionId);
  const insertFts = createSessionTranscriptFtsInserter(db, sessionId);
  insertActive(rowsToInsert);
  insertFts(rowsToInsert.flatMap((row) => (row.ftsEntry ? [row.ftsEntry] : [])));
  const state = {
    activeEventCount: params.next.activeRows.length + (incremental ? retainedCount : 0),
    activeMessageCount: params.next.activeMessageCount,
    indexedSeq: params.next.indexedSeq,
    leafEventId: params.next.leafEventId,
    needsRebuild: false,
  };
  createWatermarkWriter(db, sessionId)({ ...state, updatedAt: Date.now() });
  return state;
}

export function replaceTranscriptSearchTextInTransaction(
  db: EngineConnection,
  sessionId: string,
  seqs: readonly number[],
): void {
  const entries = executeSqliteQuerySync(
    db,
    getIndexKysely(db)
      .selectFrom("transcript_events as event")
      .innerJoin("session_transcript_active_events as active", (join) =>
        join
          .onRef("active.session_id", "=", "event.session_id")
          .onRef("active.event_seq", "=", "event.seq"),
      )
      .innerJoin("transcript_event_identities as identity", (join) =>
        join
          .onRef("identity.session_id", "=", "event.session_id")
          .onRef("identity.seq", "=", "event.seq"),
      )
      .select([
        transcriptEventJsonSql(db, "event").as("event_json"),
        "event.created_at",
        "identity.event_id",
      ])
      .where("event.session_id", "=", sessionId)
      .where("event.seq", "in", sqliteNumberSet(seqs))
      .orderBy("event.seq"),
  ).rows;
  if (entries.length === 0) {
    return;
  }
  deleteSessionTranscriptFtsRowsInTransaction(db, sessionId, {
    messageIds: entries.map((row) => row.event_id),
  });
  createSessionTranscriptFtsInserter(
    db,
    sessionId,
  )(
    entries.flatMap((row) => {
      const entry = extractTranscriptIndexEntry(JSON.parse(row.event_json), row.created_at);
      return entry ? [entry] : [];
    }),
  );
}

function rebuildSessionTranscriptIndexInTransaction(db: EngineConnection, sessionId: string): void {
  isolateTranscriptRows(db, sessionId, { firstSeq: 1, removed: "projection" });
  deleteSessionTranscriptFtsRowsInTransaction(db, sessionId);
  deleteActiveEventRows(db, sessionId);
  const insertActive = createActiveEventInserter(db, sessionId);
  const pendingActiveRows: PreparedSessionTranscriptProjection["activeRows"] = [];
  const insertFts = createSessionTranscriptFtsInserter(db, sessionId);
  const pendingFtsRows: TranscriptIndexEntry[] = [];
  let pendingFtsBytes = 0;
  const projection = visitSessionTranscriptProjection(db, sessionId, {
    activeRow: (row) => {
      pendingActiveRows.push(row);
      if (pendingActiveRows.length === TRANSCRIPT_INSERT_BATCH_SIZE) {
        insertActive(pendingActiveRows);
        pendingActiveRows.length = 0;
      }
    },
    ftsRow: (row) => {
      const bytes = Buffer.byteLength(row.text);
      if (
        pendingFtsRows.length &&
        (pendingFtsRows.length === TRANSCRIPT_INSERT_BATCH_SIZE ||
          pendingFtsBytes + bytes > REBUILD_FTS_BATCH_MAX_BYTES)
      ) {
        insertFts(pendingFtsRows);
        pendingFtsRows.length = 0;
        pendingFtsBytes = 0;
      }
      pendingFtsRows.push(row);
      pendingFtsBytes += bytes;
    },
  });
  insertActive(pendingActiveRows);
  insertFts(pendingFtsRows);
  if (!projection) {
    return;
  }
  const writeWatermark = createWatermarkWriter(db, sessionId);
  writeWatermark({
    activeEventCount: projection.activeEventCount,
    activeMessageCount: projection.activeMessageCount,
    indexedSeq: projection.sourceIndexedSeq,
    leafEventId: projection.leafEventId,
    needsRebuild: false,
    updatedAt: Date.now(),
  });
}

export function reconcileSessionTranscriptIndexInTransaction(
  db: EngineConnection,
  sessionId: string,
): boolean {
  const indexStatus = readSessionTranscriptIndexStatus(db, sessionId);
  if (!indexStatus) {
    deleteSessionTranscriptIndexInTransaction(db, sessionId);
    return false;
  }
  if (!indexStatus.needsReconcile) {
    return false;
  }
  rebuildSessionTranscriptIndexInTransaction(db, sessionId);
  return true;
}

function selectSessionsNeedingTranscriptIndexReconcile(db: EngineConnection) {
  const kysely = getIndexKysely(db);
  return kysely
    .selectFrom("session_windows")
    .innerJoin("transcript_events as latest", (join) =>
      join
        .onRef("latest.session_id", "=", "session_windows.session_id")
        .on((eb) =>
          eb(
            "latest.seq",
            "=",
            eb
              .selectFrom("transcript_events as candidate")
              .select("candidate.seq")
              .whereRef("candidate.session_id", "=", "session_windows.session_id")
              .orderBy("candidate.seq", "desc")
              .limit(1),
          ),
        ),
    )
    .leftJoin("session_transcript_index_state as st", "st.session_id", "session_windows.session_id")
    .select("session_windows.session_id")
    .where((eb) => eb.not(matchesDeletedSessionStateKey(eb.ref("session_windows.session_key"))))
    .where((eb) =>
      eb.or([
        eb(eb.fn.coalesce("st.needs_rebuild", eb.val(1)), "!=", 0),
        eb("latest.seq", ">", eb.fn.coalesce("st.indexed_seq", eb.val(-1))),
        eb.and([
          eb.exists(
            eb
              .selectFrom("session_transcript_active_events as any_pending")
              .select("any_pending.session_id")
              .where("any_pending.context_eligible", "is", null)
              .limit(1),
          ),
          eb.exists(
            eb
              .selectFrom("session_transcript_active_events as pending")
              .select("pending.session_id")
              .whereRef("pending.session_id", "=", "session_windows.session_id")
              .where("pending.context_eligible", "is", null),
          ),
        ]),
        hasInvalidProjectionPositions(
          db,
          eb.ref("session_windows.session_id"),
          eb.ref("st.active_event_count"),
          eb.ref("st.active_message_count"),
        ),
      ]),
    )
    .orderBy("session_windows.session_id");
}

export function listSessionsNeedingTranscriptIndexReconcile(
  db: EngineConnection,
  limit?: number,
): string[] {
  const query = selectSessionsNeedingTranscriptIndexReconcile(db);
  const rows = executeSqliteQuerySync(db, limit === undefined ? query : query.limit(limit)).rows;
  return rows.flatMap((row) => (typeof row.session_id === "string" ? [row.session_id] : []));
}

const transcriptIndexTables = [
  "session_transcript_active_events",
  "session_transcript_fts_rows",
  "session_transcript_index_state",
] as const;

function selectOrphanedTranscriptOwners(
  db: EngineConnection,
  table: (typeof transcriptIndexTables)[number],
) {
  const kysely = getIndexKysely(db);
  return kysely
    .selectFrom(table)
    .select("session_id")
    .distinct()
    .except(kysely.selectFrom("transcript_events").select("session_id").distinct())
    .orderBy("session_id");
}

export function deleteOrphanedTranscriptIndexRowsInTransaction(db: EngineConnection): void {
  const kysely = getIndexKysely(db);
  for (const table of transcriptIndexTables) {
    withoutSqliteDatabaseWriteScope(db, () =>
      executeSqliteQuerySync(
        db,
        kysely
          .deleteFrom(table)
          .where("session_id", "in", selectOrphanedTranscriptOwners(db, table)),
      ),
    );
  }
}
