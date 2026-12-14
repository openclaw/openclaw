import {
  buildChannelInboundHistory,
  buildChannelPendingHistoryContext,
  clearChannelHistoryIfEnabled,
  recordChannelHistoryEntryIfEnabled,
  recordChannelHistoryEntryWithMedia,
} from "../../auto-reply/reply/history.js";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";

type HistoryPart = { messageId?: string; body: string; editedAt?: number };
type EditSource = { senderId: string; scope: string; parts: HistoryPart[] };

export type ChannelHistoryWindow<T extends HistoryEntry = HistoryEntry> = {
  record: (params: { historyKey: string; entry?: T | null; limit: number }) => T[];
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
  recordEditable: (params: {
    historyKey: string;
    limit: number;
    entry: T;
    scope: string;
    senderId: string;
    editedAt?: number;
    parts?: HistoryPart[];
  }) => void;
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
  const sources = new WeakMap<T, EditSource>();
  return {
    recordEditable: ({ historyKey, limit, entry, scope, senderId, editedAt, parts }) => {
      const entries = recordChannelHistoryEntryIfEnabled({ historyMap, historyKey, limit, entry });
      if (entries.length) {
        sources.set(entry, {
          scope,
          senderId,
          parts: parts?.map((part) => ({ ...part })) ?? [
            { messageId: entry.messageId, body: entry.body, editedAt },
          ],
        });
      }
    },
    edit: ({ historyKey, scope, senderId, messageId, body, editedAt }) => {
      for (const entry of historyMap.get(historyKey) ?? []) {
        const source = sources.get(entry);
        if (!source || source.scope !== scope || source.senderId !== senderId) {
          continue;
        }
        const part = source.parts.find((item) => item.messageId === messageId);
        if (!part) {
          continue;
        }
        if (part.editedAt && (editedAt ?? 0) <= part.editedAt) {
          return;
        }
        part.body = body;
        part.editedAt = editedAt;
        entry.body = source.parts
          .map((item) => item.body)
          .filter(Boolean)
          .join("\n");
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
