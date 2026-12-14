import {
  filterChannelInboundQuoteContext,
  formatMediaPlaceholderText,
  resolveInboundSupplementalSenderAllowed,
} from "openclaw/plugin-sdk/channel-inbound";
import {
  createChannelHistoryWindow,
  evictOldHistoryKeys,
  type HistoryEntry,
} from "openclaw/plugin-sdk/reply-history";
import { shouldIncludeSupplementalContext } from "openclaw/plugin-sdk/security-runtime";
import { normalizeE164 } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  getComparableIdentityValues,
  getReplyContext,
  identitiesOverlap,
  type WhatsAppReplyContext,
} from "../../identity.js";
import { isGroupHistoryExpired } from "../../inbound/durable-receive.js";
import type {
  AdmittedWebInboundMessage,
  WhatsAppGroupHistoryEntry,
  WhatsAppGroupText,
  groupText,
} from "../../inbound/types.js";

export type GroupHistoryEntry = WhatsAppGroupHistoryEntry;

const inFlightHistory = new WeakSet<GroupHistoryEntry>();
const restoredHistory = new WeakMap<GroupHistoryEntry, "pending" | "released">();
type PendingWindow = () => readonly HistoryEntry[];
type RefreshTransfer = (source: Set<GroupHistoryEntry>) => Promise<boolean> | undefined;
type GroupHistoryCheckpoint = {
  rows: () => readonly GroupHistoryEntry[];
  refresh: () => Promise<boolean>;
};
type GroupHistoryOwner = {
  id: symbol;
  sources: WeakMap<HistoryEntry, GroupHistoryEntry>;
  windows: Map<string, Map<PendingWindow, RefreshTransfer>>;
  checkpoints: Map<string, Set<GroupHistoryCheckpoint>>;
};
const historyOwners = new WeakMap<Map<string, GroupHistoryEntry[]>, GroupHistoryOwner>();

function ensureGroupHistoryOwner(histories: Map<string, GroupHistoryEntry[]>): GroupHistoryOwner {
  let owner = historyOwners.get(histories);
  if (!owner) {
    owner = {
      id: Symbol("whatsapp-group-history"),
      sources: new WeakMap(),
      windows: new Map(),
      checkpoints: new Map(),
    };
    historyOwners.set(histories, owner);
  }
  return owner;
}

function isRestoredHistoryExpired(row: GroupHistoryEntry, now: number) {
  return (
    row.historyReceivedAt !== undefined &&
    restoredHistory.has(row) &&
    isGroupHistoryExpired(row.historyReceivedAt, now)
  );
}

function currentGroupHistory(histories: Map<string, GroupHistoryEntry[]>, key: string) {
  const rows = histories.get(key);
  if (!rows?.length) {
    return [];
  }
  // A blocked replay can leave restored entries in the unread buffer past their deadline.
  const now = Date.now();
  const current = rows.filter((row) => !isRestoredHistoryExpired(row, now));
  if (current.length !== rows.length) {
    histories.set(key, current);
  }
  return current;
}

function limitUnreadHistory(entries: GroupHistoryEntry[], limit: number, replay = false) {
  const now = Date.now();
  const rows = entries.filter((row) => !isRestoredHistoryExpired(row, now));
  if (rows.length <= limit) {
    return rows;
  }
  const unread = rows.filter((row) => !inFlightHistory.has(row));
  const excess = unread.length - limit;
  if (excess <= 0) {
    return rows;
  }
  if (replay) {
    const priority = (row: GroupHistoryEntry) => Number(restoredHistory.get(row) === "pending");
    unread.sort((a, b) => priority(a) - priority(b));
  }
  const expired = new Set(unread.slice(0, excess));
  return rows.filter((row) => !expired.has(row));
}

export function recordGroupHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  entry: GroupHistoryEntry,
  limit: number,
  replay = false,
) {
  if (limit <= 0) {
    return;
  }
  const rows = createChannelHistoryWindow({ historyMap: histories }).record({
    historyKey: key,
    entry,
    limit: Math.max(limit, (histories.get(key)?.length ?? 0) + 1),
  });
  if (rows.length > limit) {
    histories.set(key, limitUnreadHistory(rows, limit, replay));
  }
}

export function restoreGroupHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  incoming: readonly GroupHistoryEntry[],
  limit: number,
): void {
  if (limit <= 0 || !incoming.length) {
    return;
  }
  const rows = new Map(
    [...incoming, ...currentGroupHistory(histories, key)].map((row) => [row.id ?? row, row]),
  );
  const ordered = [...rows.values()].toSorted(
    (a, b) =>
      (a.timestamp ?? 0) - (b.timestamp ?? 0) ||
      Number(restoredHistory.has(b)) - Number(restoredHistory.has(a)),
  );
  for (const entry of incoming) {
    restoredHistory.set(entry, "pending");
  }
  histories.delete(key);
  histories.set(key, limitUnreadHistory(ordered, limit, true));
  evictOldHistoryKeys(histories);
}

export function registerGroupHistoryCheckpoint(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  authDir: string | undefined,
  checkpoint: GroupHistoryCheckpoint,
  until?: AbortSignal,
): () => void {
  if (until?.aborted) {
    return () => {};
  }
  const scope = JSON.stringify([key, authDir]);
  const { checkpoints } = ensureGroupHistoryOwner(histories);
  const active = checkpoints.get(scope) ?? new Set<GroupHistoryCheckpoint>();
  checkpoints.set(scope, active);
  active.add(checkpoint);
  const unregister = () => {
    if (active.delete(checkpoint) && !active.size) {
      checkpoints.delete(scope);
    }
  };
  until?.addEventListener("abort", unregister, { once: true });
  return unregister;
}

export async function checkpointTransferredHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  authDir: string | undefined,
  entries: readonly GroupHistoryEntry[],
): Promise<void> {
  if (!entries.length) {
    return;
  }
  const windows = historyOwners.get(histories)?.windows.get(JSON.stringify([key, authDir]));
  if (!windows) {
    return;
  }
  const source = new Set(entries);
  const pending: Promise<boolean>[] = [];
  for (const refresh of windows.values()) {
    const write = refresh(source);
    if (write) {
      pending.push(write);
    }
  }
  const results = await Promise.allSettled(pending);
  const failure = results.find((result) => result.status === "rejected");
  if (failure) {
    throw failure.reason;
  }
}

export function groupHistoryScope(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  authDir: string | undefined,
  entries: HistoryEntry[],
  visible: ReturnType<typeof resolveVisibleWhatsAppGroupHistory>,
  onRetained: () => void,
  saveTransfer: (rows: GroupHistoryEntry[]) => Promise<boolean> | undefined,
) {
  const scope = JSON.stringify([key, authDir]);
  const { id, sources, windows } = ensureGroupHistoryOwner(histories);
  const senders = new WeakMap(
    entries.map((entry, i) => {
      sources.set(entry, visible[i]!.entry);
      return [entry, visible[i]!.senderIds] as const;
    }),
  );
  return {
    owner: id,
    key: scope,
    senders,
    retainQueuedRows(pending: PendingWindow, until: AbortSignal) {
      onRetained();
      const active = windows.get(scope) ?? new Map<PendingWindow, RefreshTransfer>();
      windows.set(scope, active);
      active.set(pending, (source) => {
        const now = Date.now();
        const carried = pending().flatMap((entry) => {
          const row = !senders.has(entry) && sources.get(entry);
          return row && !isRestoredHistoryExpired(row, now) ? [row] : [];
        });
        if (!carried.some((row) => source.has(row))) {
          return undefined;
        }
        return saveTransfer(carried);
      });
      until.addEventListener(
        "abort",
        () => {
          active.delete(pending);
          if (!active.size) {
            windows.delete(scope);
          }
        },
        { once: true },
      );
      return (entry: HistoryEntry) => {
        const source = sources.get(entry);
        if (!source) {
          return entry.body;
        }
        if (isRestoredHistoryExpired(source, Date.now())) {
          entry.structuredContext = undefined;
          return "";
        }
        entry.structuredContext = source.structuredContext;
        return source.body;
      };
    },
  };
}

function matchesGroupHistoryEdit(
  entry: GroupHistoryEntry,
  messageId: string,
  sender: Parameters<typeof identitiesOverlap>[1],
  authDir?: string,
): boolean {
  const matchesId = entry.batchedMessages
    ? entry.batchedMessages.some((part) => part.id === messageId)
    : entry.id === messageId;
  return (
    matchesId &&
    identitiesOverlap({ jid: entry.senderJid, e164: entry.senderE164 }, sender, authDir)
  );
}

export function editGroupHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  authDir: string | undefined,
  sender: Parameters<typeof identitiesOverlap>[1],
  messageId: string,
  replacement: ReturnType<typeof groupText>,
  replayHistory: readonly GroupHistoryEntry[] = [],
) {
  const rows = new Set(
    currentGroupHistory(histories, key).filter((row) => !inFlightHistory.has(row)),
  );
  for (const row of replayHistory) {
    rows.add(row);
  }
  const scope = JSON.stringify([key, authDir]);
  const owner = historyOwners.get(histories);
  for (const pending of owner?.windows.get(scope)?.keys() ?? []) {
    for (const entry of pending()) {
      const row = owner?.sources.get(entry);
      if (row) {
        rows.add(row);
      }
    }
  }
  const activeCheckpoints = owner?.checkpoints.get(scope);
  for (const checkpoint of activeCheckpoints ?? []) {
    for (const row of checkpoint.rows()) {
      rows.add(row);
    }
  }
  let edited: { row: GroupHistoryEntry; messageId: string } | undefined;
  const editedRows = new Set<GroupHistoryEntry>();
  const now = Date.now();
  for (const row of rows) {
    if (
      !isRestoredHistoryExpired(row, now) &&
      matchesGroupHistoryEdit(row, messageId, sender, authDir)
    ) {
      editGroupHistoryEntry(row, messageId, replacement);
      editedRows.add(row);
      edited ??= { row, messageId };
    }
  }
  if (!edited) {
    return undefined;
  }
  const refreshes: Promise<boolean>[] = [];
  for (const checkpoint of activeCheckpoints ?? []) {
    if (checkpoint.rows().some((row) => editedRows.has(row))) {
      refreshes.push(checkpoint.refresh());
    }
  }
  return {
    ...edited,
    refreshed: refreshes.length > 0 ? Promise.all(refreshes) : undefined,
  };
}

function joinGroupText(parts: WhatsAppGroupText[]) {
  return {
    body: parts.map((part) => part.body).join("\n"),
    structuredContext: parts.flatMap((part) => part.structuredContext ?? []),
  };
}

function editGroupHistoryEntry(
  entry: GroupHistoryEntry,
  messageId: string,
  replacement: ReturnType<typeof groupText>,
): void {
  if (!entry.batchedMessages) {
    Object.assign(entry, replacement);
    return;
  }
  for (const part of entry.batchedMessages) {
    if (part.id === messageId) {
      Object.assign(part, replacement);
    }
  }
  Object.assign(entry, joinGroupText(entry.batchedMessages));
}

export function snapshotGroupHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  reserve: boolean,
  limit = Infinity,
  edit?: ReturnType<typeof editGroupHistory>,
) {
  const entries = currentGroupHistory(histories, key).filter(
    (entry) => !reserve || !inFlightHistory.has(entry),
  );
  let contextEntries =
    !reserve && entries.length > limit ? entries.slice(entries.length - limit) : entries;
  const rowIndex = edit ? entries.indexOf(edit.row) : -1;
  if (edit && rowIndex >= 0) {
    const { row, messageId } = edit;
    const siblings = row.batchedMessages?.filter((part) => part.id !== messageId) ?? [];
    const lastSibling = siblings.at(-1);
    contextEntries = lastSibling
      ? entries.with(rowIndex, {
          ...row,
          ...lastSibling,
          ...joinGroupText(siblings),
          batchedMessages: siblings,
        })
      : entries.toSpliced(rowIndex, 1);
    if (lastSibling && restoredHistory.has(row)) {
      restoredHistory.set(contextEntries[rowIndex]!, "released");
    }
  }
  if (reserve) {
    for (const entry of entries) {
      if (restoredHistory.has(entry)) {
        restoredHistory.set(entry, "released");
      }
      inFlightHistory.add(entry);
    }
  }
  let consumed = false;
  return {
    entries: contextEntries,
    markConsumed: () => {
      consumed = true;
    },
    [Symbol.dispose]() {
      if (reserve) {
        for (const entry of entries) {
          inFlightHistory.delete(entry);
        }
      }
      const current = histories.get(key);
      if (reserve && !consumed && current && current.length > limit) {
        histories.set(key, limitUnreadHistory(current, limit, true));
      }
      if (consumed && entries.length > 0 && current) {
        const read = new Set(entries);
        histories.set(
          key,
          current.filter((entry) => !read.has(entry)),
        );
      }
    },
  };
}

type ContextVisibilityMode = "all" | "allowlist" | "allowlist_quote";

type ContextVisibilityOptions = {
  authDir?: string;
  mode: ContextVisibilityMode;
  groupPolicy: "open" | "allowlist" | "disabled";
  groupAllowFrom: string[];
};

function isWhatsAppContextSenderAllowed(
  params: ContextVisibilityOptions,
  isGroup: boolean,
  senderIds: () => readonly string[],
): boolean {
  return resolveInboundSupplementalSenderAllowed({
    isGroup,
    groupPolicy: params.groupPolicy,
    allowFrom: params.groupAllowFrom,
    isSenderAllowed: (allowFrom) => {
      if (allowFrom.includes("*")) {
        return true;
      }
      const senderValues = new Set(senderIds());
      if (senderValues.size === 0) {
        return false;
      }
      for (const entry of allowFrom) {
        const rawEntry = entry.trim();
        if (!rawEntry) {
          continue;
        }
        const normalizedEntry = normalizeE164(rawEntry);
        if ((normalizedEntry && senderValues.has(normalizedEntry)) || senderValues.has(rawEntry)) {
          return true;
        }
      }
      return false;
    },
  });
}

export function isWhatsAppGroupHistorySenderVisible(
  params: ContextVisibilityOptions,
  senderIds: readonly string[],
): boolean {
  return shouldIncludeSupplementalContext({
    mode: params.mode,
    kind: "history",
    senderAllowed: isWhatsAppContextSenderAllowed(params, true, () => senderIds),
  });
}

export function resolveVisibleWhatsAppGroupHistory(
  params: ContextVisibilityOptions & { history: GroupHistoryEntry[] },
) {
  const needsSender = !isWhatsAppGroupHistorySenderVisible(params, []);
  return params.history.flatMap((entry) => {
    const senderIds = getComparableIdentityValues(
      entry.senderJid
        ? { jid: entry.senderJid, e164: needsSender ? undefined : entry.senderE164 }
        : null,
      params.authDir,
      needsSender,
    );
    return isWhatsAppGroupHistorySenderVisible(params, senderIds) ? [{ entry, senderIds }] : [];
  });
}

export function resolveVisibleWhatsAppReplyContext(
  params: ContextVisibilityOptions & { msg: AdmittedWebInboundMessage },
): WhatsAppReplyContext | null {
  const replyTo = getReplyContext(params.msg, params.authDir);
  if (!replyTo) {
    return null;
  }
  const admission = params.msg.admission;
  const previewBody = [
    replyTo.body,
    formatMediaPlaceholderText(replyTo.media ? [replyTo.media] : []),
  ]
    .filter(Boolean)
    .join("\n");
  const senderAllowed = isWhatsAppContextSenderAllowed(
    params,
    admission.conversation.kind === "group",
    () => getComparableIdentityValues(replyTo.sender, params.authDir),
  );
  const visible = filterChannelInboundQuoteContext(params.mode, {
    id: replyTo.id,
    body: previewBody,
    sender: replyTo.sender?.label ?? undefined,
    senderAllowed,
  });
  return visible ? { ...replyTo, body: visible.body ?? "" } : null;
}
