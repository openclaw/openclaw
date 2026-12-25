import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { parseFeishuCommentTarget } from "./comment-target.js";
import { resolveFeishuReplyMode } from "./outbound.js";
import { withFeishuSendContext } from "./send-context.js";
import { normalizeFeishuNativeMessageId } from "./threading-reply.js";
import {
  resolveFeishuReplyAnchorMessageId,
  resolveFeishuTopicAutoThreadAnchor,
} from "./topic-anchors.js";

export function readFirstString(
  params: Record<string, unknown>,
  keys: string[],
  fallback?: string | null,
): string | undefined {
  for (const key of keys) {
    const value = normalizeOptionalString(params[key]);
    if (value) {
      return value;
    }
  }
  return normalizeOptionalString(fallback);
}

export function resolveFeishuActionTarget(ctx: {
  params: Record<string, unknown>;
  toolContext?: { currentChannelId?: string } | null;
}): string | undefined {
  return readFirstString(ctx.params, ["to", "target"], ctx.toolContext?.currentChannelId);
}

export function resolveFeishuMessageId(params: Record<string, unknown>): string | undefined {
  return readFirstString(params, ["messageId", "message_id", "replyTo", "reply_to"]);
}

type FeishuActionReplyAnchor = {
  replyToMessageId: string | undefined;
  replyInThread: boolean;
};

export async function resolveFeishuActionAnchor(
  ctx: ChannelMessageActionContext,
  accountId: string,
  to: string,
): Promise<FeishuActionReplyAnchor> {
  if (ctx.action === "thread-reply") {
    return {
      replyToMessageId: resolveFeishuMessageId(ctx.params),
      replyInThread: true,
    };
  }
  const threadId =
    readFirstString(ctx.params, ["threadId"]) ??
    resolveFeishuTopicAutoThreadAnchor(ctx, accountId, to);
  const replyToId = ctx.reply
    ? ctx.reply.source === "implicit" && threadId
      ? undefined
      : ctx.reply.replyToId
    : readFirstString(ctx.params, ["replyTo", "reply_to"]);
  if (parseFeishuCommentTarget(to)) {
    return resolveFeishuReplyMode({ replyToId, threadId });
  }
  const nativeReply = normalizeFeishuNativeMessageId(replyToId);
  if (nativeReply) {
    return resolveFeishuReplyMode({ replyToId: nativeReply });
  }
  const anchor = await withFeishuSendContext(
    { signal: ctx.abortSignal, assertDirectAdapterHandoff: ctx.assertDirectAdapterHandoff },
    () => resolveFeishuReplyAnchorMessageId({ cfg: ctx.cfg, accountId, to, threadId }),
  );
  if (replyToId?.trim() && !normalizeFeishuNativeMessageId(anchor)) {
    throw new Error("Feishu replies require a native om_ message ID or topic root.");
  }
  return resolveFeishuReplyMode({ threadId: anchor });
}
