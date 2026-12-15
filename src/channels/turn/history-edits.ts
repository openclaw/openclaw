import type { HistoryEntry } from "../../auto-reply/reply/history.types.js";

type HistoryPart = { messageId?: string; body: string; editedAt?: number };
export type ChannelHistoryEdit = HistoryPart & {
  historyKey: string;
  scope: string;
  senderId: string;
  messageId: string;
};

type EditTarget = Pick<ChannelHistoryEdit, "scope" | "senderId" | "messageId">;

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

  function match(entry: HistoryEntry, target: EditTarget) {
    const source = sources.get(entry);
    if (!source || source.scope !== target.scope || source.senderId !== target.senderId) {
      return undefined;
    }
    const part = source.parts.find((item) => item.messageId === target.messageId);
    return part && { source, part };
  }

  function apply(entry: HistoryEntry, edit: ChannelHistoryEdit) {
    const found = match(entry, edit);
    if (!found) {
      return;
    }
    const { source, part } = found;
    if (part.editedAt && (edit.editedAt ?? 0) <= part.editedAt) {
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
    findTarget(target: EditTarget) {
      for (const key of new Set([...historyMap.keys(), ...windows.keys()])) {
        for (const row of editableRows(key)) {
          const found = match(row, target);
          if (found) {
            return { historyKey: key, messageId: found.source.entry.messageId };
          }
        }
      }
      return undefined;
    },
    edit(edit: ChannelHistoryEdit) {
      for (const row of editableRows(edit.historyKey)) {
        apply(row, edit);
      }
    },
    hasMessage(key: string, messageId: string) {
      for (const row of editableRows(key)) {
        if (sources.get(row)?.parts.some((part) => part.messageId === messageId)) {
          return true;
        }
      }
      return false;
    },
    pendingGroupHistory(
      key: string,
      limit: number,
      entries: HistoryEntry[] = [],
      selected = historyMap.get(key) ?? [],
      includesSender?: (id: string, name: string) => boolean,
    ) {
      if (!entries.length && !(includesSender && windows.has(key))) {
        return undefined;
      }
      const rows = selected.slice(-entries.length);
      const senders = new WeakMap<HistoryEntry, readonly string[]>();
      entries.forEach((entry, index) => {
        const source = sources.get(rows[index]!);
        if (source) {
          sources.set(entry, source);
        }
        const ids = source ? [source.senderId] : [];
        if (includesSender && source) {
          ids.push(source.entry.sender);
        }
        senders.set(entry, ids);
      });
      return {
        owner,
        key,
        limit,
        rowCount: entries.length,
        senders,
        includesSender: ([id, name]: readonly string[]) =>
          Boolean(id && includesSender?.(id, name ?? "")),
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
