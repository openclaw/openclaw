import type { ClawdbotConfig } from "../runtime-api.js";
import { resolveGroupMetadata } from "./bot-group-name.js";
import { getMessageFeishu } from "./send.js";
import type { FeishuMessageContext, ResolvedFeishuAccount } from "./types.js";

export async function resolveFeishuInboundTopicContext(params: {
  cfg: ClawdbotConfig;
  account: ResolvedFeishuAccount;
  ctx: FeishuMessageContext;
  log: (...args: unknown[]) => void;
}): Promise<FeishuMessageContext> {
  const { cfg, account, log } = params;
  let { ctx } = params;

  // Native topic chats arrive as chat_type "group"; only im.chat.get reports chat_mode "topic".
  // Without this, starters key on thread_id (omt_*) and quote replies on root_id (om_*).
  if (ctx.chatType === "group") {
    const { chatMode } = await resolveGroupMetadata({ account, chatId: ctx.chatId, log });
    if (chatMode === "topic") {
      ctx = { ...ctx, chatType: "topic_group" };
    }
  }

  if (ctx.chatType === "topic_group" && !ctx.threadId?.trim()) {
    // Synthetic turns keep a local dedupe ID in messageId; their explicit reply target is
    // the real Feishu message ID that topic hydration can send back to the provider.
    const topicHydrationMessageId = ctx.replyTargetMessageId ?? ctx.messageId;
    try {
      const messageInfo = await getMessageFeishu({
        cfg,
        accountId: account.accountId,
        messageId: topicHydrationMessageId,
      });
      const hydratedThreadId = messageInfo?.threadId?.trim();
      if (hydratedThreadId) {
        ctx = { ...ctx, threadId: hydratedThreadId };
      }
    } catch (err) {
      log(
        `feishu[${account.accountId}]: failed to hydrate topic thread_id for message=${topicHydrationMessageId}: ${String(err)}`,
      );
    }
  }

  return ctx;
}
