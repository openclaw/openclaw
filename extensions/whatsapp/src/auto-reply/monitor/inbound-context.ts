import {
  filterChannelInboundQuoteContext,
  formatMediaPlaceholderText,
  resolveInboundSupplementalSenderAllowed,
} from "openclaw/plugin-sdk/channel-inbound";
import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import { shouldIncludeSupplementalContext } from "openclaw/plugin-sdk/security-runtime";
import { normalizeE164 } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  getComparableIdentityValues,
  getReplyContext,
  identitiesOverlap,
  type WhatsAppReplyContext,
} from "../../identity.js";
import type {
  AdmittedWebInboundMessage,
  WhatsAppAdmittedGroupHistoryCheckpoint,
  WhatsAppGroupHistoryEntry,
} from "../../inbound/types.js";

export type GroupHistoryEntry = WhatsAppGroupHistoryEntry;

const inFlightHistory = new WeakSet<GroupHistoryEntry>();
type PendingWindow = () => readonly HistoryEntry[];
type GroupHistoryCheckpoint = {
  rows: () => readonly GroupHistoryEntry[];
  refresh: () => void | Promise<void>;
};
type GroupHistoryOwner = {
  id: symbol;
  sources: WeakMap<HistoryEntry, GroupHistoryEntry>;
  windows: Map<string, Set<PendingWindow>>;
  checkpoints: Map<string, Set<GroupHistoryCheckpoint>>;
  consumedCheckpoints: Map<string, Set<string>>;
  inFlightCheckpoints: Map<string, Set<string>>;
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
      consumedCheckpoints: new Map(),
      inFlightCheckpoints: new Map(),
    };
    historyOwners.set(histories, owner);
  }
  return owner;
}

export function reserveGroupHistoryCheckpoints(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  authDir: string | undefined,
  checkpoints: readonly WhatsAppAdmittedGroupHistoryCheckpoint[] | undefined,
  reserve: boolean,
): {
  entries: GroupHistoryEntry[] | undefined;
  markConsumed: () => void;
  [Symbol.dispose]: () => void;
} {
  if (!checkpoints?.length) {
    return {
      entries: undefined,
      markConsumed: () => {},
      [Symbol.dispose]: () => {},
    };
  }
  const scope = JSON.stringify([key, authDir]);
  const owner = ensureGroupHistoryOwner(histories);
  const consumed = owner.consumedCheckpoints.get(scope);
  const inFlight = owner.inFlightCheckpoints.get(scope);
  const active = checkpoints.filter(
    (checkpoint) =>
      checkpoint.entries.length > 0 &&
      (!checkpoint.id || (!consumed?.has(checkpoint.id) && !inFlight?.has(checkpoint.id))),
  );
  if (!active.length) {
    return {
      entries: undefined,
      markConsumed: () => {},
      [Symbol.dispose]: () => {},
    };
  }
  const reservedIds = reserve
    ? active.map((checkpoint) => checkpoint.id).filter((id): id is string => Boolean(id))
    : [];
  if (reservedIds.length > 0) {
    let activeInFlight = inFlight;
    if (!activeInFlight) {
      activeInFlight = new Set<string>();
      owner.inFlightCheckpoints.set(scope, activeInFlight);
    }
    for (const id of reservedIds) {
      activeInFlight.add(id);
    }
  }
  const entries = [
    ...new Map(
      active
        .flatMap((checkpoint) => checkpoint.entries)
        .map((row, index) => [row.id ?? index, row]),
    ).values(),
  ];
  let settled = false;
  const releaseInFlight = () => {
    if (!reservedIds.length) {
      return;
    }
    const activeInFlight = owner.inFlightCheckpoints.get(scope);
    if (!activeInFlight) {
      return;
    }
    for (const id of reservedIds) {
      activeInFlight.delete(id);
    }
    if (!activeInFlight.size) {
      owner.inFlightCheckpoints.delete(scope);
    }
  };
  return {
    entries,
    markConsumed: () => {
      if (settled) {
        return;
      }
      settled = true;
      releaseInFlight();
      if (!reservedIds.length) {
        return;
      }
      let scopeConsumed = owner.consumedCheckpoints.get(scope);
      if (!scopeConsumed) {
        scopeConsumed = new Set<string>();
        owner.consumedCheckpoints.set(scope, scopeConsumed);
      }
      for (const id of reservedIds) {
        scopeConsumed.add(id);
        if (scopeConsumed.size > 256) {
          const oldest = scopeConsumed.values().next().value;
          if (oldest !== undefined) {
            scopeConsumed.delete(oldest);
          }
        }
      }
    },
    [Symbol.dispose]: () => {
      if (settled) {
        return;
      }
      settled = true;
      releaseInFlight();
    },
  };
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
    active.delete(checkpoint);
    if (!active.size) {
      checkpoints.delete(scope);
    }
  };
  until?.addEventListener("abort", unregister, { once: true });
  return unregister;
}

export function groupHistoryScope(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  authDir: string | undefined,
  entries: HistoryEntry[],
  visible: ReturnType<typeof resolveVisibleWhatsAppGroupHistory>,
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
      const active = windows.get(scope) ?? new Set<PendingWindow>();
      windows.set(scope, active);
      active.add(pending);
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
      return (entry: HistoryEntry) => sources.get(entry)?.body ?? entry.body;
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
  body: string,
) {
  const rows = new Set(histories.get(key)?.filter((row) => !inFlightHistory.has(row)));
  const scope = JSON.stringify([key, authDir]);
  const owner = historyOwners.get(histories);
  for (const pending of owner?.windows.get(scope) ?? []) {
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
  for (const row of rows) {
    if (matchesGroupHistoryEdit(row, messageId, sender, authDir)) {
      editGroupHistoryEntry(row, messageId, body);
      editedRows.add(row);
      edited ??= { row, messageId };
    }
  }
  if (!edited) {
    return undefined;
  }
  const refreshes: Promise<unknown>[] = [];
  for (const checkpoint of activeCheckpoints ?? []) {
    if (checkpoint.rows().some((row) => editedRows.has(row))) {
      const result = checkpoint.refresh();
      if (result) {
        refreshes.push(result);
      }
    }
  }
  return {
    ...edited,
    refreshed: refreshes.length > 0 ? Promise.allSettled(refreshes) : undefined,
  };
}

function editGroupHistoryEntry(entry: GroupHistoryEntry, messageId: string, body: string): void {
  if (!entry.batchedMessages) {
    entry.body = body;
  } else {
    for (const part of entry.batchedMessages) {
      if (part.id === messageId) {
        part.body = body;
      }
    }
    entry.body = entry.batchedMessages.map((part) => part.body).join("\n");
  }
}

export function snapshotGroupHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  reserve: boolean,
  edit?: ReturnType<typeof editGroupHistory>,
) {
  const entries = histories.get(key)?.filter((entry) => !reserve || !inFlightHistory.has(entry));
  if (!entries?.length) {
    return undefined;
  }
  let contextEntries = entries;
  const rowIndex = edit ? entries.indexOf(edit.row) : -1;
  if (edit && rowIndex >= 0) {
    const { row, messageId } = edit;
    const siblings = row.batchedMessages?.filter((part) => part.id !== messageId) ?? [];
    const lastSibling = siblings.at(-1);
    contextEntries = lastSibling
      ? entries.with(rowIndex, {
          ...row,
          ...lastSibling,
          body: siblings.map((part) => part.body).join("\n"),
          batchedMessages: siblings,
        })
      : entries.toSpliced(rowIndex, 1);
  }
  if (reserve) {
    for (const entry of entries) {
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
      if (consumed && current) {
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
    // Open groups already captured their native sender at ingress. Do not read a LID
    // mapping file for every visible row just in case the queue later overflows.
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
