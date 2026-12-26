import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  SessionTranscriptSourceCursor,
  SessionTranscriptSourcePageOptions,
} from "../../gateway/session-transcript-read.types.js";
import {
  SessionTranscriptSourceMessageTooLargeError,
  SOURCE_PAGE_MAX_BYTES,
  SOURCE_PAGE_MAX_MESSAGES,
} from "../../gateway/session-transcript-source-pages.js";
import {
  encodeSqliteStringSet,
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
  sqliteStringSetEntries,
} from "../../infra/kysely-sync.js";
import { normalizeSqliteNumber } from "../../infra/sqlite-number.js";
import {
  positionTranscriptDisplayEvents,
  readTranscriptDisplaySource,
} from "./session-accessor.sqlite-display-position.js";
import { parseStoredTranscriptEvent } from "./session-accessor.sqlite-history-interval.js";
import {
  readActiveTranscriptCoordinate,
  resolveVisibleHistoryEventCount,
} from "./session-accessor.sqlite-history-projection.js";
import {
  getActiveTranscriptKysely,
  readSnapshotEventRows,
  type CurrentTranscriptProjection,
  type SessionTranscriptMessageEvent,
} from "./session-accessor.sqlite-projection-read.js";
import {
  readLatestActiveResetBoundary,
  resolveTranscriptBoundaryWindow,
} from "./session-accessor.sqlite-reset-window.js";
import { isVisibleHistoryNonMessageEvent } from "./session-history-visibility.js";
import { SessionTranscriptProjectionUnavailableError } from "./session-transcript-projection-error.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { readTranscriptPayload } from "./transcript-payload.js";

type SqliteSourceCursor = Exclude<SessionTranscriptSourceCursor, { kind: "archive" }>;

// A hit can retain media. A miss is inconclusive until the ordinary source reader
// checks resets, branches, archived messages and incomplete identity indexes.
export function readActiveMessageCandidates(
  projection: CurrentTranscriptProjection,
  messageIds: readonly string[],
): SessionTranscriptMessageEvent[] {
  if (
    messageIds.length === 0 ||
    messageIds.length > SOURCE_PAGE_MAX_MESSAGES ||
    projection.hasUnindexedPrefix ||
    readLatestActiveResetBoundary(projection)
  ) {
    return [];
  }
  const rows = executeSqliteQuerySync(
    projection.database.db,
    getActiveTranscriptKysely(projection.database)
      .selectFrom(sqliteStringSetEntries(encodeSqliteStringSet(messageIds)).as("requested"))
      .crossJoin("transcript_event_identities as identity")
      .crossJoin("session_transcript_active_events as active")
      .crossJoin("transcript_events as event")
      .select(["event.seq", transcriptEventReadBytesSql("event").as("bytes")])
      .where("identity.session_id", "=", projection.resolved.sessionId)
      .whereRef("identity.event_id", "=", "requested.value")
      .whereRef("active.session_id", "=", "identity.session_id")
      .whereRef("active.event_seq", "=", "identity.seq")
      .where("active.message_position", "is not", null)
      .whereRef("event.session_id", "=", "identity.session_id")
      .whereRef("event.seq", "=", "identity.seq")
      .where("event.seq", "<=", projection.state.indexedSeq),
  ).rows;
  if (
    rows.length !== messageIds.length ||
    rows.reduce((total, row) => total + row.bytes + 1, 0) > SOURCE_PAGE_MAX_BYTES
  ) {
    return [];
  }
  return readSnapshotEventRows(
    projection,
    rows.map((row) => row.seq),
  ).map((row) => ({
    event: parseStoredTranscriptEvent(readTranscriptPayload(row)),
    eventSeq: row.seq,
    seq: row.seq + 1,
  }));
}

export function readSessionTranscriptSourcePageFromProjection(
  projection: CurrentTranscriptProjection,
  options: SessionTranscriptSourcePageOptions,
) {
  if (options.cursor?.kind === "archive") {
    throw new Error("Archive source cursors require the archive reader");
  }
  const db = getActiveTranscriptKysely(projection.database);
  const sessionId = projection.resolved.sessionId;
  const window = resolveTranscriptBoundaryWindow(projection);
  const activeEventCount =
    options.cursor?.snapshot.activeEventCount ?? projection.state.activeEventCount;
  const tail = readActiveTranscriptCoordinate(projection, { activePosition: activeEventCount - 1 });
  const snapshot = options.cursor?.snapshot ?? {
    indexedSeq: projection.state.indexedSeq,
    activeEventCount,
    totalMessages: resolveVisibleHistoryEventCount(projection),
    generation: projection.generation,
    tailEventSeq: tail?.event_seq,
    resetSeq: window?.boundarySeq ?? null,
  };
  if (
    options.cursor &&
    (snapshot.generation !== projection.generation ||
      snapshot.indexedSeq > projection.state.indexedSeq ||
      snapshot.tailEventSeq !== tail?.event_seq ||
      snapshot.resetSeq !== (window?.boundarySeq ?? null))
  ) {
    throw new SessionTranscriptProjectionUnavailableError(sessionId, "window-changed");
  }
  if (!options.cursor && snapshot.totalMessages === 0) {
    return {
      events: [],
      snapshot,
      nextCursor: options.includeOffPathMessages
        ? { kind: "off-path" as const, position: -1, messageSeq: 0, snapshot }
        : undefined,
    };
  }
  const kept = window?.keptMessagePositions ?? [];
  const selectedIds = options.messageIds?.map((id) => id.trim());
  let matchedSeqs: number[] | undefined;
  let remainingMatchedSeqs: Set<number> | undefined;
  if (
    !options.cursor &&
    !projection.hasUnindexedPrefix &&
    selectedIds &&
    selectedIds.length > 0 &&
    selectedIds.length <= SOURCE_PAGE_MAX_MESSAGES
  ) {
    const coverage = executeSqliteQueryTakeFirstSync(
      projection.database.db,
      db.selectNoFrom((eb) => [
        eb
          .selectFrom("transcript_events")
          .select((sub) => sub.fn.countAll<number>().as("count"))
          .where("session_id", "=", sessionId)
          .where("seq", "<=", snapshot.indexedSeq)
          .as("event_count"),
        eb
          .selectFrom("transcript_event_identities")
          .select((sub) => sub.fn.count<number>("seq").distinct().as("count"))
          .where("session_id", "=", sessionId)
          .where("seq", "<=", snapshot.indexedSeq)
          .as("identity_count"),
      ]),
    );
    const eventCount = normalizeSqliteNumber(coverage?.event_count ?? null) ?? 0;
    const identityCount = normalizeSqliteNumber(coverage?.identity_count ?? null) ?? 0;
    if (identityCount === eventCount) {
      // Start with the bounded ID list. A large IN list can make SQLite scan the
      // session's sequence index and fetch every identity to check its event ID.
      matchedSeqs = executeSqliteQuerySync(
        projection.database.db,
        db
          .selectFrom(sqliteStringSetEntries(encodeSqliteStringSet(selectedIds)).as("requested"))
          .crossJoin("transcript_event_identities as identity")
          .select("identity.seq")
          .distinct()
          .where("identity.session_id", "=", sessionId)
          .whereRef("identity.event_id", "=", "requested.value")
          .where("identity.seq", "<=", snapshot.indexedSeq),
      ).rows.map((row) => row.seq);
      remainingMatchedSeqs = new Set(matchedSeqs);
    }
  }
  const selectedSequences =
    selectedIds && matchedSeqs === undefined
      ? db
          .selectFrom("transcript_event_identities")
          .select("seq")
          .where("session_id", "=", sessionId)
          .where("event_id", "in", selectedIds)
      : undefined;
  let cursor: SqliteSourceCursor | undefined = options.cursor ?? {
    kind: kept.length > 0 ? "kept" : "active",
    position: kept.length > 0 ? 0 : (window?.boundaryActivePosition ?? 0),
    messageSeq: 0,
    snapshot,
  };
  const activeEvents: SessionTranscriptMessageEvent[] = [];
  const offPathEvents: SessionTranscriptMessageEvent[] = [];
  let contiguousActiveRange: { min: number; max: number } | null | undefined;
  let consumed = 0;
  let bytes = 0;
  while (cursor && consumed < SOURCE_PAGE_MAX_MESSAGES) {
    const kind: SqliteSourceCursor["kind"] = cursor.kind;
    const remaining = SOURCE_PAGE_MAX_MESSAGES - consumed;
    const keptPositions =
      kind === "kept" ? kept.slice(cursor.position, cursor.position + remaining) : [];
    const activeBase = db
      .selectFrom("session_transcript_active_events as active")
      .crossJoin("transcript_events as event")
      .whereRef("event.session_id", "=", "active.session_id")
      .whereRef("event.seq", "=", "active.event_seq")
      .select([
        "event.seq",
        "active.active_position as position",
        "active.message_position",
        transcriptEventReadBytesSql("event").as("bytes"),
      ])
      .where("active.session_id", "=", sessionId);
    const activeSource =
      matchedSeqs && matchedSeqs.length > 0
        ? db
            .with(
              (cte) => cte("matched_active").materialized(),
              () => activeBase.where("active.event_seq", "in", matchedSeqs),
            )
            .selectFrom("matched_active")
            .select(["seq", "position", "message_position", "bytes"])
        : null;
    const selectFromMatchedActive = (source: NonNullable<typeof activeSource>) =>
      (kind === "kept"
        ? source.where("message_position", "in", keptPositions).orderBy("message_position", "asc")
        : source
            .where("position", ">=", cursor!.position)
            .where("position", "<", snapshot.activeEventCount)
            .orderBy("position", "asc")
      ).limit(remaining);
    if (
      kind === "off-path" &&
      !(matchedSeqs && matchedSeqs.length > 0) &&
      contiguousActiveRange === undefined
    ) {
      if (
        snapshot.activeEventCount <= 0 ||
        snapshot.activeEventCount !== projection.state.activeEventCount
      ) {
        contiguousActiveRange = null;
      } else {
        const minRow = executeSqliteQueryTakeFirstSync(
          projection.database.db,
          db
            .selectFrom("session_transcript_active_events")
            .select((eb) => eb.fn.min<number | null>("event_seq").as("seq"))
            .where("session_id", "=", sessionId),
        );
        const maxRow = executeSqliteQueryTakeFirstSync(
          projection.database.db,
          db
            .selectFrom("session_transcript_active_events")
            .select((eb) => eb.fn.max<number | null>("event_seq").as("seq"))
            .where("session_id", "=", sessionId),
        );
        const min = normalizeSqliteNumber(minRow?.seq ?? null);
        const max = normalizeSqliteNumber(maxRow?.seq ?? null);
        contiguousActiveRange =
          min !== undefined && max !== undefined && max - min + 1 === snapshot.activeEventCount
            ? { min, max }
            : null;
      }
    }
    const contiguousActive =
      kind === "off-path" && !(matchedSeqs && matchedSeqs.length > 0)
        ? (contiguousActiveRange ?? null)
        : null;
    const offPathExhausted =
      contiguousActive !== null &&
      cursor.position >= contiguousActive.min - 1 &&
      contiguousActive.max >= snapshot.indexedSeq;
    const baseQuery =
      kind === "off-path"
        ? db
            .selectFrom("transcript_events as event")
            .select([
              "event.seq",
              "event.seq as position",
              (eb) => eb.val(null).as("message_position"),
              transcriptEventReadBytesSql("event").as("bytes"),
            ])
            .where("event.session_id", "=", sessionId)
            .where("event.seq", ">", cursor.position)
            .where("event.seq", "<=", snapshot.indexedSeq)
            .$if(Boolean(matchedSeqs && matchedSeqs.length > 0), (qb) =>
              qb.where("event.seq", "in", matchedSeqs!),
            )
            .$if(contiguousActive !== null, (qb) =>
              cursor!.position >= contiguousActive!.min - 1
                ? qb.where("event.seq", ">", contiguousActive!.max)
                : contiguousActive!.max >= snapshot.indexedSeq
                  ? qb.where("event.seq", "<", contiguousActive!.min)
                  : qb.where((eb) =>
                      eb.or([
                        eb("event.seq", "<", contiguousActive!.min),
                        eb("event.seq", ">", contiguousActive!.max),
                      ]),
                    ),
            )
            .$if(contiguousActive === null, (qb) =>
              qb.where((eb) =>
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom("session_transcript_active_events as active")
                      .select("active.event_seq")
                      .whereRef("active.session_id", "=", "event.session_id")
                      .whereRef("active.event_seq", "=", "event.seq")
                      .where("active.active_position", "<", snapshot.activeEventCount),
                  ),
                ),
              ),
            )
            .orderBy("event.seq", "asc")
        : kind === "kept"
          ? activeBase
              .where("active.message_position", "in", keptPositions)
              .orderBy("active.message_position", "asc")
          : activeBase
              .where("active.active_position", ">=", cursor.position)
              .where("active.active_position", "<", snapshot.activeEventCount)
              .orderBy("active.active_position", "asc");
    const rows =
      offPathExhausted ||
      selectedIds?.length === 0 ||
      matchedSeqs?.length === 0 ||
      (kind === "kept" && keptPositions.length === 0)
        ? []
        : kind !== "off-path" && activeSource
          ? executeSqliteQuerySync(projection.database.db, selectFromMatchedActive(activeSource))
              .rows
          : executeSqliteQuerySync(
              projection.database.db,
              (selectedSequences
                ? baseQuery.where((eb) =>
                    eb.or([
                      eb("event.seq", "in", selectedSequences),
                      eb.not(
                        eb.exists(
                          eb
                            .selectFrom("transcript_event_identities as identity")
                            .select("identity.seq")
                            .whereRef("identity.session_id", "=", "event.session_id")
                            .whereRef("identity.seq", "=", "event.seq"),
                        ),
                      ),
                    ]),
                  )
                : baseQuery
              ).limit(remaining),
            ).rows;
    let admitted = 0;
    for (const row of rows) {
      if (row.bytes + 1 > SOURCE_PAGE_MAX_BYTES) {
        throw new SessionTranscriptSourceMessageTooLargeError();
      }
      if (bytes + row.bytes + 1 > SOURCE_PAGE_MAX_BYTES) {
        break;
      }
      bytes += row.bytes + 1;
      admitted++;
    }
    const selected = rows.slice(0, admitted);
    const payloads = new Map(
      selected.length === 0
        ? []
        : readSnapshotEventRows(
            projection,
            selected.map((row) => row.seq),
          ).map((row) => [row.seq, parseStoredTranscriptEvent(readTranscriptPayload(row))]),
    );
    let messageSeq: number = cursor.messageSeq;
    for (const row of selected) {
      remainingMatchedSeqs?.delete(row.seq);
      const event = payloads.get(row.seq);
      if (
        kind === "off-path" ||
        row.message_position !== null ||
        (isRecord(event) && isVisibleHistoryNonMessageEvent(event))
      ) {
        const entry = {
          event,
          eventSeq: row.seq,
          seq: kind === "off-path" ? row.seq + 1 : ++messageSeq,
        };
        (kind === "off-path" ? offPathEvents : activeEvents).push(entry);
      }
    }
    consumed += admitted;
    const last = selected.at(-1);
    const position: number =
      kind === "kept"
        ? cursor.position +
          (admitted < rows.length
            ? keptPositions.indexOf(rows[admitted]!.message_position!)
            : keptPositions.length)
        : last
          ? last.position + (kind === "off-path" ? 0 : 1)
          : cursor.position;
    cursor = { kind, position, messageSeq, snapshot };
    if (remainingMatchedSeqs?.size === 0) {
      cursor = undefined;
      break;
    }
    if (admitted < rows.length) {
      break;
    }
    if (kind === "kept" && position >= kept.length) {
      cursor = {
        kind: "active",
        position: window?.boundaryActivePosition ?? 0,
        snapshot,
        messageSeq,
      };
    } else if (
      kind === "active" &&
      (rows.length < remaining || position >= snapshot.activeEventCount)
    ) {
      cursor = options.includeOffPathMessages
        ? { kind: "off-path", position: -1, snapshot, messageSeq }
        : undefined;
    } else if (kind === "off-path" && rows.length < remaining) {
      cursor = undefined;
    }
  }
  const positioned = positionTranscriptDisplayEvents(
    projection,
    readTranscriptDisplaySource(projection),
    activeEvents,
    snapshot.indexedSeq,
  );
  return {
    events: [...positioned, ...offPathEvents],
    snapshot,
    ...(cursor ? { nextCursor: cursor } : {}),
  };
}
