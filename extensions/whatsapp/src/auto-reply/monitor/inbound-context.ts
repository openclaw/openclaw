import {
  filterChannelInboundQuoteContext,
  formatMediaPlaceholderText,
  resolveInboundSupplementalSenderAllowed,
} from "openclaw/plugin-sdk/channel-inbound";
import type { HistoryEntry, HistoryMediaEntry } from "openclaw/plugin-sdk/reply-history";
import { shouldIncludeSupplementalContext } from "openclaw/plugin-sdk/security-runtime";
import { normalizeE164 } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  getComparableIdentityValues,
  getReplyContext,
  identitiesOverlap,
  type WhatsAppReplyContext,
} from "../../identity.js";
import type { GroupHistorySnapshot } from "../../inbound/durable-receive.js";
import type {
  AdmittedWebInboundMessage,
  WhatsAppGroupText,
  groupText,
} from "../../inbound/types.js";

type GroupHistoryPart = GroupHistorySnapshot["entries"][number]["parts"][number];

export type GroupHistoryEntry = WhatsAppGroupText & {
  sender: string;
  quoteOnly?: true;
  batchedMessages?: GroupHistoryPart[];
  pendingWithdrawals?: Set<string>;
  forwarded?: true;
  senderJid?: string;
  senderE164?: string;
  media?: HistoryMediaEntry[];
};

const inFlightHistory = new WeakSet<GroupHistoryEntry>();
type PendingWindow = () => readonly HistoryEntry[];
type SaveHistory = () => void | Promise<void>;
type GroupHistoryOwner = {
  id: symbol;
  sources: WeakMap<HistoryEntry, GroupHistoryEntry>;
  windows: Map<string, Map<PendingWindow, SaveHistory | undefined>>;
};
const historyOwners = new WeakMap<Map<string, GroupHistoryEntry[]>, GroupHistoryOwner>();

function formatReplyCaption(body: string, media: WhatsAppReplyContext["media"]) {
  return [body, formatMediaPlaceholderText(media ? [media] : [])].filter(Boolean).join("\n");
}

const FORWARDED_HISTORY_MARKER = "[Forwarded message, original sender unknown]";

export function renderGroupHistoryBody(entry: GroupHistoryEntry): string {
  return entry.forwarded ? `${FORWARDED_HISTORY_MARKER}\n${entry.body}` : entry.body;
}

function renderGroupHistoryParts(parts: GroupHistoryPart[]): string {
  const { body } = joinGroupText(parts);
  return parts.length > 0 && parts.every((part) => part.forwarded)
    ? renderGroupHistoryBody({ sender: "", body, forwarded: true })
    : body;
}

export function groupHistoryScope(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  authDir: string | undefined,
  entries: HistoryEntry[],
  visible: ReturnType<typeof resolveVisibleWhatsAppGroupHistory>,
  replyTarget?: ReturnType<typeof resolveVisibleWhatsAppReplyContext>,
  savedReplyTarget?: GroupHistorySnapshot["replyTarget"],
) {
  const scope = JSON.stringify([key, authDir]);
  let owner = historyOwners.get(histories);
  if (!owner) {
    owner = { id: Symbol("whatsapp-group-history"), sources: new WeakMap(), windows: new Map() };
    historyOwners.set(histories, owner);
  }
  const { id, sources, windows } = owner;
  const senders = new WeakMap(
    entries.map((entry, i) => {
      sources.set(entry, visible[i]!.entry);
      return [entry, visible[i]!.senderIds] as const;
    }),
  );
  const replyId = replyTarget?.id;
  const targetIndex = replyId
    ? visible.findIndex(({ entry }) =>
        matchesGroupHistoryEdit(entry, {
          messageId: replyId,
          sender: replyTarget?.sender,
          authDir,
        }),
      )
    : -1;
  const target = visible[targetIndex]?.entry;
  const selectedCaption: GroupHistoryPart | undefined = target?.batchedMessages
    ? target.batchedMessages.find((part) => part.id === replyId)
    : target?.id === replyId
      ? target
      : undefined;
  const originalCaption = replyTarget?.body;
  const senderIds = replyId ? getComparableIdentityValues(replyTarget?.sender, authDir) : undefined;
  const restored =
    senderIds &&
    savedReplyTarget &&
    savedReplyTarget.messageId === replyId &&
    savedReplyTarget.senderIds.some((sender) => senderIds.includes(sender))
      ? savedReplyTarget
      : undefined;
  const quoteSource: GroupHistoryEntry | undefined =
    replyId && replyTarget && senderIds?.length
      ? {
          quoteOnly: true,
          id: restored?.body === null ? undefined : replyId,
          sender: replyTarget.sender?.label ?? replyTarget.sender?.e164 ?? "unknown sender",
          senderJid: replyTarget.sender?.jid ?? replyTarget.sender?.lid ?? undefined,
          senderE164: replyTarget.sender?.e164 ?? undefined,
          body:
            restored?.body === null
              ? ""
              : (restored?.body ??
                (replyTarget.rawBody === "[quoted message unavailable]" &&
                !selectedCaption?.omission
                  ? selectedCaption?.body
                  : undefined) ??
                replyTarget.rawBody),
        }
      : undefined;
  const quoteEntry: HistoryEntry | undefined = quoteSource
    ? { messageId: replyId, sender: quoteSource.sender, body: quoteSource.body }
    : undefined;
  if (quoteEntry && quoteSource) {
    sources.set(quoteEntry, quoteSource);
  }
  return {
    owner: id,
    key: scope,
    senders,
    replyTarget:
      quoteSource && quoteEntry && replyId && replyTarget && senderIds
        ? {
            entry: entries[targetIndex] ?? quoteEntry,
            retainedEntry: quoteEntry,
            snapshot(): GroupHistorySnapshot["replyTarget"] {
              const body = quoteSource.id ? quoteSource.body : null;
              return body === replyTarget.rawBody
                ? undefined
                : { messageId: replyId, senderIds, body };
            },
            readNewerCaption() {
              const body = quoteSource.id
                ? formatReplyCaption(quoteSource.body, replyTarget.media)
                : "";
              return body === originalCaption
                ? undefined
                : {
                    body:
                      body && selectedCaption?.forwarded
                        ? renderGroupHistoryBody({ sender: "", body, forwarded: true })
                        : body,
                    historyWithoutCaption: renderGroupHistoryParts(
                      target?.batchedMessages?.filter((part) => part.id !== replyId) ?? [],
                    ),
                  };
            },
          }
        : undefined,
    parts: (entry: HistoryEntry): GroupHistoryPart[] | undefined => {
      const row = sources.get(entry);
      if (!row || row.batchedMessages || !row.forwarded) {
        return row?.batchedMessages;
      }
      return [
        {
          id: row.id,
          body: row.body,
          forwarded: true,
          timestamp: row.timestamp,
          structuredContext: row.structuredContext,
        },
      ];
    },
    retainQueuedRows(pending: PendingWindow, until: AbortSignal, onEdit?: SaveHistory) {
      const active = windows.get(scope) ?? new Map<PendingWindow, SaveHistory | undefined>();
      windows.set(scope, active);
      active.set(pending, onEdit);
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
        entry.structuredContext = source.structuredContext;
        if (source.batchedMessages) {
          entry.messageId = source.id;
          entry.timestamp = source.timestamp;
          if (entry.media) {
            entry.media = source.media;
          }
        }
        return renderGroupHistoryBody(source);
      };
    },
  };
}

export function restoreGroupHistory(saved: GroupHistorySnapshot): GroupHistoryEntry[] {
  return saved.entries.map(({ sender, timestamp, mediaType, parts, senderIds }) => ({
    sender,
    timestamp,
    id: parts.at(-1)?.id,
    media: mediaType ? [{ contentType: mediaType }] : undefined,
    ...(parts.length > 0 && parts.every((part) => part.forwarded)
      ? { forwarded: true as const }
      : {}),
    ...joinGroupText(parts),
    batchedMessages: parts.map((part) => ({ ...part })),
    senderJid: senderIds.find((value) => value.includes("@")),
  }));
}

type GroupHistoryEdit = {
  messageId: string;
  sender: Parameters<typeof identitiesOverlap>[1];
  authDir?: string;
};

function matchesGroupHistoryEdit(
  row: GroupHistoryEntry,
  { messageId, sender, authDir }: GroupHistoryEdit,
  withdrawing = false,
) {
  const matchesId =
    (withdrawing && row.pendingWithdrawals?.has(messageId)) ||
    (row.batchedMessages
      ? row.batchedMessages.some((part) => part.id === messageId)
      : row.id === messageId);
  return (
    matchesId && identitiesOverlap({ jid: row.senderJid, e164: row.senderE164 }, sender, authDir)
  );
}

export async function editGroupHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  edit: GroupHistoryEdit,
  replacement: ReturnType<typeof groupText> | null,
) {
  const { messageId, authDir } = edit;
  const matches = (row: GroupHistoryEntry) =>
    matchesGroupHistoryEdit(row, edit, replacement === null);
  const rows = new Set(
    histories.get(key)?.filter((row) => !inFlightHistory.has(row) && matches(row)),
  );
  const writes = new Set<SaveHistory>();
  const owner = historyOwners.get(histories);
  for (const [pending, onEdit] of owner?.windows.get(JSON.stringify([key, authDir])) ?? []) {
    for (const entry of pending()) {
      const row = owner?.sources.get(entry);
      if (row && matches(row)) {
        rows.add(row);
        if (onEdit) {
          if (replacement === null) {
            (row.pendingWithdrawals ??= new Set()).add(messageId);
          }
          writes.add(onEdit);
        }
      }
    }
  }
  let matchedHistory = false;
  for (const row of rows) {
    matchedHistory ||= !row.quoteOnly;
    if (replacement !== null) {
      editGroupHistoryEntry(row, messageId, replacement);
    } else {
      const siblings = row.batchedMessages?.filter((part) => part.id !== messageId) ?? [];
      const media = row.media?.filter((item) => (item.messageId ?? row.id) !== messageId);
      if (media?.length) {
        row.media = media;
      } else {
        delete row.media;
      }
      row.batchedMessages = siblings;
      Object.assign(row, joinGroupText(siblings));
      const last = siblings.at(-1);
      if (last) {
        row.id = last.id;
        row.timestamp = last.timestamp;
      } else {
        delete row.id;
        delete row.timestamp;
        delete row.forwarded;
        const current = histories.get(key);
        if (current?.includes(row)) {
          histories.set(
            key,
            current.filter((entry) => entry !== row),
          );
        }
      }
    }
  }
  for (const write of writes) {
    await write();
  }
  if (replacement === null) {
    for (const row of rows) {
      row.pendingWithdrawals?.delete(messageId);
    }
  }
  return rows.size ? (matchedHistory ? "history" : "quote") : undefined;
}

function joinGroupText(parts: GroupHistoryPart[]) {
  const gap = parts.find((part) => part.omission);
  return {
    body: parts
      .map((part) => (part === gap && part.omission === "hidden" ? "…[omitted]…" : "") + part.body)
      .join("\n"),
    structuredContext: parts.flatMap((part) => part.structuredContext ?? []),
  };
}

function editGroupHistoryEntry(
  entry: GroupHistoryEntry,
  messageId: string,
  replacement: ReturnType<typeof groupText>,
): void {
  const update = (part: Pick<GroupHistoryEntry, "body" | "structuredContext">) => {
    const album = part.structuredContext?.find((context) => context.type === "album");
    Object.assign(part, replacement);
    if (album && !part.structuredContext?.some((context) => context.type === "album")) {
      part.structuredContext = [...(part.structuredContext ?? []), album];
    }
  };
  if (!entry.batchedMessages) {
    update(entry);
    return;
  }
  for (const part of entry.batchedMessages) {
    if (part.id === messageId) {
      update(part);
      delete part.omission;
    }
  }
  Object.assign(entry, joinGroupText(entry.batchedMessages));
}

export function snapshotGroupHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  reserve: boolean,
  edit?: GroupHistoryEdit,
) {
  const entries =
    histories.get(key)?.filter((entry) => !reserve || !inFlightHistory.has(entry)) ?? [];
  let contextEntries = entries;
  const rowIndex = edit ? entries.findIndex((row) => matchesGroupHistoryEdit(row, edit)) : -1;
  if (edit && rowIndex >= 0) {
    const { messageId } = edit;
    const row = entries[rowIndex]!;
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
  }
  if (reserve) {
    for (const entry of entries) {
      inFlightHistory.add(entry);
    }
  }
  let consumed = false;
  let unread: { rows: GroupHistoryEntry[]; limit: number } | undefined;
  return {
    entries: contextEntries,
    keepUnread(rows: GroupHistoryEntry[], limit: number) {
      const local = new Set(contextEntries);
      const restored = rows.filter((row) => !local.has(row));
      if (restored.length) {
        unread = { rows: [...entries, ...restored], limit };
      }
    },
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
      if ((consumed && current) || unread) {
        const read = new Set(entries);
        const remaining = current?.filter((entry) => !read.has(entry)) ?? [];
        histories.set(
          key,
          !consumed && unread ? [...unread.rows, ...remaining].slice(-unread.limit) : remaining,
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
): (WhatsAppReplyContext & { rawBody: string }) | null {
  const replyTo = getReplyContext(params.msg, params.authDir);
  if (!replyTo) {
    return null;
  }
  const admission = params.msg.admission;
  const previewBody = formatReplyCaption(replyTo.body, replyTo.media);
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
  return visible ? { ...replyTo, body: visible.body ?? "", rawBody: replyTo.body } : null;
}
