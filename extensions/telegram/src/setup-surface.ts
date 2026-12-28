import { readChannelAllowFromStore } from "openclaw/plugin-sdk/conversation-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { resolveConfiguredSecretInputString } from "openclaw/plugin-sdk/secret-input-runtime";
import {
  createAllowFromSection,
  createStandardChannelSetupStatus,
  DEFAULT_ACCOUNT_ID,
  defineTokenCredential,
  hasConfiguredSecretInput,
  patchScopedAccountConfig,
  promptSingleChannelSecretInput,
  setSetupChannelEnabled,
  splitSetupEntries,
  createSetupTranslator,
} from "openclaw/plugin-sdk/setup";
import type { ChannelSetupWizard, OpenClawConfig } from "openclaw/plugin-sdk/setup";
import { formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { inspectTelegramAccount } from "./account-inspect.js";
import {
  listTelegramAccountIds,
  mergeTelegramAccountConfig,
  resolveTelegramAccountConfig,
} from "./accounts.js";
import { linkTelegramOwner, showTelegramLink } from "./owner-link.js";
import type { TelegramProbe } from "./probe.js";
import {
  applyTelegramAllowFrom,
  getTelegramTokenHelpLines,
  getTelegramUserIdHelpLines,
  parseTelegramAllowFromId,
  TELEGRAM_BOTFATHER_URL,
} from "./setup-core.js";
import {
  buildTelegramDmAccessWarningLines,
  ensureTelegramDefaultGroupMentionGate,
  shouldShowTelegramDmAccessWarning,
  telegramSetupDmPolicy,
} from "./setup-surface.helpers.js";

const t = createSetupTranslator();

const channel = "telegram" as const;
const botTokenPrompt = {
  providerHint: channel,
  credentialLabel: t("wizard.telegram.botToken"),
  preferredEnvVar: "TELEGRAM_BOT_TOKEN",
  envPrompt: t("wizard.telegram.tokenEnvPrompt"),
  keepPrompt: t("wizard.telegram.tokenKeepPrompt"),
  inputPrompt: t("wizard.telegram.tokenInputPrompt"),
};

function patchBotToken(params: {
  cfg: OpenClawConfig;
  accountId: string;
  patch: Record<string, unknown>;
}) {
  return patchScopedAccountConfig({
    cfg: params.cfg,
    channelKey: channel,
    accountId: params.accountId,
    scopeDefaultToAccounts: params.cfg.channels?.telegram?.accounts !== undefined,
    patch: params.patch,
    clearFields: ["tokenFile"],
  });
}

async function resolveSavedToken(cfg: OpenClawConfig, accountId: string) {
  const account = inspectTelegramAccount({ cfg, accountId });
  if (account.token || !account.enabled || account.tokenSource !== "config") {
    return account.token;
  }
  const { value } = await resolveConfiguredSecretInputString({
    config: cfg,
    env: process.env,
    value: account.config.botToken,
    path: "channels.telegram.botToken",
  });
  return value;
}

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
  prepare: async ({ cfg, accountId, credentialValues, prompter }) => {
    const { configured, config } = inspectTelegramAccount({ cfg, accountId });
    const newAccount =
      !configured &&
      [
        config.allowFrom,
        config.direct,
        config.groupAllowFrom,
        config.groupPolicy,
        config.groups,
      ].every((setting) => setting === undefined);
    if (!configured) {
      await showTelegramLink(prompter, TELEGRAM_BOTFATHER_URL);
    }
    return {
      credentialValues: { ...credentialValues, ...(newAccount ? { newAccount: "true" } : {}) },
    };
  },
  credentials: [
    defineTokenCredential({
      inputKey: "token",
      configKey: "botToken",
      configuredFields: ["botToken", "tokenFile"],
      ...botTokenPrompt,
      helpTitle: t("wizard.telegram.botToken"),
      helpLines: getTelegramTokenHelpLines(),
      allowEnv: ({ accountId }) => accountId === DEFAULT_ACCOUNT_ID,
      resolveAccount: ({ cfg, accountId }) => {
        const account = inspectTelegramAccount({ cfg, accountId });
        const accounts = cfg.channels?.telegram?.accounts ?? {};
        const next = ensureTelegramDefaultGroupMentionGate(cfg, accountId);
        const replacesSavedAccount =
          resolveTelegramAccountConfig(cfg, accountId) &&
          !Object.hasOwn(accounts, accountId) &&
          Object.hasOwn(next.channels?.telegram?.accounts ?? {}, accountId);
        const telegram = cfg.channels?.telegram;
        const sharedCfg =
          typeof telegram?.botToken === "object"
            ? {
                ...cfg,
                channels: { ...cfg.channels, telegram: { ...telegram, botToken: "shared" } },
              }
            : cfg;
        return replacesSavedAccount ||
          !inspectTelegramAccount({ cfg: sharedCfg, accountId }).configured
          ? { ...account, configured: false, token: "", tokenStatus: "missing" as const }
          : account;
      },
      patchAccount: ({ cfg, accountId, patch }) =>
        patchBotToken({
          cfg: ensureTelegramDefaultGroupMentionGate(cfg, accountId),
          accountId,
          patch,
        }),
      set: {},
      hasConfiguredValue: (account) =>
        account.tokenStatus !== "missing" &&
        (hasConfiguredSecretInput(account.config.botToken) ||
          Boolean(account.config.tokenFile?.trim())),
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
  finalize: async ({ cfg, accountId, credentialValues, prompter, options }) => {
    const account = mergeTelegramAccountConfig(cfg, accountId);
    const connection = {
      accountId,
      apiRoot: account.apiRoot,
      proxyUrl: account.proxy,
      network: account.network,
      includeWebhookInfo: false,
    };
    let token = credentialValues.token ?? (await resolveSavedToken(cfg, accountId));
    let next = ensureTelegramDefaultGroupMentionGate(cfg, accountId);
    let bot: TelegramProbe["bot"];
    while (token) {
      const { probeTelegram } = await import("./probe.js");
      const probe = await probeTelegram(token, 5_000, connection);
      if (probe.ok) {
        bot = probe.bot;
        break;
      }
      if (probe.status !== 401 && probe.status !== 404) {
        await prompter.note(
          `OpenClaw couldn’t check your bot. You can finish setup offline.\nDocs: ${formatDocsLink("/cli/channels#common-commands")}`,
          "Telegram connection",
        );
        break;
      }
      await prompter.note(
        "Telegram rejected this bot token. Copy it again from @BotFather.",
        "Telegram connection",
      );
      const typed = typeof account.botToken === "string";
      const replacement = await promptSingleChannelSecretInput({
        ...botTokenPrompt,
        cfg,
        prompter,
        secretInputMode: options?.secretInputMode ?? (typed ? "plaintext" : undefined),
        accountConfigured: false,
        hasConfigToken: false,
        canUseEnv: false,
      });
      if (replacement.action !== "set") {
        continue;
      }
      token = replacement.resolvedValue;
      next = patchBotToken({ cfg: next, accountId, patch: { botToken: replacement.value } });
    }
    const usedByAnotherAccount = async () => {
      for (const id of listTelegramAccountIds(next)) {
        if (id !== accountId && (await resolveSavedToken(next, id)) === token) {
          return true;
        }
      }
      return false;
    };
    const nobodyIsPaired = async () => {
      try {
        return !(await readChannelAllowFromStore(channel, process.env, accountId)).length;
      } catch (error) {
        await prompter.note(
          t("wizard.telegram.linkPairedUnknown", { reason: formatErrorMessage(error) }),
          t("wizard.telegram.linkTitle"),
        );
        return false;
      }
    };
    if (
      token &&
      bot?.username &&
      credentialValues.newAccount &&
      !account.allowFrom?.length &&
      (account.dmPolicy ?? "pairing") === "pairing" &&
      !(await usedByAnotherAccount()) &&
      (await nobodyIsPaired())
    ) {
      const ownerId = await linkTelegramOwner({
        token,
        botUsername: bot.username,
        connection,
        prompter,
      });
      if (ownerId) {
        next = applyTelegramAllowFrom(next, accountId, [ownerId]);
      }
    }
    if (shouldShowTelegramDmAccessWarning(mergeTelegramAccountConfig(next, accountId))) {
      await prompter.note(
        buildTelegramDmAccessWarningLines(next, accountId).join("\n"),
        "Telegram DM access warning",
      );
    }
    if (options?.onPostWriteHook) {
      const current = bot?.canReadAllGroupMessages;
      const botName = bot?.username ? `@${bot.username}` : "this bot";
      const readAll =
        typeof current === "boolean"
          ? await prompter.confirm({
              message: `Let ${botName} receive every message in all its groups? (Telegram privacy mode is ${current ? "off" : "on"})`,
              initialValue: current,
            })
          : undefined;
      options.onPostWriteHook({
        channel,
        accountId,
        run: async ({ cfg: savedCfg, runtime }) => {
          if (!token || readAll === undefined || readAll === current) {
            return;
          }
          let owner: string | undefined;
          for (const id of listTelegramAccountIds(savedCfg)) {
            if ((await resolveSavedToken(savedCfg, id)) === token) {
              owner = id;
              break;
            }
          }
          if (
            !savedCfg.channels?.telegram ||
            owner !== accountId ||
            !inspectTelegramAccount({ cfg: savedCfg, accountId }).enabled
          ) {
            runtime.log(
              `Telegram privacy mode was not changed: ${botName} is not the active bot in the saved config.`,
            );
            return;
          }
          const { setTelegramReadsAllGroupMessages } = await import("./bot-settings.js");
          await setTelegramReadsAllGroupMessages({ token, readAll, connection });
          runtime.log(
            `Telegram privacy mode is now ${readAll ? "off" : "on"} for ${botName}. If group messages do not follow the change, remove and re-add the bot.`,
          );
        },
      });
    }
    return { cfg: next };
  },
  dmPolicy: telegramSetupDmPolicy,
  disable: (cfg) => setSetupChannelEnabled(cfg, channel, false),
};
