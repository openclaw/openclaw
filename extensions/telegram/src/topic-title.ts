import { recordSessionMetaFromInbound } from "openclaw/plugin-sdk/session-store-runtime";
import { buildTelegramGroupFrom, buildTelegramInboundOriginTarget } from "./bot/helpers.js";

// Telegram confirms a rename for a conversation. A later session reset or
// account switch must not cause that response to replay the original turn.
export async function recordTelegramTopicTitle(params: {
  storePath: string;
  sessionKey: string;
  scope: "dm" | "forum";
  threadOwnerId?: string | null;
  accountId: string;
  chatId: number | string;
  threadId: number;
  name: string;
}) {
  await recordSessionMetaFromInbound({
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    createIfMissing: false,
    keepDeliveryRoute: true,
    ctx: {
      Provider: "telegram",
      AccountId: params.accountId,
      MessageThreadId: params.threadId,
      ConversationRouteThreadOwnerId: params.threadOwnerId,
      ...(params.scope === "forum"
        ? {
            ChatType: "group" as const,
            From: buildTelegramGroupFrom(params.chatId, params.threadId),
            TopicName: params.name,
          }
        : {
            ChatType: "direct" as const,
            To: buildTelegramInboundOriginTarget(params.chatId),
            ThreadLabel: params.name,
            ThreadLabelSource: "explicit" as const,
          }),
    },
  });
}
