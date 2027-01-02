import { resolveAccountKey } from "openclaw/plugin-sdk/account-resolution";
import { defineChannelSetupContract } from "openclaw/plugin-sdk/channel-setup";
import {
  DEFAULT_ACCOUNT_ID,
  createPatchedAccountSetupAdapter,
  normalizeAccountId,
  type ChannelSetupAdapter,
  type ChannelSetupInput,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/setup";
import type { WhatsAppAccountConfig } from "./account-types.js";

type WhatsAppSetupInput = ChannelSetupInput & {
  authDir?: string;
};

export function isDefaultWhatsAppAccountKey(accountId: string): boolean {
  return accountId.trim().toLowerCase() === DEFAULT_ACCOUNT_ID;
}

export function resolveWhatsAppAccountWriteKey(
  cfg: OpenClawConfig,
  accountId: string,
): string | undefined {
  const accounts = cfg.channels?.whatsapp?.accounts;
  if (isDefaultWhatsAppAccountKey(accountId) && Object.keys(accounts ?? {}).length === 0) {
    return undefined;
  }
  return resolveAccountKey(accounts, accountId) ?? accountId;
}

export function mergeWhatsAppConfig(
  cfg: OpenClawConfig,
  accountKey: string | undefined,
  patch: Pick<
    WhatsAppAccountConfig,
    "name" | "enabled" | "selfChatMode" | "dmPolicy" | "allowFrom" | "groupAllowFrom"
  >,
): OpenClawConfig {
  const channel = cfg.channels?.whatsapp;
  const current = accountKey === undefined ? channel : channel?.accounts?.[accountKey];
  const updated = { ...current, ...patch };
  if ("allowFrom" in patch && patch.allowFrom === undefined) {
    delete updated.allowFrom;
  }
  const whatsapp =
    accountKey === undefined
      ? updated
      : { ...channel, accounts: { ...channel?.accounts, [accountKey]: updated } };
  return { ...cfg, channels: { ...cfg.channels, whatsapp } };
}

export const whatsappSetupAdapter: ChannelSetupAdapter = {
  ...createPatchedAccountSetupAdapter<WhatsAppSetupInput>({
    channelKey: "whatsapp",
    alwaysUseAccounts: true,
    buildPatch: (input) => (input.authDir ? { authDir: input.authDir } : {}),
  }),
  applyAccountName: ({ cfg, accountId, name }) => {
    const trimmed = name?.trim();
    if (!trimmed) {
      return cfg;
    }
    const key =
      resolveWhatsAppAccountWriteKey(cfg, normalizeAccountId(accountId)) ?? DEFAULT_ACCOUNT_ID;
    return mergeWhatsAppConfig(cfg, key, { name: trimmed });
  },
  configPromotion: "preserve-root",
  singleAccountKeysToMove: ["authDir"],
};

export const whatsappSetupContract = defineChannelSetupContract({
  fields: {
    authDir: {
      kind: "string",
      cli: { flags: "--auth-dir <path>", description: "WhatsApp auth directory override" },
    },
  },
  legacyAdapter: whatsappSetupAdapter,
});
