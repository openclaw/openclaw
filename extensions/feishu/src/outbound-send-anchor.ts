import { isSingleUseReplyToMode } from "openclaw/plugin-sdk/reply-reference";
import type { ChannelOutboundAdapter } from "../runtime-api.js";
import { withFeishuSendContext } from "./send-context.js";
import { resolveFeishuReplyAnchorMessageId } from "./topic-anchors.js";

type FeishuOutboundSendContext = Parameters<NonNullable<ChannelOutboundAdapter["sendText"]>>[0];

function anchored<T extends FeishuOutboundSendContext, R>(send: (ctx: T) => Promise<R>) {
  return (ctx: T) =>
    withFeishuSendContext(ctx, async () => {
      if (
        ctx.replyToId?.trim() &&
        (ctx.replyToIdSource === "explicit" ||
          !ctx.replyToMode ||
          !isSingleUseReplyToMode(ctx.replyToMode))
      ) {
        return send(ctx);
      }
      const threadId = await resolveFeishuReplyAnchorMessageId(ctx);
      return send(threadId === ctx.threadId ? ctx : { ...ctx, threadId });
    });
}

export function withFeishuOutboundSendAnchor(
  adapter: ChannelOutboundAdapter,
): ChannelOutboundAdapter {
  const { sendText, sendMedia, sendPayload } = adapter;
  return {
    ...adapter,
    ...(sendText ? { sendText: anchored(sendText) } : {}),
    ...(sendMedia ? { sendMedia: anchored(sendMedia) } : {}),
    ...(sendPayload ? { sendPayload: anchored(sendPayload) } : {}),
  };
}
