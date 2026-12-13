import { createChannelHistoryWindow, type HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";

export type LineHistoryEntry = HistoryEntry & {
  line?: { userId: string; messageId: string; editedAt?: number };
};
type Histories = Map<string, LineHistoryEntry[]>;
type PendingHistory = NonNullable<GetReplyOptions["pendingGroupHistory"]>;
const reservedEntries = new WeakSet<HistoryEntry>();
const queued = new WeakMap<Histories, Set<(key: string) => LineHistoryEntry[]>>();

export function editLineGroupHistory(
  histories: Histories,
  key: string,
  userId: string,
  messageId: string,
  timestamp: number,
  body: string,
) {
  const matches = ({ line }: LineHistoryEntry) =>
    line?.userId === userId && line.messageId === messageId;
  let row = histories.get(key)?.find(matches);
  for (const read of queued.get(histories) ?? []) {
    if (row) {
      break;
    }
    row = read(key).find(matches);
  }
  if (row?.line && timestamp >= (row.line.editedAt ?? row.timestamp ?? 0)) {
    row.body = body;
    row.line.editedAt = timestamp;
  }
}

export function reserveLineGroupHistory(
  historyMap: Histories | undefined,
  historyKey: string | undefined,
  limit: number,
): {
  inboundHistory?: HistoryEntry[];
  pendingGroupHistory?: PendingHistory;
  commit: () => void;
  release: () => void;
} {
  if (!historyMap || !historyKey || limit <= 0) {
    return { commit: () => {}, release: () => {} };
  }
  const consumedEntries = (historyMap.get(historyKey) ?? []).filter(
    (entry) => !reservedEntries.has(entry),
  );
  for (const entry of consumedEntries) {
    reservedEntries.add(entry);
  }
  const inboundHistory = createChannelHistoryWindow({
    historyMap: new Map([[historyKey, consumedEntries]]),
  }).buildInboundHistory({
    historyKey,
    limit,
  });
  const sources = new Map<HistoryEntry, LineHistoryEntry>();
  const senders = new WeakMap<HistoryEntry, readonly string[]>();
  const visible = consumedEntries.slice(-limit);
  for (const [i, entry] of (inboundHistory ?? []).entries()) {
    const source = visible[i]!;
    sources.set(entry, source);
    senders.set(entry, source.line ? [source.line.userId] : []);
  }
  const pendingGroupHistory: PendingHistory | undefined = sources.size
    ? {
        owner: Symbol("line-group-history"),
        key: historyKey,
        limit,
        rowCount: sources.size,
        senders,
        includesSender: () => false,
        retainQueuedRows(pending, until) {
          const windows = queued.get(historyMap) ?? new Set<(key: string) => LineHistoryEntry[]>();
          queued.set(historyMap, windows);
          const read = (key: string) =>
            key === historyKey ? pending().flatMap((entry) => sources.get(entry) ?? []) : [];
          windows.add(read);
          until.addEventListener("abort", () => windows.delete(read), { once: true });
          return (entry) => sources.get(entry)?.body ?? entry.body;
        },
      }
    : undefined;
  let settled = false;
  const settle = () => {
    if (settled) {
      return false;
    }
    settled = true;
    for (const entry of consumedEntries) {
      reservedEntries.delete(entry);
    }
    return true;
  };
  return {
    inboundHistory,
    pendingGroupHistory,
    commit: () => {
      if (!settle() || consumedEntries.length === 0) {
        return;
      }
      const consumed = new Set(consumedEntries);
      const kept = (historyMap.get(historyKey) ?? []).filter((entry) => !consumed.has(entry));
      if (kept.length > 0) {
        historyMap.set(historyKey, kept);
      } else {
        historyMap.delete(historyKey);
      }
    },
    release: () => {
      settle();
    },
  };
}
