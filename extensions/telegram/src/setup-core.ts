import { defineChannelSetupContract } from "openclaw/plugin-sdk/channel-setup";
import { DEFAULT_ACCOUNT_ID, patchScopedAccountConfig } from "openclaw/plugin-sdk/setup";
import {
  createEnvPatchedAccountSetupAdapter,
  patchChannelConfigForAccount,
  promptResolvedAllowFrom,
  splitSetupEntries,
  createSetupTranslator,
  type ChannelSetupAdapter,
  type OpenClawConfig,
  type WizardPrompter,
} from "openclaw/plugin-sdk/setup-runtime";
import { formatCliCommand, formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import { hasTelegramAccountConfig, listTelegramAccountIds } from "./account-config.js";
import { mergeTelegramAccountConfig, resolveDefaultTelegramAccountId } from "./accounts.js";
import { isNumericTelegramSenderUserId, normalizeTelegramAllowFromEntry } from "./allow-from.js";
import { namedAccountPromotionKeys, singleAccountKeysToMove } from "./setup-contract.js";

const t = createSetupTranslator();

const channel = "telegram" as const;

export const TELEGRAM_BOTFATHER_URL = "https://t.me/BotFather?startapp";

export function getTelegramTokenHelpLines(): string[] {
  return [
    t("wizard.telegram.tokenHelpOpenBotFather", { url: TELEGRAM_BOTFATHER_URL }),
    t("wizard.telegram.tokenHelpCreate"),
    t("wizard.telegram.tokenHelpNewBot"),
    t("wizard.channels.docs", { link: formatDocsLink("/channels/telegram") }),
  ];
}

export function getTelegramUserIdHelpLines(): string[] {
  return [
    t("wizard.telegram.userIdHelpLogs", {
      command: formatCliCommand("openclaw logs --follow"),
    }),
    t("wizard.telegram.userIdHelpGetUpdates"),
    t("wizard.telegram.userIdHelpThirdParty"),
    t("wizard.channels.docs", { link: formatDocsLink("/channels/telegram") }),
    t("wizard.telegram.website", { url: "https://openclaw.ai" }),
  ];
}

export function parseTelegramAllowFromId(raw: string): string | null {
  const stripped = normalizeTelegramAllowFromEntry(raw);
  return isNumericTelegramSenderUserId(stripped) ? stripped : null;
}

export async function promptTelegramAllowFromForAccount(params: {
  cfg: OpenClawConfig;
  prompter: WizardPrompter;
  accountId?: string;
}) {
  const accountId = params.accountId ?? resolveDefaultTelegramAccountId(params.cfg);
  const { allowFrom } = mergeTelegramAccountConfig(params.cfg, accountId);
  await params.prompter.note(
    getTelegramUserIdHelpLines().join("\n"),
    t("wizard.telegram.userIdTitle"),
  );
  const unique = await promptResolvedAllowFrom({
    prompter: params.prompter,
    existing: allowFrom ?? [],
    message: t("wizard.telegram.allowFromPrompt"),
    placeholder: "123456789",
    label: t("wizard.telegram.allowlistTitle"),
    parseInputs: splitSetupEntries,
    parseId: parseTelegramAllowFromId,
    invalidWithoutTokenNote: t("wizard.telegram.allowFromInvalid"),
    resolveEntries: async ({ entries }) =>
      entries.map((input) => {
        const id = parseTelegramAllowFromId(input);
        return { input, resolved: Boolean(id), id };
      }),
  });
  return applyTelegramAllowFrom(params.cfg, accountId, unique);
}

function usesTelegramAccounts(cfg: OpenClawConfig) {
  return cfg.channels?.telegram?.accounts !== undefined;
}

export function telegramAccountConfigPath(cfg: OpenClawConfig, accountId: string) {
  return accountId === DEFAULT_ACCOUNT_ID && !usesTelegramAccounts(cfg)
    ? "channels.telegram"
    : `channels.telegram.accounts.${accountId}`;
}

export function patchTelegramAccountAccess(
  cfg: OpenClawConfig,
  accountId: string,
  patch: Record<string, unknown>,
) {
  return usesTelegramAccounts(cfg)
    ? patchScopedAccountConfig({
        cfg,
        channelKey: channel,
        accountId,
        patch,
        scopeDefaultToAccounts: true,
      })
    : patchChannelConfigForAccount({
        cfg,
        channel,
        accountId,
        patch,
        setupSurface: telegramSetupAdapter,
      });
}

export function applyTelegramAllowFrom(
  cfg: OpenClawConfig,
  accountId: string,
  allowFrom: string[],
) {
  return patchTelegramAccountAccess(cfg, accountId, { dmPolicy: "allowlist", allowFrom });
}

export const telegramSetupAdapter: ChannelSetupAdapter = {
  ...createEnvPatchedAccountSetupAdapter({
    channelKey: channel,
    defaultAccountOnlyEnvError: "TELEGRAM_BOT_TOKEN can only be used for the default account.",
    missingCredentialError: "Telegram requires token or --token-file (or --use-env).",
    hasCredentials: (input) => Boolean(input.token || input.tokenFile),
    buildPatch: (input) =>
      input.tokenFile
        ? { tokenFile: input.tokenFile }
        : input.token
          ? { botToken: input.token }
          : {},
  }),
  resolveBindingAccountId: ({ cfg }) => {
    if (!cfg.bindings?.length || Object.keys(cfg.channels?.telegram?.accounts ?? {}).length > 0) {
      return undefined;
    }
    const boundId = listTelegramAccountIds(cfg).find((id) => id !== DEFAULT_ACCOUNT_ID);
    return boundId && hasTelegramAccountConfig(cfg, boundId) ? "*" : undefined;
  },
  singleAccountKeysToMove,
  namedAccountPromotionKeys,
};

export const telegramSetupContract = defineChannelSetupContract({
  fields: {
    token: {
      kind: "string",
      sensitive: true,
      cli: { flags: "--token <token>", description: "Telegram bot token" },
    },
    tokenFile: {
      kind: "string",
      sensitive: true,
      cli: { flags: "--token-file <path>", description: "Telegram bot token file" },
    },
    useEnv: {
      kind: "boolean",
      cli: { flags: "--use-env", description: "Use TELEGRAM_BOT_TOKEN" },
      envVars: ["TELEGRAM_BOT_TOKEN"],
    },
  },
  legacyAdapter: telegramSetupAdapter,
});
