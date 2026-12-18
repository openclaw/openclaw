import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { parseRawSessionConversationRef, parseThreadSessionSuffix } from "./session-key-utils.js";

/** The channel group or channel a session key names, if any. */
export function resolveSessionKeyConversationScope(
  sessionKey?: string | null,
): { channel: string; kind: "group" | "channel"; id: string } | undefined {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return undefined;
  }
  const { baseSessionKey, threadId } = parseThreadSessionSuffix(raw);
  const conversationKey = threadId ? baseSessionKey : raw;
  const conversation = parseRawSessionConversationRef(conversationKey);
  if (conversation) {
    return { channel: conversation.channel, kind: conversation.kind, id: conversation.rawId };
  }
  const parts = (conversationKey ?? raw).split(":").filter(Boolean);
  let body = parts[0] === "agent" ? parts.slice(2) : parts;
  if (body[0] === "subagent") {
    body = body.slice(1);
  }
  const [channel, kind, ...rest] = body;
  const id = rest.join(":").trim();
  return channel && (kind === "group" || kind === "channel") && id
    ? { channel: normalizeLowercaseStringOrEmpty(channel), kind, id }
    : undefined;
}
