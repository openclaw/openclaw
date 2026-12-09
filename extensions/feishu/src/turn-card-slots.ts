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

/** Where a turn's card lands, so a send claims only a card going where it goes. */
export type FeishuTurnCardAnchor = {
  /**
   * Message id the card replies to, or undefined when the chat strips reply
   * anchors from visible messages (Feishu DMs).
   */
  replyToMessageId: string | undefined;
  /** Whether the card replies inside a thread. */
  replyInThread: boolean;
  /**
   * Message id of the inbound message the turn answers. Core's implicit reply
   * anchor names it, so the default answer can find the card even when the
   * card itself carries no reply anchor.
   */
  inboundMessageId: string | undefined;
};

/** The reply target a send resolved for itself before reaching the adapter. */
export type FeishuTurnCardSendTransport = {
  replyToMessageId: string | undefined;
  replyInThread: boolean;
  /**
   * `"implicit"` marks core's inherited answer anchor to the current turn's
   * message; explicit sends name their own target.
   */
  replyToIdSource: "explicit" | "implicit" | undefined;
};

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

/**
 * Whether a send lands where the turn's card lands. Core's implicit answer to
 * the turn's own inbound message — the default `replyToMode: "all"` answer in a
 * DM or a group — belongs in the card; any other send claims it only when its
 * resolved reply target and thread mode equal the card's, so an explicit reply,
 * a thread reply, or a top-level opt-out keeps its requested place.
 */
function landsWithCard(anchor: FeishuTurnCardAnchor, send: FeishuTurnCardSendTransport): boolean {
  if (
    send.replyToIdSource === "implicit" &&
    !send.replyInThread &&
    send.replyToMessageId != null &&
    send.replyToMessageId === anchor.inboundMessageId
  ) {
    return true;
  }
  return (
    anchor.replyToMessageId === send.replyToMessageId && anchor.replyInThread === send.replyInThread
  );
}

// A chat can have several open turns, such as a message sent while the previous
// turn still runs, and each keeps its own card.
type RegisteredSlot = { slot: FeishuTurnCardSlot; anchor: FeishuTurnCardAnchor };
const slotsByKey = new Map<string, RegisteredSlot[]>();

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
  anchor: FeishuTurnCardAnchor;
  slot: FeishuTurnCardSlot;
}): () => void {
  const keys = new Set<string>();
  for (const target of params.targets) {
    const key = slotKey(params.accountId, params.sessionKey, target);
    if (key) {
      keys.add(key);
    }
  }
  const registered: RegisteredSlot = { slot: params.slot, anchor: params.anchor };
  for (const key of keys) {
    slotsByKey.set(key, [...(slotsByKey.get(key) ?? []), registered]);
  }
  let closed = false;
  return () => {
    if (closed) {
      return;
    }
    closed = true;
    for (const key of keys) {
      const open = (slotsByKey.get(key) ?? []).filter((candidate) => candidate !== registered);
      if (open.length > 0) {
        slotsByKey.set(key, open);
      } else {
        slotsByKey.delete(key);
      }
    }
  };
}

/**
 * Takes the card lent for this session and chat, when the send lands where the
 * card lands. A session answers its events in order, so the oldest open turn is
 * the one being answered.
 */
export function claimFeishuTurnCardSlot(
  params: {
    accountId: string | null | undefined;
    sessionKey: string | undefined;
    to: string;
  } & FeishuTurnCardSendTransport,
): FeishuTurnCardSlot | undefined {
  const key = slotKey(params.accountId, params.sessionKey, params.to);
  if (!key) {
    return undefined;
  }
  const send: FeishuTurnCardSendTransport = {
    replyToMessageId: params.replyToMessageId,
    replyInThread: params.replyInThread,
    replyToIdSource: params.replyToIdSource,
  };
  const registered = slotsByKey
    .get(key)
    ?.find((candidate) => landsWithCard(candidate.anchor, send));
  return registered?.slot;
}
