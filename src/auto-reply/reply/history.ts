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
  const previousSize = historyMap.size;
  pruneMapToMaxSize(historyMap, maxKeys);
  if (historyMap.size < previousSize) {
    pruneHistoryRecordings(historyMap);
  }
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
  const state = historyRecordings.get(historyMap)?.has(historyKey)
    ? getHistoryRecordings(historyMap, historyKey, history)
    : undefined;
  history.push(entry);
  if (state) {
    const recording = { entry };
    state.recordings.push(recording);
    state.references.push(referenceHistoryRecording(recording));
  }
  const overflowCount = history.length - params.limit;
  if (overflowCount > 0) {
    history.splice(0, overflowCount);
    state?.recordings.splice(0, overflowCount);
    state?.references.splice(0, overflowCount);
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
type MutableHistoryRecording<T extends HistoryEntry = HistoryEntry> = { entry: T };
type HistoryRecordingReference = {
  entry: WeakRef<HistoryEntry>;
  recording: WeakRef<MutableHistoryRecording>;
};
type HistoryRecordingWindow = {
  captureManaged: boolean;
  references: HistoryRecordingReference[];
};
type HistoryRecordingState<T extends HistoryEntry = HistoryEntry> = {
  window: HistoryRecordingWindow;
  recordings: MutableHistoryRecording<T>[];
  references: HistoryRecordingReference[];
};

const historyRecordings = new WeakMap<object, Map<string, HistoryRecordingWindow>>();
const historyArrayRecordings = new WeakMap<HistoryEntry[], WeakRef<HistoryRecordingState>>();

function referenceHistoryRecording(recording: MutableHistoryRecording): HistoryRecordingReference {
  return { entry: new WeakRef(recording.entry), recording: new WeakRef(recording) };
}

function historyRecordingsMatch<T extends HistoryEntry>(
  state: HistoryRecordingState,
  history: T[],
): state is HistoryRecordingState<T> {
  return (
    state.recordings.length === history.length &&
    state.recordings.every((recording, index) => recording.entry === history[index])
  );
}

function historyRecordingMatches<T extends HistoryEntry>(
  recording: MutableHistoryRecording | undefined,
  entry: T,
): recording is MutableHistoryRecording<T> {
  return recording?.entry === entry;
}

function pruneHistoryRecordings(historyMap: Map<string, unknown>): void {
  const windows = historyRecordings.get(historyMap);
  for (const key of windows?.keys() ?? []) {
    if (!historyMap.has(key)) {
      windows?.delete(key);
    }
  }
}

function getHistoryRecordings<T extends HistoryEntry>(
  historyMap: Map<string, T[]>,
  historyKey: string,
  history: T[],
): HistoryRecordingState<T> {
  const windows = historyRecordings.get(historyMap) ?? new Map<string, HistoryRecordingWindow>();
  if (windows.size > historyMap.size) {
    pruneHistoryRecordings(historyMap);
  }
  const window: HistoryRecordingWindow = windows.get(historyKey) ?? {
    captureManaged: false,
    references: [],
  };
  const references = window.references;
  const cached = historyArrayRecordings.get(history)?.deref();
  if (
    cached &&
    cached.window === window &&
    cached.references === references &&
    historyRecordingsMatch(cached, history)
  ) {
    return cached;
  }
  const available = new Map<HistoryEntry, MutableHistoryRecording[]>();
  const retained = new Map<MutableHistoryRecording, HistoryRecordingReference>();
  for (let index = references.length - 1; index >= 0; index--) {
    const reference = references[index]!;
    let recording = reference.recording.deref();
    const entry = recording?.entry ?? reference.entry.deref();
    if (!entry) {
      continue;
    }
    if (!recording) {
      recording = { entry };
      reference.recording = new WeakRef(recording);
    }
    const matches = available.get(entry) ?? [];
    matches.push(recording);
    available.set(entry, matches);
    retained.set(recording, reference);
  }
  const counts = new Map<HistoryEntry, number>();
  for (const entry of history) {
    counts.set(entry, (counts.get(entry) ?? 0) + 1);
  }
  for (const [entry, matches] of available) {
    if (matches.length > 1 && matches.length > (counts.get(entry) ?? 0)) {
      available.delete(entry);
    }
  }
  const recordings = history.map((entry) => {
    const recording = available.get(entry)?.pop();
    return historyRecordingMatches(recording, entry) ? recording : { entry };
  });
  const state = {
    window,
    recordings,
    references: recordings.map(
      (recording) => retained.get(recording) ?? referenceHistoryRecording(recording),
    ),
  };
  window.references = state.references;
  windows.set(historyKey, window);
  historyRecordings.set(historyMap, windows);
  historyArrayRecordings.set(history, new WeakRef(state));
  return state;
}

export function captureChannelHistoryEntries<T extends HistoryEntry>(params: {
  historyMap: Map<string, T[]>;
  historyKey: string;
  limit: number;
}): HistoryEntryRecording<T>[] {
  if (!(params.limit > 0)) {
    return [];
  }
  const existingWindow = historyRecordings.get(params.historyMap)?.get(params.historyKey);
  if (existingWindow) {
    existingWindow.captureManaged = true;
  }
  const history = params.historyMap.get(params.historyKey);
  if (!history?.length) {
    historyRecordings.get(params.historyMap)?.delete(params.historyKey);
    return [];
  }
  const state = getHistoryRecordings(params.historyMap, params.historyKey, history);
  state.window.captureManaged = true;
  return state.recordings.slice();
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
  const recordedEntry = params.entry;
  const history =
    typeof params.media === "function" ? recordChannelHistoryEntryIfEnabled(params) : undefined;
  const recordedState = history
    ? getHistoryRecordings(params.historyMap, params.historyKey, history)
    : undefined;
  const recording = recordedState?.recordings.at(-1);
  const recordedWindow = recordedState?.window;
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
    if (!currentHistory?.length) {
      historyRecordings.get(params.historyMap)?.delete(params.historyKey);
      return history;
    }
    const state = getHistoryRecordings(params.historyMap, params.historyKey, currentHistory);
    const captureManaged = recordedWindow?.captureManaged || state.window.captureManaged;
    const entryIndex = captureManaged
      ? recording
        ? state.recordings.indexOf(recording)
        : -1
      : currentHistory.indexOf(recordedEntry);
    if (media.length > 0 && entryIndex >= 0) {
      const sourceEntry = captureManaged && recording ? recording.entry : recordedEntry;
      const enrichedEntry = { ...sourceEntry, media };
      currentHistory[entryIndex] = enrichedEntry;
      state.recordings[entryIndex]!.entry = enrichedEntry;
      state.references[entryIndex]!.entry = new WeakRef(enrichedEntry);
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
    historyRecordings.get(params.historyMap)?.delete(params.historyKey);
    return;
  }
  const history = params.historyMap.get(params.historyKey);
  if (!history?.length) {
    historyRecordings.get(params.historyMap)?.delete(params.historyKey);
    return;
  }
  if (!params.capturedEntries.length) {
    return;
  }
  const captured = new Set(params.capturedEntries);
  const state = getHistoryRecordings(params.historyMap, params.historyKey, history);
  const remaining: HistoryRecordingState = {
    window: state.window,
    recordings: [],
    references: [],
  };
  for (let index = 0; index < state.recordings.length; index++) {
    const recording = state.recordings[index]!;
    if (!captured.has(recording)) {
      remaining.recordings.push(recording);
      remaining.references.push(state.references[index]!);
    }
  }
  const remainingHistory = remaining.recordings.map((recording) => recording.entry);
  if (remaining.recordings.length) {
    historyArrayRecordings.set(remainingHistory, new WeakRef(remaining));
    remaining.window.references = remaining.references;
    historyRecordings.get(params.historyMap)?.set(params.historyKey, remaining.window);
  } else {
    historyRecordings.get(params.historyMap)?.delete(params.historyKey);
  }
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
