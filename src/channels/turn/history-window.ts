import {
  buildChannelInboundHistory,
  buildChannelPendingHistoryContext,
  channelHistoryEdits,
  clearChannelHistoryIfEnabled,
  recordChannelHistoryEntryIfEnabled,
  recordChannelHistoryEntryWithMedia,
} from "../../auto-reply/reply/history.js";
import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";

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

export function createChannelHistoryWindow(params: {
  owner: object;
  historyKey: string;
}): ReturnType<typeof channelHistoryEdits>;
export function createChannelHistoryWindow<T extends HistoryEntry = HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
}): ChannelHistoryWindow<T>;
export function createChannelHistoryWindow<T extends HistoryEntry = HistoryEntry>(
  params: { historyMap: Map<string, T[]> } | { owner: object; historyKey: string },
): ChannelHistoryWindow<T> | ReturnType<typeof channelHistoryEdits> {
  if (!("historyMap" in params)) {
    return channelHistoryEdits(params.owner, params.historyKey);
  }
  const { historyMap } = params;
  return {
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
