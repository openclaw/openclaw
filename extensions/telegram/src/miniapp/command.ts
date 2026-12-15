import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import type { OpenClawPluginApi, PluginCommandContext } from "openclaw/plugin-sdk/plugin-entry";
import type { TelegramMiniAppLaunchTickets } from "./launch-ticket.js";
import { isTelegramMiniAppOwner } from "./owner.js";
import {
  resolveTelegramMiniAppUrls,
  TELEGRAM_MINIAPP_URL_ERROR,
  telegramMiniAppLaunchUrl,
} from "./url.js";

export function registerTelegramMiniAppCommand(
  api: OpenClawPluginApi,
  launchTickets: TelegramMiniAppLaunchTickets,
): void {
  api.registerCommand({
    name: "controlui",
    description: "Open OpenClaw",
    channels: ["telegram"],
    requireAuth: true,
    exposeSenderIsOwner: true,
    handler: async (ctx) => {
      if (!isTelegramDirectCommand(ctx)) {
        return { text: "open this in a DM with the bot" };
      }
      const cfg = api.runtime.config.current() as OpenClawConfig;
      const accountId = normalizeAccountId(ctx.accountId ?? DEFAULT_ACCOUNT_ID);
      const senderId = ctx.senderId?.trim() ?? "";
      const userId = /^\d+$/.test(senderId)
        ? senderId
        : (/^telegram:(\d+)$/.exec(ctx.from?.trim() ?? "")?.[1] ?? "");
      if (!(await isTelegramMiniAppOwner({ cfg, accountId, userId }))) {
        return {
          text:
            "Restricted to the bot owner. Ask your OpenClaw administrator to add your numeric " +
            `Telegram user ID${userId ? ` (${userId})` : ""} to this bot account's allowFrom or ` +
            "commands.ownerAllowFrom, then retry /controlui. Wildcards and usernames do not grant access to OpenClaw.",
        };
      }
      let pageUrl: string;
      try {
        ({ pageUrl } = await resolveTelegramMiniAppUrls({ cfg }));
      } catch {
        return { text: TELEGRAM_MINIAPP_URL_ERROR };
      }
      const url = telegramMiniAppLaunchUrl(
        pageUrl,
        accountId,
        launchTickets.issue({ accountId, userId }),
      );
      return {
        text: "Open OpenClaw.",
        presentation: {
          blocks: [
            {
              type: "buttons",
              buttons: [{ label: "Open OpenClaw", webApp: { url } }],
            },
          ],
        },
      };
    },
  });
}

function isTelegramDirectCommand(ctx: PluginCommandContext): boolean {
  const from = ctx.from?.trim() ?? "";
  const sessionKey = ctx.sessionKey?.trim() ?? "";
  if (from.startsWith("telegram:group:") || sessionKey.includes(":telegram:group:")) {
    return false;
  }
  return /^telegram:\d+$/.test(from) || sessionKey.includes(":telegram:direct:");
}
