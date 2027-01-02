import type { ChannelOutboundAdapter } from "../runtime-api.js";
import { withFeishuSendContext } from "./send-context.js";
import { resolveFeishuReplyAnchorMessageId, resolveFeishuReplyMode } from "./topic-anchors.js";

// Nested payload sends spread the delivery context. Share the lookup only
// across those parts, never across recipients, accounts or later deliveries.
const topicAnchor = Symbol("feishuTopicAnchor");
type FeishuOutboundSendContext = Parameters<NonNullable<ChannelOutboundAdapter["sendText"]>>[0] & {
  [topicAnchor]?: () => Promise<string | undefined>;
};

export async function resolveFeishuPartReply(
  ctx: FeishuOutboundSendContext,
  replyToId: string | null | undefined,
) {
  // A first or batched reply can consume the native ID before a later part
  // needs the topic. A failed unused lookup must never block that first send.
  const threadId =
    replyToId?.trim() || ctx.threadId == null
      ? undefined
      : await (ctx[topicAnchor]?.() ?? resolveFeishuReplyAnchorMessageId(ctx));
  return resolveFeishuReplyMode({ replyToId, threadId });
}

function anchored<T extends FeishuOutboundSendContext, R>(send: (ctx: T) => Promise<R>) {
  return (ctx: T) =>
    withFeishuSendContext(ctx, () => {
      if (!ctx.threadId || ctx[topicAnchor]) {
        return send(ctx);
      }
      const { cfg, to, accountId, threadId } = ctx;
      let anchor: Promise<string | undefined> | undefined;
      return send({
        ...ctx,
        [topicAnchor]: () =>
          (anchor ??= resolveFeishuReplyAnchorMessageId({ cfg, to, accountId, threadId })),
      });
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
