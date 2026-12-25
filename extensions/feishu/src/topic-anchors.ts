import type { ChannelMessageActionContext } from "openclaw/plugin-sdk/channel-contract";
import { parseAgentSessionKey } from "openclaw/plugin-sdk/routing";
import type { ClawdbotConfig } from "../runtime-api.js";
import { assertFeishuApiSuccess } from "./api-response.js";
import { parseFeishuCommentTarget } from "./comment-target.js";
import { createConfiguredFeishuClient } from "./configured-client.js";
import { parseFeishuConversationId } from "./conversation-id.js";
import { captureFeishuSendAuthority, runBeforeFeishuMessageDispatch } from "./send-context.js";
import { normalizeFeishuTarget } from "./targets.js";
import { normalizeFeishuNativeMessageId } from "./threading-reply.js";

type TopicAnchorContext = Pick<
  ChannelMessageActionContext,
  "params" | "sessionKey" | "toolContext" | "requesterAccountId"
>;

export function resolveFeishuTopicAutoThreadAnchor(
  ctx: TopicAnchorContext,
  accountId: string,
  target: string,
): string | undefined {
  const currentTarget =
    ctx.toolContext?.currentMessagingTarget ?? ctx.toolContext?.currentChannelId;
  // A reply API addresses only the message ID: inheriting it across targets
  // would send into the source topic while reporting the requested destination.
  if (
    ctx.params.topLevel === true ||
    ctx.params.threadId === null ||
    (ctx.requesterAccountId && ctx.requesterAccountId !== accountId) ||
    (ctx.toolContext?.currentChannelProvider &&
      ctx.toolContext.currentChannelProvider !== "feishu") ||
    !currentTarget ||
    !ctx.sessionKey
  ) {
    return undefined;
  }
  const key = parseAgentSessionKey(ctx.sessionKey)?.rest ?? ctx.sessionKey;
  const peer = /^feishu:(?:group|channel):(.+)$/i.exec(key)?.[1];
  const topic = peer && parseFeishuConversationId({ conversationId: peer });
  const chat = normalizeFeishuTarget(target);
  if (
    !chat ||
    !topic ||
    !topic.topicId ||
    topic.chatId !== chat ||
    normalizeFeishuTarget(currentTarget) !== chat
  ) {
    return undefined;
  }
  // Synthetic trigger IDs are rejected as reply anchors, but the topic root
  // stays valid for the message tool: keep sends inside the topic.
  return (
    normalizeFeishuNativeMessageId(ctx.toolContext?.currentMessageId) ??
    normalizeFeishuNativeMessageId(ctx.toolContext?.currentThreadTs) ??
    (topic.topicId.startsWith("omt_")
      ? topic.topicId
      : normalizeFeishuNativeMessageId(topic.topicId))
  );
}

export function resolveFeishuReplyMode(params: {
  replyToId?: string | null;
  threadId?: string | number | null;
}) {
  const reply = params.replyToId?.trim();
  const thread = params.threadId?.toString().trim();
  return {
    replyToMessageId: reply || thread || undefined,
    replyInThread: !reply && Boolean(thread),
  };
}

export async function resolveFeishuReplyAnchorMessageId(params: {
  cfg: ClawdbotConfig;
  to: string;
  threadId?: string | number | null;
  accountId?: string | null;
}): Promise<string | undefined> {
  const topicId = params.threadId == null ? undefined : String(params.threadId).trim();
  if (!topicId?.startsWith("omt_") || parseFeishuCommentTarget(params.to)) {
    return topicId;
  }
  // This GET cannot send a reply. Let the queue retry a failed lookup
  // unless a previous part already has a delivery receipt.
  return runBeforeFeishuMessageDispatch(async () => {
    const client = createConfiguredFeishuClient({
      cfg: params.cfg,
      accountId: params.accountId ?? undefined,
    });
    const response = await client.im.message.list({
      params: {
        container_id_type: "thread",
        container_id: topicId,
        sort_type: "ByCreateTimeAsc",
        page_size: 1,
      },
    });
    captureFeishuSendAuthority()?.();
    assertFeishuApiSuccess(response, "Feishu topic lookup failed");
    const item = response.data?.items?.[0];
    const anchor = normalizeFeishuNativeMessageId(item?.message_id);
    if (
      !anchor ||
      anchor === "om_" ||
      item?.deleted ||
      item?.thread_id !== topicId ||
      item.chat_id !== normalizeFeishuTarget(params.to)
    ) {
      throw new Error(
        "Feishu could not verify a reply message in the requested chat and topic. Open the topic and reply to an available message there.",
      );
    }
    return anchor;
  });
}
