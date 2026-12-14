import type { GatewayMessageUpdateDispatchData } from "discord-api-types/v10";
import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { type Client, Message } from "../internal/discord.js";

type Edit = GatewayMessageUpdateDispatchData & { content: string };
type EditListener = (edit: Edit) => void;
const active = new WeakMap<Client, Map<string, Set<EditListener>>>();

export function applyDiscordHistoryEdit(client: Client, edit: GatewayMessageUpdateDispatchData) {
  if (
    !edit.author?.id ||
    typeof edit.edited_timestamp !== "string" ||
    typeof edit.content !== "string"
  ) {
    return;
  }
  const caption = { ...edit, content: edit.content };
  for (const listener of active.get(client)?.get(edit.channel_id) ?? []) {
    listener(caption);
  }
}

export function createDiscordHistoryEditWindow(client: Client, channelId: string) {
  const rows = new Map<string, { authorId: string; read: () => string; apply: EditListener }>();
  const apply: EditListener = (edit) => {
    const row = rows.get(edit.id);
    if (row && row.authorId === edit.author?.id) {
      row.apply(edit);
    }
  };
  let subscribers = 0;
  function subscribe() {
    const channels = active.get(client) ?? new Map<string, Set<EditListener>>();
    const listeners = channels.get(channelId) ?? new Set<EditListener>();
    active.set(client, channels);
    channels.set(channelId, listeners);
    listeners.add(apply);
    subscribers++;
    return () => {
      if (--subscribers === 0) {
        listeners.delete(apply);
        if (listeners.size === 0) {
          channels.delete(channelId);
        }
      }
    };
  }
  return {
    subscribe,
    track(message: Message, initialBody: string, render: (message: Message) => string) {
      const original = message.rawData;
      let body = initialBody;
      const read = () => body;
      rows.set(message.id, {
        authorId: original.author.id,
        read,
        apply(edit) {
          body = render(
            new Message(client, {
              ...original,
              content: edit.content,
              mentions: edit.mentions ?? original.mentions,
            }),
          );
        },
      });
      return read;
    },
    replyOptions(
      ctx: { InboundHistory?: HistoryEntry[] },
      limit: number,
    ): GetReplyOptions["pendingGroupHistory"] {
      const entries = ctx.InboundHistory;
      if (!entries?.length) {
        return undefined;
      }
      const sources = new WeakMap<HistoryEntry, () => string>();
      const senders = new WeakMap<HistoryEntry, readonly string[]>();
      const selected = new Set<string>();
      for (const entry of entries) {
        const id = entry.messageId;
        const row = id ? rows.get(id) : undefined;
        if (!id || !row) {
          return undefined;
        }
        selected.add(id);
        sources.set(entry, row.read);
        senders.set(entry, [row.authorId]);
      }
      for (const id of rows.keys()) {
        if (!selected.has(id)) {
          rows.delete(id);
        }
      }
      return {
        owner: Symbol("discord-native-history-selection"),
        key: channelId,
        limit,
        get rowCount() {
          return ctx.InboundHistory?.length ?? 0;
        },
        senders,
        includesSender: () => false,
        retainQueuedRows(_pending, until) {
          until.addEventListener("abort", subscribe(), { once: true });
          return (entry) => sources.get(entry)?.() ?? entry.body;
        },
      };
    },
  };
}

export type DiscordHistoryEditWindow = ReturnType<typeof createDiscordHistoryEditWindow>;
