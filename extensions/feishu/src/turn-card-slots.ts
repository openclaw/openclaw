import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import { normalizeFeishuTarget } from "./targets.js";
import type { FeishuSendResult } from "./types.js";

// A turn owns one CardKit streaming card for its chat. An answer can also leave
// through the agent's message tool (the Codex harness always answers this way,
// and so does every `visibleReplies: "message_tool"` route), which reaches the
// outbound adapter without ever touching the reply dispatcher. So each turn
// lends its card here, keyed by the session producing its sends and the chat
// being answered: sends from other sessions, to other chats, or after the turn
// cannot claim it and keep their ordinary delivery.

/** One running turn's streaming card, offered to the sends it owns. */
export type FeishuTurnCardSlot = {
  /**
   * Renders an answer into the turn's streaming card and returns its receipt.
   * Returns undefined when the card can no longer take the text (streaming
   * disabled or backed off, card closing or closed, oversize text, or a
   * rejected write), so the caller keeps its ordinary delivery path.
   */
  render: (text: string) => Promise<FeishuSendResult | undefined>;
};

// A chat can have several open turns, such as a message sent while the previous
// turn still runs, and each keeps its own card.
const slotsByKey = new Map<string, FeishuTurnCardSlot[]>();

function slotKey(
  accountId: string | null | undefined,
  sessionKey: string | undefined,
  chatId: string | undefined,
): string | undefined {
  const session = sessionKey?.trim();
  const chat = chatId ? normalizeFeishuTarget(chatId) : null;
  return session && chat
    ? `${normalizeAccountId(accountId ?? undefined)}|${session}|${chat}`
    : undefined;
}

/**
 * Lends a turn's streaming card to its session's sends until the caller closes
 * the slot. `targets` lists every identity the same chat can be addressed by
 * (a DM answers as both its `oc_` chat and its `ou_` peer), so a send claiming
 * any of them finds the card.
 */
export function openFeishuTurnCardSlot(params: {
  accountId: string;
  sessionKey: string | undefined;
  targets: readonly (string | undefined)[];
  slot: FeishuTurnCardSlot;
}): () => void {
  const keys = new Set<string>();
  for (const target of params.targets) {
    const key = slotKey(params.accountId, params.sessionKey, target);
    if (key) {
      keys.add(key);
    }
  }
  for (const key of keys) {
    slotsByKey.set(key, [...(slotsByKey.get(key) ?? []), params.slot]);
  }
  let closed = false;
  return () => {
    if (closed) {
      return;
    }
    closed = true;
    for (const key of keys) {
      const open = (slotsByKey.get(key) ?? []).filter((candidate) => candidate !== params.slot);
      if (open.length > 0) {
        slotsByKey.set(key, open);
      } else {
        slotsByKey.delete(key);
      }
    }
  };
}

/**
 * Takes the card lent for this session and chat. A session answers its events
 * in order, so the oldest open turn is the one being answered.
 */
export function claimFeishuTurnCardSlot(params: {
  accountId: string | null | undefined;
  sessionKey: string | undefined;
  to: string;
}): FeishuTurnCardSlot | undefined {
  const key = slotKey(params.accountId, params.sessionKey, params.to);
  return key ? slotsByKey.get(key)?.[0] : undefined;
}
