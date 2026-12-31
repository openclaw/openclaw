import type { OpenClawConfig, TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveMarkdownTableMode,
  type MarkdownTableMode,
} from "openclaw/plugin-sdk/markdown-table-runtime";
import { mergeTelegramAccountConfig } from "./account-config.js";
import { resolveDefaultTelegramAccountId } from "./accounts.js";

export type TelegramRichMessagesParams = {
  cfg: OpenClawConfig;
  accountId?: string | null;
  accountConfig?: Pick<TelegramAccountConfig, "richMessages">;
  htmlTextMode?: boolean;
};

export function resolveTelegramRichMessages(params: TelegramRichMessagesParams): boolean {
  if (params.htmlTextMode) {
    return false;
  }
  const accountConfig =
    params.accountConfig ??
    mergeTelegramAccountConfig(
      params.cfg,
      params.accountId ?? resolveDefaultTelegramAccountId(params.cfg),
    );
  return accountConfig.richMessages === true;
}

/** Whether presentation controls may render as button rows inside rich messages. */
export function resolveTelegramRichButtons(
  params: Omit<TelegramRichMessagesParams, "accountConfig">,
): boolean {
  const accountId = params.accountId ?? resolveDefaultTelegramAccountId(params.cfg);
  return (
    resolveTelegramRichMessages(params) &&
    mergeTelegramAccountConfig(params.cfg, accountId).richButtons === true
  );
}

export function resolveTelegramTableMode(params: TelegramRichMessagesParams): MarkdownTableMode {
  return resolveMarkdownTableMode({
    cfg: params.cfg,
    channel: "telegram",
    accountId: params.accountId ?? resolveDefaultTelegramAccountId(params.cfg),
    supportsBlockTables: resolveTelegramRichMessages(params),
  });
}
