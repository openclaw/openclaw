import type { GatewayMessageUpdateDispatchData } from "discord-api-types/v10";
import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { type Client, Message } from "../internal/discord.js";
import { formatDiscordMessageHistoryText, resolveDiscordMessageText } from "./message-text.js";

type Edit = GatewayMessageUpdateDispatchData & { revision: bigint };
type EditListener = (edit: Edit) => void;
const active = new WeakMap<Client, Map<string, Set<EditListener>>>();

function parseDiscordRevision(value: unknown): bigint | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const match =
    /^([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:[.]([0-9]{1,6}))?(Z|[+-][0-9]{2}:[0-9]{2})$/u.exec(
      value,
    );
  if (!match) {
    return undefined;
  }
  const [, date, fraction = "", offset] = match;
  const local = new Date(`${date}Z`);
  const timestamp = Date.parse(`${date}${offset}`);
  if (
    !Number.isFinite(timestamp) ||
    !Number.isFinite(local.getTime()) ||
    !local.toISOString().startsWith(`${date}.`)
  ) {
    return undefined;
  }
  return BigInt(timestamp) * 1_000n + BigInt(fraction.padEnd(6, "0"));
}

export function applyDiscordHistoryEdit(client: Client, edit: GatewayMessageUpdateDispatchData) {
  if (!edit.author?.id) {
    return;
  }
  const listeners = active.get(client)?.get(edit.channel_id);
  if (!listeners) {
    return;
  }
  const revision = parseDiscordRevision(edit.edited_timestamp);
  if (revision === undefined) {
    return;
  }
  const caption = { ...edit, revision };
  for (const listener of listeners) {
    listener(caption);
  }
}

export function createDiscordHistoryEditWindow(client: Client, channelId: string) {
  const rows = new Map<
    string,
    {
      authorId: string;
      read: () => string;
      readNewerCaption: (
        reference: bigint,
      ) => { body: string; historyWithoutCaption: string } | undefined;
      apply: EditListener;
    }
  >();
  const apply: EditListener = (edit) => {
    const row = rows.get(edit.id);
    if (row && row.authorId === edit.author?.id) {
      row.apply(edit);
    }
  };
  let subscribers = 0;
  function subscribe(replyTarget?: Message) {
    if (replyTarget) {
      trackReplyTarget(replyTarget);
    }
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
  function track(
    message: Message,
    initial: { historyBody: string; quoteBody: string; historyWithoutCaption: string },
    render: (message: Message) => { historyBody: string; quoteBody: string },
  ) {
    let current = message.rawData;
    let revision =
      parseDiscordRevision(current.edited_timestamp) ?? parseDiscordRevision(current.timestamp);
    let body = initial.historyBody;
    let quote = initial.quoteBody;
    const read = () => body;
    rows.set(message.id, {
      authorId: current.author.id,
      read,
      readNewerCaption: (reference) =>
        revision !== undefined && revision > reference
          ? { body: quote, historyWithoutCaption: initial.historyWithoutCaption }
          : undefined,
      apply(edit) {
        if (revision !== undefined && edit.revision <= revision) {
          return;
        }
        current = {
          ...current,
          content: edit.content ?? current.content,
          mentions: edit.mentions ?? current.mentions,
          embeds: edit.embeds ?? current.embeds,
          components: edit.components ?? current.components,
        };
        const { historyBody, quoteBody } = render(new Message(client, current));
        body = historyBody;
        quote = quoteBody;
        revision = edit.revision;
      },
    });
    return read;
  }
  function trackReplyTarget(replyTarget: Message) {
    const render = (message: Message) => {
      const quoteBody = resolveDiscordMessageText(message, { includeForwarded: true });
      return {
        quoteBody,
        historyBody: formatDiscordMessageHistoryText(message, quoteBody),
      };
    };
    track(
      replyTarget,
      {
        ...render(replyTarget),
        historyWithoutCaption: formatDiscordMessageHistoryText(replyTarget, ""),
      },
      render,
    );
  }
  return {
    subscribe,
    track,
    replyOptions(
      ctx: { InboundHistory?: HistoryEntry[] },
      limit: number,
      replyTarget?: Message,
    ): GetReplyOptions["pendingGroupHistory"] {
      const entries = ctx.InboundHistory ?? [];
      if (!entries.length && !replyTarget) {
        return undefined;
      }
      const sources = new WeakMap<HistoryEntry, () => string>();
      const senders = new WeakMap<HistoryEntry, readonly string[]>();
      const selected = new Set<string>();
      const referenceRevision =
        replyTarget &&
        (parseDiscordRevision(replyTarget.rawData.edited_timestamp) ??
          parseDiscordRevision(replyTarget.rawData.timestamp));
      let editableReplyTarget: NonNullable<GetReplyOptions["pendingGroupHistory"]>["replyTarget"];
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
      if (replyTarget?.author && referenceRevision !== undefined) {
        const id = replyTarget.id;
        if (!rows.has(id)) {
          trackReplyTarget(replyTarget);
        }
        const row = rows.get(id);
        if (row?.authorId === replyTarget.author.id) {
          const entry = entries.find((candidate) => candidate.messageId === id) ?? {
            messageId: id,
            sender: replyTarget.author.username,
            body: row.read(),
          };
          selected.add(id);
          sources.set(entry, row.read);
          editableReplyTarget = {
            entry,
            readNewerCaption: () => row.readNewerCaption(referenceRevision),
          };
        }
      }
      for (const id of rows.keys()) {
        if (!selected.has(id)) {
          rows.delete(id);
        }
      }
      if (!entries.length && !editableReplyTarget) {
        return undefined;
      }
      return {
        owner: Symbol("discord-native-history-selection"),
        key: channelId,
        limit,
        replyTarget: editableReplyTarget,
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
