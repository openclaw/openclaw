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
  identitiesOverlap,
  type WhatsAppReplyContext,
} from "../../identity.js";
import { normalizeWhatsAppIngressPhone } from "../../inbound-policy.js";
import type { AdmittedWebInboundMessage, WhatsAppGroupText } from "../../inbound/types.js";

export type GroupHistoryEntry = WhatsAppGroupText & {
  sender: string;
  batchedMessages?: WhatsAppGroupText[];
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
  edit?: AdmittedWebInboundMessage,
) {
  const entries = histories.get(key)?.filter((entry) => !reserve || !inFlightHistory.has(entry));
  if (!entries?.length) {
    return undefined;
  }
  let contextEntries = entries;
  if (edit) {
    const rowIndex = entries.findIndex(
      (entry) =>
        (entry.id === edit.event.id ||
          entry.batchedMessages?.some((part) => part.id === edit.event.id)) &&
        identitiesOverlap({ jid: entry.senderJid, e164: entry.senderE164 }, edit.platform.sender),
    );
    const row = entries[rowIndex];
    if (!reserve || !row) {
      return undefined;
    }
    const siblings: WhatsAppGroupText[] = [];
    if (row.batchedMessages) {
      for (const part of row.batchedMessages) {
        if (part.id === edit.event.id) {
          part.body = edit.payload.body;
        } else {
          siblings.push(part);
        }
      }
      row.body = row.batchedMessages.map((part) => part.body).join("\n");
    } else {
      row.body = edit.payload.body;
    }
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
  hasScopedAllowFrom?: boolean;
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
      const normalizePhone = params.hasScopedAllowFrom
        ? normalizeWhatsAppIngressPhone
        : normalizeE164;
      const senderValues = new Set(
        senderIds().map((id) =>
          params.hasScopedAllowFrom && id.startsWith("+") ? normalizePhone(id) : id,
        ),
      );
      if (senderValues.size === 0) {
        return false;
      }
      for (const entry of allowFrom) {
        const rawEntry = entry.trim();
        if (!rawEntry) {
          continue;
        }
        const normalizedEntry = normalizePhone(rawEntry);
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
