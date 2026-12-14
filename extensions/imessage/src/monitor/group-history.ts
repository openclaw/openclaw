import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { normalizeIMessageHandle } from "../targets.js";
import { combineIMessagePayloads } from "./coalesce.js";
import type { IMessagePayload } from "./types.js";

export type IMessageHistoryEntry = HistoryEntry & {
  parts?: IMessagePayload[];
  placeholder?: string;
};

export function createIMessageGroupHistory() {
  const histories = new Map<string, IMessageHistoryEntry[]>();
  const retained = new Set<{ key: string; rows: IMessageHistoryEntry[] }>();
  const owner = Symbol("imessage-group-history");
  const buffered = new Map<string, IMessagePayload & { watchChatId?: number }>();

  function buffer(message: Record<string, unknown>, delivered = false) {
    const { guid, id, chat_id, sender } = message;
    if (
      typeof guid !== "string" ||
      typeof id !== "number" ||
      typeof chat_id !== "number" ||
      typeof sender !== "string" ||
      message.is_from_me
    ) {
      return undefined;
    }
    const original = buffered.get(guid);
    if (original && !delivered) {
      return undefined;
    }
    if (
      original?.id === id &&
      (original.chat_id === chat_id || original.chat_id === 0) &&
      normalizeIMessageHandle(original.sender ?? "") === normalizeIMessageHandle(sender)
    ) {
      original.watchChatId = original.chat_id;
      original.chat_id = chat_id;
      return undefined;
    }
    buffered.set(guid, { guid, id, chat_id, sender });
    return () => buffered.delete(guid);
  }

  function release(entries: readonly { message: IMessagePayload }[], flushed = false) {
    for (const { message } of entries) {
      if (!message.guid) {
        continue;
      }
      const original = buffered.get(message.guid);
      buffered.delete(message.guid);
      if (flushed && original?.text != null) {
        edit(original);
      }
    }
  }

  function edit(message: IMessagePayload) {
    if (
      !message.guid ||
      !message.sender ||
      message.chat_id == null ||
      message.is_from_me ||
      message.id == null ||
      typeof message.text !== "string"
    ) {
      return;
    }
    const key = String(message.chat_id);
    const sender = normalizeIMessageHandle(message.sender);
    const original = buffered.get(message.guid);
    if (
      original &&
      original.id === message.id &&
      (original.chat_id === message.chat_id || original.watchChatId === message.chat_id) &&
      normalizeIMessageHandle(original.sender ?? "") === sender
    ) {
      original.text = message.text;
    }
    const rows = new Set(histories.get(key));
    for (const window of retained) {
      if (window.key === key) {
        for (const row of window.rows) {
          rows.add(row);
        }
      }
    }
    for (const row of rows) {
      if (!sender || row.sender !== sender || !row.parts) {
        continue;
      }
      const part = row.parts.find((p) => p.id === message.id && p.guid === message.guid);
      if (part) {
        part.text = message.text.trim();
        const text = combineIMessagePayloads(row.parts).text;
        row.body = [text, row.placeholder].filter(Boolean).join("\n");
      }
    }
  }

  function pending(
    key: string,
    rows: IMessageHistoryEntry[],
    entries: HistoryEntry[],
    limit: number,
  ): GetReplyOptions["pendingGroupHistory"] {
    const sources = new Map(rows.map((row) => [row.messageId, row]));
    return {
      owner,
      key,
      limit,
      rowCount: entries.length,
      senders: new WeakMap(entries.map((entry) => [entry, [entry.sender]])),
      includesSender: () => false,
      retainQueuedRows(_pending, until) {
        const window = { key, rows };
        retained.add(window);
        until.addEventListener("abort", () => retained.delete(window), { once: true });
        return (entry) => {
          const source = entry.messageId && sources.get(entry.messageId);
          return source && source.sender === entry.sender ? source.body : entry.body;
        };
      },
    };
  }
  return {
    histories,
    edit,
    pending,
    buffer,
    release,
    discard: (guid: string) => buffered.delete(guid),
  };
}
