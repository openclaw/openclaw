import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { executeSqliteQuerySync, iterateSqliteQuerySync } from "../../infra/kysely-sync.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import {
  getActiveTranscriptKysely,
  selectActiveTranscriptEventRows,
  parseActiveTranscriptMessageRow,
  readProjectionTranscriptPayload,
  readSnapshotEventRows,
  type CurrentTranscriptProjection,
  type SessionTranscriptMessageEventPage,
  type SessionTranscriptBoundedMessageTailOptions,
  type SessionTranscriptBoundedMessageTailPage,
} from "./session-accessor.sqlite-projection-read.js";
import {
  hasOversizedVisibleMessages,
  iterateVisibleMessageMetadata,
  readVisibleMessageRange,
  resolveVisibleMessagePositions,
  resolveTranscriptBoundaryWindow,
} from "./session-accessor.sqlite-reset-window.js";
import { MAX_VISIBLE_MESSAGE_MAX_MESSAGES } from "./session-accessor.sqlite-visible-cursor.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { transcriptPredicateSql } from "./transcript-payload.js";

/** Reads a bounded active-path tail while preserving transcript line and byte caps. */
export function readRecentSessionTranscriptMessageEventsFromProjection(
  projection: CurrentTranscriptProjection,
  options: { maxBytes: number; maxLines: number; maxMessages: number },
): SessionTranscriptMessageEventPage {
  const visible = resolveVisibleMessagePositions(projection);
  const maxMessages = resolveIntegerOption(options.maxMessages, 0, {
    min: 0,
    max: MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
  });
  const maxLines = resolveIntegerOption(options.maxLines, 0, { min: 0 });
  if (maxMessages === 0 || maxLines === 0) {
    return {
      activeLeafEntryId: projection.state.leafEventId,
      events: [],
      totalMessages: visible.total,
    };
  }
  const maxBytes = resolveIntegerOption(options.maxBytes, 8 * 1024 * 1024, { min: 1024 });
  const candidates = iterateVisibleMessageMetadata(
    projection,
    Math.max(0, visible.total - Math.min(maxLines, maxMessages)),
    visible.total,
    "desc",
  );
  let selectedStart = visible.total;
  let bytes = 0;
  for (const row of candidates) {
    // Keep the newest event even when oversized, then a contiguous suffix. Size stored JSONL
    // before loading payloads so a small usage budget cannot materialize the entire line window.
    if (selectedStart < visible.total && bytes + row.serialized_bytes > maxBytes) {
      break;
    }
    selectedStart = row.logicalPosition;
    bytes += row.serialized_bytes;
  }
  return {
    activeLeafEntryId: projection.state.leafEventId,
    events: readVisibleMessageRange(projection, selectedStart, visible.total),
    totalMessages: visible.total,
  };
}

/** Runs repeatable newest-first visits synchronously inside one context-tail snapshot. */
export function withRecentSessionTranscriptActiveEventsInSnapshot<T>(
  projection: CurrentTranscriptProjection,
  maxEvents: number,
  read: (visit: (visitor: (event: TranscriptEvent) => void) => void) => T,
): T {
  const limit = resolveIntegerOption(maxEvents, 0, { min: 0 });
  const query = selectActiveTranscriptEventRows(projection.database)
    .select(["event.seq", "event.event_json", "event.event_zstd", "event.event_utf8_bytes"])
    .where("active.session_id", "=", projection.resolved.sessionId)
    .where("active.context_eligible", "=", 1)
    .orderBy("active.active_position", "desc")
    .limit(limit);
  let active = true;
  try {
    return read((visitor) => {
      if (!active) {
        throw new Error("Transcript visitor used outside its read snapshot");
      }
      if (limit === 0) {
        return;
      }
      let parseError: Error | undefined;
      // Finish stepping before reporting JSON errors: SQL and payload failures take precedence,
      // followed by the oldest malformed row in the selected tail.
      for (const row of iterateSqliteQuerySync(projection.database.db, query)) {
        const eventJson = readProjectionTranscriptPayload(projection, row, row.seq);
        let event: TranscriptEvent;
        try {
          // SAFETY: Transcript writers persist TranscriptEvent objects; parse failures are handled here.
          event = JSON.parse(eventJson) as TranscriptEvent;
        } catch (error) {
          parseError = toErrorObject(error, "Transcript event JSON parsing failed");
          continue;
        }
        visitor(event);
      }
      if (parseError !== undefined) {
        throw parseError;
      }
    });
  } finally {
    active = false;
  }
}

/** Row previews keep their contiguous message tail; only recent visible custom messages can add to it. */
export function readSessionRowPreviewEventsFromProjection(
  projection: CurrentTranscriptProjection,
  tail: SessionTranscriptBoundedMessageTailPage,
  options: { maxMessages: number; maxBytes: number },
): TranscriptEvent[] {
  const suffix = tail.events.slice(tail.events.length - tail.newestContiguousEventCount);
  if (projection.state.activeEventCount === projection.state.activeMessageCount) {
    return suffix.map(({ event }) => event);
  }
  // A skipped ordinary message or a reset fences older notices. The reset may retain
  // ordinary messages for display, but never an earlier failure marker.
  const excluded = tail.totalMessages - suffix.length - 1;
  const preceding =
    excluded >= 0
      ? Array.from(iterateVisibleMessageMetadata(projection, excluded, excluded + 1))[0]?.event_seq
      : undefined;
  const id = projection.resolved.sessionId;
  const db = getActiveTranscriptKysely(projection.database);
  const connection = projection.database.db;
  // Lifecycle reports always have an identity. Seek the custom-message index, not raw
  // positions: compactions and hidden bookkeeping must not displace the failure.
  const recent = db
    .selectFrom("transcript_event_identities")
    .select("seq")
    .where("session_id", "=", id)
    .where("event_type", "=", "custom_message")
    .where("seq", ">", Math.max(tail.snapshot.boundarySeq ?? -1, preceding ?? -1))
    .orderBy("seq", "desc")
    .limit(options.maxMessages + 1)
    .as("recent");
  const rows = executeSqliteQuerySync(
    connection,
    db
      .selectFrom(recent)
      .leftJoin("session_transcript_active_events as active", (join) =>
        join.on("active.session_id", "=", id).onRef("active.event_seq", "=", "recent.seq"),
      )
      .innerJoin("transcript_events as event", (join) =>
        join.on("event.session_id", "=", id).onRef("event.seq", "=", "recent.seq"),
      )
      .select([
        "recent.seq",
        "active.active_position",
        transcriptEventReadBytesSql("event").as("bytes"),
        transcriptPredicateSql(connection, "navigation_display", "event").as("display"),
      ])
      .orderBy("recent.seq", "desc"),
  ).rows;
  // If a bounded read can't establish whether a notice superseded old text, omit
  // the uncertain prefix instead of showing an abandoned reply as a success.
  let uncertainThrough = rows[options.maxMessages]?.seq ?? -1;
  const markers: number[] = [];
  let remaining = options.maxBytes;
  for (const row of rows.slice(0, options.maxMessages)) {
    if (row.active_position === null || row.display !== 1) {
      continue;
    }
    if (row.bytes + 1 > remaining) {
      uncertainThrough = row.seq;
      break;
    }
    markers.push(row.seq);
    remaining -= row.bytes + 1;
  }
  const events = suffix
    .filter(({ eventSeq }) => eventSeq > uncertainThrough)
    .map(({ eventSeq, event }) => ({ eventSeq, event }));
  for (const row of markers.length ? readSnapshotEventRows(projection, markers) : []) {
    const event: unknown = JSON.parse(readProjectionTranscriptPayload(projection, row, row.seq));
    events.push({ eventSeq: row.seq, event });
  }
  return events.toSorted((left, right) => left.eventSeq - right.eventSeq).map(({ event }) => event);
}

export function readSessionTranscriptBoundedMessageTailPageFromProjection(
  projection: CurrentTranscriptProjection,
  options: SessionTranscriptBoundedMessageTailOptions,
): SessionTranscriptBoundedMessageTailPage {
  const visible = resolveVisibleMessagePositions(projection);
  const snapshot = {
    boundarySeq: resolveTranscriptBoundaryWindow(projection)?.boundarySeq,
    generation: projection.generation,
    indexedSeq: projection.state.indexedSeq,
  };
  const totalMessages = visible.total;
  const offset = resolveIntegerOption(options.offset, 0, { min: 0, max: totalMessages });
  const maxMessages = resolveIntegerOption(options.maxMessages, 0, {
    min: 0,
    max: MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
  });
  const maxBytes = resolveIntegerOption(options.maxBytes, 0, { min: 0 });
  const endExclusive = Math.max(0, totalMessages - offset);
  const start = Math.max(0, endExclusive - maxMessages);
  const scannedMessages = endExclusive - start;
  const metadata =
    scannedMessages > 0 && maxBytes > 0
      ? Array.from(iterateVisibleMessageMetadata(projection, start, endExclusive))
      : [];
  const oversized = options.oversizedMessageCheck;
  const checked = oversized
    ? {
        hasOversizedMessages:
          // Page metadata includes the JSONL newline; the probe compares raw payload bytes.
          (oversized.includeEarlier ||
            maxBytes === 0 ||
            metadata.some((row) => row.serialized_bytes > maxBytes)) &&
          hasOversizedVisibleMessages(
            projection,
            oversized.includeEarlier ? 0 : start,
            endExclusive,
            maxBytes,
            oversized.roles,
          ),
      }
    : {};
  if (scannedMessages === 0 || maxBytes === 0) {
    return {
      ...checked,
      activeLeafEntryId: projection.state.leafEventId,
      events: [],
      newestContiguousEventCount: 0,
      scannedMessages,
      serializedBytes: 0,
      snapshot,
      totalMessages,
    };
  }
  if (metadata.length !== scannedMessages) {
    throw new Error("Active transcript bounded message page is incomplete");
  }
  const selected: typeof metadata = [];
  let newestContiguousEventCount: number | undefined;
  let serializedBytes = 0;
  for (let index = metadata.length - 1; index >= 0; index -= 1) {
    const row = metadata[index]!;
    if (serializedBytes + row.serialized_bytes > maxBytes) {
      newestContiguousEventCount ??= selected.length;
      continue;
    }
    selected.push(row);
    serializedBytes += row.serialized_bytes;
  }
  const payloads = new Map(
    selected.length === 0
      ? []
      : readSnapshotEventRows(
          projection,
          selected.map((row) => row.event_seq),
        ).map((row) => [row.seq, row]),
  );
  const events = selected
    // oxlint-disable-next-line unicorn/no-array-sort -- This selection is private to the page read.
    .sort((left, right) => left.message_position - right.message_position)
    .flatMap((row) => {
      const payload = payloads.get(row.event_seq);
      return payload === undefined
        ? []
        : [parseActiveTranscriptMessageRow({ ...row, ...payload }, projection)];
    });
  return {
    ...checked,
    activeLeafEntryId: projection.state.leafEventId,
    events,
    newestContiguousEventCount: newestContiguousEventCount ?? selected.length,
    scannedMessages,
    serializedBytes,
    snapshot,
    totalMessages,
  };
}
