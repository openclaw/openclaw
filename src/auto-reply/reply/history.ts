import { pruneMapToMaxSize } from "../../infra/map-size.js";
import type { HistoryEntry, HistoryEntryRecording, HistoryMediaEntry } from "./history.types.js";

export const HISTORY_CONTEXT_MARKER = "[Chat messages since your last reply - for context]";
export const RECENT_HISTORY_CONTEXT_MARKER = "[Recent chat messages - for context]";
export const CURRENT_MESSAGE_MARKER = "[Current message - respond to this]";
export { DEFAULT_GROUP_HISTORY_LIMIT } from "./history-limit.js";

const MAX_HISTORY_KEYS = 1000;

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
  const recordings = historyRecordings.has(history) ? getHistoryRecordings(history) : undefined;
  history.push(entry);
  recordings?.push({ entry });
  const overflowCount = history.length - params.limit;
  if (overflowCount > 0) {
    history.splice(0, overflowCount);
    recordings?.splice(0, overflowCount);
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
const historyRecordings = new WeakMap<HistoryEntry[], { entry: HistoryEntry }[]>();

function getHistoryRecordings<T extends HistoryEntry>(history: T[]): { entry: T }[] {
  const previous = historyRecordings.get(history) as { entry: T }[] | undefined;
  if (
    previous?.length === history.length &&
    previous.every((recording, index) => recording.entry === history[index])
  ) {
    return previous;
  }
  const available = new Map<T, { entry: T }[]>();
  for (let index = (previous?.length ?? 0) - 1; index >= 0; index--) {
    const recording = previous![index]!;
    const matches = available.get(recording.entry) ?? [];
    matches.push(recording);
    available.set(recording.entry, matches);
  }
  const recordings = history.map((entry) => available.get(entry)?.pop() ?? { entry });
  historyRecordings.set(history, recordings);
  return recordings;
}

export function captureChannelHistoryEntries<T extends HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
  historyKey: string;
  limit: number;
}): HistoryEntryRecording<T>[] {
  if (!(params.limit > 0)) {
    return [];
  }
  const history = params.historyMap.get(params.historyKey);
  return history ? getHistoryRecordings(history).slice() : [];
}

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
  const history =
    typeof params.media === "function" ? recordChannelHistoryEntryIfEnabled(params) : undefined;
  const recording = history ? getHistoryRecordings(history).at(-1) : undefined;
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
    const entryIndex =
      currentHistory && recording ? getHistoryRecordings(currentHistory).indexOf(recording) : -1;
    if (media.length > 0 && currentHistory && recording && entryIndex >= 0) {
      const enrichedEntry = { ...recording.entry, media };
      recording.entry = enrichedEntry;
      currentHistory[entryIndex] = enrichedEntry;
    }
    return history;
  }
  return recordChannelHistoryEntryIfEnabled({
    ...params,
    entry: media.length > 0 ? { ...params.entry, media } : params.entry,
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
    return historyEntry;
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
  capturedEntries?: readonly HistoryEntryRecording[];
}): void {
  if (!(params.limit > 0)) {
    return;
  }
  if (params.capturedEntries === undefined) {
    params.historyMap.set(params.historyKey, []);
    return;
  }
  const history = params.historyMap.get(params.historyKey);
  if (!params.capturedEntries.length || !history?.length) {
    return;
  }
  const captured = new Set(params.capturedEntries);
  const remaining = getHistoryRecordings(history).filter((recording) => !captured.has(recording));
  const remainingHistory = remaining.map((recording) => recording.entry);
  historyRecordings.set(remainingHistory, remaining);
  params.historyMap.set(params.historyKey, remainingHistory);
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
