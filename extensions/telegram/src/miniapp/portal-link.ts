import { normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTelegramInlineButtonsScope } from "../inline-buttons.js";
import { buildTelegramMiniAppUrl } from "./command.js";
import { telegramMiniAppIssuer } from "./launch-ticket.js";
import { isTelegramMiniAppOwner } from "./owner.js";
import { resolveTelegramMiniAppUrls, telegramPortalControlUiUrl } from "./url.js";

export async function resolveTelegramPortalLink(params: {
  cfg: OpenClawConfig;
  accountId: string;
  chatId: string;
  portalId: string;
}): Promise<
  { url: string; webApp: true; signInUrl: string } | { url: string; webApp: false } | undefined
> {
  const { cfg, chatId: userId, portalId } = params;
  if (
    cfg.gateway?.controlUi?.enabled === false ||
    !/^[1-9]\d*$/.test(userId) ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(portalId)
  ) {
    return undefined;
  }
  const urls = await resolveTelegramMiniAppUrls({ cfg }).catch(() => undefined);
  if (!urls) {
    return undefined;
  }
  const signInUrl = telegramPortalControlUiUrl(urls.controlUiUrl, portalId);
  const accountId = normalizeAccountId(params.accountId);
  const issue = telegramMiniAppIssuer.tryGetRuntime();
  const scope = resolveTelegramInlineButtonsScope({ cfg, accountId });
  if (
    issue &&
    scope !== "off" &&
    scope !== "group" &&
    (await isTelegramMiniAppOwner({ cfg, accountId, userId }))
  ) {
    const url = buildTelegramMiniAppUrl({ issue, accountId, userId, portalId }, urls.pageUrl);
    return { url, webApp: true, signInUrl };
  }
  return { url: signInUrl, webApp: false };
}
