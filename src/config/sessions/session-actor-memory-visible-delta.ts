import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import type { VisibleMessageDeltaReadOptions } from "./session-accessor.sqlite-contract.js";
import {
  createVisibleMessageCursor,
  encodeVisibleMessageCursor,
  hasVisibleResetBoundaryChanged,
  normalizeVisibleDeltaLimits,
  parseVisibleMessageCursor,
  withVisibleResetBoundary,
  type VisibleMessageCursor,
} from "./session-accessor.sqlite-visible-cursor.js";
import type { SessionTranscriptVisibleMessageDeltaResult } from "./session-accessor.types.js";
import {
  createSessionActorMemoryHistoryNavigation,
  type SessionActorMemoryHistoryRow,
} from "./session-actor-memory-history-navigation.js";
import type { SessionActorMemoryHistoryScope } from "./session-actor-memory-history-projection.js";
import type { SessionActorMemoryWindow } from "./session-actor-memory-state.js";
import { mayContainTouchedFileTool } from "./session-touched-file-tools.js";
import { SessionTranscriptReadFenceError } from "./session-transcript-read-fence-error.js";

type VisibleDeltaResetReason = Extract<
  SessionTranscriptVisibleMessageDeltaResult,
  { kind: "reset" }
>["reason"];

type VisibleNavigation = {
  version: SessionActorMemoryWindow["hot"]["transcript"]["version"];
  beforeRawSeq: number | undefined;
  active: SessionActorMemoryHistoryRow[];
  messages: SessionActorMemoryHistoryRow[];
  resetMessages: SessionActorMemoryHistoryRow[];
  latestResetRawSeq: number | null;
  latestResetId: string | undefined;
};

const readerNavigation = new WeakMap<object, VisibleNavigation>();

function visibleNavigation(
  window: SessionActorMemoryWindow,
  scope: SessionActorMemoryHistoryScope,
) {
  const beforeRawSeq = scope.readFence?.beforeRawSeq;
  const cached = scope.readIdentity && readerNavigation.get(scope.readIdentity);
  if (cached?.version === window.hot.transcript.version && cached.beforeRawSeq === beforeRawSeq) {
    return cached;
  }
  const { active, retainedMessages, boundaryActivePosition, latestResetRawSeq, latestResetId } =
    createSessionActorMemoryHistoryNavigation(window);
  const messages = active.filter((row) => row.messagePosition !== null);
  const resetMessages =
    boundaryActivePosition === undefined
      ? messages
      : [
          ...retainedMessages,
          ...messages.filter((row) => row.activePosition > boundaryActivePosition),
        ];
  const navigation = {
    version: window.hot.transcript.version,
    beforeRawSeq,
    active,
    messages,
    resetMessages,
    latestResetRawSeq,
    latestResetId,
  };
  if (scope.readIdentity) {
    readerNavigation.set(scope.readIdentity, navigation);
  }
  return navigation;
}

function resumeResetWindow(rows: SessionActorMemoryHistoryRow[], position: number) {
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (rows[mid]!.messagePosition! <= position) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

export function readSessionActorMemoryVisibleDelta(
  window: SessionActorMemoryWindow,
  scope: SessionActorMemoryHistoryScope,
  limits: VisibleMessageDeltaReadOptions,
): SessionTranscriptVisibleMessageDeltaResult {
  const { maxBytes, maxMessages, start } = normalizeVisibleDeltaLimits(limits);
  const generation = window.hot.transcript.version.generation;
  const sessionId = window.hot.entry?.sessionId;
  if (!generation || !sessionId) {
    return { kind: "missing" };
  }
  const navigation = visibleNavigation(window, scope);
  const latestReset =
    navigation.latestResetRawSeq === null
      ? null
      : {
          seq: navigation.latestResetRawSeq,
          ...(navigation.latestResetId !== undefined ? { event_id: navigation.latestResetId } : {}),
        };
  const parsed = limits.cursor === undefined ? undefined : parseVisibleMessageCursor(limits.cursor);
  const freshCursor = (): VisibleMessageCursor => {
    const initial = createVisibleMessageCursor({ agentId: scope.agentId, sessionId, generation });
    return start !== "reset-window" && parsed?.resetBoundarySeq === undefined
      ? initial
      : withVisibleResetBoundary(initial, latestReset);
  };
  const reset = (reason: VisibleDeltaResetReason): SessionTranscriptVisibleMessageDeltaResult => ({
    kind: "reset",
    cursor: encodeVisibleMessageCursor(freshCursor()),
    reason,
  });
  const cursor = limits.cursor === undefined ? freshCursor() : parsed;
  if (!cursor) {
    return reset("invalid_cursor");
  }
  if (cursor.agentId !== scope.agentId || cursor.sessionId !== sessionId) {
    return reset("scope_mismatch");
  }
  const sameGeneration = cursor.generation === generation;
  const resetChanged =
    cursor.resetBoundarySeq !== undefined &&
    hasVisibleResetBoundaryChanged(cursor, latestReset, sameGeneration);
  if (!sameGeneration) {
    return reset(resetChanged ? "session_reset" : "generation_mismatch");
  }
  if (
    scope.readFence &&
    (cursor.lastMessagePosition >= scope.readFence.beforeActiveMessagePosition ||
      (cursor.resetBoundarySeq ?? -1) >= scope.readFence.beforeRawSeq)
  ) {
    throw new SessionTranscriptReadFenceError(
      "Transcript read cursor has crossed the current-turn admission fence",
    );
  }
  if (resetChanged) {
    return reset("session_reset");
  }
  const { messages, resetMessages } = navigation;
  if (
    cursor.lastEventSeq >= 0 &&
    messages[cursor.lastMessagePosition]?.rawSeq !== cursor.lastEventSeq
  ) {
    return reset(
      messages.some((row) => row.rawSeq === cursor.lastEventSeq)
        ? "anchor_moved"
        : "anchor_missing",
    );
  }
  const unread = cursor.resetBoundarySeq === undefined ? messages : resetMessages;
  const next =
    unread === messages
      ? cursor.lastMessagePosition + 1
      : resumeResetWindow(unread, cursor.lastMessagePosition);
  const isTouchedFiles = limits.projection === "touched-files";
  const maxInspectedBytes = Math.max(maxBytes * 4, maxBytes);
  let serializedBytes = 0;
  let inspectedBytes = 0;
  let scannedMessages = 0;
  let hasMore = false;
  let requiredBytes: number | undefined;
  let lastEventSeq = cursor.lastEventSeq;
  let lastMessagePosition = cursor.lastMessagePosition;
  const events: Extract<SessionTranscriptVisibleMessageDeltaResult, { kind: "page" }>["events"] =
    [];
  for (let index = next; index < unread.length; index++) {
    const row = unread[index]!;
    if (isTouchedFiles) {
      if (scannedMessages >= maxMessages) {
        hasMore = true;
        break;
      }
      scannedMessages += 1;
      const message = asOptionalObjectRecord(asOptionalObjectRecord(row.event)?.message);
      if (message?.role !== "assistant") {
        lastEventSeq = row.rawSeq;
        lastMessagePosition = row.messagePosition!;
        continue;
      }
      if (inspectedBytes > 0 && inspectedBytes + row.serializedBytes > maxInspectedBytes) {
        hasMore = true;
        break;
      }
      inspectedBytes += row.serializedBytes;
      if (!mayContainTouchedFileTool(row.eventJson)) {
        lastEventSeq = row.rawSeq;
        lastMessagePosition = row.messagePosition!;
        continue;
      }
    }
    if (events.length >= maxMessages || serializedBytes + row.serializedBytes > maxBytes) {
      hasMore = true;
      if (!events.length) {
        requiredBytes = row.serializedBytes;
      }
      break;
    }
    serializedBytes += row.serializedBytes;
    lastEventSeq = row.rawSeq;
    lastMessagePosition = row.messagePosition!;
    events.push({
      event: row.event,
      eventSeq: row.rawSeq,
      seq: row.messagePosition! + 1,
      parentId: navigation.active[row.activePosition - 1]?.node?.id ?? null,
    });
  }
  return {
    kind: "page",
    cursor: encodeVisibleMessageCursor({ ...cursor, lastEventSeq, lastMessagePosition }),
    events,
    hasMore,
    serializedBytes,
    ...(requiredBytes === undefined ? {} : { requiredBytes }),
  };
}
