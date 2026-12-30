import { sql, type RawBuilder } from "kysely";
import { engineIndexHint } from "../../infra/database-engine/index-hint.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  prepareSqliteQuerySync,
  prepareSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { stageSqliteTransactionState } from "../../infra/sqlite-post-commit.js";
import { hasUncommittedSqliteWrites } from "../../infra/sqlite-schema-facts.js";
import type { TranscriptReadWindow } from "../../sessions/transcript-read-window.js";
import { readTranscriptDisplaySource } from "./session-accessor.sqlite-display-position.js";
import {
  isVisibleHistoryNonMessageEventSql,
  historyNavigationValidSql,
} from "./session-accessor.sqlite-history-interval.js";
import type {
  VisibleHistoryBoundary,
  VisibleHistoryProjection,
} from "./session-accessor.sqlite-history-projection.types.js";
import {
  getActiveTranscriptKysely,
  type CurrentTranscriptProjection,
  type SessionTranscriptMessageEvent,
} from "./session-accessor.sqlite-projection-read.js";
import {
  readUnindexedHistoryControls,
  resolveTranscriptBoundaryWindow,
  resolveVisibleMessagePositions,
} from "./session-accessor.sqlite-reset-window.js";
import { isVisibleHistoryNonMessageEvent } from "./session-history-visibility.js";
import { transcriptEventHeaderReadBytesSql } from "./session-transcript-read-bytes.js";
import { transcriptPredicateSql } from "./transcript-payload.js";
import { assertTranscriptNavigationValid } from "./transcript-predicate-fields.js";
import { createTranscriptQueryCache } from "./transcript-v2-reads.js";

type HistoryBoundaryQueryShape = "markers" | "branch" | "reset";

function resolveHistoryBoundaryQueryShape(
  projection: CurrentTranscriptProjection,
  boundaryActivePosition: number | undefined,
): HistoryBoundaryQueryShape {
  if (boundaryActivePosition !== undefined) {
    return "reset";
  }
  if (projection.state.activeEventCount >= projection.state.indexedSeq) {
    return "markers";
  }
  const db = getActiveTranscriptKysely(projection.database);
  const markerBudget = executeSqliteQueryTakeFirstSync(
    projection.database.db,
    db
      .selectFrom(
        db
          .selectFrom("transcript_event_identities")
          .select(["session_id", "event_type", "seq"])
          .modifyEnd(engineIndexHint(projection.database.db, "idx_agent_transcript_event_sequence"))
          .as("identity"),
      )
      .select("seq")
      .where("session_id", "=", projection.resolved.sessionId)
      .where("event_type", "in", ["compaction", "reset", "custom_message"])
      .limit(1)
      .offset(Math.max(0, projection.state.activeEventCount - 1)),
  );
  return markerBudget ? "branch" : "markers";
}

function selectVisibleHistoryBoundaries(
  database: CurrentTranscriptProjection["database"],
  sessionId: string | RawBuilder<string>,
  shape: HistoryBoundaryQueryShape,
  boundaryActivePosition: number | RawBuilder<number> | undefined,
) {
  const db = getActiveTranscriptKysely(database);
  const identity = db
    .selectFrom("transcript_event_identities")
    .select(["session_id", "event_id", "seq", "event_type"])
    .modifyEnd(
      engineIndexHint(
        database.db,
        shape === "markers"
          ? "idx_agent_transcript_event_sequence"
          : "idx_agent_transcript_event_identity_sequence",
      ),
    )
    .as("identity");
  const query =
    shape === "markers"
      ? db.selectFrom(identity).crossJoin("session_transcript_active_events as active")
      : db.selectFrom("session_transcript_active_events as active").crossJoin(identity);
  return query
    .crossJoin("transcript_events as event")
    .whereRef("identity.session_id", "=", "active.session_id")
    .whereRef("identity.seq", "=", "active.event_seq")
    .whereRef("event.session_id", "=", "active.session_id")
    .whereRef("event.seq", "=", "active.event_seq")
    .where("active.session_id", "=", sessionId)
    .where((eb) => {
      const type = eb.ref("identity.event_type");
      const visible = isVisibleHistoryNonMessageEventSql(
        type,
        transcriptPredicateSql(database.db, "navigation_display", "event"),
        transcriptPredicateSql(database.db, "navigation_custom_type", "event"),
        transcriptPredicateSql(database.db, "navigation_valid", "event"),
      );
      if (boundaryActivePosition === undefined) {
        return visible;
      }
      const inWindow = eb("active.active_position", ">=", boundaryActivePosition);
      return eb.and([inWindow, visible]);
    });
}

type HistoryCountParameters = { sessionId: string; boundaryActivePosition: number };

const historyCountReaders = createTranscriptQueryCache(
  () =>
    new Map<
      HistoryBoundaryQueryShape,
      (
        params: HistoryCountParameters,
      ) => { event_count: number; navigation_valid: number | null } | undefined
    >(),
);

function getHistoryCountReader(
  database: CurrentTranscriptProjection["database"],
  shape: HistoryBoundaryQueryShape,
) {
  const readers = historyCountReaders(database.db);
  let read = readers.get(shape);
  if (!read) {
    read = prepareSqliteQueryTakeFirstSync<
      HistoryCountParameters,
      { event_count: number; navigation_valid: number | null }
    >(database.db, (parameter) =>
      selectVisibleHistoryBoundaries(
        database,
        parameter((params) => params.sessionId),
        shape,
        shape === "reset" ? parameter((params) => params.boundaryActivePosition) : undefined,
      ).select((eb) => [
        eb.fn.countAll<number>().as("event_count"),
        eb.fn.min(historyNavigationValidSql(database.db)).as("navigation_valid"),
      ]),
    );
    readers.set(shape, read);
  }
  return read;
}

export function resolveVisibleHistoryEventCount(projection: CurrentTranscriptProjection): number {
  if (projection.state.activeEventCount === projection.state.activeMessageCount) {
    return projection.state.activeMessageCount;
  }
  const visibleMessages = resolveVisibleMessagePositions(projection);
  const shape = resolveHistoryBoundaryQueryShape(
    projection,
    visibleMessages.boundaryActivePosition,
  );
  const readCount = getHistoryCountReader(projection.database, shape);
  const count = readCount({
    sessionId: projection.resolved.sessionId,
    boundaryActivePosition: visibleMessages.boundaryActivePosition ?? 0,
  });
  assertTranscriptNavigationValid(count?.navigation_valid ?? undefined);
  const unindexed = readUnindexedHistoryControls(projection).filter(
    (row) =>
      isVisibleHistoryNonMessageEvent(row.event) &&
      row.active_position >= (visibleMessages.boundaryActivePosition ?? 0),
  );
  return visibleMessages.total + (count?.event_count ?? 0) + unindexed.length;
}

type HistorySequenceParameters = HistoryCountParameters & { beforeActivePosition: number };

const historySequenceReaders = createTranscriptQueryCache(
  () =>
    new Map<
      HistoryBoundaryQueryShape,
      (
        params: HistorySequenceParameters,
      ) => { event_count: number; navigation_valid: number | null } | undefined
    >(),
);

function getHistorySequenceReader(
  database: CurrentTranscriptProjection["database"],
  shape: HistoryBoundaryQueryShape,
) {
  const readers = historySequenceReaders(database.db);
  let read = readers.get(shape);
  if (!read) {
    read = prepareSqliteQueryTakeFirstSync<
      HistorySequenceParameters,
      { event_count: number; navigation_valid: number | null }
    >(database.db, (parameter) =>
      selectVisibleHistoryBoundaries(
        database,
        parameter((params) => params.sessionId),
        shape,
        shape === "reset" ? parameter((params) => params.boundaryActivePosition) : undefined,
      )
        .where(
          "active.active_position",
          "<",
          parameter((params) => params.beforeActivePosition),
        )
        .select((eb) => [
          eb.fn.countAll<number>().as("event_count"),
          eb.fn.min(historyNavigationValidSql(database.db)).as("navigation_valid"),
        ]),
    );
    readers.set(shape, read);
  }
  return read;
}

type VisibleBoundaryCount = {
  generation: string | undefined;
  windowStart: number;
  firstActivePosition: number | null;
  throughActivePosition: number;
  headEventId: string | null;
  count: number;
};

const MAX_VISIBLE_BOUNDARY_COUNTS = 512;
const visibleBoundaryCounts = createTranscriptQueryCache(
  () => new Map<string, VisibleBoundaryCount>(),
);

export function carryVisibleBoundaryCountAcrossRewrite(
  db: CurrentTranscriptProjection["database"]["db"],
  sessionId: string,
  generations: { previous: string; next: string },
): void {
  const counts = visibleBoundaryCounts(db);
  const cached = counts.get(sessionId);
  if (cached?.generation !== generations.previous) {
    return;
  }
  const drop = () => {
    counts.delete(sessionId);
  };
  const carry = () => {
    counts.set(sessionId, { ...cached, generation: generations.next });
  };
  if (
    !stageSqliteTransactionState(db, {
      stage: carry,
      commit: () => {},
      rollback: drop,
      invalidate: drop,
    })
  ) {
    drop();
  }
}

type ActiveEdgeReader = (params: {
  sessionId: string;
  position: number;
}) => { first_position: number | null; head_event_id: string | null } | undefined;

const activeEdgeReaders = createTranscriptQueryCache((): { read?: ActiveEdgeReader } => ({}));

function readActiveEdges(
  database: CurrentTranscriptProjection["database"],
  sessionId: string,
  position: number,
) {
  const holder = activeEdgeReaders(database.db);
  holder.read ??= prepareSqliteQueryTakeFirstSync<
    { sessionId: string; position: number },
    { first_position: number | null; head_event_id: string | null }
  >(database.db, (parameter) => {
    const db = getActiveTranscriptKysely(database);
    return db.selectNoFrom([
      db
        .selectFrom("session_transcript_active_events")
        .select((eb) => eb.fn.min("active_position").as("first_position"))
        .where(
          "session_id",
          "=",
          parameter((params) => params.sessionId),
        )
        .as("first_position"),
      db
        .selectFrom("session_transcript_active_events as active")
        .innerJoin("transcript_event_identities as identity", (join) =>
          join
            .onRef("identity.session_id", "=", "active.session_id")
            .onRef("identity.seq", "=", "active.event_seq"),
        )
        .select("identity.event_id")
        .where(
          "active.session_id",
          "=",
          parameter((params) => params.sessionId),
        )
        .where(
          "active.active_position",
          "=",
          parameter((params) => params.position),
        )
        .as("head_event_id"),
    ]);
  });
  const row = holder.read({ sessionId, position });
  return {
    firstActivePosition: row?.first_position ?? null,
    headEventId: row?.head_event_id ?? null,
  };
}

function countVisibleBoundaries(
  projection: CurrentTranscriptProjection,
  shape: HistoryBoundaryQueryShape,
  from: number,
  beforeActivePosition: number,
): number {
  const count = getHistorySequenceReader(
    projection.database,
    shape,
  )({
    sessionId: projection.resolved.sessionId,
    boundaryActivePosition: from,
    beforeActivePosition,
  });
  assertTranscriptNavigationValid(count?.navigation_valid ?? undefined);
  return count?.event_count ?? 0;
}

/**
 * Indexed visible boundaries in `[windowStart, activePosition]` for the writer's committed tail
 * entry. The writer keeps the count it last returned per session and extends it over the active
 * rows appended since. The entry is reused only while generation, reset window, first active row
 * and the event at its covered head all match; the path to a head event is unique, so an
 * unchanged head means an unchanged prefix. A count taken inside a write transaction is installed
 * only when that transaction commits. A rewrite that keeps every event's visibility carries the
 * entry to its new generation. Any mismatch recounts from the window start once.
 */
function resolveVisibleBoundaryCountThrough(
  projection: CurrentTranscriptProjection,
  windowStart: number,
  boundaryActivePosition: number | undefined,
  activePosition: number,
  entryId: string,
): number {
  const counts = visibleBoundaryCounts(projection.database.db);
  const sessionId = projection.resolved.sessionId;
  const cached = counts.get(sessionId);
  let count: number | undefined;
  let firstActivePosition: number | null | undefined;
  if (
    cached &&
    cached.generation === projection.generation &&
    cached.windowStart === windowStart &&
    cached.throughActivePosition <= activePosition + 1
  ) {
    const edges = readActiveEdges(projection.database, sessionId, cached.throughActivePosition - 1);
    if (
      edges.firstActivePosition === cached.firstActivePosition &&
      edges.headEventId === cached.headEventId
    ) {
      firstActivePosition = edges.firstActivePosition;
      count =
        cached.throughActivePosition >= activePosition
          ? cached.count
          : cached.count +
            countVisibleBoundaries(
              projection,
              "reset",
              cached.throughActivePosition,
              activePosition,
            );
    }
  }
  if (count === undefined) {
    count = countVisibleBoundaries(
      projection,
      resolveHistoryBoundaryQueryShape(projection, boundaryActivePosition),
      windowStart,
      activePosition + 1,
    );
  }
  firstActivePosition ??= readActiveEdges(
    projection.database,
    sessionId,
    activePosition,
  ).firstActivePosition;
  const entry: VisibleBoundaryCount = {
    generation: projection.generation,
    windowStart,
    firstActivePosition,
    throughActivePosition: activePosition + 1,
    headEventId: entryId,
    count,
  };
  const install = () => {
    counts.delete(sessionId);
    counts.set(sessionId, entry);
    pruneMapToMaxSize(counts, MAX_VISIBLE_BOUNDARY_COUNTS);
  };
  const drop = () => {
    counts.delete(sessionId);
  };
  if (!hasUncommittedSqliteWrites(projection.database.db)) {
    install();
  } else if (
    !stageSqliteTransactionState(projection.database.db, {
      commit: install,
      rollback: drop,
      invalidate: drop,
    })
  ) {
    drop();
  }
  return count;
}

/**
 * Display seq of the writer's committed tail message, equal to `resolveHistoryMessageSequence`
 * over the full projection: its logical message position plus the visible boundaries before it.
 */
export function resolveVisibleHistoryMessageSequenceAt(
  projection: CurrentTranscriptProjection,
  entry: { rawSeq: number; entryId: string; messagePosition: number },
): number | undefined {
  if (projection.state.activeEventCount === projection.state.activeMessageCount) {
    return entry.messagePosition + 1;
  }
  const visible = resolveVisibleMessagePositions(projection);
  const logicalPosition = resolveLogicalMessagePosition(visible, entry.messagePosition);
  if (logicalPosition === undefined) {
    return undefined;
  }
  const activePosition = readActiveTranscriptCoordinate(projection, {
    eventSeq: entry.rawSeq,
  })?.active_position;
  if (activePosition === undefined) {
    return undefined;
  }
  const windowStart = visible.boundaryActivePosition ?? 0;
  const boundaries =
    activePosition < windowStart
      ? 0
      : resolveVisibleBoundaryCountThrough(
          projection,
          windowStart,
          visible.boundaryActivePosition,
          activePosition,
          entry.entryId,
        );
  const unindexed = readUnindexedHistoryControls(projection).filter(
    (row) =>
      isVisibleHistoryNonMessageEvent(row.event) &&
      row.active_position >= windowStart &&
      row.active_position < activePosition,
  );
  return logicalPosition + 1 + boundaries + unindexed.length;
}

export function resolveVisibleHistoryProjection(
  projection: CurrentTranscriptProjection,
): VisibleHistoryProjection {
  return (
    projection.resolveVisibleHistory?.(projection) ?? buildVisibleHistoryProjection(projection)
  );
}

export function buildVisibleHistoryProjection(
  projection: CurrentTranscriptProjection,
): VisibleHistoryProjection {
  const displaySource = readTranscriptDisplaySource(projection);
  if (projection.state.activeEventCount === projection.state.activeMessageCount) {
    return {
      boundaries: [],
      boundariesById: new Map(),
      boundariesBySeq: new Map(),
      displaySource,
      latestResetRawSeq: null,
      total: projection.state.activeMessageCount,
    };
  }
  const visibleMessages = resolveVisibleMessagePositions(projection);
  const latestResetRawSeq = resolveTranscriptBoundaryWindow(projection)?.boundarySeq ?? null;
  const db = getActiveTranscriptKysely(projection.database);
  const rows = executeSqliteQuerySync(
    projection.database.db,
    selectVisibleHistoryBoundaries(
      projection.database,
      projection.resolved.sessionId,
      resolveHistoryBoundaryQueryShape(projection, visibleMessages.boundaryActivePosition),
      visibleMessages.boundaryActivePosition,
    )
      .leftJoin("session_transcript_active_events as following", (join) =>
        join
          .onRef("following.session_id", "=", "active.session_id")
          .on((eb) => eb("following.active_position", "=", eb("active.active_position", "+", 1))),
      )
      .select([
        "active.active_position",
        "following.message_position as following_message_position",
        "identity.event_id",
        "identity.seq",
        historyNavigationValidSql(projection.database.db).as("navigation_valid"),
        /* kysely-allow-raw: history byte caps include each event's JSONL newline. */
        sql<number>`${transcriptEventHeaderReadBytesSql("event")} + 1`.as("serialized_bytes"),
      ])
      .orderBy("active.active_position", "asc"),
  ).rows;
  for (const row of rows) {
    assertTranscriptNavigationValid(row.navigation_valid);
  }
  for (const control of readUnindexedHistoryControls(projection)) {
    if (
      !isVisibleHistoryNonMessageEvent(control.event) ||
      control.active_position < (visibleMessages.boundaryActivePosition ?? 0)
    ) {
      continue;
    }
    rows.push({
      active_position: control.active_position,
      following_message_position: control.following_message_position,
      event_id: typeof control.event.id === "string" ? control.event.id.trim() : "",
      seq: control.event_seq,
      serialized_bytes: control.serialized_bytes,
      navigation_valid: 1,
    });
  }
  if (projection.hasUnindexedPrefix) {
    rows.sort((left, right) => left.active_position - right.active_position);
  }
  const readNextMessage = prepareSqliteQuerySync<
    number,
    { active_position: number; message_position: number | null }
  >(projection.database.db, (parameter) =>
    db
      .selectFrom("session_transcript_active_events")
      .select(["active_position", "message_position"])
      .where("session_id", "=", projection.resolved.sessionId)
      .where(
        "active_position",
        ">",
        parameter((position) => position),
      )
      .where("message_position", "is not", null)
      .orderBy("active_position", "asc")
      .limit(1),
  );
  let nextMessage: { active_position: number; message_position: number | null } | undefined;
  let searched = false;
  const boundaries = rows.map((row, index): VisibleHistoryBoundary => {
    let nextMessagePosition = row.following_message_position;
    if (nextMessagePosition === null) {
      if (!searched || (nextMessage && nextMessage.active_position < row.active_position)) {
        nextMessage = readNextMessage(row.active_position).rows[0];
        searched = true;
      }
      nextMessagePosition = nextMessage?.message_position ?? projection.state.activeMessageCount;
    }
    const messagePosition =
      visibleMessages.kept.length + Math.max(0, nextMessagePosition - visibleMessages.postStart);
    return {
      displayPosition: messagePosition + index,
      eventId: row.event_id,
      eventSeq: row.seq,
      messagePosition,
      serializedBytes: row.serialized_bytes,
    };
  });
  return {
    boundaries,
    boundariesById: new Map(boundaries.map((boundary) => [boundary.eventId, boundary])),
    boundariesBySeq: new Map(boundaries.map((boundary) => [boundary.eventSeq, boundary])),
    displaySource,
    latestResetRawSeq,
    total: visibleMessages.total + boundaries.length,
  };
}

export function resolveVisibleHistoryRange(
  history: VisibleHistoryProjection,
  start: number,
  endExclusive: number,
) {
  const boundedStart = Math.min(Math.max(0, start), history.total);
  const boundedEnd = Math.min(Math.max(boundedStart, endExclusive), history.total);
  let boundariesBefore = 0;
  let end = history.boundaries.length;
  while (boundariesBefore < end) {
    const middle = Math.floor((boundariesBefore + end) / 2);
    if (history.boundaries[middle]!.displayPosition < boundedStart) {
      boundariesBefore = middle + 1;
    } else {
      end = middle;
    }
  }
  const boundaries = new Map<number, VisibleHistoryBoundary>();
  for (let index = boundariesBefore; index < history.boundaries.length; index += 1) {
    const boundary = history.boundaries[index]!;
    if (!(boundary.displayPosition < boundedEnd)) {
      break;
    }
    boundaries.set(boundary.displayPosition, boundary);
  }
  const messageStart = boundedStart - boundariesBefore;
  const messageEnd = messageStart + boundedEnd - boundedStart - boundaries.size;
  return { boundedEnd, boundedStart, boundaries, messageEnd, messageStart };
}

export function resolveLogicalMessagePosition(
  visible: ReturnType<typeof resolveVisibleMessagePositions>,
  messagePosition: number,
): number | undefined {
  const logicalPosition =
    messagePosition >= visible.postStart
      ? visible.kept.length + messagePosition - visible.postStart
      : visible.kept.indexOf(messagePosition);
  return logicalPosition < 0 ? undefined : logicalPosition;
}

export function resolveHistoryMessageSequence(
  visible: ReturnType<typeof resolveVisibleMessagePositions>,
  history: VisibleHistoryProjection,
  messagePosition: number,
): number | undefined {
  const logicalPosition = resolveLogicalMessagePosition(visible, messagePosition);
  if (logicalPosition === undefined) {
    return undefined;
  }
  let precedingBoundaries = 0;
  let end = history.boundaries.length;
  while (precedingBoundaries < end) {
    const middle = Math.floor((precedingBoundaries + end) / 2);
    if (history.boundaries[middle]!.messagePosition <= logicalPosition) {
      precedingBoundaries = middle + 1;
    } else {
      end = middle;
    }
  }
  return logicalPosition + 1 + precedingBoundaries;
}

export function captureHistoryReadWindow(
  history: VisibleHistoryProjection,
  events: readonly SessionTranscriptMessageEvent[],
): TranscriptReadWindow {
  const anchor = events.at(-1);
  return {
    source: history.displaySource,
    latestResetRawSeq: history.latestResetRawSeq,
    ...(anchor ? { anchor: { rawSeq: anchor.eventSeq, seq: anchor.seq } } : {}),
  };
}

export function resolveHistoryReadWindowChange(
  projection: CurrentTranscriptProjection,
  history: VisibleHistoryProjection,
  expected: TranscriptReadWindow | undefined,
): { anchorSeq?: number } | undefined {
  if (!expected) {
    return undefined;
  }
  if (expected.source !== history.displaySource) {
    return {};
  }
  const anchor = expected.anchor;
  if (!anchor) {
    return expected.latestResetRawSeq === history.latestResetRawSeq ? undefined : {};
  }
  const row = readActiveTranscriptCoordinate(projection, { eventSeq: anchor.rawSeq });
  const position = row?.message_position;
  const boundary = position === null ? history.boundariesBySeq.get(anchor.rawSeq) : undefined;
  const seq =
    position === undefined
      ? undefined
      : position === null
        ? boundary && boundary.displayPosition + 1
        : resolveHistoryMessageSequence(
            resolveVisibleMessagePositions(projection),
            history,
            position,
          );
  return seq === anchor.seq && expected.latestResetRawSeq === history.latestResetRawSeq
    ? undefined
    : { anchorSeq: seq };
}

type ActiveTranscriptCoordinate = {
  event_seq: number;
  message_position: number | null;
  active_position: number;
};
type ActiveTranscriptCoordinateReader = (params: {
  sessionId: string;
  value: number;
}) => ActiveTranscriptCoordinate | undefined;
const activeCoordinateReaders = createTranscriptQueryCache(
  (): Partial<Record<"event_seq" | "active_position", ActiveTranscriptCoordinateReader>> => ({}),
);

export function readActiveTranscriptCoordinate(
  projection: CurrentTranscriptProjection,
  selection: { eventSeq: number } | { activePosition: number },
): ActiveTranscriptCoordinate | undefined {
  const [column, value] =
    "eventSeq" in selection
      ? (["event_seq", selection.eventSeq] as const)
      : (["active_position", selection.activePosition] as const);
  const holder = activeCoordinateReaders(projection.database.db);
  const read = (holder[column] ??= prepareSqliteQueryTakeFirstSync<
    { sessionId: string; value: number },
    ActiveTranscriptCoordinate
  >(projection.database.db, (parameter) =>
    getActiveTranscriptKysely(projection.database)
      .selectFrom("session_transcript_active_events")
      .select(["event_seq", "message_position", "active_position"])
      .where(
        "session_id",
        "=",
        parameter((params) => params.sessionId),
      )
      .where(
        column,
        "=",
        parameter((params) => params.value),
      )
      .limit(1),
  ));
  return read({ sessionId: projection.resolved.sessionId, value });
}
