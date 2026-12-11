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
import type { AdmittedWebInboundMessage, WhatsAppGroupText } from "../../inbound/types.js";

export type GroupHistoryEntry = WhatsAppGroupText & {
  sender: string;
  batchedMessages?: WhatsAppGroupText[];
  senderJid?: string;
  senderE164?: string;
  media?: HistoryMediaEntry[];
};

const inFlightHistory = new WeakSet<GroupHistoryEntry>();
type HistoryRowReference = WeakRef<GroupHistoryEntry>;
type GroupHistoryOwner = {
  id: symbol;
  rows: Map<string, Set<HistoryRowReference>>;
  cleanup: FinalizationRegistry<{ scope: string; reference: HistoryRowReference }>;
};
const historyOwners = new WeakMap<Map<string, GroupHistoryEntry[]>, GroupHistoryOwner>();

function getGroupHistoryOwner(histories: Map<string, GroupHistoryEntry[]>): GroupHistoryOwner {
  let owner = historyOwners.get(histories);
  if (!owner) {
    const rows = new Map<string, Set<HistoryRowReference>>();
    owner = {
      id: Symbol("whatsapp-group-history"),
      rows,
      cleanup: new FinalizationRegistry(({ scope, reference }) => {
        const entries = rows.get(scope);
        entries?.delete(reference);
        if (!entries?.size) {
          rows.delete(scope);
        }
      }),
    };
    historyOwners.set(histories, owner);
  }
  return owner;
}

export function groupHistoryOwner(histories: Map<string, GroupHistoryEntry[]>): symbol {
  return getGroupHistoryOwner(histories).id;
}

export function bindGroupHistoryRows(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  authDir: string | undefined,
  entries: HistoryEntry[],
  rows: GroupHistoryEntry[],
): void {
  if (!entries.length) {
    return;
  }
  const owner = getGroupHistoryOwner(histories);
  const scope = JSON.stringify([key, authDir]);
  const retained = owner.rows.get(scope) ?? new Set<HistoryRowReference>();
  owner.rows.set(scope, retained);
  entries.forEach((entry, index) => {
    const row = rows[index]!;
    const reference = new WeakRef(row);
    retained.add(reference);
    owner.cleanup.register(entry, { scope, reference });
    Object.defineProperty(entry, "body", {
      enumerable: true,
      configurable: true,
      get: () => row.body,
    });
  });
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
): boolean {
  const rows = new Set(histories.get(key));
  const retained = historyOwners.get(histories)?.rows.get(JSON.stringify([key, authDir]));
  for (const reference of retained ?? []) {
    const row = reference.deref();
    if (row) {
      rows.add(row);
    }
  }
  let changed = false;
  for (const row of rows) {
    if (matchesGroupHistoryEdit(row, messageId, sender, authDir)) {
      editGroupHistoryEntry(row, messageId, body);
      changed = true;
    }
  }
  return changed;
}

function editGroupHistoryEntry(entry: GroupHistoryEntry, messageId: string, body: string): void {
  if (!entry.batchedMessages) {
    entry.body = body;
    return;
  }
  for (const part of entry.batchedMessages) {
    if (part.id === messageId) {
      part.body = body;
    }
  }
  entry.body = entry.batchedMessages.map((part) => part.body).join("\n");
}

export function snapshotGroupHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  reserve: boolean,
  edit?: AdmittedWebInboundMessage,
) {
  const entries = histories.get(key)?.filter((entry) => !reserve || !inFlightHistory.has(entry));
  if (!entries?.length) {
    return undefined;
  }
  let contextEntries = entries;
  if (edit) {
    const messageId = edit.event.id;
    if (!reserve || !messageId) {
      return undefined;
    }
    const rowIndex = entries.findIndex((entry) =>
      matchesGroupHistoryEdit(entry, messageId, edit.platform.sender),
    );
    const row = entries[rowIndex];
    if (!row) {
      return undefined;
    }
    editGroupHistoryEntry(row, messageId, edit.payload.body);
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
