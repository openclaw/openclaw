import { recordSessionMetaFromInbound } from "openclaw/plugin-sdk/session-store-runtime";
import { buildTelegramInboundOriginTarget } from "./bot/helpers.js";

// Telegram confirms a rename for a conversation. A later session reset or
// account switch must not cause that response to replay the original turn.
export async function recordTelegramPrivateTopicTitle(params: {
  storePath: string;
  sessionKey: string;
  accountId: string;
  chatId: number | string;
  threadId: number;
  threadOwnerId?: string | null;
  name: string;
}) {
  await recordSessionMetaFromInbound({
    sessionKey: params.sessionKey,
    storePath: params.storePath,
    createIfMissing: false,
    keepDeliveryRoute: true,
    ctx: {
      ConversationRouteThreadOwnerId: params.threadOwnerId,
      Provider: "telegram",
      ChatType: "direct",
      AccountId: params.accountId,
      To: buildTelegramInboundOriginTarget(params.chatId),
      MessageThreadId: params.threadId,
      ThreadLabel: params.name,
      ThreadLabelSource: "explicit",
    },
  });
}
