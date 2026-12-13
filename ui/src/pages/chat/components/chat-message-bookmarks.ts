// Bookmarked transcript messages, stored as one profile preference so a bookmark
// follows the reader across browsers and sessions instead of staying pane-local.
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

/** Profile-preference key holding the whole Saved list. */
export const SAVED_MESSAGES_PREFS_KEY = "ui.savedMessages";
/** Bounded so one preference value stays inside the 4 KB preference budget. */
export const SAVED_MESSAGES_MAX = 20;
export const SAVED_MESSAGE_SNIPPET_MAX = 160;
const SAVED_MESSAGES_CONFLICT_RETRIES = 2;

export type SavedMessage = {
  sessionKey: string;
  messageId: string;
  role: string;
  timestamp: number;
  savedAt: number;
  snippet: string;
};

export type SavedMessageEntry = Omit<SavedMessage, "savedAt">;

export type SavedMessagesClient = {
  request<T>(method: string, params?: unknown): Promise<T>;
};

export function savedMessageKey(sessionKey: string, messageId: string): string {
  return `${sessionKey}\u0000${messageId}`;
}

/** One-line preview; transcript markdown carries newlines and wide whitespace runs. */
export function savedMessageSnippet(text: string | null | undefined): string {
  const compact = (text ?? "").replace(/\s+/gu, " ").trim();
  if (compact.length <= SAVED_MESSAGE_SNIPPET_MAX) {
    return compact;
  }
  return `${compact.slice(0, SAVED_MESSAGE_SNIPPET_MAX - 1).trimEnd()}…`;
}

function readTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function readString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function parseEntry(value: unknown): SavedMessage | null {
  const record = asOptionalRecord(value);
  if (!record) {
    return null;
  }
  const sessionKey = readString(record.sessionKey);
  const messageId = readString(record.messageId);
  if (!sessionKey || !messageId) {
    return null;
  }
  return {
    sessionKey,
    messageId,
    role: readString(record.role) || "assistant",
    timestamp: readTimestamp(record.timestamp),
    savedAt: readTimestamp(record.savedAt),
    snippet: savedMessageSnippet(readString(record.snippet)),
  };
}

/** Newest first, deduplicated by message, bounded to the preference budget. */
export function normalizeSavedMessages(value: unknown): SavedMessage[] {
  const list = Array.isArray(value) ? value : [];
  const byKey = new Map<string, SavedMessage>();
  for (const item of list) {
    const entry = parseEntry(item);
    if (!entry) {
      continue;
    }
    const key = savedMessageKey(entry.sessionKey, entry.messageId);
    const previous = byKey.get(key);
    if (!previous || entry.savedAt > previous.savedAt) {
      byKey.set(key, entry);
    }
  }
  const saved = [...byKey.values()];
  return saved.toSorted((left, right) => right.savedAt - left.savedAt).slice(0, SAVED_MESSAGES_MAX);
}

export function isMessageSaved(
  list: readonly SavedMessage[],
  sessionKey: string,
  messageId: string,
): boolean {
  const key = savedMessageKey(sessionKey, messageId);
  return list.some((entry) => savedMessageKey(entry.sessionKey, entry.messageId) === key);
}

/** Toggling answers both "did this save?" and the list to persist. */
export function toggleSavedMessage(
  list: readonly SavedMessage[],
  entry: SavedMessageEntry,
  now = Date.now(),
): { list: SavedMessage[]; saved: boolean } {
  const key = savedMessageKey(entry.sessionKey, entry.messageId);
  const remaining = list.filter((item) => savedMessageKey(item.sessionKey, item.messageId) !== key);
  if (remaining.length !== list.length) {
    return { list: remaining, saved: false };
  }
  return {
    list: normalizeSavedMessages([
      { ...entry, snippet: savedMessageSnippet(entry.snippet), savedAt: now },
      ...remaining,
    ]),
    saved: true,
  };
}

export function removeSavedMessage(
  list: readonly SavedMessage[],
  sessionKey: string,
  messageId: string,
): SavedMessage[] {
  const key = savedMessageKey(sessionKey, messageId);
  return list.filter((item) => savedMessageKey(item.sessionKey, item.messageId) !== key);
}

function readEntries(result: unknown): Record<string, unknown> | null {
  const record = asOptionalRecord(result);
  if (!record || record.status !== "ok") {
    return null;
  }
  const entries = asOptionalRecord(record.entries);
  return entries ?? {};
}

/** Missing profile preference reads as an empty list, not an error. */
export async function loadSavedMessages(client: SavedMessagesClient): Promise<SavedMessage[]> {
  const result = await client.request<unknown>("users.prefs.get", {
    keys: [SAVED_MESSAGES_PREFS_KEY],
  });
  const entries = readEntries(result);
  if (!entries) {
    return [];
  }
  return normalizeSavedMessages(entries[SAVED_MESSAGES_PREFS_KEY]);
}

/**
 * Persists an absolute list with the read value as the write precondition, so a
 * second tab saving meanwhile conflicts instead of silently dropping its entry.
 */
export async function writeSavedMessages(
  client: SavedMessagesClient,
  next: readonly SavedMessage[],
): Promise<{ list: SavedMessage[]; saved: boolean }> {
  const normalized = normalizeSavedMessages(next);
  for (let attempt = 0; attempt <= SAVED_MESSAGES_CONFLICT_RETRIES; attempt += 1) {
    const current = await loadSavedMessages(client);
    const result = await client.request<unknown>("users.prefs.set", {
      entries: { [SAVED_MESSAGES_PREFS_KEY]: normalized.length ? normalized : null },
      expectedEntries: {
        [SAVED_MESSAGES_PREFS_KEY]: current.length ? current : null,
      },
    });
    const record = asOptionalRecord(result);
    if (record?.status === "ok") {
      return { list: normalized, saved: true };
    }
    if (record?.status !== "conflict") {
      return { list: current, saved: false };
    }
  }
  return { list: await loadSavedMessages(client), saved: false };
}

/** Menu labels need the saved set synchronously; the last read stays cached per client. */
const bookmarkCaches = new WeakMap<SavedMessagesClient, SavedMessage[]>();

export function cachedSavedMessages(client: SavedMessagesClient): SavedMessage[] | null {
  return bookmarkCaches.get(client) ?? null;
}

export function rememberSavedMessages(
  client: SavedMessagesClient,
  list: readonly SavedMessage[],
): SavedMessage[] {
  const normalized = normalizeSavedMessages(list);
  bookmarkCaches.set(client, normalized);
  return normalized;
}

export async function refreshSavedMessages(client: SavedMessagesClient): Promise<SavedMessage[]> {
  return rememberSavedMessages(client, await loadSavedMessages(client));
}
