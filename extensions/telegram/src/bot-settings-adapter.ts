import { normalizeOptionalAccountId } from "openclaw/plugin-sdk/account-id";
import type {
  ChannelBotSettingChange,
  ChannelBotSettingsAdapter,
} from "openclaw/plugin-sdk/channel-contract";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import {
  findTelegramTokenOwnerAccountId,
  formatDuplicateTelegramTokenReason,
} from "./account-inspect.js";
import { listTelegramAccountIds, resolveTelegramAccount } from "./accounts.js";

async function resolveChange({ cfg, accountId, setting }: ChannelBotSettingChange) {
  if (setting !== "read_all_group_messages") {
    throw new Error(
      `Telegram has no bot setting named "${setting}". Available: read_all_group_messages.`,
    );
  }
  const requestedAccountId = accountId?.trim();
  const account = resolveTelegramAccount({ cfg, accountId: requestedAccountId });
  const accountIds = listTelegramAccountIds(cfg);
  if (
    (requestedAccountId && !normalizeOptionalAccountId(requestedAccountId)) ||
    !accountIds.includes(account.accountId)
  ) {
    throw new Error(
      `There is no Telegram account "${requestedAccountId ?? account.accountId}". Choose one of: ${accountIds.join(", ")}.`,
    );
  }
  if (!account.enabled || !account.token) {
    throw new Error(
      `Telegram account "${account.accountId}" is not enabled with a bot token. Run openclaw channels add to connect it, then ask again.`,
    );
  }
  const ownerAccountId = findTelegramTokenOwnerAccountId({ cfg, accountId: account.accountId });
  if (ownerAccountId) {
    throw new Error(
      formatDuplicateTelegramTokenReason({ accountId: account.accountId, ownerAccountId }),
    );
  }
  const connection = {
    cfg,
    accountId: account.accountId,
    proxyUrl: account.config.proxy,
    network: account.config.network,
    apiRoot: account.config.apiRoot,
    includeWebhookInfo: false,
  };
  const { probeTelegram } = await import("./probe.js");
  const probe = await probeTelegram(
    account.token,
    resolveTimeoutMs("plugin.telegram.bot-settings", 10_000, cfg),
    connection,
  );
  if (!probe.ok || !probe.bot?.id || !probe.bot.username) {
    throw new Error(
      `Could not check the Telegram bot: ${probe.error ?? "no bot details"}. Run openclaw channels status --probe, then ask again.`,
    );
  }
  return {
    accountId: account.accountId,
    token: account.token,
    connection,
    botId: String(probe.bot.id),
    botName: `@${probe.bot.username}`,
  };
}

export const telegramBotSettings: ChannelBotSettingsAdapter = {
  describe: async (change) => {
    const { accountId, botId, botName } = await resolveChange(change);
    return {
      accountId,
      botId,
      description: change.enabled
        ? `Let ${botName} (Telegram account ${accountId}) read every message in all its groups, by turning Telegram privacy mode off.`
        : `Stop ${botName} (Telegram account ${accountId}) reading every message in its groups, by turning Telegram privacy mode on. Groups where it is an admin still send it every message.`,
    };
  },
  apply: async (change) => {
    const { accountId, token, connection, botId, botName } = await resolveChange(change);
    if (botId !== change.botId) {
      throw new Error(
        `Telegram account "${accountId}" now uses ${botName}, not the bot that was approved. Request the change again.`,
      );
    }
    const { setTelegramReadsAllGroupMessages } = await import("./bot-settings.js");
    change.assertCurrent();
    await setTelegramReadsAllGroupMessages({ token, readAll: change.enabled, connection });
    return {
      summary: `Telegram privacy mode is now ${change.enabled ? "off" : "on"} for ${botName}. If group messages do not follow the change, remove and re-add the bot.`,
    };
  },
};
