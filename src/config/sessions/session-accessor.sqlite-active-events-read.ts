import { toErrorObject } from "@openclaw/normalization-core/error-coercion";
import { resolveIntegerOption } from "@openclaw/normalization-core/number-coercion";
import { readStoredSessionRowTranscriptProjection } from "../../gateway/session-row-transcript-preview.js";
import {
  executeSqliteQueryTakeFirstSync,
  iterateSqliteQuerySync,
} from "../../infra/kysely-sync.js";
import { readSessionTranscriptTerminalEvidence } from "../../sessions/transcript-terminal-model.js";
import { findOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import type { TranscriptEvent } from "./session-accessor.sqlite-contract.js";
import { readSessionEntryRow } from "./session-accessor.sqlite-entry-read.js";
import {
  getActiveTranscriptKysely,
  readCurrentProjectionSnapshot,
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
  iterateBoundedVisibleMessageMetadata,
  iterateVisibleMessageMetadata,
  readLatestUsageBoundaryPosition,
  readVisibleMessageRange,
  resolveVisibleMessagePositions,
  resolveTranscriptBoundaryWindow,
} from "./session-accessor.sqlite-reset-window.js";
import type { ResolvedTranscriptScope } from "./session-accessor.sqlite-scope.js";
import { MAX_VISIBLE_MESSAGE_MAX_MESSAGES } from "./session-accessor.sqlite-visible-cursor.js";
import { SYNC_REBUILD_MAX_BYTES, SYNC_REBUILD_MAX_ROWS } from "./session-transcript-index.js";

export function readRecentSessionTranscriptMessageEventsFromProjection(
  projection: CurrentTranscriptProjection,
  options: {
    maxBytes: number;
    maxLines: number;
    maxMessages: number;
    sinceUsageBoundary?: boolean;
  },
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
  // History keeps compacted messages. Status clears usage at each boundary, so stop
  // before decoding any messages at or before the last reset or compaction.
  const boundary = options.sinceUsageBoundary
    ? readLatestUsageBoundaryPosition(projection)
    : undefined;
  let selectedStart = visible.total;
  let bytes = 0;
  for (const row of candidates) {
    if (boundary !== undefined && row.active_position <= boundary) {
      break;
    }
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

export function recoverRewrittenRefreshEvidence(
  database: OpenClawAgentDatabase,
  scope: ResolvedTranscriptScope,
) {
  if (!findOpenClawAgentDatabaseIdentity(database)) {
    return undefined;
  }
  const entry = readSessionEntryRow(database, scope.sessionKey)?.entry;
  if (entry?.sessionId !== scope.sessionId || !entry.fallbackNotice) {
    return undefined;
  }
  const result = readCurrentProjectionSnapshot(database, scope, (projection) => {
    const page = readSessionTranscriptBoundedMessageTailPageFromProjection(projection, {
      maxMessages: SYNC_REBUILD_MAX_ROWS,
      maxBytes: SYNC_REBUILD_MAX_BYTES,
      offset: 0,
    });
    const evidence = readSessionTranscriptTerminalEvidence(
      page.events,
      page.newestContiguousEventCount,
      page.snapshot.boundarySeq,
    );
    return evidence?.terminalModel && evidence.refreshInputKey
      ? {
          ...evidence,
          hasMessages: true,
          lastAssistantMessage: "unknown" as const,
          lastMessagePreview: null,
          indexedSeq: page.snapshot.indexedSeq,
        }
      : undefined;
  });
  return result.kind === "value" ? result.value : undefined;
}

export function readCurrentRowTranscript(projection: CurrentTranscriptProjection) {
  const { database, resolved, state, version } = projection;
  if (version.updatedAt === null || !state.activeMessageCount) {
    return undefined;
  }
  const row = executeSqliteQueryTakeFirstSync(
    database.db,
    getActiveTranscriptKysely(database)
      .selectFrom("session_windows")
      .select(["row_transcript_json", "row_transcript_updated_at"])
      .where("session_id", "=", resolved.sessionId)
      .where("transcript_updated_at", "=", version.updatedAt),
  );
  return readStoredSessionRowTranscriptProjection({
    json: row?.row_transcript_json,
    updatedAt: row?.row_transcript_updated_at,
    transcriptUpdatedAt: version.updatedAt,
    indexedSeq: state.indexedSeq,
  });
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
      ? Array.from(iterateBoundedVisibleMessageMetadata(projection, start, endExclusive, maxBytes))
      : [];
  const oversized = options.oversizedMessageCheck;
  const checked = oversized
    ? {
        hasOversizedMessages:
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
  const missing: number[] = [];
  let newestContiguousEventCount: number | undefined;
  let serializedBytes = 0;
  for (let index = metadata.length - 1; index >= 0; index -= 1) {
    const row = metadata[index]!;
    if (serializedBytes + row.serialized_bytes > maxBytes) {
      newestContiguousEventCount ??= selected.length;
      continue;
    }
    selected.push(row);
    if (row.needsPayload) {
      missing.push(row.event_seq);
    }
    serializedBytes += row.serialized_bytes;
  }
  const payloads = new Map(
    missing.length === 0
      ? []
      : readSnapshotEventRows(projection, missing).map((row) => [row.seq, row]),
  );
  const events = selected
    // oxlint-disable-next-line unicorn/no-array-sort -- This selection is private to the page read.
    .sort((left, right) => left.message_position - right.message_position)
    .flatMap((row) => {
      const payload = row.needsPayload ? payloads.get(row.event_seq) : row;
      return payload === undefined
        ? []
        : [parseActiveTranscriptMessageRow({ ...row, ...payload }, projection)];
    });
  const row =
    options.includeTerminalModel && !offset ? readCurrentRowTranscript(projection) : undefined;
  return {
    ...checked,
    ...(row ? { terminalModel: row.terminalModel } : {}),
    activeLeafEntryId: projection.state.leafEventId,
    events,
    newestContiguousEventCount: newestContiguousEventCount ?? selected.length,
    scannedMessages,
    serializedBytes,
    snapshot,
    totalMessages,
  };
}
