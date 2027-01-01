import { readSessionMessageSequence } from "@openclaw/gateway-client/browser";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { removePrivateChatDisplay } from "../../lib/chat/private-command-display.ts";
import {
  boundChatThumbnails,
  chatThumbnailWeight,
  projectChatRowDisplay,
} from "../../lib/chat/row-display-facts.ts";
import { chatHistoryTrimOrder, trimmedChatHistoryPagination } from "./chat-history-pagination.ts";
import { projectChatMessageReactions } from "./chat-message-reactions-snapshot.ts";
import type { ChatSessionSnapshot } from "./session-message-cache.ts";
import type { PreparedSnapshotRecord } from "./session-snapshot-record.ts";
import { readLiveTerminalDisposition, readLiveTerminalRunId } from "./terminal-message-identity.ts";

export const CHAT_SNAPSHOT_PROJECTION_VERSION = 21;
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
    while (start > 0) {
      const seq = readSessionMessageSequence(messages[start]);
      if (seq === null || seq !== readSessionMessageSequence(messages[start - 1])) {
        break;
      }
      start--;
    }
    if (start > 0) {
      changes.messages = messages.slice(start);
      changes.pagination = trimmedChatHistoryPagination(source.pagination);
    }
    const pagination = changes.pagination ?? source.pagination;
    if (pagination.hasMore && pagination.boundedTail) {
      const { boundedTail: _boundedTail, ...stored } = pagination;
      changes.pagination = stored;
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
    const serialized = JSON.stringify(projected, (_key, value: unknown) => {
      if (value instanceof Blob) {
        return undefined;
      }
      if (value === projected.messages) {
        return projected.messages.map((message) => {
          const record = asOptionalRecord(message);
          if (!record) {
            return message;
          }
          const disposition = readLiveTerminalDisposition(record);
          const runId = disposition ? readLiveTerminalRunId(record) : null;
          if (!runId && !Object.hasOwn(record, "openclawResponsesInputReplay")) {
            return message;
          }
          const { openclawResponsesInputReplay: _replay, ...display } = record;
          return runId && disposition
            ? { ...display, openclawLiveTerminal: { runId, disposition } }
            : display;
        });
      }
      const sanitized = removePrivateChatDisplay(value);
      historyChanged ||= sanitized !== value;
      return sanitized;
    });
    snapshot = JSON.parse(serialized);
    for (const [id, row] of Object.entries(projected.rowDisplay ?? {})) {
      for (const [key, image] of Object.entries(row.images ?? {})) {
        if (image.thumbnail && snapshot.rowDisplay?.[id]?.images?.[key]) {
          snapshot.rowDisplay[id]!.images![key]!.thumbnail = image.thumbnail;
        }
      }
    }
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
