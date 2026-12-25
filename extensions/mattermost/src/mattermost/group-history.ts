import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { MattermostPost } from "./client.js";

type Source = {
  channelId: string;
  senderId: string;
  rootId?: string;
  editedAt?: number;
};

export function createMattermostGroupHistory() {
  const histories = new Map<string, HistoryEntry[]>();
  const sources = new WeakMap<HistoryEntry, Source>();
  const retained = new Set<HistoryEntry[]>();

  function edit(post: MattermostPost) {
    if (
      !post.id ||
      typeof post.message !== "string" ||
      post.delete_at ||
      post.file_ids?.length ||
      normalizeOptionalString(post.type)
    ) {
      return;
    }
    const editedAt = typeof post.edit_at === "number" ? post.edit_at : undefined;
    for (const rows of [histories.values(), retained.values()]) {
      for (const window of rows) {
        const row = window.find((entry) => entry.messageId === post.id);
        const source = row && sources.get(row);
        if (
          row &&
          source &&
          source.senderId === post.user_id &&
          source.channelId === post.channel_id &&
          source.rootId === normalizeOptionalString(post.root_id) &&
          (editedAt ?? 0) >= (source.editedAt ?? 0)
        ) {
          row.body = post.message.trim();
          source.editedAt = editedAt;
        }
      }
    }
  }

  function pending(
    key: string,
    limit: number,
    rows: HistoryEntry[],
    entries?: HistoryEntry[],
  ): GetReplyOptions["pendingGroupHistory"] {
    if (!entries?.length || !rows.some((row) => sources.has(row))) {
      return undefined;
    }
    const selected = new Map(entries.map((entry, index) => [entry, rows[index]!]));
    return {
      owner: Symbol("mattermost-group-history"),
      key,
      limit,
      rowCount: entries.length,
      senders: new WeakMap(entries.map((entry) => [entry, []])),
      includesSender: () => false,
      retainQueuedRows(_pending, until) {
        retained.add(rows);
        until.addEventListener("abort", () => retained.delete(rows), { once: true });
        return (entry) => selected.get(entry)?.body ?? entry.body;
      },
    };
  }

  return { histories, sources, edit, pending };
}
