import {
  buildChannelInboundHistory,
  buildChannelPendingHistoryContext,
  captureChannelHistoryEntries,
  clearChannelHistoryIfEnabled,
  recordChannelHistoryEntryIfEnabled,
  recordChannelHistoryEntryWithMedia,
} from "../../auto-reply/reply/history.js";
import type { HistoryEntry, HistoryEntryRecording } from "../../auto-reply/reply/history.types.js";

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
  clear: (params: {
    historyKey: string;
    limit: number;
    capturedEntries?: readonly HistoryEntryRecording<T>[];
  }) => void;
};

type ChannelHistoryCapture<T extends HistoryEntry> = {
  capture: (params: { historyKey: string; limit: number }) => HistoryEntryRecording<T>[];
};

type EditableChannelHistoryWindow<T extends HistoryEntry> = ChannelHistoryWindow<T> & {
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
};

export function createChannelHistoryWindow<T extends HistoryEntry = HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
  editable: true;
}): EditableChannelHistoryWindow<T> & ChannelHistoryCapture<T>;
export function createChannelHistoryWindow<T extends HistoryEntry = HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
  editable?: false;
}): ChannelHistoryWindow<T> & ChannelHistoryCapture<T>;
export function createChannelHistoryWindow<T extends HistoryEntry = HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
  editable?: boolean;
}): EditableChannelHistoryWindow<T> & ChannelHistoryCapture<T> {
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
    capture: (captureParams) => captureChannelHistoryEntries({ ...captureParams, historyMap }),
    clear: (clearParams) => clearChannelHistoryIfEnabled({ ...clearParams, historyMap }),
  };
}
