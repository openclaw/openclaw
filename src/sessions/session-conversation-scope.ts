import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { SessionConversationScope } from "../config/sessions/types.js";
import {
  parseRawSessionConversationRef,
  parseSessionDeliveryRoute,
  parseThreadSessionSuffix,
} from "./session-key-utils.js";

/** The channel group or channel a session key names, if any. */
export function resolveSessionKeyConversationScope(
  sessionKey?: string | null,
): SessionConversationScope | undefined {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return undefined;
  }
  const peerKind = parseSessionDeliveryRoute(raw)?.peerKind;
  if (peerKind === "direct" || peerKind === "dm") {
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

/** The room a new fork records: the room its parent's key names, else the parent's recorded room. */
export function resolveForkConversationScope(
  parentSessionKey: string | undefined,
  parentScope: unknown,
): SessionConversationScope | undefined {
  return (
    resolveSessionKeyConversationScope(parentSessionKey) ??
    readSessionConversationScope(parentScope)
  );
}

export function readSessionConversationScope(value: unknown): SessionConversationScope | undefined {
  return isRecord(value) &&
    typeof value.channel === "string" &&
    value.channel &&
    (value.kind === "group" || value.kind === "channel") &&
    typeof value.id === "string" &&
    value.id
    ? { channel: value.channel, kind: value.kind, id: value.id }
    : undefined;
}
