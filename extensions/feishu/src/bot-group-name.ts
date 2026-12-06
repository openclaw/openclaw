import { feishuGroupNameCache } from "./bot-group-name-state.js";
import { getChatInfo } from "./chat.js";
import { createFeishuClient } from "./client.js";
import type { ResolvedFeishuAccount } from "./types.js";

export async function resolveGroupMetadata(params: {
  account: ResolvedFeishuAccount;
  chatId: string;
  log: (...args: unknown[]) => void;
}): Promise<{ name?: string; chatMode?: string }> {
  const { account, chatId, log } = params;
  if (!account.configured) {
    return {};
  }

  const { value } = await feishuGroupNameCache.read(
    `${account.accountId}:${chatId}`,
    async (previous) => {
      try {
        const chatInfo = await getChatInfo(createFeishuClient(account), chatId);
        return { name: chatInfo.name?.trim() || undefined, chatMode: chatInfo.chat_mode };
      } catch (err) {
        log(`feishu[${account.accountId}]: getChatInfo failed for ${chatId}: ${String(err)}`);
        // A failed refresh keeps a verified chat mode so an active topic chat does not split.
        return { chatMode: previous?.chatMode };
      }
    },
    { allowStale: false },
  );
  return value;
}
