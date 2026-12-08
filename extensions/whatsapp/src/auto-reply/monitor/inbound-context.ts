import {
  filterChannelInboundQuoteContext,
  formatMediaPlaceholderText,
  resolveInboundSupplementalSenderAllowed,
} from "openclaw/plugin-sdk/channel-inbound";
import type { HistoryMediaEntry } from "openclaw/plugin-sdk/reply-history";
import { shouldIncludeSupplementalContext } from "openclaw/plugin-sdk/security-runtime";
import { normalizeE164 } from "openclaw/plugin-sdk/text-utility-runtime";
import {
  getComparableIdentityValues,
  getReplyContext,
  type WhatsAppReplyContext,
} from "../../identity.js";
import type { AdmittedWebInboundMessage } from "../../inbound/types.js";

export type GroupHistoryEntry = {
  sender: string;
  body: string;
  timestamp?: number;
  id?: string;
  senderJid?: string;
  senderE164?: string;
  media?: HistoryMediaEntry[];
};

const inFlightHistory = new WeakSet<GroupHistoryEntry>();
const historyOwners = new WeakMap<Map<string, GroupHistoryEntry[]>, symbol>();

/** The reply queue needs buffer identity, not access to this monitor's other chats. */
export function groupHistoryOwner(histories: Map<string, GroupHistoryEntry[]>): symbol {
  let owner = historyOwners.get(histories);
  if (!owner) {
    owner = Symbol("whatsapp-group-history");
    historyOwners.set(histories, owner);
  }
  return owner;
}

export function snapshotGroupHistory(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  reserve: boolean,
  editedEntry?: GroupHistoryEntry,
) {
  const pending = histories.get(key)?.filter((entry) => !reserve || !inFlightHistory.has(entry));
  const entries = editedEntry ? pending?.filter((entry) => entry !== editedEntry) : pending;
  if (!entries?.length && !editedEntry) {
    return undefined;
  }
  const tracked = editedEntry ? [...(entries ?? []), editedEntry] : (entries ?? []);
  if (reserve) {
    for (const entry of tracked) {
      inFlightHistory.add(entry);
    }
  }
  let consumed = false;
  return {
    entries: entries ?? [],
    markConsumed: () => {
      consumed = true;
    },
    [Symbol.dispose]() {
      if (reserve) {
        for (const entry of tracked) {
          inFlightHistory.delete(entry);
        }
      }
      const current = histories.get(key);
      if (consumed && current) {
        const read = new Set(tracked);
        histories.set(
          key,
          current.filter((entry) => !read.has(entry)),
        );
      }
    },
  };
}

export function findUnreadGroupHistoryEntry(
  histories: Map<string, GroupHistoryEntry[]>,
  key: string,
  id: string,
): GroupHistoryEntry | undefined {
  return histories.get(key)?.find((entry) => entry.id === id && !inFlightHistory.has(entry));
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
