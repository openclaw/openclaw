import { readSessionMessageSequence } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { removePrivateChatDisplay } from "../../lib/chat/private-command-display.ts";
import {
  MAX_CHAT_THUMBNAILS,
  MAX_CHAT_THUMBNAIL_BYTES,
  avatarSourcesSchema,
  boundChatThumbnails,
  chatThumbnailWeight,
  projectChatRowDisplay,
  rowDisplaySchema,
} from "../../lib/chat/row-display-facts.ts";
import {
  isChatTranscriptMetadata,
  isProgressCard,
  isMessageReactionSummary,
} from "../../lib/protocol-validators.generated/transcript.js";
import * as json from "../../lib/snapshot-json.ts";
import {
  chatHeaderSharingSnapshotSchema,
  chatHeaderViewersSnapshotSchema,
} from "./chat-header-viewers-snapshot.ts";
import { chatHistoryTrimOrder, trimmedChatHistoryPagination } from "./chat-history-pagination.ts";
import { projectChatMessageReactions } from "./chat-message-reactions-snapshot.ts";
import { chatSessionStateSnapshotSchema } from "./chat-session-state-snapshot.ts";
import {
  loadChatHistoryStateValidator,
  prewarmedHistoryStateValidator,
} from "./chat-snapshot-prewarm.ts";
import { detailsSnapshotSchema } from "./session-details-snapshot-schema.ts";
import type { ChatSessionSnapshot } from "./session-snapshot-contract.ts";
import { readLiveTerminalRunId } from "./terminal-message-identity.ts";

const residentCoverageSchema = {
  intrinsicSource: json.optionalText,
  recoveryMessageId: json.optionalText,
  newerCursor: json.optionalText,
  hasNewer: json.optionalTrue,
  needsNewerBoundary: json.optionalTrue,
  segments: json.optional(
    json.array(
      json.object(
        {
          sources: json.array(json.text, 400),
          olderCursor: json.optionalText,
          newerCursor: json.optionalText,
          hasOlder: json.boolean,
          hasNewer: json.boolean,
          boundedPacket: json.optionalTrue,
        },
        true,
      ),
      8,
    ),
  ),
};
const completePaginationSchema = json.object(
  {
    ...residentCoverageSchema,
    completeSnapshot: json.optionalTrue,
    hasMore: json.literal(false),
    totalMessages: json.optionalNonnegative,
  },
  true,
);
const morePaginationSchema = json.object(
  {
    ...residentCoverageSchema,
    hasMore: json.literal(true),
    nextOffset: json.optionalNonnegative,
    olderCursor: json.optional(json.nonemptyText),
    needsBoundary: json.optionalTrue,
    totalMessages: json.optionalNonnegative,
  },
  true,
);
const paginationSchema = {
  parse(value: unknown) {
    return asOptionalRecord(value)?.hasMore === true
      ? morePaginationSchema.parse(value)
      : completePaginationSchema.parse(value);
  },
};
const permissionModeSchema = json.enumeration(["read-only", "guarded", "workspace", "full"]);
const snapshotSchema = json.object(
  {
    sessionState: json.optional(chatSessionStateSnapshotSchema),
    details: detailsSnapshotSchema,
    headerViewers: json.optional(chatHeaderViewersSnapshotSchema),
    headerSharing: json.optional(json.nullable(chatHeaderSharingSnapshotSchema)),
    rowDisplay: json.optional(rowDisplaySchema),
    avatarSources: json.optional(avatarSourcesSchema),
    composer: json.optional(
      json.nullable(
        json.object({
          id: json.text,
          provider: json.text,
          name: json.text,
          reasoning: json.optionalBoolean,
          speed: json.optional(
            json.object({
              active: json.boolean,
              currentOverride: json.enumeration(["", "on", "off", "auto", "ultrafast"]),
              label: json.text,
              supported: json.boolean,
            }),
          ),
          thinkingLevel: json.optionalText,
          thinkingDefault: json.optionalText,
          thinkingLevels: json.optional(
            json.array(json.object({ id: json.text, label: json.text }), 30),
          ),
          permissionMode: json.optional(permissionModeSchema),
          defaultPermissionMode: json.optional(permissionModeSchema),
          contextWindowDisplay: json.optional(
            json.object({
              contextWindow: json.optionalText,
              contextWindowDefault: json.optionalText,
              contextWindows: json.optional(
                json.array(
                  json.object({ id: json.text, label: json.text, contextWindow: json.nonnegative }),
                  30,
                ),
              ),
            }),
          ),
        }),
      ),
    ),
    board: json.optional(
      json.nullable(json.object({ snapshot: json.unknown, receivedAtMs: json.nonnegative }, true)),
    ),
    widgetHeights: json.optional(
      json.refine(
        json.record(json.refine(json.number, (height) => height >= 1 && height <= 8000)),
        (heights) => Object.keys(heights).length <= 100,
      ),
    ),
    transcriptMetadata: json.optional(json.checked(isChatTranscriptMetadata)),
    messageReactions: json.optional(
      json.record(json.array(json.checked(isMessageReactionSummary))),
    ),
    progressCard: json.optional(json.nullable(json.checked(isProgressCard))),
    deltaCursor: json.optionalText,
    // Only persisted warm metadata needs its full validator; read admission loads it below.
    historyState: json.optional(json.unknown),
    displayedLeafEntryId: json.optional(json.nullable(json.text)),
    // Message contents are opaque; only the array boundary needs validation.
    messages: json.checked<unknown[]>(Array.isArray),
    pagination: paginationSchema,
    sessionId: json.nullable(json.text),
  },
  true,
);
export const recordSchema = json.refine(
  json.object(
    {
      projectionVersion: json.refine(
        json.number,
        (value) => Number.isSafeInteger(value) && value > 0,
      ),
      savedAt: json.nonnegative,
      sessionId: json.nullable(json.text),
      sessionKey: json.nonemptyText,
      snapshot: snapshotSchema,
    },
    true,
  ),
  (record) => {
    const thumbnails = chatThumbnailWeight(record.snapshot);
    return (
      record.sessionId === record.snapshot.sessionId &&
      thumbnails.count <= MAX_CHAT_THUMBNAILS &&
      thumbnails.bytes <= MAX_CHAT_THUMBNAIL_BYTES
    );
  },
);

export type SessionSnapshotRecord = Omit<json.SnapshotValue<typeof recordSchema>, "snapshot"> & {
  snapshot: ChatSessionSnapshot;
};
const metadataSchema = json.object(
  {
    savedAt: json.nonnegative,
    sessionKey: json.nonemptyText,
    weight: json.nonnegative,
    thumbnailCount: json.defaulted(json.nonnegative, () => 0),
    thumbnailBytes: json.defaulted(json.nonnegative, () => 0),
  },
  true,
);
export const metadataRecordsSchema = json.array(metadataSchema);
export type SessionSnapshotMetadata = json.SnapshotValue<typeof metadataSchema>;
export type PreparedSnapshotRecord = {
  record: SessionSnapshotRecord;
  metadata: SessionSnapshotMetadata;
};

export async function parseSnapshotRecord(
  value: unknown,
  sessionKey?: string,
): Promise<SessionSnapshotRecord | null> {
  const parsed = json.parseSnapshot(recordSchema, value);
  if (!parsed || (sessionKey && parsed.sessionKey !== sessionKey)) {
    return null;
  }
  const historyState = parsed.snapshot.historyState;
  if (historyState !== undefined) {
    // A repeated dynamic import can yield past dispatch even after prewarm evaluated it.
    const isChatHistoryState =
      prewarmedHistoryStateValidator ?? (await loadChatHistoryStateValidator());
    if (!isChatHistoryState(historyState)) {
      return null;
    }
  }
  return { ...parsed, snapshot: { ...parsed.snapshot, historyState } };
}

// Refill history that represented old subagent delivery reports as terminal reply failures.
export const CHAT_SNAPSHOT_PROJECTION_VERSION = 19;
const CHAT_SNAPSHOT_MESSAGE_LIMIT = 80;

export async function createSnapshotRecord(
  sessionKey: string,
  pending: { savedAt: number; snapshot: ChatSessionSnapshot },
): Promise<PreparedSnapshotRecord | null> {
  let snapshot: ChatSessionSnapshot;
  let weight: number;
  try {
    const source = pending.snapshot;
    const changes: Partial<ChatSessionSnapshot> = {};
    let start = Math.max(0, source.messages.length - CHAT_SNAPSHOT_MESSAGE_LIMIT);
    const order = start > 0 ? chatHistoryTrimOrder(source.messages) : undefined;
    const messages = order ? Array.from(order, (index) => source.messages[index]) : source.messages;
    // A history entry can project multiple rows; retain its whole sequence group.
    while (start > 0) {
      const seq = readSessionMessageSequence(messages[start]);
      if (seq === null || seq !== readSessionMessageSequence(messages[start - 1])) {
        break;
      }
      start--;
    }
    if (start > 0) {
      // Display rows are not Gateway page boundaries. Reopen the held oldest
      // source before paging; the original cursor would skip the discarded rows.
      changes.messages = messages.slice(start);
      changes.pagination = trimmedChatHistoryPagination(source.pagination, changes.messages);
    }
    let historyChanged = false;
    const retainedMessages = changes.messages ?? source.messages;
    if (retainedMessages.some((message) => readLiveTerminalRunId(message))) {
      const { reconcileTerminalCanvasMessages } = await import("./chat-thread-canvas.ts");
      const projectedMessages = reconcileTerminalCanvasMessages(retainedMessages);
      if (projectedMessages !== retainedMessages) {
        changes.messages = projectedMessages;
        historyChanged = true;
      }
    }
    if (source.messageReactions) {
      changes.messageReactions = projectChatMessageReactions(
        changes.messages ?? source.messages,
        new Map(Object.entries(source.messageReactions)),
      );
    }
    const rowDisplay = projectChatRowDisplay(
      changes.messages ? { ...source, messages: changes.messages } : source,
    );
    if (rowDisplay !== source.rowDisplay) {
      changes.rowDisplay = rowDisplay;
    }
    const projected = boundChatThumbnails(
      Object.keys(changes).length ? { ...source, ...changes } : source,
    );
    // Pairing credentials stay in the live projection, never the browser's disk cache.
    const serialized = JSON.stringify(projected, (_key, value: unknown) => {
      if (value instanceof Blob) {
        return undefined;
      }
      if (value === projected.messages) {
        return projected.messages.map((message) => {
          const record = asOptionalRecord(message);
          if (!record || !Object.hasOwn(record, "openclawResponsesInputReplay")) {
            return message;
          }
          const { openclawResponsesInputReplay: _replay, ...display } = record;
          return display;
        });
      }
      const sanitized = removePrivateChatDisplay(value);
      historyChanged ||= sanitized !== value;
      return sanitized;
    });
    snapshot = JSON.parse(serialized);
    // Structured clone stores bounded thumbnails alongside the JSON projection.
    // No image decode or object URL creation runs on the snapshot-read path.
    for (const [id, row] of Object.entries(projected.rowDisplay ?? {})) {
      for (const [key, image] of Object.entries(row.images ?? {})) {
        if (image.thumbnail && snapshot.rowDisplay?.[id]?.images?.[key]) {
          snapshot.rowDisplay[id]!.images![key]!.thumbnail = image.thumbnail;
        }
      }
    }
    // A receipt cannot certify history changed by the disk display or privacy projection.
    if (historyChanged) {
      delete snapshot.historyState;
    }
    weight = serialized.length;
  } catch {
    return null;
  }
  const envelope = {
    projectionVersion: CHAT_SNAPSHOT_PROJECTION_VERSION,
    savedAt: pending.savedAt,
    sessionId: pending.snapshot.sessionId,
    sessionKey,
  };
  const thumbnails = chatThumbnailWeight(snapshot);
  return {
    record: { ...envelope, snapshot },
    metadata: {
      savedAt: pending.savedAt,
      sessionKey,
      weight: weight + JSON.stringify(envelope).length,
      thumbnailCount: thumbnails.count,
      thumbnailBytes: thumbnails.bytes,
    },
  };
}
