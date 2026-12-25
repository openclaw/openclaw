import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { sql } from "kysely";
import {
  jsonArrayElements,
  jsonObjectFieldsForScan,
} from "../../infra/database-engine/json-values.js";
import {
  executeSqliteQuerySync,
  executeSqliteQueryTakeFirstSync,
} from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import {
  readRecentSessionTranscriptMessageEventsFromProjection,
  readSessionTranscriptBoundedMessageTailPageFromProjection,
  withRecentSessionTranscriptActiveEventsInSnapshot,
} from "./session-accessor.sqlite-active-events-read.js";
import { withCurrentProjectionSnapshot } from "./session-accessor.sqlite-active-projection.js";
import type {
  SessionTranscriptVisibleMessageDeltaResult,
  SessionTranscriptReadScope,
  TranscriptEvent,
  VisibleMessageDeltaReadOptions,
} from "./session-accessor.sqlite-contract.js";
import {
  getActiveTranscriptKysely,
  getMessageRangeReaders,
  parseActiveTranscriptMessageRow,
  readProjectionTranscriptPayload,
  selectMessageMetadata,
  selectMessagePayload,
  selectMessageRows,
  type CurrentTranscriptProjection,
  type MessageRangeSelection,
  type SessionTranscriptMessageEventPage,
  type SessionTranscriptBoundedMessageTailPage,
  type SessionTranscriptBoundedMessageTailOptions,
  type SessionTranscriptMessageEvent,
} from "./session-accessor.sqlite-projection-read.js";
import {
  readLatestActiveResetBoundary,
  readVisibleMessageRange,
  resolveVisibleMessagePositions,
  resolveTranscriptBoundaryWindow,
} from "./session-accessor.sqlite-reset-window.js";
import {
  createVisibleMessageCursor,
  encodeVisibleMessageCursor,
  hasVisibleResetBoundaryChanged,
  normalizeVisibleDeltaLimits,
  parseVisibleMessageCursor,
  withVisibleResetBoundary,
  type VisibleMessageCursor,
} from "./session-accessor.sqlite-visible-cursor.js";
import { mayContainTouchedFileTool } from "./session-touched-file-tools.js";
import {
  resolveSqliteSessionTranscriptReadFence,
  SessionTranscriptReadFenceError,
} from "./session-transcript-read-fence.js";
export { waitForSessionTranscriptProjection } from "./session-transcript-reconcile.js";
export {
  isSessionTranscriptProjectionUnavailableError,
  SessionTranscriptProjectionUnavailableError,
} from "./session-transcript-projection-error.js";
export type { SessionTranscriptMessageEvent } from "./session-accessor.sqlite-projection-read.js";

export function readSessionTranscriptMessageEvents(
  scope: SessionTranscriptReadScope,
): SessionTranscriptMessageEvent[] {
  return withCurrentProjectionSnapshot(scope, (projection) => {
    const visible = resolveVisibleMessagePositions(projection);
    return readVisibleMessageRange(projection, 0, visible.total);
  });
}

export function readLatestSessionTranscriptMessageEvent(
  scope: SessionTranscriptReadScope,
  options?: Parameters<typeof withCurrentProjectionSnapshot>[2],
): SessionTranscriptMessageEvent | undefined {
  return withCurrentProjectionSnapshot(
    scope,
    (projection) => {
      const fence = resolveSqliteSessionTranscriptReadFence({
        database: projection.database,
        ...projection.resolved,
      });
      const row = getMessageRangeReaders(projection.database).latest({
        sessionId: projection.resolved.sessionId,
        start: 0,
        endExclusive: fence?.beforeActiveMessagePosition ?? projection.state.activeMessageCount,
      });
      return row ? parseActiveTranscriptMessageRow(row, projection) : undefined;
    },
    options,
  );
}

export function readRecentSessionTranscriptActiveEvents(
  scope: SessionTranscriptReadScope,
  maxEvents: number,
  options?: Parameters<typeof withCurrentProjectionSnapshot>[2],
): TranscriptEvent[] {
  return withCurrentProjectionSnapshot(
    scope,
    (projection) =>
      withRecentSessionTranscriptActiveEventsInSnapshot(projection, maxEvents, (visit) => {
        const events: TranscriptEvent[] = [];
        visit((event) => events.push(event));
        // oxlint-disable-next-line unicorn/no-array-reverse -- The visitor array is owned by this read.
        return events.reverse();
      }),
    options,
  );
}

type VisibleDeltaResetReason = Extract<
  SessionTranscriptVisibleMessageDeltaResult,
  { kind: "reset" }
>["reason"];

type VisibleDeltaPage = Extract<SessionTranscriptVisibleMessageDeltaResult, { kind: "page" }>;

type LatestResetBoundary = NonNullable<ReturnType<typeof readLatestActiveResetBoundary>>;

type VisibleDeltaRange = { kept: number[]; start: number };

export function readSessionTranscriptVisibleMessageDeltaCore(
  scope: SessionTranscriptReadScope,
  limits: VisibleMessageDeltaReadOptions = {},
  options?: Parameters<typeof withCurrentProjectionSnapshot>[2],
): SessionTranscriptVisibleMessageDeltaResult {
  const { maxMessages, maxBytes, start } = normalizeVisibleDeltaLimits(limits);
  return withCurrentProjectionSnapshot(
    scope,
    (projection) => {
      const transcriptFence = resolveSqliteSessionTranscriptReadFence({
        database: projection.database,
        ...projection.resolved,
      });
      const generation = projection.generation;
      if (!generation) {
        return { kind: "missing" };
      }

      let latestReset: LatestResetBoundary | null | undefined;
      const readLatestReset = () => {
        if (latestReset === undefined) {
          latestReset =
            readLatestActiveResetBoundary(projection, transcriptFence?.beforeRawSeq) ?? null;
        }
        return latestReset;
      };
      const cursor =
        limits.cursor !== undefined ? parseVisibleMessageCursor(limits.cursor) : undefined;
      const freshCursor = (): VisibleMessageCursor => {
        const initial = createVisibleMessageCursor({
          agentId: projection.resolved.agentId,
          generation,
          sessionId: projection.resolved.sessionId,
        });
        return start !== "reset-window" && cursor?.resetBoundarySeq === undefined
          ? initial
          : withVisibleResetBoundary(initial, readLatestReset());
      };
      const reset = (reason: VisibleDeltaResetReason) => ({
        kind: "reset" as const,
        cursor: encodeVisibleMessageCursor(freshCursor()),
        reason,
      });
      const current = limits.cursor !== undefined ? cursor : freshCursor();
      if (!current) {
        return reset("invalid_cursor");
      }
      if (
        current.agentId !== projection.resolved.agentId ||
        current.sessionId !== projection.resolved.sessionId
      ) {
        return reset("scope_mismatch");
      }
      const sameGeneration = current.generation === generation;
      const resetChanged =
        current.resetBoundarySeq !== undefined &&
        hasVisibleResetBoundaryChanged(current, readLatestReset(), sameGeneration);
      if (!sameGeneration) {
        return reset(resetChanged ? "session_reset" : "generation_mismatch");
      }
      if (
        transcriptFence !== undefined &&
        (current.lastMessagePosition >= transcriptFence.beforeActiveMessagePosition ||
          (current.resetBoundarySeq ?? -1) >= transcriptFence.beforeRawSeq)
      ) {
        throw new SessionTranscriptReadFenceError(
          "Transcript read cursor has crossed the current-turn admission fence",
        );
      }
      if (resetChanged) {
        return reset("session_reset");
      }
      const range = resolveVisibleDeltaRange(projection, current, {
        beforeRawSeq: transcriptFence?.beforeRawSeq,
        readLatestReset,
      });
      if ("reason" in range) {
        return reset(range.reason);
      }
      return readVisibleDeltaPage(projection, current, range, {
        projection: limits.projection,
        endExclusive:
          transcriptFence?.beforeActiveMessagePosition ?? projection.state.activeMessageCount,
        maxBytes,
        maxMessages,
      });
    },
    options,
  );
}

function resolveVisibleDeltaRange(
  projection: CurrentTranscriptProjection,
  cursor: VisibleMessageCursor,
  resets: { beforeRawSeq: number | undefined; readLatestReset: () => LatestResetBoundary | null },
): VisibleDeltaRange | { reason: VisibleDeltaResetReason } {
  let anchorActivePosition = -1;
  if (cursor.lastEventSeq >= 0) {
    const anchor = executeSqliteQueryTakeFirstSync(
      projection.database.db,
      getActiveTranscriptKysely(projection.database)
        .selectFrom("session_transcript_active_events")
        .select(["active_position", "message_position"])
        .where("session_id", "=", projection.resolved.sessionId)
        .where("event_seq", "=", cursor.lastEventSeq)
        .where("message_position", "is not", null),
    );
    if (anchor?.message_position == null) {
      return { reason: "anchor_missing" };
    }
    if (anchor.message_position !== cursor.lastMessagePosition) {
      return { reason: "anchor_moved" };
    }
    anchorActivePosition = anchor.active_position;
  }
  const next = cursor.lastMessagePosition + 1;
  if (cursor.resetBoundarySeq === undefined) {
    return { kept: [], start: next };
  }
  const latest = resets.readLatestReset();
  if (!latest || anchorActivePosition > latest.active_position) {
    return { kept: [], start: next };
  }
  const window = resolveTranscriptBoundaryWindow(projection, "reset", resets.beforeRawSeq);
  if (!window) {
    return { kept: [], start: next };
  }
  return {
    kept: window.keptMessagePositions.filter((position) => position >= next),
    start: Math.max(next, window.postBoundaryMessagePosition),
  };
}

function readVisibleDeltaPage(
  projection: CurrentTranscriptProjection,
  cursor: VisibleMessageCursor,
  range: VisibleDeltaRange,
  bounds: {
    endExclusive: number;
    maxBytes: number;
    maxMessages: number;
    projection?: VisibleMessageDeltaReadOptions["projection"];
  },
): VisibleDeltaPage {
  if (bounds.projection === "touched-files") {
    return readTouchedFilesVisibleDeltaPage(projection, cursor, range, bounds);
  }
  const metadata = readVisibleDeltaMetadata(projection, range, bounds);
  let serializedBytes = 0;
  let selectedCount = 0;
  for (const row of metadata) {
    if (
      selectedCount >= bounds.maxMessages ||
      serializedBytes + row.serialized_bytes > bounds.maxBytes
    ) {
      break;
    }
    serializedBytes += row.serialized_bytes;
    selectedCount += 1;
  }
  const selected = metadata.slice(0, selectedCount);
  const lastSelected = selected.at(-1);
  const lastEventSeq = lastSelected?.event_seq ?? cursor.lastEventSeq;
  const lastMessagePosition = lastSelected?.message_position ?? cursor.lastMessagePosition;
  const keptSelected = selected.filter((row) => row.message_position < range.start);
  const events =
    selectedCount === 0
      ? []
      : readVisibleDeltaPayload(
          projection,
          keptSelected.length === 0
            ? { start: range.start, endExclusive: lastMessagePosition + 1 }
            : { positions: selected.map((row) => row.message_position) },
        );
  const requiredBytes =
    selectedCount === 0 && metadata[0] ? metadata[0].serialized_bytes : undefined;
  return {
    kind: "page",
    cursor: encodeVisibleMessageCursor({ ...cursor, lastEventSeq, lastMessagePosition }),
    events,
    hasMore: selectedCount < metadata.length,
    ...(requiredBytes !== undefined ? { requiredBytes } : {}),
    serializedBytes,
  };
}

const SKIPPED_TOUCHED_FILES_NAVIGATION_ROLES = [
  JSON.stringify({ navigation: { message: { role: "toolResult" } } }),
  JSON.stringify({ navigation: { message: { role: "user" } } }),
  JSON.stringify({ navigation: { message: { role: "custom" } } }),
];

function selectVisibleDeltaRangeRows(
  projection: CurrentTranscriptProjection,
  range: VisibleDeltaRange,
  bounds: { endExclusive: number; maxMessages: number },
) {
  const limit = bounds.maxMessages + 1;
  const keptHead = range.kept.slice(0, limit);
  const rows = selectMessageRows(projection.database, projection.resolved.sessionId, {
    start: keptHead[0] ?? range.start,
    endExclusive: bounds.endExclusive,
  });
  return (
    keptHead.length === 0
      ? rows
      : rows.where((eb) =>
          eb.or([
            eb("active.message_position", ">=", range.start),
            eb(
              "active.message_position",
              "in",
              /* kysely-allow-raw: Retained positions are numeric on both engines and use one binding. */
              sql<number>`(SELECT CAST(value AS BIGINT) FROM ${jsonArrayElements(projection.database.db, sql.val(JSON.stringify(keptHead)))})`,
            ),
          ]),
        )
  ).limit(limit);
}

function readTouchedFilesVisibleDeltaPage(
  projection: CurrentTranscriptProjection,
  cursor: VisibleMessageCursor,
  range: VisibleDeltaRange,
  bounds: { endExclusive: number; maxBytes: number; maxMessages: number },
): VisibleDeltaPage {
  const selection = selectVisibleDeltaRangeRows(projection, range, bounds);
  const isSqlite = !isPostgresSqlConnection(projection.database.db);
  const metadata = executeSqliteQuerySync(
    projection.database.db,
    selectMessageMetadata(selection).select((eb) => {
      const skipPayload = isSqlite
        ? eb.and([
            eb("event.event_json", "is", null),
            eb("event.event_zstd", "is not", null),
            eb("event.navigation_type", "=", "message"),
            eb("event.navigation_valid", "=", 1),
            eb.or([
              eb("event.message_role", "in", ["toolResult", "user", "custom"]),
              eb("event.message_role", "is", null),
            ]),
            eb(
              jsonObjectFieldsForScan(
                projection.database.db,
                eb.fn.coalesce("event.navigation_json", eb.val("{}")),
                { navigation: { message: { role: true } } },
              ),
              "in",
              SKIPPED_TOUCHED_FILES_NAVIGATION_ROLES,
            ),
          ])
        : eb.val(false);
      return [eb.case().when(skipPayload).then(1).else(0).end().as("skip_payload")];
    }),
  ).rows;
  const scanned = metadata.slice(0, bounds.maxMessages);
  const maxInspectedBytes = Math.max(bounds.maxBytes * 4, bounds.maxBytes);
  let hasMore = metadata.length > bounds.maxMessages;
  let serializedBytes = 0;
  let inspectedBytes = 0;
  let lastEventSeq = cursor.lastEventSeq;
  let lastMessagePosition = cursor.lastMessagePosition;
  let requiredBytes: number | undefined;
  const events: VisibleDeltaPage["events"] = [];
  let index = 0;
  while (index < scanned.length) {
    const entry = scanned[index]!;
    if (entry.skip_payload === 1) {
      lastEventSeq = entry.event_seq;
      lastMessagePosition = entry.message_position;
      index += 1;
      continue;
    }
    if (events.length === 0 && entry.serialized_bytes > bounds.maxBytes) {
      hasMore = true;
      requiredBytes = entry.serialized_bytes;
      break;
    }
    const remainingReturn = bounds.maxBytes - serializedBytes;
    if (
      serializedBytes >= bounds.maxBytes ||
      (events.length > 0 &&
        (entry.serialized_bytes > remainingReturn || remainingReturn < bounds.maxBytes / 2)) ||
      (inspectedBytes > 0 && inspectedBytes + entry.serialized_bytes > maxInspectedBytes)
    ) {
      hasMore = true;
      break;
    }
    const batch: typeof scanned = [];
    let batchBytes = 0;
    const batchBudget = Math.min(remainingReturn, Math.max(1, maxInspectedBytes - inspectedBytes));
    let endIndex = index;
    while (endIndex < scanned.length) {
      const candidate = scanned[endIndex]!;
      if (candidate.skip_payload === 1) {
        endIndex += 1;
        continue;
      }
      if (candidate.serialized_bytes > remainingReturn) {
        break;
      }
      if (batch.length > 0 && batchBytes + candidate.serialized_bytes > batchBudget) {
        break;
      }
      batch.push(candidate);
      batchBytes += candidate.serialized_bytes;
      endIndex += 1;
      if (batchBytes >= batchBudget) {
        break;
      }
    }
    const payloadRows = readVisibleDeltaPayloadRows(projection, {
      positions: batch.map((item) => item.message_position),
    });
    const payloadByPosition = new Map(
      payloadRows.map((row) => [row.message_position, row] as const),
    );
    let stopped = false;
    for (let cursorIndex = index; cursorIndex < endIndex; cursorIndex += 1) {
      const item = scanned[cursorIndex]!;
      if (item.skip_payload === 1) {
        lastEventSeq = item.event_seq;
        lastMessagePosition = item.message_position;
        continue;
      }
      const payloadRow = payloadByPosition.get(item.message_position);
      if (!payloadRow) {
        lastEventSeq = item.event_seq;
        lastMessagePosition = item.message_position;
        continue;
      }
      inspectedBytes += item.serialized_bytes;
      const rawJson = readProjectionTranscriptPayload(projection, payloadRow, item.event_seq);
      if (!mayContainTouchedFileTool(rawJson)) {
        lastEventSeq = item.event_seq;
        lastMessagePosition = item.message_position;
        continue;
      }
      const parsed = asOptionalObjectRecord(JSON.parse(rawJson));
      const parsedMessage = asOptionalObjectRecord(parsed?.message);
      if (!parsed || parsedMessage?.role !== "assistant") {
        lastEventSeq = item.event_seq;
        lastMessagePosition = item.message_position;
        continue;
      }
      if (serializedBytes + item.serialized_bytes > bounds.maxBytes) {
        hasMore = true;
        if (events.length === 0) {
          requiredBytes = item.serialized_bytes;
        }
        stopped = true;
        break;
      }
      serializedBytes += item.serialized_bytes;
      lastEventSeq = item.event_seq;
      lastMessagePosition = item.message_position;
      events.push({
        event: parsed,
        eventSeq: item.event_seq,
        parentId: payloadRow.parent_id,
        seq: item.message_position + 1,
      });
    }
    if (stopped) {
      break;
    }
    index = endIndex;
  }
  return {
    kind: "page",
    cursor: encodeVisibleMessageCursor({ ...cursor, lastEventSeq, lastMessagePosition }),
    events,
    hasMore,
    ...(requiredBytes !== undefined ? { requiredBytes } : {}),
    serializedBytes,
  };
}

function readVisibleDeltaMetadata(
  projection: CurrentTranscriptProjection,
  range: VisibleDeltaRange,
  bounds: { endExclusive: number; maxMessages: number },
) {
  return executeSqliteQuerySync(
    projection.database.db,
    selectMessageMetadata(selectVisibleDeltaRangeRows(projection, range, bounds)),
  ).rows;
}

function readVisibleDeltaPayloadRows(
  projection: CurrentTranscriptProjection,
  selection: MessageRangeSelection,
) {
  const rows = selectMessageRows(projection.database, projection.resolved.sessionId, selection);
  return executeSqliteQuerySync(
    projection.database.db,
    selectMessagePayload(rows)
      .leftJoin("session_transcript_active_events as parent_active", (join) =>
        join
          .onRef("parent_active.session_id", "=", "active.session_id")
          .on((eb) =>
            eb("parent_active.active_position", "=", eb("active.active_position", "-", 1)),
          ),
      )
      .leftJoin("transcript_event_identities as parent_identity", (join) =>
        join
          .onRef("parent_identity.session_id", "=", "parent_active.session_id")
          .onRef("parent_identity.seq", "=", "parent_active.event_seq"),
      )
      .select("parent_identity.event_id as parent_id"),
  ).rows;
}

function readVisibleDeltaPayload(
  projection: CurrentTranscriptProjection,
  selection: MessageRangeSelection,
): VisibleDeltaPage["events"] {
  return readVisibleDeltaPayloadRows(projection, selection).map((row) => {
    const { event, eventSeq, seq } = parseActiveTranscriptMessageRow(row, projection);
    return { event, eventSeq, parentId: row.parent_id, seq };
  });
}

export function readRecentSessionTranscriptMessageEvents(
  scope: SessionTranscriptReadScope,
  options: Parameters<typeof readRecentSessionTranscriptMessageEventsFromProjection>[1],
): SessionTranscriptMessageEventPage {
  return withCurrentProjectionSnapshot(scope, (projection) =>
    readRecentSessionTranscriptMessageEventsFromProjection(projection, options),
  );
}

export function readSessionTranscriptMessageEventPage(
  scope: SessionTranscriptReadScope,
  options: {
    maxMessages: number;
    offset: number;
    offsetFrom?: "start" | "end";
    readOnly?: boolean;
  },
): SessionTranscriptMessageEventPage {
  return withCurrentProjectionSnapshot(
    scope,
    (projection) => {
      const visible = resolveVisibleMessagePositions(projection);
      const totalMessages = visible.total;
      const offset = resolveIntegerOption(options.offset, 0, { min: 0, max: totalMessages });
      const maxMessages = resolveIntegerOption(options.maxMessages, 0, { min: 0 });
      const endExclusive =
        options.offsetFrom === "start"
          ? Math.min(totalMessages, offset + maxMessages)
          : totalMessages - offset;
      const start =
        options.offsetFrom === "start" ? offset : Math.max(0, endExclusive - maxMessages);
      return {
        activeLeafEntryId: projection.state.leafEventId,
        events: readVisibleMessageRange(projection, start, endExclusive),
        totalMessages,
      };
    },
    options,
  );
}

export function readSessionTranscriptBoundedMessageTailPage(
  scope: SessionTranscriptReadScope,
  options: SessionTranscriptBoundedMessageTailOptions,
): SessionTranscriptBoundedMessageTailPage {
  return withCurrentProjectionSnapshot(
    scope,
    (projection) => readSessionTranscriptBoundedMessageTailPageFromProjection(projection, options),
    options,
  );
}
