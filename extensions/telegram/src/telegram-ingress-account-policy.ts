import { normalizeAccountId } from "openclaw/plugin-sdk/account-core";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { resolveTelegramAccountConfig } from "./account-config.js";

export function isTelegramIngressPolicyEnabled(cfg: OpenClawConfig, accountId: string): boolean {
  const account = resolveTelegramAccountConfig(cfg, accountId);
  if (account) {
    return account.beforeChannelIngress === true;
  }
  return (
    normalizeAccountId(accountId) === DEFAULT_ACCOUNT_ID &&
    cfg.channels?.telegram?.beforeChannelIngress === true
  );
}
