import { createChannelHistoryWindow, type HistoryEntry } from "openclaw/plugin-sdk/reply-history";

const reservedEntries = new WeakSet<HistoryEntry>();

export function reserveLineGroupHistory(
  historyMap: Map<string, HistoryEntry[]> | undefined,
  historyKey: string | undefined,
  limit: number,
): {
  inboundHistory?: HistoryEntry[];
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
