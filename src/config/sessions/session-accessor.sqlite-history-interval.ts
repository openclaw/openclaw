import { sql, type Expression, type RawBuilder, type SqlBool } from "kysely";
import { OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE } from "../../agents/internal-runtime-context.js";
import {
  resolveTranscriptStandInThresholdBytes,
  SOURCE_PAGE_MAX_BYTES,
} from "../../gateway/session-transcript-source-pages.js";
import { engineIndexHint } from "../../infra/database-engine/index-hint.js";
import { jsonArrayElements } from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  boundHistoryAnchorPageRange,
  resolveHistoryAnchorPageRange,
  type TranscriptAnchorPageOptions,
} from "../../sessions/transcript-anchor-page.js";
import { oversizedTranscriptStandIn } from "../../sessions/transcript-display-row.js";
import {
  resolveClosedResetInterval,
  type ClosedResetInterval,
} from "./session-accessor.sqlite-closed-reset-interval.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { positionTranscriptDisplayEvents } from "./session-accessor.sqlite-display-position.js";
import { findUnindexedActiveTranscriptEntry } from "./session-accessor.sqlite-history-navigation.js";
import type { VisibleHistoryBoundary } from "./session-accessor.sqlite-history-projection.types.js";
import {
  getActiveTranscriptKysely,
  readSnapshotEventRows,
  readSnapshotEventStandIns,
  selectActiveTranscriptIdentityRows,
  type SessionTranscriptMessageAnchorPage,
  type CurrentTranscriptProjection,
  type SessionTranscriptMessageEvent,
} from "./session-accessor.sqlite-projection-read.js";
import { readUnindexedHistoryControls } from "./session-accessor.sqlite-reset-window.js";
import { isVisibleHistoryNonMessageEvent } from "./session-history-visibility.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { readTranscriptPayload, transcriptPredicateSql } from "./transcript-payload.js";
import { assertTranscriptNavigationValid } from "./transcript-predicate-fields.js";

export function readBoundaryEvents(
  projection: CurrentTranscriptProjection,
  boundaries: Iterable<VisibleHistoryBoundary>,
  /** Page readers bound their rows; exact-read context decodes payloads whole. */
  standInAboveBytes = Number.POSITIVE_INFINITY,
): Map<number, TranscriptEvent> {
  const events = new Map<number, TranscriptEvent>();
  const whole: number[] = [];
  for (const boundary of boundaries) {
    // Admission charged an oversized display row the bounded stand-in, exactly as it
    // does an oversized message. Selecting its payload at all would hand the reader the
    // bytes the ceiling refused, so build the stand-in from the identity already in hand.
    if (boundary.serializedBytes > standInAboveBytes) {
      events.set(boundary.eventSeq, oversizedTranscriptStandIn({ id: boundary.eventId }));
    } else {
      whole.push(boundary.eventSeq);
    }
  }
  for (const row of whole.length > 0 ? readSnapshotEventRows(projection, whole) : []) {
    events.set(row.seq, parseStoredTranscriptEvent(readTranscriptPayload(row)));
  }
  return events;
}

/** Select display slots without loading custom content or details into history metadata. */
export function isVisibleHistoryNonMessageEventSql(
  type: Expression<string | null>,
  display: Expression<number>,
  customType: Expression<string | null>,
  valid: Expression<number>,
): RawBuilder<SqlBool> {
  return /* kysely-allow-raw: malformed selected custom messages are returned for the existing read refusal. */ sql<SqlBool>`(${type} IN ('compaction', 'reset', 'custom_message') AND CASE
    WHEN ${type} IN ('compaction', 'reset') THEN TRUE
    WHEN ${type} = 'custom_message' THEN
      ${valid} = 0 OR (${display} = 1 AND (${customType} IS NULL OR ${customType} != ${OPENCLAW_RUNTIME_CONTEXT_CUSTOM_TYPE}))
    ELSE FALSE END)`;
}

export function historyNavigationValidSql(database: EngineConnection): RawBuilder<number> {
  return /* kysely-allow-raw: only custom-message visibility needs navigation parsing. */ sql<number>`CASE WHEN identity.event_type = 'custom_message'
    THEN ${transcriptPredicateSql(database, "navigation_valid", "event")} ELSE 1 END`;
}

export function parseStoredTranscriptEvent(eventJson: string): TranscriptEvent {
  // SAFETY: The active projection indexes serialized TranscriptEvent rows.
  return JSON.parse(eventJson) as TranscriptEvent;
}

function selectHistoricalDisplayEvents(
  projection: CurrentTranscriptProjection,
  interval: ClosedResetInterval,
) {
  const active = getActiveTranscriptKysely(projection.database).selectFrom(
    "session_transcript_active_events as active",
  );
  const identity =
    // Without statistics, the covering event-type index can scan the session for every row.
    getActiveTranscriptKysely(projection.database)
      .selectFrom("transcript_event_identities")
      .select(["session_id", "seq", "event_type"])
      .modifyEnd(
        engineIndexHint(projection.database.db, "idx_agent_transcript_event_identity_sequence"),
      )
      .as("identity");
  const withIdentity = projection.hasUnindexedPrefix
    ? active.leftJoin(identity, (join) =>
        join
          .onRef("identity.session_id", "=", "active.session_id")
          .onRef("identity.seq", "=", "active.event_seq"),
      )
    : active.innerJoin(identity, (join) =>
        join
          .onRef("identity.session_id", "=", "active.session_id")
          .onRef("identity.seq", "=", "active.event_seq"),
      );
  const unindexedControls = readUnindexedHistoryControls(projection)
    .filter(
      (row) =>
        isVisibleHistoryNonMessageEvent(row.event) &&
        row.active_position > interval.startExclusiveActivePosition &&
        row.active_position <= interval.endInclusiveActivePosition,
    )
    .map((row) => row.event_seq);
  return withIdentity
    .innerJoin("transcript_events as event", (join) =>
      join
        .onRef("event.session_id", "=", "active.session_id")
        .onRef("event.seq", "=", "active.event_seq"),
    )
    .where("active.session_id", "=", projection.resolved.sessionId)
    .where("active.active_position", ">", interval.startExclusiveActivePosition)
    .where("active.active_position", "<=", interval.endInclusiveActivePosition)
    .where((eb) =>
      eb.or([
        eb("active.message_position", "is not", null),
        isVisibleHistoryNonMessageEventSql(
          eb.ref("identity.event_type"),
          transcriptPredicateSql(projection.database.db, "navigation_display", "event"),
          transcriptPredicateSql(projection.database.db, "navigation_custom_type", "event"),
          transcriptPredicateSql(projection.database.db, "navigation_valid", "event"),
        ),
        ...(unindexedControls.length > 0
          ? [
              eb(
                "active.event_seq",
                "in",
                /* kysely-allow-raw: one bounded binding carries recovered control sequences. */
                sql<number>`(SELECT CAST(value AS BIGINT) FROM ${jsonArrayElements(projection.database.db, sql.val(JSON.stringify(unindexedControls)))})`,
              ),
            ]
          : []),
      ]),
    );
}

function selectDisplayableActiveEventById(
  projection: CurrentTranscriptProjection,
  eventId: string,
) {
  return selectActiveTranscriptIdentityRows(projection.database)
    .innerJoin("transcript_events as event", (join) =>
      join
        .onRef("event.session_id", "=", "active.session_id")
        .onRef("event.seq", "=", "active.event_seq"),
    )
    .select([
      "active.event_seq",
      "active.active_position",
      "active.message_position",
      "identity.event_type",
      historyNavigationValidSql(projection.database.db).as("navigation_valid"),
    ])
    .where("identity.session_id", "=", projection.resolved.sessionId)
    .where("identity.event_id", "=", eventId)
    .where((eb) =>
      eb.or([
        eb("active.message_position", "is not", null),
        isVisibleHistoryNonMessageEventSql(
          eb.ref("identity.event_type"),
          transcriptPredicateSql(projection.database.db, "navigation_display", "event"),
          transcriptPredicateSql(projection.database.db, "navigation_custom_type", "event"),
          transcriptPredicateSql(projection.database.db, "navigation_valid", "event"),
        ),
      ]),
    );
}

export function readDisplayableActiveEventById(
  projection: CurrentTranscriptProjection,
  eventId: string,
  maxBytes?: number,
) {
  const indexed = executeSqliteQueryTakeFirstSync(
    projection.database.db,
    selectDisplayableActiveEventById(projection, eventId).select(
      transcriptEventReadBytesSql("event").as("serialized_bytes"),
    ),
  );
  assertTranscriptNavigationValid(indexed?.navigation_valid);
  if (indexed) {
    if (maxBytes !== undefined && indexed.serialized_bytes > maxBytes) {
      return undefined;
    }
    const event = readSnapshotEventRows(projection, [indexed.event_seq])[0];
    return event ? { ...indexed, event_json: readTranscriptPayload(event) } : undefined;
  }
  const unindexed = findUnindexedActiveTranscriptEntry(projection, eventId);
  if (
    !unindexed ||
    (unindexed.message_position === null && !isVisibleHistoryNonMessageEvent(unindexed.event))
  ) {
    return undefined;
  }
  if (maxBytes !== undefined && unindexed.serialized_bytes - 1 > maxBytes) {
    return undefined;
  }
  const event = readSnapshotEventRows(projection, [unindexed.event_seq])[0];
  return event
    ? {
        event_seq: unindexed.event_seq,
        active_position: unindexed.active_position,
        message_position: unindexed.message_position,
        event_type: typeof unindexed.event.type === "string" ? unindexed.event.type : null,
        event_json: readTranscriptPayload(event),
      }
    : undefined;
}

export function readDisplayableActiveEventMetadataById(
  projection: CurrentTranscriptProjection,
  eventId: string,
) {
  const indexed = executeSqliteQueryTakeFirstSync(
    projection.database.db,
    selectDisplayableActiveEventById(projection, eventId),
  );
  assertTranscriptNavigationValid(indexed?.navigation_valid);
  if (indexed) {
    return indexed;
  }
  const unindexed = findUnindexedActiveTranscriptEntry(projection, eventId);
  if (
    !unindexed ||
    (unindexed.message_position === null && !isVisibleHistoryNonMessageEvent(unindexed.event))
  ) {
    return undefined;
  }
  return {
    event_seq: unindexed.event_seq,
    active_position: unindexed.active_position,
    message_position: unindexed.message_position,
    event_type: typeof unindexed.event.type === "string" ? unindexed.event.type : null,
  };
}

function countHistoricalDisplayEvents(
  projection: CurrentTranscriptProjection,
  interval: ClosedResetInterval,
  beforeActivePosition: number,
): number {
  const query = selectHistoricalDisplayEvents(projection, interval)
    .select((eb) => [
      eb.fn.countAll<number>().as("event_count"),
      eb.fn.min(historyNavigationValidSql(projection.database.db)).as("navigation_valid"),
    ])
    .where("active.active_position", "<", beforeActivePosition);
  const row = executeSqliteQueryTakeFirstSync(projection.database.db, query);
  assertTranscriptNavigationValid(row?.navigation_valid ?? undefined);
  return row?.event_count ?? 0;
}

function readHistoricalDisplayEventRange(
  projection: CurrentTranscriptProjection,
  displaySource: string | undefined,
  interval: ClosedResetInterval,
  start: number,
  count: number,
  anchor: { activePosition: number; displayPosition: number },
  maxBytes?: number,
  anchorOptions?: TranscriptAnchorPageOptions,
): SessionTranscriptMessageEvent[] {
  if (count <= 0) {
    return [];
  }
  const query = selectHistoricalDisplayEvents(projection, interval).select((eb) => [
    "active.event_seq",
    historyNavigationValidSql(projection.database.db).as("navigation_valid"),
    eb(transcriptEventReadBytesSql("event"), "+", 1).as("serialized_bytes"),
  ]);
  const olderCount = Math.max(0, anchor.displayPosition - start);
  // The anchor already identifies the physical position; visit only its selected neighbors.
  const older =
    olderCount === 0
      ? []
      : executeSqliteQuerySync(
          projection.database.db,
          query
            .where("active.active_position", "<", anchor.activePosition)
            .orderBy("active.active_position", "desc")
            .limit(olderCount),
        ).rows;
  const newer = executeSqliteQuerySync(
    projection.database.db,
    query
      .where(
        "active.active_position",
        start > anchor.displayPosition ? ">" : ">=",
        anchor.activePosition,
      )
      .orderBy("active.active_position", "asc")
      .limit(count - olderCount),
  ).rows;
  const ranged = [...older.toReversed(), ...newer].map((row, index) => {
    assertTranscriptNavigationValid(row.navigation_valid);
    return Object.assign(row, { displaySeq: start + index + 1 });
  });
  // Size the contiguous anchor window before loading event bodies.
  const limit = Math.min(
    SOURCE_PAGE_MAX_BYTES,
    Math.max(1_024, Math.floor(maxBytes ?? SOURCE_PAGE_MAX_BYTES)),
  );
  // Admission and projection have to agree on which rows become stand-ins, or the
  // interval is cut at an oversized row the reader would have bounded anyway.
  const standInAboveBytes = resolveTranscriptStandInThresholdBytes(limit);
  const selectedRange = boundHistoryAnchorPageRange(
    { readStart: 0, endExclusive: ranged.length, hasOverreadContext: false, offset: 0 },
    anchorOptions ? anchor.displayPosition - start : ranged.length - 1,
    limit,
    (position) => ranged[position]!.serialized_bytes,
    false,
    standInAboveBytes,
  );
  const selected = ranged.slice(selectedRange.start, selectedRange.endExclusive);
  if (selected.length === 0) {
    return [];
  }
  // Rows admitted as stand-ins are built from their identity; their payload is never selected.
  const standIns = readSnapshotEventStandIns(
    projection,
    selected.filter((row) => row.serialized_bytes > standInAboveBytes).map((row) => row.event_seq),
  );
  const whole = selected.filter((row) => row.serialized_bytes <= standInAboveBytes);
  const payloads =
    whole.length === 0
      ? []
      : readSnapshotEventRows(
          projection,
          whole.map((row) => row.event_seq),
        );
  const payloadBySeq = new Map(payloads.map((row) => [row.seq, readTranscriptPayload(row)]));
  return positionTranscriptDisplayEvents(
    projection,
    displaySource,
    selected.flatMap((row) => {
      const eventJson = payloadBySeq.get(row.event_seq);
      const event =
        standIns.get(row.event_seq) ??
        (eventJson === undefined ? undefined : parseStoredTranscriptEvent(eventJson));
      return event === undefined ? [] : [{ event, eventSeq: row.event_seq, seq: row.displaySeq }];
    }),
  );
}

function resolveClosedResetIntervalForDisplayable(
  projection: CurrentTranscriptProjection,
  row: { active_position: number; event_type: string | null },
): ClosedResetInterval | undefined {
  if (typeof row.event_type !== "string") {
    return undefined;
  }
  return resolveClosedResetInterval(projection, {
    activePosition: row.active_position,
    eventType: row.event_type,
  });
}

export function resolveHistoricalHistoryEvent(
  projection: CurrentTranscriptProjection,
  row: NonNullable<ReturnType<typeof readDisplayableActiveEventById>>,
): SessionTranscriptMessageEvent | undefined {
  const interval = resolveClosedResetIntervalForDisplayable(projection, row);
  if (!interval) {
    return undefined;
  }
  return {
    event: parseStoredTranscriptEvent(row.event_json),
    eventSeq: row.event_seq,
    seq: countHistoricalDisplayEvents(projection, interval, row.active_position) + 1,
  };
}

export function readHistoricalHistoryPrecedingEvent(
  projection: CurrentTranscriptProjection,
  row: NonNullable<ReturnType<typeof readDisplayableActiveEventById>>,
  event: SessionTranscriptMessageEvent,
): SessionTranscriptMessageEvent | undefined {
  const interval = resolveClosedResetIntervalForDisplayable(projection, row);
  return interval && event.seq > 1
    ? readHistoricalDisplayEventRange(projection, undefined, interval, event.seq - 2, 1, {
        activePosition: row.active_position,
        displayPosition: event.seq - 1,
      })[0]
    : undefined;
}

export function readHistoricalHistoryAnchorPage(
  projection: CurrentTranscriptProjection,
  displaySource: string | undefined,
  row: { active_position: number; event_type: string | null },
  options: TranscriptAnchorPageOptions,
  excludeClosingReset = false,
): SessionTranscriptMessageAnchorPage | undefined {
  const interval = resolveClosedResetIntervalForDisplayable(projection, row);
  if (!interval) {
    return undefined;
  }
  const counts = executeSqliteQueryTakeFirstSync(
    projection.database.db,
    selectHistoricalDisplayEvents(projection, interval).select((eb) => [
      eb.fn.countAll<number>().as("total"),
      eb.fn.min(historyNavigationValidSql(projection.database.db)).as("navigation_valid"),
      eb.fn
        .countAll<number>()
        .filterWhere("active.active_position", "<", row.active_position)
        .as("before_anchor"),
    ]),
  );
  assertTranscriptNavigationValid(counts?.navigation_valid ?? undefined);
  const anchorPosition = counts?.before_anchor ?? 0;
  const total = excludeClosingReset ? anchorPosition : (counts?.total ?? 0);
  const range = resolveHistoryAnchorPageRange(
    total,
    excludeClosingReset ? total - 1 : anchorPosition,
    options,
  );
  const requested = range.endExclusive - range.readStart;
  const events = readHistoricalDisplayEventRange(
    projection,
    displaySource,
    interval,
    range.readStart,
    requested,
    { activePosition: row.active_position, displayPosition: anchorPosition },
    options.maxBytes,
    options,
  );
  return {
    events,
    found: true,
    hasOverreadContext: range.hasOverreadContext && events[0]?.seq === range.readStart + 1,
    offset: total - (events.at(-1)?.seq ?? range.endExclusive),
    displaySource,
    totalMessages: total,
  };
}
