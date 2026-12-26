import { createChannelDmPolicy } from "openclaw/plugin-sdk/channel-dm-policy";
import type { TelegramAccountConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  applySetupAccountConfigPatch,
  DEFAULT_ACCOUNT_ID,
  type OpenClawConfig,
  patchChannelConfigForAccount,
} from "openclaw/plugin-sdk/setup";
import { formatCliCommand, formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { mergeTelegramAccountConfig, resolveDefaultTelegramAccountId } from "./accounts.js";
import {
  patchTelegramAccountAccess,
  promptTelegramAllowFromForAccount,
  telegramAccountConfigPath,
  telegramSetupAdapter,
} from "./setup-core.js";

const channel = "telegram" as const;

export function ensureTelegramDefaultGroupMentionGate(
  cfg: OpenClawConfig,
  accountId: string,
): OpenClawConfig {
  const { groups } = mergeTelegramAccountConfig(cfg, accountId);
  const wildcardGroup = groups?.["*"];
  if (wildcardGroup?.requireMention !== undefined) {
    return cfg;
  }
  return patchChannelConfigForAccount({
    cfg,
    channel,
    accountId,
    patch: {
      groups: {
        ...groups,
        "*": {
          ...wildcardGroup,
          requireMention: true,
        },
      },
    },
    setupSurface: telegramSetupAdapter,
  });
}

export function shouldShowTelegramDmAccessWarning(merged: TelegramAccountConfig): boolean {
  const hasAllowFrom =
    Array.isArray(merged.allowFrom) &&
    merged.allowFrom.some((entry) => normalizeOptionalString(String(entry)));
  return (merged.dmPolicy ?? "pairing") === "pairing" && !hasAllowFrom;
}

export function buildTelegramDmAccessWarningLines(
  cfg: OpenClawConfig,
  accountId: string,
): string[] {
  const configBase = telegramAccountConfigPath(cfg, accountId);
  return [
    "Your bot is using DM policy: pairing.",
    "Any Telegram user who discovers the bot can send pairing requests.",
    "For private use, configure an allowlist with your Telegram user id:",
    "  " + formatCliCommand(`openclaw config set ${configBase}.dmPolicy "allowlist"`),
    "  " + formatCliCommand(`openclaw config set ${configBase}.allowFrom "['YOUR_USER_ID']"`),
    `Docs: ${formatDocsLink("/channels/pairing", "channels/pairing")}`,
  ];
}

export const telegramSetupDmPolicy = createChannelDmPolicy({
  label: "Telegram",
  channel,
  resolveAccount: (cfg, accountId) => {
    const resolvedAccountId = accountId ?? resolveDefaultTelegramAccountId(cfg);
    return {
      accountId: resolvedAccountId,
      config: mergeTelegramAccountConfig(cfg, resolvedAccountId),
    };
  },
  resolveConfigKeys: ({ cfg, account }) => {
    const path = telegramAccountConfigPath(cfg, account.accountId);
    return { policyKey: `${path}.dmPolicy`, allowFromKey: `${path}.allowFrom` };
  },
  applyPatch: ({ cfg, requestedAccountId, account, patch }) =>
    requestedAccountId == null && account.accountId !== DEFAULT_ACCOUNT_ID
      ? applySetupAccountConfigPatch({
          cfg,
          channelKey: channel,
          accountId: account.accountId,
          patch,
        })
      : patchTelegramAccountAccess(cfg, account.accountId, patch),
  promptAllowFrom: promptTelegramAllowFromForAccount,
});
