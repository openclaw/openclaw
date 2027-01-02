import type { ChatItem, MessageGroup } from "../../../lib/chat/chat-types.ts";
import {
  prepareChatMessageRender,
  type ChatMessageRenderPreparation,
} from "../../../lib/chat/message-display.ts";
import { resolveMessageVisibleContent } from "../../../lib/chat/message-visibility.ts";
import { resolveAssistantReplyPhase } from "../chat-assistant-reply.ts";
import type { SystemEventRenderItem } from "../chat-system-event-grouping.ts";
import { persistedMessageEntryId } from "../chat-thread-items.ts";
import {
  isSessionActivityGroup,
  isInterSessionMessage,
  readInterSessionSummary,
} from "../chat-turn-boundary.ts";

type ChatPositionMarker = {
  id: string;
  role: "user" | "assistant";
  anchorId: string;
  message: unknown;
};

export type ChatPositionIndex = Readonly<{
  markers: readonly Readonly<ChatPositionMarker>[];
  markerIdsByMessageId: ReadonlyMap<string, string>;
  resolveLiveMessage?: (message: unknown) => unknown;
}>;

type RenderItem = SystemEventRenderItem;
type ChatStreamPart = Extract<ChatItem, { kind: "stream" }>;

const streamPreparations = new WeakMap<ChatStreamPart, ChatMessageRenderPreparation>();

export function prepareChatStreamRender(part: ChatStreamPart) {
  let prepared = streamPreparations.get(part);
  if (!prepared) {
    prepared = prepareChatMessageRender({
      role: "assistant",
      content: [
        ...(part.thinking ? [{ type: "thinking", thinking: part.thinking }] : []),
        { type: "text", text: part.text },
      ],
      timestamp: part.startedAt,
    });
    streamPreparations.set(part, prepared);
  }
  return prepared;
}

export function isVisibleChatStream(part: ChatStreamPart): boolean {
  const prepared = prepareChatStreamRender(part);
  return (
    resolveMessageVisibleContent(prepared.message, prepared.normalizedMessage) === "non-text" ||
    Boolean(prepared.displayMarkdown.trim())
  );
}

export function projectChatPositions(
  items: Iterable<RenderItem>,
  expandedWork: ReadonlyMap<string, boolean>,
  messageRowKeysById: Map<string, string>,
  searchActive = false,
): ChatPositionIndex {
  const markers = new Map<string, ChatPositionMarker>();
  const markerIdsByMessageId = new Map<string, string>();
  const add = (
    id: string,
    role: ChatPositionMarker["role"],
    messageId: string,
    message: unknown,
    rowKey: string,
  ) => {
    const marker = markers.get(id);
    if (marker) {
      if (
        role !== "assistant" ||
        resolveAssistantReplyPhase(message) !== "commentary" ||
        resolveAssistantReplyPhase(marker.message) !== "final_answer"
      ) {
        marker.message = message;
      }
    } else {
      markers.set(id, { id, role, anchorId: messageId, message });
    }
    markerIdsByMessageId.set(messageId, id);
    if (!messageRowKeysById.has(messageId)) {
      messageRowKeysById.set(messageId, rowKey);
    }
  };
  const group = (item: MessageGroup, rowKey: string) => {
    if (
      isSessionActivityGroup(item) &&
      !isInterSessionMessage(item.messages[0]?.message) &&
      !searchActive &&
      !expandedWork.get("session-activity:" + item.key)
    ) {
      return;
    }
    if ((item.role !== "user" && item.role !== "assistant") || item.visibleContent === "none") {
      return;
    }
    for (const source of item.messages) {
      if (
        !source.hasVisibleContent ||
        (!searchActive &&
          readInterSessionSummary(source.message) &&
          !expandedWork.get("session-activity:" + source.key))
      ) {
        continue;
      }
      const messageId = persistedMessageEntryId(source.message) ?? source.key;
      const markerId =
        item.role === "user"
          ? messageId
          : item.runId
            ? `run:${item.runId}`
            : (persistedMessageEntryId(item.messages[0]?.message) ?? item.key);
      add(markerId, item.role, messageId, source.message, rowKey);
    }
  };
  const visit = (item: RenderItem, rowKey: string) => {
    if (item.kind === "group") {
      group(item, rowKey);
    } else if (item.kind === "agent-run-frame") {
      for (const part of item.parts) {
        visit(part, rowKey);
      }
    } else if (item.kind === "activity-run") {
      for (const part of item.groups) {
        group(part, rowKey);
      }
    } else if (item.kind === "work-group" && expandedWork.get(item.key)) {
      for (const part of item.groups) {
        group(part, rowKey === item.key ? `${item.key}:${part.key}` : rowKey);
      }
    } else if (item.kind === "stream-run") {
      for (const part of item.parts) {
        if (part.kind !== "stream") {
          continue;
        }
        if (!isVisibleChatStream(part)) {
          continue;
        }
        add(
          item.runId ? `run:${item.runId}` : item.key,
          "assistant",
          part.key,
          prepareChatStreamRender(part).message,
          rowKey,
        );
      }
    }
  };
  for (const item of items) {
    visit(item, item.key);
  }
  return { markers: [...markers.values()], markerIdsByMessageId };
}
