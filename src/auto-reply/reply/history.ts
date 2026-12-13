import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { HistoryEntry, HistoryMediaEntry } from "./history.types.js";

export const HISTORY_CONTEXT_MARKER = "[Chat messages since your last reply - for context]";
export const RECENT_HISTORY_CONTEXT_MARKER = "[Recent chat messages - for context]";
export const CURRENT_MESSAGE_MARKER = "[Current message - respond to this]";
export { DEFAULT_GROUP_HISTORY_LIMIT } from "./history-limit.js";

const MAX_HISTORY_KEYS = 1000;

type EditableHistoryRow = { body: string | undefined; messageId?: string; message_id?: string };
type HistoryReaders = Map<string, Set<WeakRef<EditableHistoryRow>>>;
const historyOwners = new WeakMap<object, HistoryReaders>();
const historySource = Symbol.for("openclaw.history.editSource");
const releasedHistoryRows = new FinalizationRegistry<{
  readers: HistoryReaders;
  key: string;
  ref: WeakRef<EditableHistoryRow>;
}>(({ readers, key, ref }) => {
  const rows = readers.get(key);
  if (rows?.delete(ref) && !rows.size) {
    readers.delete(key);
  }
});

export function channelHistoryEdits(owner: object, scope: string) {
  function track<T extends EditableHistoryRow>(
    entry: T,
    senderId: string | undefined,
    parts?: readonly EditableHistoryRow[],
  ): T {
    if (parts?.length) {
      for (const part of parts) {
        track(part, senderId);
      }
      const read = () =>
        parts
          .map((part) => part.body)
          .filter(Boolean)
          .join("\n");
      Object.defineProperty(entry, "body", { get: read });
      Object.defineProperty(entry, historySource, { value: read });
      return entry;
    }
    const id = entry.messageId ?? entry.message_id;
    if (!id || !senderId || !scope) {
      return entry;
    }
    const readers = historyOwners.get(owner) ?? new Map<string, Set<WeakRef<EditableHistoryRow>>>();
    historyOwners.set(owner, readers);
    const key = JSON.stringify([scope, id, senderId]);
    const rows = readers.get(key) ?? new Set<WeakRef<EditableHistoryRow>>();
    readers.set(key, rows);
    const ref = new WeakRef(entry);
    rows.add(ref);
    releasedHistoryRows.register(entry, { readers, key, ref });
    Object.defineProperty(entry, historySource, { value: () => entry.body ?? "" });
    return entry;
  }
  return {
    track,
    edit(messageId: string | undefined, senderId: string | undefined, body: string): boolean {
      const rows = historyOwners.get(owner)?.get(JSON.stringify([scope, messageId, senderId]));
      let changed = false;
      for (const ref of rows ?? []) {
        const row = ref.deref();
        if (row) {
          row.body = body;
          changed = true;
        }
      }
      return changed;
    },
  };
}

export function historyBodyReader(entry: object): (() => string) | undefined {
  return Reflect.get(entry, historySource);
}

function copyHistoryBinding<T extends EditableHistoryRow>(from: object, to: T): T {
  const read = historyBodyReader(from);
  if (read) {
    to.body = read();
    Object.defineProperty(to, historySource, { value: read });
  }
  return to;
}

export function evictOldHistoryKeys<T>(
  historyMap: Map<string, T[]>,
  maxKeys: number = MAX_HISTORY_KEYS,
): void {
  pruneMapToMaxSize(historyMap, maxKeys);
}

export type { HistoryEntry } from "./history.types.js";

export function buildHistoryContext(params: {
  historyText: string;
  currentMessage: string;
  lineBreak?: string;
  historyKind?: "pending" | "recent";
}): string {
  const { historyText, currentMessage } = params;
  const lineBreak = params.lineBreak ?? "\n";
  if (!historyText.trim()) {
    return currentMessage;
  }
  const marker =
    params.historyKind === "recent" ? RECENT_HISTORY_CONTEXT_MARKER : HISTORY_CONTEXT_MARKER;
  return [marker, historyText, "", CURRENT_MESSAGE_MARKER, currentMessage].join(lineBreak);
}

export function recordChannelHistoryEntryIfEnabled<T extends HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
  historyKey: string;
  entry?: T | null;
  limit: number;
}): T[] {
  const { historyMap, historyKey, entry } = params;
  if (!entry || params.limit <= 0) {
    return [];
  }
  const history = historyMap.get(historyKey) ?? [];
  history.push(entry);
  const overflowCount = history.length - params.limit;
  if (overflowCount > 0) {
    history.splice(0, overflowCount);
  }
  historyMap.delete(historyKey);
  historyMap.set(historyKey, history);
  evictOldHistoryKeys(historyMap);
  return history;
}

/**
 * @deprecated Plugin message-turn code should use `createChannelHistoryWindow(...).record(...)`.
 * This helper remains for core internals and older plugin compatibility.
 */
export const recordPendingHistoryEntryIfEnabled = recordChannelHistoryEntryIfEnabled;

type MaybePromise<T> = T | Promise<T>;

const DEFAULT_HISTORY_MEDIA_LIMIT = 4;

function isLocalHistoryMediaPath(path: string): boolean {
  return /^[a-z]:[\\/]/i.test(path) || !/^[a-z][a-z0-9+.-]*:/i.test(path);
}

function isImageHistoryMediaEntry(entry: HistoryMediaEntry): boolean {
  if (entry.kind && entry.kind !== "unknown") {
    return entry.kind === "image" || entry.kind === "sticker";
  }
  return entry.contentType?.split(";")[0]?.trim().toLowerCase().startsWith("image/") === true;
}

export function normalizeHistoryMediaEntries(params: {
  media?: readonly HistoryMediaEntry[] | null;
  limit?: number;
  messageId?: string;
}): HistoryMediaEntry[] {
  const limit = Math.max(0, params.limit ?? DEFAULT_HISTORY_MEDIA_LIMIT);
  if (limit <= 0 || !params.media?.length) {
    return [];
  }
  const out: HistoryMediaEntry[] = [];
  const seen = new Set<string>();
  for (const entry of params.media) {
    if (!isImageHistoryMediaEntry(entry)) {
      continue;
    }
    const path = entry.path?.trim();
    if (!path || !isLocalHistoryMediaPath(path)) {
      continue;
    }
    const dedupeKey = `${entry.messageId ?? params.messageId ?? ""}\0${path}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    out.push({
      path,
      contentType: entry.contentType,
      kind: entry.kind === "sticker" ? "sticker" : "image",
      messageId: entry.messageId ?? params.messageId,
    });
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

export async function recordChannelHistoryEntryWithMedia<T extends HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
  historyKey: string;
  entry?: T | null;
  limit: number;
  media?:
    | readonly HistoryMediaEntry[]
    | null
    | (() => MaybePromise<readonly HistoryMediaEntry[] | null | undefined>);
  mediaLimit?: number;
  messageId?: string;
  shouldRecord?: () => boolean;
}): Promise<T[]> {
  if (!params.entry || params.limit <= 0) {
    return [];
  }
  if (params.shouldRecord && !params.shouldRecord()) {
    return [];
  }
  const recordedEntry = params.entry;
  const history =
    typeof params.media === "function" ? recordChannelHistoryEntryIfEnabled(params) : undefined;
  const resolvedMedia = typeof params.media === "function" ? await params.media() : params.media;
  if (params.shouldRecord && !params.shouldRecord()) {
    return history ?? [];
  }
  const media = normalizeHistoryMediaEntries({
    media: resolvedMedia,
    limit: params.mediaLimit,
    messageId: params.messageId ?? params.entry.messageId,
  });
  if (history) {
    const currentHistory = params.historyMap.get(params.historyKey);
    const entryIndex = currentHistory?.indexOf(recordedEntry) ?? -1;
    if (media.length > 0 && currentHistory && entryIndex >= 0) {
      currentHistory[entryIndex] = copyHistoryBinding(recordedEntry, { ...recordedEntry, media });
    }
    return history;
  }
  return recordChannelHistoryEntryIfEnabled({
    ...params,
    entry:
      media.length > 0
        ? copyHistoryBinding(recordedEntry, { ...recordedEntry, media })
        : recordedEntry,
  });
}

/**
 * @deprecated Plugin message-turn code should use
 * `createChannelHistoryWindow(...).recordWithMedia(...)`.
 */
export const recordPendingHistoryEntryWithMedia = recordChannelHistoryEntryWithMedia;

export function buildChannelPendingHistoryContext(params: {
  historyMap: Map<string, HistoryEntry[]>;
  historyKey: string;
  limit: number;
  currentMessage: string;
  formatEntry: (entry: HistoryEntry) => string;
  lineBreak?: string;
}): string {
  return buildHistoryContextFromMap({ ...params, entry: undefined, excludeLast: false });
}

/**
 * @deprecated Plugin message-turn code should use
 * `createChannelHistoryWindow(...).buildPendingContext(...)`.
 */
export const buildPendingHistoryContextFromMap = buildChannelPendingHistoryContext;

export function buildChannelInboundHistory<T extends HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
  historyKey: string;
  limit: number;
}): HistoryEntry[] | undefined {
  return buildInboundHistoryFromEntries({
    entries: params.historyMap.get(params.historyKey) ?? [],
    limit: params.limit,
  });
}

/**
 * @deprecated Plugin message-turn code should use
 * `createChannelHistoryWindow(...).buildInboundHistory(...)`.
 */
export const buildInboundHistoryFromMap = buildChannelInboundHistory;

export function buildInboundHistoryFromEntries(params: {
  entries: readonly HistoryEntry[];
  limit: number;
}): HistoryEntry[] | undefined {
  if (params.limit <= 0) {
    return undefined;
  }
  return params.entries.slice(-params.limit).map((entry) => {
    const historyEntry: HistoryEntry = {
      sender: entry.sender,
      body: entry.body,
      timestamp: entry.timestamp,
    };
    if (entry.messageId) {
      historyEntry.messageId = entry.messageId;
    }
    if (entry.media?.length) {
      historyEntry.media = entry.media;
    }
    if (entry.structuredContext?.length) {
      historyEntry.structuredContext = entry.structuredContext;
    }
    return copyHistoryBinding(entry, historyEntry);
  });
}

/**
 * @deprecated Prefer `buildHistoryContextFromEntries(...)` for existing entry
 * arrays, or `createChannelHistoryWindow(...)` when working from a history map.
 * This helper remains for older plugin compatibility.
 */
export function buildHistoryContextFromMap(params: {
  historyMap: Map<string, HistoryEntry[]>;
  historyKey: string;
  limit: number;
  entry?: HistoryEntry;
  currentMessage: string;
  formatEntry: (entry: HistoryEntry) => string;
  lineBreak?: string;
  excludeLast?: boolean;
}): string {
  if (params.limit <= 0) {
    return params.currentMessage;
  }
  const entries = params.entry
    ? recordChannelHistoryEntryIfEnabled(params)
    : (params.historyMap.get(params.historyKey) ?? []);
  return buildHistoryContextFromEntries({
    entries,
    currentMessage: params.currentMessage,
    formatEntry: params.formatEntry,
    lineBreak: params.lineBreak,
    excludeLast: params.excludeLast,
  });
}

export function clearChannelHistoryIfEnabled(params: {
  historyMap: Map<string, HistoryEntry[]>;
  historyKey: string;
  limit: number;
}): void {
  if (params.limit > 0) {
    params.historyMap.set(params.historyKey, []);
  }
}

/**
 * @deprecated Plugin message-turn code should use `createChannelHistoryWindow(...).clear(...)`.
 * This helper remains for core internals and older plugin compatibility.
 */
export const clearHistoryEntriesIfEnabled = clearChannelHistoryIfEnabled;

export function buildHistoryContextFromEntries(params: {
  entries: HistoryEntry[];
  currentMessage: string;
  formatEntry: (entry: HistoryEntry) => string;
  lineBreak?: string;
  excludeLast?: boolean;
  historyKind?: "pending" | "recent";
}): string {
  const lineBreak = params.lineBreak ?? "\n";
  const entries = params.excludeLast === false ? params.entries : params.entries.slice(0, -1);
  const historyText = entries.map(params.formatEntry).join(lineBreak);
  return buildHistoryContext({
    historyText,
    currentMessage: params.currentMessage,
    lineBreak,
    historyKind: params.historyKind,
  });
}
