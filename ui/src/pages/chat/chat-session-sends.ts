import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { ChatItem } from "../../lib/chat/chat-types.ts";
import { normalizeMessage } from "../../lib/chat/message-normalizer.ts";
import { extractToolCardsCached } from "../../lib/chat/tool-cards.ts";

type MessageItem = Extract<ChatItem, { kind: "message" }>;

/** Project recorded calls, including nested exec calls, without interpreting executable source. */
export function projectSessionSends(item: MessageItem): MessageItem[] {
  return extractToolCardsCached(item.message).flatMap((card) => {
    if (card.name !== "sessions_send") {
      return [];
    }
    const args = asNullableRecord(card.args);
    const text = typeof args?.message === "string" ? args.message : undefined;
    const sessionKey = normalizeOptionalString(args?.sessionKey);
    const label = normalizeOptionalString(args?.label);
    if (!text?.trim() || (!sessionKey && !label)) {
      return [];
    }
    const key = card.callId ? `session-send:${card.id}` : `session-send:${item.key}:${card.id}`;
    const projected: MessageItem = {
      kind: "message",
      key,
      sessionTarget: { sessionKey, label, agentId: normalizeOptionalString(args?.agentId) },
      message: {
        role: "assistant",
        timestamp: normalizeMessage(item.message).timestamp,
        content: [{ type: "text", text }],
      },
    };
    return [projected];
  });
}
