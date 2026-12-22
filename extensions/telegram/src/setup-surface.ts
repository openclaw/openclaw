import {
  createAllowFromSection,
  createStandardChannelSetupStatus,
  DEFAULT_ACCOUNT_ID,
  defineTokenCredential,
  hasConfiguredSecretInput,
  setSetupChannelEnabled,
  splitSetupEntries,
  createSetupTranslator,
} from "openclaw/plugin-sdk/setup";
import type { ChannelSetupWizard } from "openclaw/plugin-sdk/setup";
import { formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { inspectTelegramAccount } from "./account-inspect.js";
import {
  listTelegramAccountIds,
  mergeTelegramAccountConfig,
  resolveTelegramAccount,
} from "./accounts.js";
import {
  applyTelegramAllowFrom,
  getTelegramTokenHelpLines,
  getTelegramUserIdHelpLines,
  parseTelegramAllowFromId,
} from "./setup-core.js";
import {
  buildTelegramDmAccessWarningLines,
  ensureTelegramDefaultGroupMentionGate,
  shouldShowTelegramDmAccessWarning,
  telegramSetupDmPolicy,
} from "./setup-surface.helpers.js";

const t = createSetupTranslator();

const channel = "telegram" as const;

export const telegramSetupWizard: ChannelSetupWizard = {
  channel,
  status: createStandardChannelSetupStatus({
    channelLabel: "Telegram",
    configuredLabel: t("wizard.channels.statusConfigured"),
    unconfiguredLabel: t("wizard.channels.statusNeedsToken"),
    configuredHint: t("wizard.channels.statusRecommendedConfigured"),
    unconfiguredHint: t("wizard.channels.statusRecommendedNewcomerFriendly"),
    configuredScore: 1,
    unconfiguredScore: 10,
    resolveConfigured: ({ cfg, accountId }) =>
      (accountId ? [accountId] : listTelegramAccountIds(cfg)).some(
        (resolvedAccountId) =>
          inspectTelegramAccount({ cfg, accountId: resolvedAccountId }).configured,
      ),
  }),
  prepare: async ({ cfg, accountId, credentialValues }) => ({
    cfg: ensureTelegramDefaultGroupMentionGate(cfg, accountId),
    credentialValues,
  }),
  credentials: [
    defineTokenCredential({
      inputKey: "token",
      configKey: "botToken",
      configuredFields: ["botToken", "tokenFile"],
      providerHint: channel,
      credentialLabel: t("wizard.telegram.botToken"),
      preferredEnvVar: "TELEGRAM_BOT_TOKEN",
      helpTitle: t("wizard.telegram.botToken"),
      helpLines: getTelegramTokenHelpLines(),
      envPrompt: t("wizard.telegram.tokenEnvPrompt"),
      keepPrompt: t("wizard.telegram.tokenKeepPrompt"),
      inputPrompt: t("wizard.telegram.tokenInputPrompt"),
      allowEnv: ({ accountId }) => accountId === DEFAULT_ACCOUNT_ID,
      resolveAccount: ({ cfg, accountId }) => resolveTelegramAccount({ cfg, accountId }),
      hasConfiguredValue: (account) =>
        hasConfiguredSecretInput(account.config.botToken) ||
        Boolean(account.config.tokenFile?.trim()),
      resolvedValue: (account) => normalizeOptionalString(account.token),
      envValue: ({ accountId }) =>
        accountId === DEFAULT_ACCOUNT_ID
          ? normalizeOptionalString(process.env.TELEGRAM_BOT_TOKEN)
          : undefined,
    }),
  ],
  allowFrom: createAllowFromSection({
    helpTitle: t("wizard.telegram.userIdTitle"),
    helpLines: getTelegramUserIdHelpLines(),
    message: t("wizard.telegram.allowFromPrompt"),
    placeholder: "123456789",
    invalidWithoutCredentialNote: t("wizard.telegram.allowFromInvalid"),
    parseInputs: splitSetupEntries,
    parseId: parseTelegramAllowFromId,
    apply: async ({ cfg, accountId, allowFrom }) =>
      applyTelegramAllowFrom(cfg, accountId, allowFrom),
  }),
  finalize: async ({ cfg, accountId, credentialValues, prompter }) => {
    const account = mergeTelegramAccountConfig(cfg, accountId);
    if (credentialValues.token) {
      const { probeTelegram } = await import("./probe.js");
      const probe = await probeTelegram(credentialValues.token, 5_000, {
        accountId,
        apiRoot: account.apiRoot,
        proxyUrl: account.proxy,
        network: account.network,
        includeWebhookInfo: false,
      });
      if (probe.status === 401 || probe.status === 404) {
        throw new Error(
          "Telegram rejected the bot details. Copy the full value from @BotFather and try again.",
        );
      }
      if (!probe.ok) {
        await prompter.note(
          `OpenClaw couldn’t check your bot. You can finish setup offline. ${formatDocsLink("/cli/channels#common-commands", "Learn more")}`,
          "Telegram connection",
        );
      }
    }
    if (!shouldShowTelegramDmAccessWarning(account)) {
      return;
    }
    await prompter.note(
      buildTelegramDmAccessWarningLines(accountId).join("\n"),
      "Telegram DM access warning",
    );
  },
  dmPolicy: telegramSetupDmPolicy,
  disable: (cfg) => setSetupChannelEnabled(cfg, channel, false),
};
