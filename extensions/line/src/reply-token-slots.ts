import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { normalizeLineMessagingTarget } from "./messaging-target.js";

// A reply token answers its event for free; a push counts against the monthly
// allowance. A turn may answer through the agent's message tool (the Codex
// harness always does), which reaches the outbound adapter without the event.
// So each turn lends its token here, keyed by the session producing its sends
// and the event's chat: sends from other sessions or to other chats can't spend it.

/** The single-use reply token of one inbound event, shared by everything that answers it. */
export type LineReplyTokenSlot = { readonly token: string; used: boolean };

// A chat can have several open events, such as a message sent while the previous
// turn still runs, and each keeps its own token.
const slotsByKey = new Map<string, LineReplyTokenSlot[]>();

function slotKey(accountId: string | null | undefined, sessionKey: string, chatId: string) {
  const chat = normalizeLineMessagingTarget(chatId);
  return sessionKey.trim() && chat
    ? `${normalizeAccountId(accountId ?? undefined)}|${sessionKey.trim()}|${chat}`
    : undefined;
}

/** Lends a turn's reply token to its session's sends until the caller closes the slot. */
export function openLineReplyTokenSlot(params: {
  accountId: string;
  sessionKey: string;
  chatId: string;
  replyToken: string | undefined;
}): { slot: LineReplyTokenSlot | undefined; close: () => void } {
  if (!params.replyToken) {
    return { slot: undefined, close: () => {} };
  }
  const slot: LineReplyTokenSlot = { token: params.replyToken, used: false };
  const key = slotKey(params.accountId, params.sessionKey, params.chatId);
  if (!key) {
    return { slot, close: () => {} };
  }
  slotsByKey.set(key, [...(slotsByKey.get(key) ?? []), slot]);
  const close = () => {
    const open = (slotsByKey.get(key) ?? []).filter((candidate) => candidate !== slot);
    if (open.length > 0) {
      slotsByKey.set(key, open);
    } else {
      slotsByKey.delete(key);
    }
  };
  return { slot, close };
}

/**
 * Takes an unspent token lent for this session and chat. A session answers its
 * events in order, so the oldest open one is being answered, and its token
 * expires first.
 */
export function claimLineReplyToken(params: {
  accountId: string | null | undefined;
  sessionKey: string;
  chatId: string;
}): string | undefined {
  const key = slotKey(params.accountId, params.sessionKey, params.chatId);
  const slot = key ? slotsByKey.get(key)?.find((open) => !open.used) : undefined;
  if (slot) {
    slot.used = true;
  }
  return slot?.token;
}
