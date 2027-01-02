import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { unwrapToolCallForDisplay } from "../../../../src/agents/tool-display-call.js";
import type { ChatItem, ToolCard } from "./chat-types.ts";
import { readMessageSenderSession } from "./message-normalizer.ts";
import { extractToolCardsCached, readSentSessionMessage } from "./tool-cards.ts";

type MessageItem = Extract<ChatItem, { kind: "message" }>;
type SentState = NonNullable<ReturnType<typeof readSentSessionMessage>>["state"];

const SENT_TO = "__openclawSentTo";
const projected = new WeakMap<object, Map<string, MessageItem>>();

export function readSentTo(message: unknown) {
  const sentTo = asOptionalRecord(asOptionalRecord(message)?.[SENT_TO]);
  const recipient = readMessageSenderSession(sentTo);
  if (!sentTo || !recipient) {
    return undefined;
  }
  // SAFETY: Only sentSessionMessages writes this field, from readSentSessionMessage's state.
  const state = sentTo.state as SentState;
  return {
    recipient,
    state,
    runId: normalizeOptionalString(sentTo.runId),
    error: normalizeOptionalString(sentTo.error),
  };
}

export function sentSessionMessages(
  startsTurn: (item: MessageItem) => boolean,
): (item: MessageItem) => MessageItem[] {
  let turn = "";
  const calls = new Map<string, ToolCard>();
  const seen = new Set<string>();
  return (item) => {
    const entry = asOptionalRecord(item.message);
    if (!entry) {
      return [];
    }
    if (startsTurn(item)) {
      turn = item.key;
    }
    const items: MessageItem[] = [];
    for (const card of extractToolCardsCached(entry)) {
      if (!card.callId) {
        continue;
      }
      const keyOf = (callId: string) =>
        "session-send:" + JSON.stringify([card.runId ?? turn, callId]);
      const callKey = keyOf(card.callId);
      const parentKey = card.parentToolCallId && keyOf(card.parentToolCallId);
      const parent = parentKey && calls.get(parentKey);
      const key =
        parent && unwrapToolCallForDisplay(parent).name === "sessions_send" ? parentKey : callKey;
      const call = calls.get(callKey);
      const paired =
        call && card.args === undefined ? { ...card, name: call.name, args: call.args } : card;
      if (card.args !== undefined) {
        calls.set(callKey, card);
      }
      const sent = seen.has(key) ? undefined : readSentSessionMessage(paired);
      if (!sent) {
        continue;
      }
      seen.add(key);
      const cache = projected.get(entry) ?? new Map<string, MessageItem>();
      projected.set(entry, cache);
      const message = cache.get(key) ?? {
        kind: "message",
        key,
        message: {
          role: "assistant",
          timestamp: entry.timestamp,
          runId: card.runId,
          content: [{ type: "text", text: sent.text }],
          [SENT_TO]: {
            ...sent.recipient,
            state: sent.state,
            runId: sent.runId,
            error: sent.error,
          },
        },
      };
      cache.set(key, message);
      items.push(message);
    }
    return items;
  };
}
