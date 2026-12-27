import { createChannelHistoryWindow, type HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";

type Entry = HistoryEntry & {
  source?: { senderId: string; tenantId?: string; editedAt?: number };
};

export function createMSTeamsGroupHistory(limit: number) {
  const histories = new Map<string, Entry[]>();
  const history = createChannelHistoryWindow({ historyMap: histories });
  const retained = new Set<{ key: string; rows: Entry[] }>();

  function edit(
    key: string,
    messageId: string,
    senderId: string,
    tenantId: string | undefined,
    body: string,
    timestamp?: number,
  ) {
    const update = (rows: Entry[]) => {
      const row = rows.find((entry) => entry.messageId === messageId);
      const source = row?.source;
      if (!row || !source || source.senderId !== senderId || source.tenantId !== tenantId) {
        return;
      }
      if ((timestamp ?? 0) < (source.editedAt ?? 0)) {
        return;
      }
      row.body = body;
      source.editedAt = timestamp;
    };
    update(histories.get(key) ?? []);
    for (const window of retained) {
      if (window.key === key) {
        update(window.rows);
      }
    }
  }

  function moveRoot(channel: string, thread: string, rootId: string) {
    const root = history
      .capture({ historyKey: channel, limit })
      .find(({ entry }) => entry.messageId === rootId);
    if (root) {
      history.clear({ historyKey: channel, limit, capturedEntries: [root] });
      history.record({ historyKey: thread, limit, entry: root.entry });
    }
  }

  function pending(key: string, entries?: HistoryEntry[]): GetReplyOptions["pendingGroupHistory"] {
    if (!entries?.length) {
      return undefined;
    }
    const rows = histories.get(key)!.slice(-entries.length);
    const sources = new Map(entries.map((entry, i) => [entry, rows[i]!]));
    return {
      owner: Symbol("msteams-group-history"),
      key,
      limit,
      rowCount: entries.length,
      senders: new WeakMap(entries.map((entry) => [entry, []])),
      includesSender: () => false,
      retainQueuedRows(_pending, until) {
        const window = { key, rows };
        retained.add(window);
        until.addEventListener("abort", () => retained.delete(window), { once: true });
        return (entry) => sources.get(entry)?.body ?? entry.body;
      },
    };
  }

  return { histories, history, edit, moveRoot, pending };
}
