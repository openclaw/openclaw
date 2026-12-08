import {
  createMessageReceiptFromOutboundResults,
  type MessageReceipt,
} from "openclaw/plugin-sdk/channel-outbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/text-utility-runtime";
import { resolveZaloAccount } from "./accounts.js";
import { sendMessage, sendPhoto } from "./api.js";
import { resolveZaloProxyFetch } from "./proxy.js";
import { formatZaloTarget, parseZaloTarget } from "./target.js";

export async function sendMessageZalo(
  to: string,
  text: string,
  options: {
    accountId?: string;
    cfg: OpenClawConfig;
    mediaUrl?: string;
    assertDirectAdapterHandoff?: () => void;
  },
): Promise<{ messageId: string; receipt: MessageReceipt }> {
  const account = resolveZaloAccount({ cfg: options.cfg, accountId: options.accountId });
  const { token } = account;
  const fetcher = resolveZaloProxyFetch(account.config.proxy);
  const target = token ? parseZaloTarget(to) : undefined;
  if (!token || !target) {
    throw new Error(token ? "No chat_id provided" : "No Zalo bot token configured");
  }

  const photoUrl = options.mediaUrl?.trim();
  if (options.mediaUrl && !photoUrl && !text) {
    throw new Error("No photo URL provided");
  }
  const response = photoUrl
    ? await sendPhoto(
        token,
        { chat_id: target.chatId, photo: photoUrl, caption: text || undefined },
        fetcher,
        options.assertDirectAdapterHandoff,
      )
    : await sendMessage(
        token,
        { chat_id: target.chatId, text: truncateUtf16Safe(text, 2000) },
        fetcher,
        options.assertDirectAdapterHandoff,
      );
  if (!response.result) {
    throw new Error(photoUrl ? "Failed to send photo" : "Failed to send message");
  }
  const messageId = response.result.message_id ?? "";
  return {
    messageId,
    // The receipt names the delivered address with its kind, so it matches the turn's reply target.
    receipt: createMessageReceiptFromOutboundResults({
      results: messageId.trim()
        ? [
            {
              channel: "zalo",
              messageId: messageId.trim(),
              chatId: formatZaloTarget(target.kind, target.chatId),
            },
          ]
        : [],
      kind: photoUrl ? "media" : "text",
    }),
  };
}
