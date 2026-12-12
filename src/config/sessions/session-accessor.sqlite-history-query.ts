import { channel } from "node:diagnostics_channel";
import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import type {
  SessionTranscriptDisplayDeltaResult,
  SessionTranscriptMessageByIdOptions,
} from "../../gateway/session-transcript-read.types.js";
import {
  resolveTranscriptStandInThresholdBytes,
  SOURCE_PAGE_MAX_BYTES,
} from "../../gateway/session-transcript-source-pages.js";
import { registerNodeSqliteDisposeCallback } from "../../infra/kysely-sync-cache-state.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import { pruneMapToMaxSize } from "../../infra/map-size.js";
import { isPostgresSqlConnection, sqlPublicationAnchor } from "../../infra/sql-connection.js";
import { hasUncommittedSqliteWrites } from "../../infra/sqlite-schema-facts.js";
import {
  boundHistoryAnchorPageRange,
  resolveHistoryAnchorPageRange,
  resolveTranscriptPageEnd,
  type TranscriptAnchorPageOptions,
  type TranscriptRecentReadLimits,
} from "../../sessions/transcript-anchor-page.js";
import {
  MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES,
  oversizedTranscriptStandIn,
} from "../../sessions/transcript-display-row.js";
import type { TranscriptReadWindowOptions } from "../../sessions/transcript-read-window.js";
import { isVisibleTranscriptRecord } from "../../sessions/transcript-record-visibility.js";
import type {
  SessionTranscriptRawDeltaLimits,
  TranscriptEvent,
} from "./session-accessor.sqlite-contract.js";
import { positionTranscriptDisplayEvents } from "./session-accessor.sqlite-display-position.js";
import {
  parseStoredTranscriptEvent,
  readDisplayableActiveEventById,
  readDisplayableActiveEventMetadataById,
  readHistoricalHistoryAnchorPage,
  readHistoricalHistoryPrecedingEvent,
  resolveHistoricalHistoryEvent,
} from "./session-accessor.sqlite-history-interval.js";
import {
  resolveHistoryReadWindowChange,
  captureHistoryReadWindow,
  resolveHistoryMessageSequence,
  resolveVisibleHistoryProjection,
  resolveVisibleHistoryRange,
} from "./session-accessor.sqlite-history-projection.js";
import type {
  VisibleHistoryBoundary,
  VisibleHistoryProjection,
} from "./session-accessor.sqlite-history-projection.types.js";
import {
  getActiveTranscriptKysely,
  readSnapshotEventRows,
  type SessionTranscriptMessageAnchorPage,
  type SessionTranscriptMessageEventPage,
  type CurrentTranscriptProjection,
  type SessionTranscriptMessageEvent,
} from "./session-accessor.sqlite-projection-read.js";
import { readTranscriptRawDeltaFromProjection } from "./session-accessor.sqlite-raw-delta-read.js";
import {
  hasUnindexedVisibleMessages,
  iterateVisibleMessageRange,
  iterateVisibleMessageMetadata,
  readVisibleMessageRange,
  resolveVisibleMessagePositions,
} from "./session-accessor.sqlite-reset-window.js";
import { MAX_VISIBLE_MESSAGE_MAX_MESSAGES } from "./session-accessor.sqlite-visible-cursor.js";
import { parseOpaqueLeafEntry } from "./session-entry-codec.js";
import { createTranscriptRawDeltaCursor } from "./session-transcript-raw-cursor.js";
import { transcriptEventReadBytesSql } from "./session-transcript-read-bytes.js";
import { resolveSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { readTranscriptPayload } from "./transcript-payload.js";

const recentHistory = {
  // Bun weakly retains named channels, so the cache owner must keep its subscription alive.
  pressure: channel("openclaw.memory.critical"),
  windows: new Map<
    string,
    {
      database: CurrentTranscriptProjection["database"]["db"];
      revision: string;
      page: SessionTranscriptMessageEventPage;
    }
  >(),
};
recentHistory.pressure.subscribe(() => recentHistory.windows.clear());
const historyWindowOwners = new WeakSet<CurrentTranscriptProjection["database"]["db"]>();

function retainHistoryWindowOwner(database: CurrentTranscriptProjection["database"]["db"]): void {
  if (historyWindowOwners.has(database)) {
    return;
  }
  registerNodeSqliteDisposeCallback(sqlPublicationAnchor(database), () => {
    // Closed handles must release cached pages and their connection-owned facts.
    for (const [key, cached] of recentHistory.windows) {
      if (cached.database === database) {
        recentHistory.windows.delete(key);
      }
    }
  });
  historyWindowOwners.add(database);
}

function readBoundaryEvents(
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

function readVisibleHistoryRange(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
  history: VisibleHistoryProjection,
  /** Page readers bound their rows; exact-read context decodes payloads whole. */
  standInAboveBytes?: number,
): SessionTranscriptMessageEvent[] {
  const range = resolveVisibleHistoryRange(history, start, endExclusive);
  if (range.boundedEnd <= range.boundedStart) {
    return [];
  }
  const messages = readVisibleMessageRange(
    projection,
    range.messageStart,
    range.messageEnd,
    standInAboveBytes,
  );
  const boundaryEvents = readBoundaryEvents(
    projection,
    range.boundaries.values(),
    standInAboveBytes,
  );
  return positionTranscriptDisplayEvents(
    projection,
    history.displaySource,
    Array.from(mergeVisibleHistoryEvents(range, messages, boundaryEvents)),
  );
}

function* mergeVisibleHistoryEvents(
  range: ReturnType<typeof resolveVisibleHistoryRange>,
  messages: Iterable<SessionTranscriptMessageEvent>,
  boundaryEvents: Map<number, TranscriptEvent>,
): IterableIterator<SessionTranscriptMessageEvent> {
  const iterator = messages[Symbol.iterator]();
  try {
    for (
      let displayPosition = range.boundedStart;
      displayPosition < range.boundedEnd;
      displayPosition += 1
    ) {
      const boundary = range.boundaries.get(displayPosition);
      if (boundary) {
        const event = boundaryEvents.get(boundary.eventSeq);
        if (event) {
          yield { event, eventSeq: boundary.eventSeq, seq: displayPosition + 1 };
        }
        continue;
      }
      const message = iterator.next();
      if (!message.done) {
        yield { ...message.value, seq: displayPosition + 1 };
      }
    }
  } finally {
    iterator.return?.();
  }
}

function resolveRecentHistoryStart(
  projection: CurrentTranscriptProjection,
  start: number,
  endExclusive: number,
  history: VisibleHistoryProjection,
  maxBytes: number,
  maxMessages: number,
  allowOversizedFirst = true,
): { start: number; bytes: number } {
  const { boundedEnd, boundedStart, boundaries, messageEnd, messageStart } =
    resolveVisibleHistoryRange(history, start, endExclusive);
  // No result can include more than maxMessages events, so older metadata would
  // only add synchronous work before the backward scan stops.
  const metadataStart = Math.max(messageStart, messageEnd - maxMessages);
  const metadata = iterateVisibleMessageMetadata(projection, metadataStart, messageEnd, "desc");
  let nextMetadata: ReturnType<typeof metadata.next> | undefined;
  let messageIndex = messageEnd - 1;
  let selectedStart = boundedEnd;
  let selectedCount = 0;
  let bytes = 0;
  try {
    for (
      let displayPosition = boundedEnd - 1;
      displayPosition >= boundedStart;
      displayPosition -= 1
    ) {
      if (selectedCount >= maxMessages) {
        break;
      }
      const boundary = boundaries.get(displayPosition);
      let serializedBytes = boundary?.serializedBytes;
      if (!boundary) {
        nextMetadata ??= metadata.next();
        if (!nextMetadata.done && nextMetadata.value.logicalPosition === messageIndex) {
          serializedBytes = nextMetadata.value.serialized_bytes;
          nextMetadata = undefined;
        }
        messageIndex -= 1;
      }
      if (serializedBytes === undefined) {
        continue;
      }
      // A row served as a stand-in costs the page that bound, not its real size, so it
      // never blocks the neighbors that make the session readable.
      const rowBytes =
        serializedBytes > resolveTranscriptStandInThresholdBytes(maxBytes)
          ? MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES
          : serializedBytes;
      if ((!allowOversizedFirst || selectedCount > 0) && bytes + rowBytes > maxBytes) {
        break;
      }
      selectedStart = displayPosition;
      selectedCount += 1;
      bytes += rowBytes;
    }
  } finally {
    metadata.return?.();
  }
  return { start: selectedStart, bytes };
}

type SessionTranscriptMessageById = SessionTranscriptMessageEvent & {
  serializedBytes?: number;
};
type HistoryEventById =
  | SessionTranscriptMessageById
  | { historical: NonNullable<ReturnType<typeof readDisplayableActiveEventById>> };
export type { SessionTranscriptMessageByIdOptions } from "../../gateway/session-transcript-read.types.js";

function resolveHistoryEventSequence(
  projection: CurrentTranscriptProjection,
  history: VisibleHistoryProjection,
  row: { event_seq: number; message_position: number | null },
): number | undefined {
  if (row.message_position === null) {
    const boundary = history.boundariesBySeq.get(row.event_seq);
    return boundary === undefined ? undefined : boundary.displayPosition + 1;
  }
  return resolveHistoryMessageSequence(
    resolveVisibleMessagePositions(projection),
    history,
    row.message_position,
  );
}

function resolveHistoryEventById(
  projection: CurrentTranscriptProjection,
  eventId: string,
  history: VisibleHistoryProjection,
  maxBytes?: number,
): HistoryEventById | undefined {
  const boundary = history.boundariesById.get(eventId);
  if (boundary) {
    if (maxBytes !== undefined && boundary.serializedBytes > maxBytes) {
      return undefined;
    }
    const event = readBoundaryEvents(projection, [boundary]).get(boundary.eventSeq);
    return event
      ? {
          event,
          eventSeq: boundary.eventSeq,
          seq: boundary.displayPosition + 1,
          ...(maxBytes !== undefined ? { serializedBytes: boundary.serializedBytes } : {}),
        }
      : undefined;
  }
  const row = readDisplayableActiveEventById(projection, eventId, maxBytes);
  if (!row) {
    return undefined;
  }
  const seq = resolveHistoryEventSequence(projection, history, row);
  return seq === undefined
    ? { historical: row }
    : {
        event: parseStoredTranscriptEvent(row.event_json),
        eventSeq: row.event_seq,
        seq,
        ...(maxBytes !== undefined
          ? { serializedBytes: Buffer.byteLength(row.event_json, "utf8") }
          : {}),
      };
}

export type { SessionTranscriptDisplayDeltaResult } from "../../gateway/session-transcript-read.types.js";

/** Raw cursor progress carries the same reset-relative ordinals as pages and live messages. */
export function readTranscriptDisplayDeltaFromProjection(
  projection: CurrentTranscriptProjection,
  readLimits: SessionTranscriptRawDeltaLimits = {},
): SessionTranscriptDisplayDeltaResult {
  const result = readTranscriptRawDeltaFromProjection(projection, readLimits);
  if (result.kind !== "page") {
    return result;
  }
  if (result.events.length === 0) {
    return { ...result, activeLeafEntryId: projection.state.leafEventId };
  }
  const history = resolveVisibleHistoryProjection(projection);
  const visible = resolveVisibleMessagePositions(projection);
  const firstSeq = result.events[0]!.seq;
  const lastSeq = result.events.at(-1)!.seq;
  const db = getActiveTranscriptKysely(projection.database);
  const sequences = new Map(
    executeSqliteQuerySync(
      projection.database.db,
      db
        .selectFrom("session_transcript_active_events")
        .select(["event_seq", "message_position"])
        .where("session_id", "=", projection.resolved.sessionId)
        .where("event_seq", ">=", firstSeq)
        .where("event_seq", "<=", lastSeq)
        .where("message_position", "is not", null),
    ).rows.map((row) => [
      row.event_seq,
      row.message_position === null
        ? undefined
        : resolveHistoryMessageSequence(visible, history, row.message_position),
    ]),
  );
  for (const event of result.events) {
    const boundary = history.boundariesBySeq.get(event.seq);
    if (boundary) {
      sequences.set(boundary.eventSeq, boundary.displayPosition + 1);
    }
  }
  const events = positionTranscriptDisplayEvents(
    projection,
    history.displaySource,
    result.events.map((row) => {
      const messageSeq = sequences.get(row.seq);
      return { ...row, eventSeq: row.seq, ...(messageSeq === undefined ? {} : { messageSeq }) };
    }),
  );
  return { ...result, activeLeafEntryId: projection.state.leafEventId, events };
}

function readRecentHistoryInSnapshot(
  projection: CurrentTranscriptProjection,
  history: VisibleHistoryProjection,
  options: TranscriptRecentReadLimits & TranscriptReadWindowOptions,
  remember?: (page: SessionTranscriptMessageEventPage, bytes: number) => void,
): SessionTranscriptMessageEventPage {
  const windowChange = resolveHistoryReadWindowChange(
    projection,
    history,
    options.expectedReadWindow,
  );
  const captureReadWindow = options.captureReadWindow || windowChange;
  const generation = projection.generation;
  const deltaCursor = generation
    ? createTranscriptRawDeltaCursor({
        agentId: projection.resolved.agentId,
        generation,
        lastSeq: projection.state.indexedSeq,
        sessionId: projection.resolved.sessionId,
      })
    : undefined;
  const maxMessages = resolveIntegerOption(options.maxMessages, 0, {
    min: 0,
    max: MAX_VISIBLE_MESSAGE_MAX_MESSAGES,
  });
  const maxLines = resolveIntegerOption(options.maxLines, 0, { min: 0 });
  const empty = maxMessages === 0 || maxLines === 0;
  const { start, bytes } = empty
    ? { start: history.total, bytes: 0 }
    : resolveRecentHistoryStart(
        projection,
        Math.max(0, history.total - maxLines),
        history.total,
        history,
        Math.min(
          resolveIntegerOption(options.maxBytes, SOURCE_PAGE_MAX_BYTES, { min: 1024 }),
          SOURCE_PAGE_MAX_BYTES,
        ),
        maxMessages,
      );
  // Recent reads clamp their budget to the ceiling, so that is their stand-in bound.
  const events = empty
    ? []
    : readVisibleHistoryRange(projection, start, history.total, history, SOURCE_PAGE_MAX_BYTES);
  const page: SessionTranscriptMessageEventPage = {
    activeLeafEntryId: projection.state.leafEventId,
    ...(deltaCursor ? { deltaCursor } : {}),
    events,
    displaySource: history.displaySource,
    totalMessages: history.total,
    ...(captureReadWindow ? { readWindow: captureHistoryReadWindow(history, events) } : {}),
    ...(windowChange ? { windowReset: true } : {}),
  };
  if (!empty) {
    remember?.(page, bytes);
  }
  return page;
}

export function readRecentSessionTranscriptHistoryEventsFromProjection(
  projection: CurrentTranscriptProjection,
  options: TranscriptRecentReadLimits & TranscriptReadWindowOptions,
): SessionTranscriptMessageEventPage {
  const read = (remember?: Parameters<typeof readRecentHistoryInSnapshot>[3]) =>
    readRecentHistoryInSnapshot(
      projection,
      resolveVisibleHistoryProjection(projection),
      options,
      remember,
    );
  if (
    !projection.generation ||
    hasUncommittedSqliteWrites(projection.database.db) ||
    isPostgresSqlConnection(projection.database.db) ||
    projection.database.db.location() === null ||
    options.expectedReadWindow ||
    resolveSessionTranscriptReadFence(projection.resolved)
  ) {
    return read();
  }
  const key = JSON.stringify([
    projection.database.path,
    projection.resolved.agentId,
    projection.resolved.sessionId,
  ]);
  const revision = JSON.stringify([
    projection.generation,
    projection.state.indexedSeq,
    projection.version.updatedAt,
    options.maxMessages,
    options.maxLines,
    options.maxBytes,
    Boolean(options.captureReadWindow),
  ]);
  const cached = recentHistory.windows.get(key);
  if (cached?.database === projection.database.db && cached.revision === revision) {
    return structuredClone(cached.page);
  }
  recentHistory.windows.delete(key);
  return read((page, bytes) => {
    // Reuse the window's byte count, including a lone oversized event, without serializing again.
    if (bytes > 1024 * 1024) {
      return;
    }
    try {
      const database = projection.database.db;
      retainHistoryWindowOwner(database);
      recentHistory.windows.set(key, {
        database,
        revision,
        page: structuredClone(page),
      });
      pruneMapToMaxSize(recentHistory.windows, 16);
    } catch {
      // Deep legacy JSON can be readable even when cloning exceeds the stack.
    }
  });
}

export function readSessionTranscriptHistoryEventPageFromProjection(
  projection: CurrentTranscriptProjection,
  inputOptions: {
    maxMessages: number;
    offset: number;
    beforeSeq?: number;
    maxBytes?: number;
    allowOversizedFirst?: boolean;
    recentAtHead?: TranscriptRecentReadLimits;
  } & TranscriptReadWindowOptions,
): SessionTranscriptMessageEventPage {
  let options = inputOptions;
  const history = resolveVisibleHistoryProjection(projection);
  const windowChange = resolveHistoryReadWindowChange(
    projection,
    history,
    options.expectedReadWindow,
  );
  if (windowChange) {
    const anchor = options.expectedReadWindow?.anchor;
    options = {
      ...options,
      captureReadWindow: true,
      expectedReadWindow: undefined,
      ...(windowChange.anchorSeq !== undefined && anchor
        ? {
            beforeSeq:
              options.beforeSeq === undefined
                ? undefined
                : options.beforeSeq + windowChange.anchorSeq - anchor.seq,
          }
        : { beforeSeq: undefined, offset: 0 }),
    };
  }
  const endExclusive = resolveTranscriptPageEnd(history.total, options);
  if (options.recentAtHead && endExclusive === history.total) {
    return {
      ...readRecentHistoryInSnapshot(projection, history, {
        ...options.recentAtHead,
        captureReadWindow: options.captureReadWindow,
        expectedReadWindow: options.expectedReadWindow,
      }),
      ...(windowChange ? { windowReset: true } : {}),
    };
  }
  const maxMessages = resolveIntegerOption(options.maxMessages, 0, { min: 0 });
  const requestedStart = Math.max(0, endExclusive - maxMessages);
  const maxBytes = resolveIntegerOption(options.maxBytes, SOURCE_PAGE_MAX_BYTES, { min: 1024 });
  const boundedStart = resolveRecentHistoryStart(
    projection,
    requestedStart,
    endExclusive,
    history,
    maxBytes,
    maxMessages,
    options.allowOversizedFirst ?? options.maxBytes === undefined,
  ).start;
  if (options.maxBytes === undefined && boundedStart !== requestedStart) {
    throw new Error(
      `Transcript history page exceeds the ${SOURCE_PAGE_MAX_BYTES}-byte limit; request a smaller limit`,
    );
  }
  // A single oversized event must not defeat the hard limit or trap pagination.
  // Skip its source position explicitly; callers disclose the omission to readers.
  const omittedOversized = maxMessages > 0 && endExclusive > 0 && boundedStart === endExclusive;
  const consumedStart = omittedOversized ? endExclusive - 1 : boundedStart;
  const events = readVisibleHistoryRange(
    projection,
    boundedStart,
    endExclusive,
    history,
    resolveTranscriptStandInThresholdBytes(maxBytes),
  );
  return {
    activeLeafEntryId: projection.state.leafEventId,
    events,
    displaySource: history.displaySource,
    totalMessages: history.total,
    ...(options.maxBytes !== undefined && maxMessages > 0 && consumedStart > 0
      ? {
          olderOffset:
            resolveTranscriptPageEnd(history.total, { beforeSeq: options.beforeSeq }) -
            consumedStart,
        }
      : {}),
    ...(omittedOversized ? { omittedOversized: true } : {}),
    ...(options.captureReadWindow ? { readWindow: captureHistoryReadWindow(history, events) } : {}),
    ...(windowChange ? { windowReset: true } : {}),
  };
}

export function readSessionTranscriptHistoryEventByIdFromProjection(
  projection: CurrentTranscriptProjection,
  eventId: string,
  options: SessionTranscriptMessageByIdOptions = {},
  needsPreceding?: (event: SessionTranscriptMessageEvent) => boolean,
): (SessionTranscriptMessageById & { preceding?: SessionTranscriptMessageEvent }) | undefined {
  if (options.currentOnly && options.rewindEditor) {
    const { controlId, profileId } = options.rewindEditor;
    const db = getActiveTranscriptKysely(projection.database);
    const identities = db
      .selectFrom("transcript_event_identities")
      .select(["seq", "event_type"])
      .where("session_id", "=", projection.resolved.sessionId);
    const control = executeSqliteQuerySync(
      projection.database.db,
      identities
        .where("event_type", "in", ["leaf", "reset"])
        .orderBy("seq", "desc")
        .select("event_id")
        .limit(1),
    ).rows[0];
    if (control?.event_type !== "leaf" || control.event_id !== controlId) {
      return undefined;
    }
    const selection = executeSqliteQuerySync(
      projection.database.db,
      identities
        .where("event_type", "=", "message")
        .where("event_id", "=", eventId)
        .where("seq", "<", control.seq),
    ).rows[0];
    if (!selection) {
      return undefined;
    }
    const sizes = executeSqliteQuerySync(
      projection.database.db,
      db
        .selectFrom("transcript_events as event")
        .select("event.seq")
        .select(transcriptEventReadBytesSql("event").as("payload_bytes"))
        .where("event.session_id", "=", projection.resolved.sessionId)
        .where("event.seq", "in", [control.seq, selection.seq]),
    ).rows;
    if (
      sizes.length !== 2 ||
      sizes.some(
        (row) =>
          row.payload_bytes === null ||
          row.payload_bytes > (row.seq === control.seq ? 4096 : options.maxBytes),
      )
    ) {
      return undefined;
    }
    const rows = readSnapshotEventRows(projection, [control.seq, selection.seq]);
    const controlRow = rows.find((row) => row.seq === control.seq);
    const messageRow = rows.find((row) => row.seq === selection.seq);
    const binding =
      controlRow &&
      parseOpaqueLeafEntry(parseStoredTranscriptEvent(readTranscriptPayload(controlRow)))
        ?.editorRestore;
    if (binding?.entryId !== eventId || binding.profileId !== profileId || !messageRow) {
      return undefined;
    }
    return {
      event: parseStoredTranscriptEvent(readTranscriptPayload(messageRow)),
      eventSeq: selection.seq,
      seq: selection.seq,
    };
  }
  const history = resolveVisibleHistoryProjection(projection);
  const resolved = resolveHistoryEventById(projection, eventId, history, options.maxBytes);
  const event: SessionTranscriptMessageById | undefined =
    resolved &&
    ("historical" in resolved
      ? options.currentOnly
        ? undefined
        : resolveHistoricalHistoryEvent(projection, resolved.historical)
      : resolved);
  if (!event) {
    return undefined;
  }
  const preceding = needsPreceding?.(event)
    ? resolved && "historical" in resolved
      ? readHistoricalHistoryPrecedingEvent(projection, resolved.historical, event)
      : readVisibleHistoryRange(projection, Math.max(0, event.seq - 2), event.seq - 1, history)[0]
    : undefined;
  return positionTranscriptDisplayEvents(projection, history.displaySource, [
    { ...event, ...(preceding ? { preceding } : {}) },
  ])[0];
}

/** Select ID candidates and projected-history presence from one admitted snapshot. */
export function readSessionTranscriptHistoryEventLookupFromProjection(
  projection: CurrentTranscriptProjection,
  eventId: string,
): { events: SessionTranscriptMessageEvent[]; hasDisplayMessages: boolean } {
  const history = resolveVisibleHistoryProjection(projection);
  const range = resolveVisibleHistoryRange(history, 0, history.total);
  if (
    !eventId.trim() ||
    hasUnindexedVisibleMessages(projection, range.messageStart, range.messageEnd)
  ) {
    // Unindexed stored rows can retain message.__openclaw.id during projection.
    // Let the full reader select those candidates; the caller matches projected IDs.
    const events = readVisibleHistoryRange(projection, 0, history.total, history);
    return {
      events,
      hasDisplayMessages: events.some((row) => isVisibleTranscriptRecord(row.event)),
    };
  }
  const boundaryEvents = readBoundaryEvents(projection, range.boundaries.values());
  let first: SessionTranscriptMessageEvent | undefined;
  let hasDisplayMessages = false;
  for (const event of mergeVisibleHistoryEvents(
    range,
    iterateVisibleMessageRange(projection, range.messageStart, range.messageEnd),
    boundaryEvents,
  )) {
    first ??= event;
    if (isVisibleTranscriptRecord(event.event)) {
      hasDisplayMessages = true;
      break;
    }
  }
  const resolved = resolveHistoryEventById(projection, eventId.trim(), history);
  const event = resolved && !("historical" in resolved) ? resolved : undefined;
  // Nonempty history validates the current-turn admission even when the requested
  // ID is absent. Keep that fence while positioning only the selected/first row.
  const positioned = positionTranscriptDisplayEvents(
    projection,
    history.displaySource,
    event ? [event] : first ? [first] : [],
  );
  return {
    events: event ? positioned : [],
    hasDisplayMessages,
  };
}

export function readSessionTranscriptHistoryAnchorPageFromProjection(
  projection: CurrentTranscriptProjection,
  options: TranscriptAnchorPageOptions,
): SessionTranscriptMessageAnchorPage {
  const history = resolveVisibleHistoryProjection(projection);
  const anchor = readDisplayableActiveEventMetadataById(projection, options.messageId);
  if (
    options.closedResetInterval === true &&
    options.direction === "older" &&
    anchor?.event_type === "reset"
  ) {
    const closedPage = readHistoricalHistoryAnchorPage(
      projection,
      history.displaySource,
      anchor,
      options,
      true,
    );
    if (closedPage) {
      return {
        ...closedPage,
        ...(options.captureReadWindow ? { readWindow: captureHistoryReadWindow(history, []) } : {}),
      };
    }
  }
  const windowChange = resolveHistoryReadWindowChange(
    projection,
    history,
    options.expectedReadWindow,
  );
  const anchorSeq = anchor && resolveHistoryEventSequence(projection, history, anchor);
  if (windowChange && anchorSeq === undefined) {
    return {
      ...readSessionTranscriptHistoryEventPageFromProjection(projection, {
        offset: 0,
        maxMessages: options.maxMessages,
        maxBytes: Math.min(options.maxBytes ?? SOURCE_PAGE_MAX_BYTES, SOURCE_PAGE_MAX_BYTES),
        captureReadWindow: true,
      }),
      windowReset: true,
      found: true,
      hasOverreadContext: false,
      offset: 0,
    };
  }
  if (!anchor || anchorSeq === undefined) {
    // Explicit anchors reopen the closed reset interval that still contains the
    // active-path row. Unanchored history and current-display lookup stay
    // latest-reset-relative; missing or off-path IDs stay not-found.
    const historical =
      anchor && readHistoricalHistoryAnchorPage(projection, history.displaySource, anchor, options);
    if (historical) {
      return {
        ...historical,
        ...(windowChange ? { windowReset: true } : {}),
        ...(options.captureReadWindow ? { readWindow: captureHistoryReadWindow(history, []) } : {}),
      };
    }
    return {
      events: [],
      found: false,
      hasOverreadContext: false,
      offset: 0,
      displaySource: history.displaySource,
      totalMessages: history.total,
    };
  }

  const range = resolveHistoryAnchorPageRange(history.total, anchorSeq - 1, options);
  const limit = Math.min(options.maxBytes ?? SOURCE_PAGE_MAX_BYTES, SOURCE_PAGE_MAX_BYTES);
  const visible = resolveVisibleHistoryRange(history, range.readStart, range.endExclusive);
  const sizes = new Map<number, number>();
  let displayPosition = visible.boundedStart;
  for (const row of iterateVisibleMessageMetadata(
    projection,
    visible.messageStart,
    visible.messageEnd,
    "asc",
  )) {
    while (visible.boundaries.has(displayPosition)) {
      displayPosition++;
    }
    sizes.set(displayPosition++, row.serialized_bytes);
  }
  // Admission and projection have to agree on which rows become stand-ins, or the
  // window is cut at a row the reader would have bounded anyway.
  const standInAboveBytes = resolveTranscriptStandInThresholdBytes(limit);
  const { start, endExclusive } = boundHistoryAnchorPageRange(
    range,
    anchorSeq - 1,
    Math.max(1024, limit),
    (position) => visible.boundaries.get(position)?.serializedBytes ?? sizes.get(position) ?? 0,
    false,
    standInAboveBytes,
  );
  const events = readVisibleHistoryRange(
    projection,
    start,
    endExclusive,
    history,
    standInAboveBytes,
  );
  return {
    events,
    ...(windowChange ? { windowReset: true } : {}),
    ...(windowChange || options.captureReadWindow
      ? { readWindow: captureHistoryReadWindow(history, events) }
      : {}),
    found: true,
    hasOverreadContext: range.hasOverreadContext && start === range.readStart,
    offset: history.total - endExclusive,
    displaySource: history.displaySource,
    totalMessages: history.total,
  };
}
