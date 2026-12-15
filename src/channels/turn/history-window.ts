import {
  buildChannelInboundHistory,
  buildChannelPendingHistoryContext,
  captureChannelHistoryEntries,
  clearChannelHistoryIfEnabled,
  recordChannelHistoryEntryIfEnabled,
  recordChannelHistoryEntryWithMedia,
} from "../../auto-reply/reply/history.js";
import type { HistoryEntry, HistoryEntryRecording } from "../../auto-reply/reply/history.types.js";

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

export function createChannelHistoryWindow<T extends HistoryEntry = HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
}): ChannelHistoryWindow<T> & {
  capture: (params: { historyKey: string; limit: number }) => HistoryEntryRecording<T>[];
} {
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
    capture: (captureParams) => captureChannelHistoryEntries({ ...captureParams, historyMap }),
    clear: (clearParams) => clearChannelHistoryIfEnabled({ ...clearParams, historyMap }),
  };
}

type HistoryPart = { messageId?: string; body: string; editedAt?: number };
export type ChannelHistoryEdit = HistoryPart & {
  historyKey: string;
  scope: string;
  senderId: string;
  messageId: string;
};

export function createChannelHistoryEdits(historyMap: Map<string, HistoryEntry[]>) {
  const owner = Symbol("channel-history");
  const sources = new WeakMap<
    HistoryEntry,
    {
      senderId: string;
      scope: string;
      parts: HistoryPart[];
      entry: HistoryEntry;
    }
  >();
  type Window = () => readonly HistoryEntry[];
  const windows = new Map<string, Set<Window>>();

  function* editableRows(key: string) {
    yield* historyMap.get(key) ?? [];
    for (const pending of windows.get(key) ?? []) {
      yield* pending();
    }
  }

  function apply(entry: HistoryEntry, edit: ChannelHistoryEdit) {
    const source = sources.get(entry);
    if (!source || source.scope !== edit.scope || source.senderId !== edit.senderId) {
      return;
    }
    const part = source.parts.find((item) => item.messageId === edit.messageId);
    if (!part || (part.editedAt && (edit.editedAt ?? 0) <= part.editedAt)) {
      return;
    }
    part.body = edit.body;
    part.editedAt = edit.editedAt;
    source.entry.body = source.parts
      .map((item) => item.body)
      .filter(Boolean)
      .join("\n");
  }

  return {
    prepare(params: {
      historyKey: string;
      entry: HistoryEntry;
      scope: string;
      senderId: string;
      parts?: HistoryPart[];
      editedAt?: number;
      edits?: ChannelHistoryEdit[];
    }) {
      const { entry, scope, senderId, parts, editedAt } = params;
      sources.set(entry, {
        entry,
        scope,
        senderId,
        parts: parts ?? [{ messageId: entry.messageId, body: entry.body, editedAt }],
      });
      for (const edit of params.edits ?? []) {
        if (edit.historyKey === params.historyKey) {
          apply(entry, edit);
        }
      }
      return entry;
    },
    edit(edit: ChannelHistoryEdit) {
      for (const row of editableRows(edit.historyKey)) {
        apply(row, edit);
      }
    },
    hasMessage(window: string | readonly HistoryEntry[], messageId: string) {
      for (const row of typeof window === "string" ? editableRows(window) : window) {
        if (sources.get(row)?.parts.some((part) => part.messageId === messageId)) {
          return true;
        }
      }
      return false;
    },
    pendingGroupHistory(
      key: string,
      limit: number,
      entries: HistoryEntry[] | undefined,
      selected = historyMap.get(key),
    ) {
      if (!entries?.length || !selected) {
        return undefined;
      }
      const rows = selected.slice(-entries.length);
      const senders = new WeakMap<HistoryEntry, readonly string[]>();
      entries.forEach((entry, index) => {
        const source = sources.get(rows[index]!);
        if (source) {
          sources.set(entry, source);
        }
        senders.set(entry, source ? [source.senderId] : []);
      });
      return {
        owner,
        key,
        limit,
        rowCount: entries.length,
        senders,
        includesSender: () => false,
        retainQueuedRows(pending: Window, until: AbortSignal) {
          const active = windows.get(key) ?? new Set<Window>();
          windows.set(key, active);
          active.add(pending);
          until.addEventListener(
            "abort",
            () => {
              active.delete(pending);
              if (!active.size) {
                windows.delete(key);
              }
            },
            { once: true },
          );
          return (entry: HistoryEntry) => sources.get(entry)?.entry.body ?? entry.body;
        },
      };
    },
  };
}
