import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "openclaw/plugin-sdk/account-id";
import type { DiscordAccountConfig, OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  resolveDefaultDiscordAccountId,
  mergeDiscordAccountConfig,
  inspectDiscordAccountConfig,
  resolveDiscordAccountConfig,
} from "./accounts.js";
import { resolveDiscordToken } from "./token.js";

export function resolveDiscordSetupAccountConfig(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}): { accountId: string; config: DiscordAccountConfig } {
  const accountId = normalizeAccountId(
    params.accountId ?? resolveDefaultDiscordAccountId(params.cfg),
  );
  return {
    accountId,
    config: mergeDiscordAccountConfig(params.cfg, accountId),
  };
}

export function inspectDiscordSetupAccount(params: {
  cfg: OpenClawConfig;
  accountId?: string | null;
}) {
  const discord = params.cfg.channels?.discord;
  const { accountId } = resolveDiscordSetupAccountConfig(params);
  const isNewAccount =
    accountId !== DEFAULT_ACCOUNT_ID &&
    Object.keys(discord?.accounts ?? {}).length > 0 &&
    !resolveDiscordAccountConfig(params.cfg, accountId);
  const cfg = isNewAccount
    ? { ...params.cfg, channels: { ...params.cfg.channels, discord: { ...discord, token: "" } } }
    : params.cfg;
  return inspectDiscordAccountConfig(
    { cfg, accountId },
    { resolveFallbackToken: () => resolveDiscordToken(cfg, { accountId }) },
  );
}
