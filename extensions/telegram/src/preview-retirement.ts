import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { resolveTelegramAccountOwnerAgentId } from "./account-owner.js";
import { listTelegramAccountIds } from "./accounts.js";
import { resolveTelegramMessageCacheScope } from "./message-cache-persistence.js";
import { createTelegramMessageCache } from "./message-cache.js";

function chatSharesMessageIdentityAcrossAccounts(chatType: string | undefined): boolean {
  return chatType === "supergroup" || chatType === "channel";
}

export async function retireTelegramStreamPreviewAcrossAccounts(params: {
  cfg: OpenClawConfig;
  originAccountId: string;
  chatId: string | number;
  messageId: string | number;
  chatType?: string;
}): Promise<void> {
  const accountIds = chatSharesMessageIdentityAcrossAccounts(params.chatType)
    ? [...new Set([params.originAccountId, ...listTelegramAccountIds(params.cfg)])]
    : [params.originAccountId];
  await Promise.all(
    accountIds.map(async (accountId) => {
      try {
        const cache = createTelegramMessageCache({
          scope: resolveTelegramMessageCacheScope(
            resolveStorePath(params.cfg.session?.store, {
              agentId: resolveTelegramAccountOwnerAgentId({
                cfg: params.cfg,
                accountId,
              }),
            }),
          ),
        });
        await cache.retireMessage({
          accountId,
          chatId: params.chatId,
          messageId: params.messageId,
          chatType: params.chatType,
        });
      } catch (error) {
        logVerbose(
          `telegram: failed to retire stream preview for account ${accountId}: ${String(error)}`,
        );
      }
    }),
  );
}
