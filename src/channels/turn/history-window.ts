import {
  buildChannelInboundHistory,
  buildChannelPendingHistoryContext,
  clearChannelHistoryIfEnabled,
  recordChannelHistoryEntryIfEnabled,
  recordChannelHistoryEntryWithMedia,
} from "../../auto-reply/reply/history.js";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";

type HistoryPart = { messageId?: string; body: string; editedAt?: number };
type EditSource = { senderId: string; scope: string; parts?: HistoryPart[] };
type PendingEntry = HistoryEntry & HistoryPart & { editSource?: EditSource };

export type ChannelHistoryWindow<T extends HistoryEntry = HistoryEntry> = {
  record: (params: { historyKey: string; entry?: (T & PendingEntry) | null; limit: number }) => T[];
  recordWithMedia: (
    params: Omit<Parameters<typeof recordChannelHistoryEntryWithMedia<T>>[0], "historyMap">,
  ) => Promise<T[]>;
  buildPendingContext: (params: {
    historyKey: string;
    limit: number;
    currentMessage: string;
    formatEntry: (entry: T) => string;
    lineBreak?: string;
  }) => string;
  buildInboundHistory: (params: {
    historyKey: string;
    limit: number;
  }) => HistoryEntry[] | undefined;
  clear: (params: { historyKey: string; limit: number }) => void;
};

export function createChannelHistoryWindow<T extends HistoryEntry = HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
}): ChannelHistoryWindow<T> & {
  edit: (params: {
    historyKey: string;
    scope: string;
    senderId: string;
    messageId: string;
    body: string;
    editedAt?: number;
  }) => void;
} {
  const { historyMap } = params;
  return {
    edit: ({ historyKey, scope, senderId, messageId, body, editedAt }) => {
      const entries: PendingEntry[] = historyMap.get(historyKey) ?? [];
      for (const entry of entries) {
        const source = entry.editSource;
        if (!source || source.scope !== scope || source.senderId !== senderId) {
          continue;
        }
        const part = source.parts
          ? source.parts.find((item) => item.messageId === messageId)
          : entry;
        if (!part || part.messageId !== messageId) {
          continue;
        }
        if (part.editedAt && (editedAt ?? 0) <= part.editedAt) {
          return;
        }
        part.body = body;
        part.editedAt = editedAt;
        if (source.parts) {
          entry.body = source.parts
            .map((item) => item.body)
            .filter(Boolean)
            .join("\n");
        }
        return;
      }
    },
    record: (recordParams) => recordChannelHistoryEntryIfEnabled({ ...recordParams, historyMap }),
    recordWithMedia: (recordParams) =>
      recordChannelHistoryEntryWithMedia({ ...recordParams, historyMap }),
    buildPendingContext: (contextParams) =>
      buildChannelPendingHistoryContext({
        ...contextParams,
        historyMap,
        formatEntry: contextParams.formatEntry as (entry: HistoryEntry) => string,
      }),
    buildInboundHistory: (historyParams) =>
      buildChannelInboundHistory({ ...historyParams, historyMap }),
    clear: (clearParams) => clearChannelHistoryIfEnabled({ ...clearParams, historyMap }),
  };
}
