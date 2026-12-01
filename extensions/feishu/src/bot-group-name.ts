import { feishuGroupNameCache, type FeishuGroupMetadata } from "./bot-group-name-state.js";
import { getChatInfo } from "./chat.js";
import { createFeishuClient } from "./client.js";
import type { ResolvedFeishuAccount } from "./types.js";

export async function resolveGroupMetadata(params: {
  account: ResolvedFeishuAccount;
  chatId: string;
  log: (...args: unknown[]) => void;
}): Promise<FeishuGroupMetadata> {
  const { account, chatId, log } = params;
  if (!account.configured) {
    return {};
  }

  const { value } = await feishuGroupNameCache.read(
    `${account.accountId}:${chatId}`,
    async (previous) => {
      try {
        const chatInfo = await getChatInfo(createFeishuClient(account), chatId);
        const name = chatInfo.name?.trim() || undefined;
        const chatMode =
          typeof chatInfo.chat_mode === "string"
            ? chatInfo.chat_mode.trim() || undefined
            : undefined;
        return { name, chatMode };
      } catch (err) {
        log(`feishu[${account.accountId}]: getChatInfo failed for ${chatId}: ${String(err)}`);
        // Preserve previously verified chatMode on refresh failure so an established
        // native topic group does not transiently fall back to ordinary-group routing.
        return previous?.chatMode ? { chatMode: previous.chatMode } : {};
      }
    },
    { allowStale: false },
  );
  return value;
}

export async function resolveGroupName(params: {
  account: ResolvedFeishuAccount;
  chatId: string;
  log: (...args: unknown[]) => void;
}): Promise<string | undefined> {
  return (await resolveGroupMetadata(params)).name;
}
