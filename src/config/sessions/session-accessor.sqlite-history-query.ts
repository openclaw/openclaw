import { channel } from "node:diagnostics_channel";
import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import type { SessionTranscriptMessageByIdOptions } from "../../gateway/session-transcript-read.types.js";
import {
  EXACT_READ_GROUP_SIZE,
  resolveTranscriptStandInThresholdBytes,
  SOURCE_PAGE_MAX_BYTES,
} from "../../gateway/session-transcript-source-pages.js";
import { registerNodeSqliteDisposeCallback } from "../../infra/kysely-sync-cache-state.js";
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
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { positionTranscriptDisplayEvents } from "./session-accessor.sqlite-display-position.js";
import {
  materializeDisplayableActiveEvents,
  parseStoredTranscriptEvent,
  type DisplayableActiveEvent,
  readDisplayableActiveEventsById,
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
  readSnapshotEventRows,
  type SessionTranscriptMessageAnchorPage,
  type SessionTranscriptMessageEventPage,
  type CurrentTranscriptProjection,
  type SessionTranscriptMessageEvent,
} from "./session-accessor.sqlite-projection-read.js";
import {
  hasUnindexedVisibleMessages,
  iterateVisibleMessageRange,
  iterateVisibleMessageMetadata,
  readVisibleMessageRange,
  resolveVisibleMessagePositions,
} from "./session-accessor.sqlite-reset-window.js";
import { MAX_VISIBLE_MESSAGE_MAX_MESSAGES } from "./session-accessor.sqlite-visible-cursor.js";
import { sameSessionTranscriptContextVersion } from "./session-transcript-context-version.js";
import { createTranscriptRawDeltaCursor } from "./session-transcript-raw-cursor.js";
import { TRANSCRIPT_PAYLOAD_SLICE_BYTES } from "./session-transcript-read-bytes.js";
import { resolveSessionTranscriptReadFence } from "./session-transcript-read-fence.js";
import { readTranscriptPayload } from "./transcript-payload.js";

const recentHistory = {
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
  standInAboveBytes = Number.POSITIVE_INFINITY,
): Map<number, TranscriptEvent> {
  const events = new Map<number, TranscriptEvent>();
  const whole: number[] = [];
  for (const boundary of boundaries) {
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
  standInAboveBytes?: number,
  omitDisplayPositions = false,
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
  const events = Array.from(mergeVisibleHistoryEvents(range, messages, boundaryEvents));
  return omitDisplayPositions
    ? events
    : positionTranscriptDisplayEvents(projection, history.displaySource, events);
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
type HistoryEventById = SessionTranscriptMessageById | { historical: DisplayableActiveEvent };
export type { SessionTranscriptMessageByIdOptions } from "../../gateway/session-transcript-read.types.js";

function resolveHistoryEventSequence(
  visible: Parameters<typeof resolveHistoryMessageSequence>[0],
  history: VisibleHistoryProjection,
  row: { event_seq: number; message_position: number | null },
): number | undefined {
  if (row.message_position === null) {
    const boundary = history.boundariesBySeq.get(row.event_seq);
    return boundary === undefined ? undefined : boundary.displayPosition + 1;
  }
  return resolveHistoryMessageSequence(visible, history, row.message_position);
}

function resolveHistoryEventById(
  visible: Parameters<typeof resolveHistoryMessageSequence>[0],
  eventId: string,
  history: VisibleHistoryProjection,
  boundaries: ReadonlyMap<number, TranscriptEvent>,
  selected: ReadonlyMap<string, DisplayableActiveEvent> | undefined,
  maxBytes?: number,
): HistoryEventById | undefined {
  const boundary = history.boundariesById.get(eventId);
  if (boundary) {
    const event = boundaries.get(boundary.eventSeq);
    return event
      ? {
          event,
          eventSeq: boundary.eventSeq,
          seq: boundary.displayPosition + 1,
          ...(maxBytes !== undefined ? { serializedBytes: boundary.serializedBytes } : {}),
        }
      : undefined;
  }
  const row = selected?.get(eventId);
  if (!row) {
    return undefined;
  }
  const seq = resolveHistoryEventSequence(visible, history, row);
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
    } catch {}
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
    omitDisplayPositions?: boolean;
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
  const omittedOversized = maxMessages > 0 && endExclusive > 0 && boundedStart === endExclusive;
  const consumedStart = omittedOversized ? endExclusive - 1 : boundedStart;
  const events = readVisibleHistoryRange(
    projection,
    boundedStart,
    endExclusive,
    history,
    resolveTranscriptStandInThresholdBytes(maxBytes),
    options.omitDisplayPositions,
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

function resolveExactHistoryEvent(
  projection: CurrentTranscriptProjection,
  history: VisibleHistoryProjection,
  resolved: HistoryEventById | undefined,
  options: SessionTranscriptMessageByIdOptions,
  needsPreceding?: (event: SessionTranscriptMessageEvent) => boolean,
) {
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
  return { ...event, ...(preceding ? { preceding } : {}) };
}

export type ExactHistoryRead = (
  snapshot: CurrentTranscriptProjection,
  start: number,
) => Array<
  (SessionTranscriptMessageById & { preceding?: SessionTranscriptMessageEvent }) | undefined
>;

export function prepareExactHistoryRead(
  projection: CurrentTranscriptProjection,
  eventIds: readonly string[],
  options: SessionTranscriptMessageByIdOptions = {},
  needsPreceding?: (event: SessionTranscriptMessageEvent) => boolean,
): ExactHistoryRead {
  const prepare = (current: CurrentTranscriptProjection, start: number) => {
    const history = resolveVisibleHistoryProjection(current);
    const ids = eventIds.slice(start).filter((id) => !history.boundariesById.has(id));
    return {
      version: current.version,
      history,
      visible: resolveVisibleMessagePositions(current),
      selected: ids.length
        ? readDisplayableActiveEventsById(current, ids, options.maxBytes)
        : undefined,
    };
  };
  let prepared = prepare(projection, 0);
  return (snapshot, start) => {
    if (!sameSessionTranscriptContextVersion(snapshot.version, prepared.version)) {
      prepared = prepare(snapshot, start);
    }
    const { history, visible, selected } = prepared;
    const boundaries: VisibleHistoryBoundary[] = [];
    let end = start;
    let bytes = 0;
    const limit = needsPreceding
      ? Math.min(start + EXACT_READ_GROUP_SIZE, eventIds.length)
      : eventIds.length;
    while (end < limit && bytes < TRANSCRIPT_PAYLOAD_SLICE_BYTES) {
      const id = eventIds[end++]!;
      const boundary = history.boundariesById.get(id);
      if (!boundary) {
        bytes += selected?.get(id)?.serialized_bytes ?? 0;
      } else if (options.maxBytes === undefined || boundary.serializedBytes <= options.maxBytes) {
        boundaries.push(boundary);
        bytes += boundary.serializedBytes;
      }
    }
    const group = start === 0 && end === eventIds.length ? eventIds : eventIds.slice(start, end);
    const controls = readBoundaryEvents(snapshot, boundaries);
    const rows = selected && materializeDisplayableActiveEvents(snapshot, selected, group);
    const events: Array<
      SessionTranscriptMessageById & { preceding?: SessionTranscriptMessageEvent }
    > = [];
    const indices: number[] = [];
    for (const id of group) {
      const resolved = resolveHistoryEventById(
        visible,
        id,
        history,
        controls,
        rows,
        options.maxBytes,
      );
      const event = resolveExactHistoryEvent(snapshot, history, resolved, options, needsPreceding);
      indices.push(event ? events.push(event) - 1 : -1);
    }
    const positioned = positionTranscriptDisplayEvents(snapshot, history.displaySource, events);
    return indices.map((index) => (index < 0 ? undefined : positioned[index]));
  };
}

export function readSessionTranscriptHistoryEventByIdFromProjection(
  projection: CurrentTranscriptProjection,
  eventId: string,
  options: SessionTranscriptMessageByIdOptions = {},
  needsPreceding?: (event: SessionTranscriptMessageEvent) => boolean,
) {
  const ids = [eventId];
  return prepareExactHistoryRead(projection, ids, options, needsPreceding)(projection, 0)[0];
}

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
  const id = eventId.trim();
  const selected = history.boundariesById.has(id)
    ? undefined
    : readDisplayableActiveEventsById(projection, [id]);
  const resolved = resolveHistoryEventById(
    resolveVisibleMessagePositions(projection),
    id,
    history,
    boundaryEvents,
    selected && materializeDisplayableActiveEvents(projection, selected, [id]),
  );
  const event = resolved && !("historical" in resolved) ? resolved : undefined;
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
  const windowChange = options.historical
    ? undefined
    : resolveHistoryReadWindowChange(projection, history, options.expectedReadWindow);
  const anchorSeq = options.historical
    ? undefined
    : anchor &&
      resolveHistoryEventSequence(resolveVisibleMessagePositions(projection), history, anchor);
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
