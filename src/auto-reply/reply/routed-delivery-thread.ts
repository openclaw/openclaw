import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeChatType } from "../../channels/chat-type.js";
import { resolveLoadedSessionThreadInfo } from "../../channels/plugins/session-thread-info-loaded.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { getGroupThreadTurn } from "../group-thread-context.js";
import type { MsgContext } from "../templating.js";

export function isSlackDirectRoutedThreadTurn(
  ctx: Pick<
    MsgContext,
    | "ChatType"
    | "MessageThreadId"
    | "OriginatingChannel"
    | "Provider"
    | "Surface"
    | "TransportThreadId"
  >,
): boolean {
  if (normalizeChatType(ctx.ChatType) !== "direct") {
    return false;
  }
  if (ctx.MessageThreadId == null && ctx.TransportThreadId == null) {
    return false;
  }
  return [ctx.Provider, ctx.Surface, ctx.OriginatingChannel].some(
    (value) => normalizeOptionalString(value)?.toLowerCase() === "slack",
  );
}

export function resolveRoutedDeliveryThreadId(params: {
  ctx: MsgContext;
  replyChannel: string | undefined;
  sessionKey?: string;
}): string | number | undefined {
  const threadId = params.ctx.MessageThreadId ?? params.ctx.TransportThreadId;
  if (
    isInternalMessageChannel(params.replyChannel) ||
    (getGroupThreadTurn() && normalizeChatType(params.ctx.ChatType) !== "direct")
  ) {
    return threadId;
  }
  return threadId ?? resolveLoadedSessionThreadInfo(params.sessionKey).threadId;
}
